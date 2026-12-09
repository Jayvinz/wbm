/**
 * Gate 进程的装配层。
 *
 * 这里只做「把零件接起来」和「按正确顺序启动/停止」，不含业务逻辑。
 * 抽出来的理由：启动顺序错了会产生很难查的 bug。
 *
 * 启动顺序（每一对相邻步骤都有因果关系）：
 * 1. 读 intent —— 关了就不启动，这是 I7
 * 2. 抢锁 + 占端口 + 写 endpoint —— 单例在前，避免两个进程各写一份 journal
 * 3. 打开 journal —— 要在抢到锁之后，否则两个进程同时写同一个段
 * 4. 恢复状态 —— 必须在能写事件之前，否则新事件会被重放覆盖
 * 5. 补兜底超期项 —— 必须在状态就位之后
 * 6. 起 server —— 最后，因为前面任何一步失败都不该对外宣称可用
 * 7. 起调度器 —— server 就绪后才开始消耗 deadline
 *
 * 停机顺序见 lifecycle.shutdown，两者是镜像的。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { Endpoint, GateLevel, Intent, WbmEvent } from '../core/types.ts';
import { paths, VERSION, homeDir } from '../core/paths.ts';
import { systemClock, type Clock } from '../core/clock.ts';
import { Journal } from '../store/journal.ts';
import { SnapshotStore } from '../store/snapshot.ts';
import { recover } from '../store/recovery.ts';
import { join as joinPath } from 'node:path';
import { Bus } from './sse.ts';
import { GateStore } from './store.ts';
import { DeadlineScheduler } from './timers.ts';
import { createGateServer } from './server.ts';
import { acquireGate, shutdown, describeLevel, type RunningGate } from './lifecycle.ts';
import { readIntent, writeIntent } from './intent.ts';
import { BUILTIN_POLICY, parsePolicy, type Policy } from './policy.ts';
import { liveness, HEARTBEAT_INTERVAL_MS } from './liveness.ts';
import { writeFileAtomic } from '../core/atomic.ts';
import * as ops from './ops.ts';
import { checkAll } from '../core/invariants.ts';

/** 会话多久没消息算掉线（只用于展示与清理，不参与裁决正确性）。 */
export const SESSION_STALE_MS = 30 * 60_000;
/** 崩溃循环判定：窗口内启动次数达到阈值即进入冷却。 */
export const CRASHLOOP_WINDOW_MS = 60_000;
export const CRASHLOOP_THRESHOLD = 5;
export const CRASHLOOP_COOLDOWN_MS = 60_000;
/** 快照节流：事件数或时间任一触发。 */
export const SNAPSHOT_EVERY_EVENTS = 1_000;
export const SNAPSHOT_EVERY_MS = 5 * 60_000;
/** 端口在探测与绑定之间被抢时的重试次数上限。 */
export const PORT_RETRY_MAX = 3;

interface StartRecord {
  at: number[];
}

export interface RuntimeOptions {
  clock?: Clock;
  log?: (msg: string) => void;
  /** 强制级别（测试用），默认按 service 标记推断 */
  level?: GateLevel;
  /** 不写真实 log 文件（测试用） */
  quiet?: boolean;
  /**
   * 停机完成后的回调，参数是停机原因。
   *
   * ## 为什么需要它
   *
   * `stop()` 只负责**收拾现场**（存盘、关端口、清锁），它不退出进程 ——
   * 这是对的，因为库代码不该替宿主决定生死。
   *
   * 但入口层（bin/wbm-gate.ts）需要知道「已经收拾完了」，才能写遗言并退出。
   * 早先没有这个接缝，于是 `fbm off` 走 HTTP `/shutdown` → runtime 内部
   * 自己 stop 完就停在那儿，进程既不退出也不留任何记录。实测表现为
   * 「优雅停机之后 exit.json 一直是空的」，下次启动把正常结束误报成被杀。
   */
  onStopped?: (reason: string) => void;
}

