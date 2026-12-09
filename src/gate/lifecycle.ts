/**
 * Gate 生命周期：启动、优雅停机、自愈。
 *
 * 停机顺序是有讲究的，写错会造成「会话等一个永远不来的裁决」：
 * 1. 转 draining（新请求 503，不再接受）
 * 2. 落盘 journal
 * 3. **把挂起的 ask 全部当场兜底** —— 最关键的一步
 * 4. 关连接、放锁、清 endpoint
 *
 * 第 3 步如果漏了，那些 ask 会挂在那儿等下家接管，而下家不知道它们存在。
 *
 * 另外：连「优雅退出」也不能无限等——8s 硬超时后强制 exit(1)。
 * 否则一个卡住的 shutdown 就是新的「无限等待」。
 */
import type { Server } from 'node:http';
import type { Endpoint, GateLevel, Intent } from '../core/types.ts';
import { VERSION } from '../core/paths.ts';
import { newNonce } from '../core/ids.ts';
import { acquireLock, type LockHandle } from './singleton.ts';
import { clearEndpoint, readEndpoint, writeEndpoint } from './endpoint.ts';
import { describeNoPort, scanPorts } from './ports.ts';
import { PORT_SCAN_RANGE, portBase } from '../core/paths.ts';
import { readIntent } from './intent.ts';

export const SHUTDOWN_TIMEOUT_MS = 8_000;

export interface LifecycleDeps {
  nodePaths: {
    endpoint: string;
    lock: string;
    intent: string;
    home: string;
  };
  /** 把挂起的 ask 全部兜底，停机前必须完成 */
  resolveAllPending: (reason: string) => Promise<void>;
  /** 落盘 */
  flush: () => Promise<void>;
  log: (msg: string) => void;
}

export interface RunningGate {
  endpoint: Endpoint;
  lock: LockHandle;
  level: GateLevel;
}

export type StartResult =
  | {
      ok: true;
      gate: RunningGate;
    }
  | {
      ok: false;
      reason: 'already-running';
      endpoint: Endpoint | null;
    }
  | {
      ok: false;
      reason: 'no-port' | 'lock-race' | 'disabled';
      detail?: string;
    };

/**
 * 启动前先确认没有在跑的实例。
 *
 * 这个检查比锁更早，也更便宜：大多数「重复启动」在这一次读文件时就能拦住。
 */
export async function detectRunning(paths: LifecycleDeps['nodePaths']): Promise<Endpoint | null> {
  const ep = await readEndpoint(paths.endpoint);
  if (!ep) return null;
  const alive = await pingEndpoint(ep, 600);
  return alive ? ep : null;
}