export class GateRuntime {
  readonly home: string;
  private readonly opts: RuntimeOptions;
  private readonly clock: Clock;
  private readonly logFn: (msg: string) => void;

  private journal: Journal | null = null;
  private snapshot: SnapshotStore | null = null;
  private bus: Bus | null = null;
  private store: GateStore | null = null;
  private scheduler: DeadlineScheduler | null = null;
  private server: Server | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private gate: RunningGate | null = null;
  private ctx: ops.OpCtx | null = null;

  private policy: Policy = BUILTIN_POLICY;
  private intentCache: Intent | null = null;
  private startedAt = 0;
  private stopping = false;
  private eventsSinceSnapshot = 0;
  private lastSnapshotAt = 0;

  constructor(opts: RuntimeOptions = {}) {
    this.opts = opts;
    this.home = homeDir();
    this.clock = opts.clock ?? systemClock();
    this.logFn = opts.log ?? (() => {});
  }

  get endpoint(): Endpoint | null {
    return this.gate?.endpoint ?? null;
  }

  get isRunning(): boolean {
    return this.server !== null;
  }

  private log(msg: string): void {
    this.logFn(`[${new Date().toISOString()}] ${msg}`);
  }

  /**
   * 启动。返回失败原因而不是抛错——CLI 需要区分「已在跑」和「起不来」。
   *
   * attempt 是内部参数：只在「探测到的端口在绑定前被抢走」时自增重试。
   * 有上限，不能变成无限重试。
   */
  async start(
    attempt = 0,
  ): Promise<
    | { ok: true; endpoint: Endpoint }
    | { ok: false; reason: string; detail?: string; endpoint?: Endpoint | null }
  > {
    if (this.server) {
      return { ok: false, reason: 'already-running', endpoint: this.endpoint };
    }

    const p = paths(this.home);
    this.startedAt = this.clock.wallMs();

    // ---- 1. 意图优先 ----
    const intent = await readIntent(p.intent);
    this.intentCache = intent;
    if (!intent.enabled) {
      this.log('intent.enabled=false，拒绝启动（I7）');
      return { ok: false, reason: 'disabled', detail: `由 ${intent.by} 关闭` };
    }
    if (intent.cooldownUntil > this.clock.wallMs()) {
      const left = intent.cooldownUntil - this.clock.wallMs();
      this.log(`冷却中，剩余 ${Math.round(left / 1000)}s`);
      return { ok: false, reason: 'cooldown', detail: `剩余 ${Math.round(left / 1000)}s` };
    }

    // ---- 崩溃循环检测 ----
    const crash = await this.trackStart();
    if (crash.looping) {
      const until = this.clock.wallMs() + CRASHLOOP_COOLDOWN_MS;
      await writeIntent(p.intent, {
        ...intent,
        cooldownUntil: until,
        updatedAt: this.clock.wallMs(),
        by: 'gate:crashloop',
      });
      this.log(
        `检测到崩溃循环（${CRASHLOOP_WINDOW_MS / 1000}s 内 ${crash.count} 次启动），` +
          `进入 ${CRASHLOOP_COOLDOWN_MS / 1000}s 冷却`,
      );
      return {
        ok: false,
        reason: 'crashloop',
        detail: `${CRASHLOOP_WINDOW_MS / 1000}s 内启动 ${crash.count} 次`,
      };
    }

    // ---- 2. 单例：锁 + 端口 + endpoint ----
    const level = this.opts.level ?? (await detectLevel(this.home));
    const acquired = await acquireGate(p, level);
    if (!acquired.ok) {
      if (acquired.reason === 'already-running') {
        return { ok: false, reason: 'already-running', endpoint: acquired.endpoint };
      }
      this.log(`启动失败：${acquired.reason} ${acquired.detail ?? ''}`);
      return { ok: false, reason: acquired.reason, detail: acquired.detail };
    }
    this.gate = acquired.gate;

    try {
      // ---- 3. 打开 journal ----
      await mkdir(p.home, { recursive: true });
      const journal = new Journal({
        dir: p.journal,
        onDegrade: (err) => {
          this.log(`journal 落盘失败，转 degraded：${err.message}`);
          // 降级但不崩：数据留在内存里等重试
          this.store?.emit('store.degraded', { error: err.message });
        },
      });
      await journal.open();
      this.journal = journal;

      // ---- 4. 恢复状态 ----
      this.snapshot = SnapshotStore.in(p.home);
      const rec = await recover({
        journal,
        snapshot: this.snapshot,
        now: this.clock.wallMs(),
        // 先收集，等 store 就绪后再真兜底——否则事件写不进去
        expire: async () => {},
      });

      const bus = new Bus();
      this.bus = bus;

      const store = new GateStore(
        {
          journal,
          clock: this.clock,
          bus,
          onEvent: (ev) => this.onEvent(ev),
        },
        rec.state,
      );
      this.store = store;

      this.policy = await this.loadPolicy(p.policy);
      this.lastSnapshotAt = this.clock.wallMs();
      this.eventsSinceSnapshot = 0;

      // 恢复本身要留痕：否则事后看日志会以为「什么都没发生」
      store.emit('gate.start', {
        version: VERSION,
        level,
        levelNote: describeLevel(level),
        port: this.gate.endpoint.port,
        pid: process.pid,
        recovery: {
          mode: rec.mode,
          replayed: rec.replayed,
          expiredNow: rec.expiredNow.length,
          rearmered: rec.rearmered.length,
          tookMs: rec.tookMs,
        },
      });
      if (rec.leaseExpired) {
        store.emit('manager.expired', { reason: 'lease-expired-on-recovery' });
      }
      if (rec.mode === 'journal-only' && rec.replayed > 0) {
        store.emit('gate.recovered', { mode: rec.mode, replayed: rec.replayed });
      }

      // ---- 5. 补兜底 ----
      const ctx: ops.OpCtx = {
        store,
        policy: this.policy,
        intent: () => this.intentCache ?? { ...defaultIntent(), updatedAt: 0 },
        reschedule: () => this.scheduler?.reschedule(),
      };
      this.ctx = ctx;

      const expired = await ops.expireDue(ctx);
      if (expired.length) {
        this.log(`恢复时兜底 ${expired.length} 条超期项`);
      }

      // ---- 6. 起 server ----
      const server = createGateServer({
        store,
        bus,
        ctx,
        journal,
        endpoint: this.gate.endpoint,
        policy: this.policy,
        intent: () => this.intentCache ?? { ...defaultIntent(), updatedAt: 0 },
        startedAt: this.startedAt,
        version: VERSION,
        log: (m) => this.log(m),
        requestShutdown: (reason) => {
          void this.stop(reason);
        },
        writeIntent: async (next) => {
          this.intentCache = next;
          await writeIntent(p.intent, next);
        },
      });

      const scheduler = new DeadlineScheduler({
        store,
        onDue: () => ops.expireDue(ctx),
        onTick: () => this.maintenance(),
        log: (m) => this.log(m),
      });
      this.scheduler = scheduler;

      const listenError = await listen(server, this.gate.endpoint.port);
      if (listenError) {
        this.log(`监听 ${this.gate.endpoint.port} 失败：${listenError.message}`);
        await this.stop('listen-failed');
        // TOCTOU：探测到的空闲端口可能在这两步之间被别人抢走。
        // 已占的端口跳过，重新扫一次（最多 PORT_RETRY 次）——
        // 这样「端口被抢」是重试就能过的瞬时故障，而不是启动失败。
        if (listenError.code === 'EADDRINUSE' && attempt < PORT_RETRY_MAX) {
          this.log(`端口被抢，换一个重试（第 ${attempt + 1} 次）`);
          return this.start(attempt + 1);
        }
        return { ok: false, reason: 'listen-failed', detail: listenError.message };
      }
      this.server = server;

      // 心跳文件：给「端口探测失败时」留一条旁证。
      // 纯文件，不占端口；判活仍以 ping 的 nonce 为准，这里只是辅助信号。
      // unref 掉：它不该阻止进程退出（否则 SIGTERM 后还要等一个定时器）。
      this.startHeartbeat(p.home);

      store.emit('gate.ready', {
        port: this.gate.endpoint.port,
        level,
        policyVersion: this.policy.version,
      });
      await store.commit();

      // ---- 7. 起调度器 ----
      scheduler.start();

      this.log(
        `已就绪 port=${this.gate.endpoint.port} level=${level} ` +
          `recovery=${rec.mode} replayed=${rec.replayed} took=${rec.tookMs}ms`,
      );

      return { ok: true, endpoint: this.gate.endpoint };
    } catch (err) {
      this.log(`启动异常：${(err as Error)?.stack ?? String(err)}`);
      await this.stop('start-failed');
      return { ok: false, reason: 'start-failed', detail: (err as Error)?.message };
    }
  }

  private onEvent(ev: WbmEvent): void {
    this.eventsSinceSnapshot += 1;
    const now = this.clock.wallMs();
    const byCount = this.eventsSinceSnapshot >= SNAPSHOT_EVERY_EVENTS;
    const byTime = now - this.lastSnapshotAt >= SNAPSHOT_EVERY_MS;
    if (!byCount && !byTime) return;

    this.eventsSinceSnapshot = 0;
    this.lastSnapshotAt = now;
    // 不 await：快照是加速手段，失败不影响正确性
    void this.snapshot
      ?.save(this.store!.current, VERSION)
      .catch((err) => this.log(`快照失败：${String(err)}`));
  }

  /**
   * 心跳文件。
   *
   * 每 5s 写一次 `{ts, pid}`，供「端口探测失败时」判断到底是死了还是忙。
   * 判活仍以 ping 的 nonce 为准（心跳只证明进程在写文件，不证明它能应答），
   * 两者是**与**关系：双条件都失败才断言「死了」。
   *
   * 定时器 unref：它不该阻止进程退出。
   */
  private startHeartbeat(home: string): void {
    const file = joinPath(home, 'heartbeat');
    const write = (): void => {
      const body = JSON.stringify({ ts: this.clock.wallMs(), pid: process.pid });
      void writeFileAtomic(file, body).catch(() => {
        // 心跳写不了不是致命问题：它是旁证，不是真相来源
      });
    };
    write();
    const t = setInterval(write, HEARTBEAT_INTERVAL_MS);
    t.unref();
    this.heartbeatTimer = t;
  }