export async function pingEndpoint(
  ep: Endpoint,
  timeoutMs = 800,
): Promise<boolean> {
  const { request } = await import('node:http');
  return new Promise((resolve) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: ep.port,
        path: '/ping',
        method: 'GET',
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          body += c;
        });
        res.on('end', () => {
          try {
            const o = JSON.parse(body) as { nonce?: string };
            resolve(o.nonce === ep.nonce);
          } catch {
            resolve(false);
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

/**
 * 选端口并抢锁。
 *
 * 顺序：先抢端口再抢锁，因为锁里要写端口。
 * 若锁被占（说明有实例在跑），把刚占的端口让出去即可——
 * 端口是「探测—释放—再由 server 绑定」，所以这里不会真的占住。
 */
export async function acquireGate(
  paths: LifecycleDeps['nodePaths'],
  level: GateLevel,
): Promise<StartResult> {
  const intent = await readIntent(paths.intent);
  if (!intent.enabled) {
    return { ok: false, reason: 'disabled', detail: `intent.by=${intent.by}` };
  }

  const existing = await detectRunning(paths);
  if (existing) {
    return { ok: false, reason: 'already-running', endpoint: existing };
  }

  const base = portBase();
  const scanned = await scanPorts(base, PORT_SCAN_RANGE);
  if (scanned.port === null) {
    // 必须区分「被占用」和「被系统拒绝」：后者在预留端口段上，
    // 端口是空的，告诉用户"去查谁占了"会让他白找一场。
    return {
      ok: false,
      reason: 'no-port',
      detail: describeNoPort(base, PORT_SCAN_RANGE, scanned.denied),
    };
  }
  const picked = { port: scanned.port, skipped: scanned.skipped };

  const nonce = newNonce();
  const acquired = await acquireLock({
    lockPath: paths.lock,
    port: picked.port,
    nonce,
  });

  if (!acquired.ok) {
    if (acquired.reason === 'held') {
      // 有实例在跑但 endpoint 读不到/不可达：把它的信息报出去，便于排障
      return {
        ok: false,
        reason: 'already-running',
        endpoint: null,
      };
    }
    return { ok: false, reason: 'lock-race' };
  }

  const endpoint: Endpoint = {
    port: picked.port,
    pid: process.pid,
    nonce,
    version: VERSION,
    level,
    startedAt: Date.now(),
  };

  await writeEndpoint(paths.endpoint, endpoint);

  return { ok: true, gate: { endpoint, lock: acquired.handle, level } };
}

/**
 * 优雅停机。
 *
 * 每个 await 都有上限，最后还有总超时兜底——「优雅」不能变成「卡住」。
 */
export async function shutdown(opts: {
  deps: LifecycleDeps;
  server: Server | null;
  gate: RunningGate | null;
  reason: string;
  onEvent?: (type: string, data: Record<string, unknown>) => void;
  exitCode?: number;
}): Promise<void> {
  const { deps, server, gate, reason } = opts;
  let done = false;

  const hard = setTimeout(() => {
    if (done) return;
    // 连优雅退出都不能无限等（I3）
    deps.log(`shutdown 超过 ${SHUTDOWN_TIMEOUT_MS}ms，强制退出`);
    process.exit(opts.exitCode ?? 1);
  }, SHUTDOWN_TIMEOUT_MS);
  hard.unref?.();

  try {
    opts.onEvent?.('gate.draining', { reason });

    // 1. 不再接受新请求
    if (server) {
      await closeServer(server, 3000);
    }

    // 2. 落盘
    await Promise.race([
      deps.flush(),
      sleep(2000).then(() => deps.log('flush 超时，继续停机')),
    ]);

    // 3. 挂起的 ask 全部当场兜底 —— 最关键
    await Promise.race([
      deps.resolveAllPending(reason),
      sleep(3000).then(() => deps.log('resolveAllPending 超时，继续停机')),
    ]);

    // 4. 清痕迹
    await deps.flush().catch(() => {});
    if (gate) {
      await gate.lock.release().catch(() => {});
      // 只清自己的 endpoint：竞争失败方调用 stop 时 gate 为 null，
      // 绝不能顺手把赢家的 endpoint 抹掉——那会让所有 Client 以为「没在跑」，
      // 又各自拉起，正是要根除的雪崩。
      await clearEndpoint(deps.nodePaths.endpoint, gate.endpoint.nonce).catch(() => {});
    }

    opts.onEvent?.('gate.stop', { reason });
    done = true;
    deps.log(`已停机（${reason}）`);
  } catch (err) {
    deps.log(`停机过程异常：${String(err)}`);
  } finally {
    clearTimeout(hard);
  }
}

export function closeServer(server: Server, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      // 还有连接没断，强制销毁，但不让 stop() 无限挂
      server.closeAllConnections?.();
      resolve();
    }, timeoutMs);
    t.unref?.();
    server.close(() => {
      clearTimeout(t);
      resolve();
    });
    // 立刻断开空闲 keep-alive 连接，加速 close
    server.closeIdleConnections?.();
  });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });
}

/** 判断运行级别，供 status 如实展示（不假装 L3 等于常驻）。 */
export function describeLevel(level: GateLevel): string {
  switch (level) {
    // L1/L2 当前不会出现：我们明确不写系统服务。保留分支是为了
    // 将来若真要引入「会话侧守护钩子」（L2），类型不用改。
    case 'L1':
      return 'L1 服务化（登录自启、崩溃自动重启）';
    case 'L2':
      return 'L2 互保（崩溃自愈，重启机器后需首次触发）';
    case 'L3':
      // 不写「建议装系统服务」—— 那越过了插件的边界。
      // 如实说明代价，把要不要更强保障的决定权留给用户。
      return 'L3 惰性（随用随起：崩溃后下次调用即恢复；机器刚启动时需一次调用才会拉起）';
  }
}