  /** 周期维护：会话掉线、租约过期、不变式自检。 */
  private async maintenance(): Promise<void> {
    const store = this.store;
    if (!store) return;
    const now = this.clock.wallMs();
    let changed = false;

    for (const s of store.current.sessions.values()) {
      if (s.state === 'gone') continue;
      if (now - s.lastSeenAt <= SESSION_STALE_MS) continue;
      store.emit('session.stale', {
        id: s.id,
        idleMs: now - s.lastSeenAt,
      });
      changed = true;
    }

    const lease = store.current.lease;
    if (lease && lease.expiresAt <= now) {
      store.emit('manager.expired', {
        sessionId: lease.sessionId,
        epoch: lease.epoch,
        reason: 'ttl',
      });
      changed = true;
    }

    // 不变式自检：只在发现违规时记事件，不主动修
    const problems = checkAll(store.current);
    if (problems.length) {
      this.log(`不变式违规 ${problems.length} 条：${problems.slice(0, 3).join(' | ')}`);
      store.emit('doctor.report', { ok: false, problems });
      changed = true;
    }

    if (changed) await store.commit();
  }

  private async loadPolicy(path: string): Promise<Policy> {
    try {
      const raw = await readFile(path, 'utf8');
      const parsed = parsePolicy(JSON.parse(raw));
      if (parsed) return parsed;
      this.log('policy.json 结构无效，回退内置规则');
      return BUILTIN_POLICY;
    } catch {
      // 文件不存在是正常情况——默认就用内置
      return BUILTIN_POLICY;
    }
  }

  /**
   * 记录本次启动，判断是否处于崩溃循环。
   *
   * 用文件记录而不是内存：崩溃循环恰恰意味着进程活不久，
   * 内存里的计数会跟着一起消失。
   */
  private async trackStart(): Promise<{ count: number; looping: boolean }> {
    const p = joinPath(this.home, 'starts.json');
    const now = this.clock.wallMs();
    let rec: StartRecord = { at: [] };
    try {
      const raw = await readFile(p, 'utf8');
      const o = JSON.parse(raw) as StartRecord;
      if (Array.isArray(o?.at)) rec = o;
    } catch {
      /* 首次启动 */
    }
    const recent = rec.at.filter((t) => typeof t === 'number' && now - t < CRASHLOOP_WINDOW_MS);
    recent.push(now);
    await writeFile(p, JSON.stringify({ at: recent.slice(-32) }), 'utf8').catch(() => {});
    return { count: recent.length, looping: recent.length >= CRASHLOOP_THRESHOLD };
  }

  /**
   * 停机。可重入：并发的两个 stop 只跑一次真正的停机流程。
   */
  async stop(reason = 'signal'): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;

    this.scheduler?.stop();
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    const store = this.store;
    const ctx = this.ctx;

    try {
      if (store) {
        store.emit('gate.draining', { reason });
        // draining 要立刻可见：CLI 靠它决定「别再发了」
        await store.commit().catch(() => {});
      }
    } catch {
      /* 已停 */
    }

    await shutdown({
      deps: {
        nodePaths: {
          endpoint: paths(this.home).endpoint,
          lock: paths(this.home).lock,
          intent: paths(this.home).intent,
          home: this.home,
        },
        resolveAllPending: async (why) => {
          if (ctx) await ops.resolveAllPending(ctx, why);
          // 兜底产生的事件必须落盘，否则重启后会重放成「还挂着」
          if (store) await store.commit();
        },
        flush: async () => {
          await store?.commit();
          await this.journal?.flush();
        },
        log: (m) => this.log(m),
      },
      server: this.server,
      gate: this.gate,
      reason,
      onEvent: (type, data) => {
        try {
          store?.emit(type as never, data);
        } catch {
          /* 已在停机，事件丢了可接受 */
        }
      },
    });

    // 最后兜底落盘：即便 shutdown 内部某步超时，也不能丢掉已有事件
    await this.journal?.flush().catch(() => {});
    this.bus?.closeAll();
    this.server = null;
    this.gate = null;
    this.store = null;
    this.scheduler = null;
    this.journal = null;
    this.stopping = false;

    // 收拾完了，交给入口层决定要不要退出进程。
    // 包在 try 里：回调抛错不能让人以为「停机失败」——现场其实已经收拾干净了。
    try {
      this.opts.onStopped?.(reason);
    } catch {
      /* 入口层的问题，不是停机的问题 */
    }
  }
}

function defaultIntent(): Intent {
  return {
    enabled: true,
    cooldownUntil: 0,
    updatedAt: 0,
    by: 'gate',
    concurrency: 5,
  };
}

function listen(server: Server, port: number): Promise<NodeJS.ErrnoException | null> {
  return new Promise((resolve) => {
    const onError = (err: NodeJS.ErrnoException): void => {
      server.off('listening', onListening);
      resolve(err);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve(null);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

/**
 * 推断常驻级别。
 *
 * 由**实现方式**决定，不由探测决定 —— 所以这里直接取 liveness() 的自述。
 *
 * 早先读 `service.json` 判断「装没装系统服务」，那是把配置当成了能力：
 * 装了服务但没起来时它照样报 L1。而且那套方案要往用户系统里写东西，
 * 已经整体推翻（见 liveness.ts 顶部说明）。
 */
export async function detectLevel(_home: string): Promise<GateLevel> {
  return liveness().level;
}
