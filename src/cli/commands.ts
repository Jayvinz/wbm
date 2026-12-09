/**
 * 命令实现。
 *
 * 每个命令都遵守同一条约定：
 * - 返回 `CmdResult`，由上层决定怎么打印（表格 / JSON）
 * - **不自己 process.exit**：退出码由上层按结果算
 * - Gate 离线不是「崩溃」，是可处理的状态，必须给出可行动的提示
 */
import type { Endpoint, Level, Message, MessageStatus } from '../core/types.ts';
import { Straw } from './straw.ts';
import {
  GateClient,
  pingGate,
  portResponds,
  errorCodeOf,
  httpErrorBody,
} from '../client/http.ts';
import { ensureGate, describeEnsureFailure, defaultGateEntry } from '../client/ensure.ts';
import { readEndpoint } from '../gate/endpoint.ts';
import { readIntent, setEnabled, writeIntent } from '../gate/intent.ts';
import { paths, portBase, VERSION } from '../core/paths.ts';
import { peekLock } from '../gate/singleton.ts';
import { formatRemaining, formatTs } from '../core/clock.ts';
import { worstCaseMs, timingFor } from '../core/timing.ts';
import { readMe, writeMe, clearMe, dropToken, type Me } from './me.ts';
import type { Parsed } from './args.ts';
import { str, bool, num, parseDuration } from './args.ts';

/** 退出码语义（设计文档 §13.2 测试 55）。 */
export const EXIT_OK = 0;
export const EXIT_USER = 1;
export const EXIT_ENV = 2;

/**
 * 单次等待的硬上限。
 *
 * 不是为了「省事」，是为了守住「绝不无限等」：
 * 无论调用方传多大的 --wait，到这里也必须交还控制权，
 * 让 Agent 有机会做别的事，而不是被一个阻塞的 CLI 卡死。
 */
const MAX_WAIT_MS = 120_000;

export interface CmdResult {
  /** 给 --json 的原始数据 */
  data: unknown;
  /** 给人看的文本（无 --json 时输出） */
  text: string;
  exit: number;
  /** 需要后续动作时的提示行 */
  hint?: string;
  /**
   * 这条命令**接管了进程的生命周期**，返回后不能立刻 exit。
   *
   * 存在的理由：`wbm panel` 起了一个监听端口的 server，
   * 它靠事件循环活着。而入口层原本无条件 `process.exit(code)`，
   * 于是「面板已启动」刚打印完，进程就死了，端口也一起关了 ——
   * 用户看到的是一句成功提示加一个连不上的地址。
   *
   * 有这个标记时，入口层只设置退出码，让 Node 自然存活，
   * 由 Ctrl-C / SIGTERM 结束。
   */
  keepAlive?: boolean;
}

const ok = (text: string, data: unknown = null, hint?: string): CmdResult => {
  const r: CmdResult = { text, data, exit: EXIT_OK };
  if (hint) r.hint = hint;
  return r;
};

const fail = (text: string, code: string, hint?: string, exit = EXIT_USER): CmdResult => {
  const r: CmdResult = {
    text,
    data: { ok: false, code, error: text },
    exit,
  };
  if (hint) r.hint = hint;
  return r;
};

/** Gate 不在时的统一话术。带可行动建议，不是干巴巴的 error。 */
function offline(straw: Straw): CmdResult {
  return {
    text: 'Gate 没在运行',
    data: { ok: false, code: 'offline' },
    exit: EXIT_ENV,
    hint: `执行 wbm on 启动${straw ? '' : ''}；或 wbm doctor 排查`,
  };
}

// ---------------------------------------------------------------- 会话上下文

interface Ctx {
  straw: Straw;
  home: string;
  client: GateClient | null;
  endpoint: Endpoint | null;
  me: Me | null;
}

/**
 * 准备一次调用：找 Gate、确认可用、读本机会话态。
 *
 * `needGate` 为 false 时不要求 Gate 在线（如 status 在离线时也要能报）。
 */
async function prepare(
  straw: Straw,
  opts: { needGate: boolean; allowEnsure: boolean },
): Promise<Ctx> {
  const home = straw.home;
  let ep = await readEndpoint(paths(home).endpoint);

  // 校验 nonce：端口可能被别的程序占了，或者 endpoint 是上一个实例的残留
  if (ep) {
    const p = await pingGate(ep);
    if (!p.alive) ep = null;
  }

  if (!ep && opts.allowEnsure) {
    const e = await ensureGate({ home });
    if (e.ok) ep = e.endpoint;
  }

  const me = await readMe(paths(home).me);
  return {
    straw,
    home,
    client: ep ? new GateClient(ep) : null,
    endpoint: ep,
    me,
  };
}

// ---------------------------------------------------------------- 进程控制

export async function cmdOn(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  await setEnabled(paths(straw.home).intent, true, 'cli');
  const e = await ensureGate({ home: straw.home });
  if (!e.ok) {
    return fail(
      describeEnsureFailure(e),
      e.reason,
      e.reason === 'not-ready' ? '执行 wbm doctor 查看日志' : undefined,
      EXIT_ENV,
    );
  }
  return ok(
    `Gate 已启动：127.0.0.1:${e.endpoint.port}（${e.endpoint.level}）`,
    { ok: true, endpoint: e.endpoint, spawned: e.spawned },
  );
}

export async function cmdOff(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ps = paths(straw.home);

  // 先写意图：即使下一步停机失败，也不会被自愈立刻拉回来（I7）
  const intent = await setEnabled(ps.intent, false, 'cli');

  const ep = await readEndpoint(ps.endpoint);
  if (!ep) {
    return ok('Gate 未在运行；已标记为关闭（不会再被自动拉起）', {
      ok: true,
      stopped: false,
      intent,
    });
  }

  const c = new GateClient(ep);
  const r = await c.post('/shutdown', { reason: 'cli-off' }, { timeoutMs: 1500 });
  // 停机过程要 8s，请求超时是正常的——只要让它知道「该停了」
  void r;

  // 等它真的消失，最多 10s
  const gone = await waitGone(ep, 10_000);
  return ok(
    gone ? 'Gate 已停止；已标记为关闭' : '已请求停止，但进程仍未退出',
    { ok: true, stopped: gone, intent },
    gone ? 'wbm on 可重新启用' : '执行 wbm doctor 检查是否有卡住的连接',
  );
}

export async function cmdRestart(p: Parsed): Promise<CmdResult> {
  await cmdOff(p);
  // 给端口一点释放时间，否则立刻 on 会撞 EADDRINUSE
  await sleep(300);
  return cmdOn(p);
}

export async function cmdStatus(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ctx = await prepare(straw, { needGate: false, allowEnsure: false });
  const intent = await readIntent(paths(straw.home).intent);

  if (!ctx.client) {
    return {
      text: [
        'Gate 未运行',
        `  意图：${intent.enabled ? '启用' : '已关闭'}（by ${intent.by}）`,
        intent.enabled ? '  下一步：wbm on' : '  下一步：wbm on 重新启用',
      ].join('\n'),
      data: { ok: true, running: false, intent },
      exit: intent.enabled ? EXIT_ENV : EXIT_OK,
    };
  }

  const r = await ctx.client.get<StatusBody>('/status');
  if (!r.ok) return offline(straw);

  const s = r.data;
  const lines = [
    `Gate ${s.version}  ${s.gate.state}  L=${s.gate.level}`,
    `  端口 ${s.gate.port}  运行 ${fmtDur(s.gate.uptimeMs)}`,
    `  ${s.gate.levelNote}`,
    '',
    s.manager
      ? `Manager：${s.manager.name ?? s.manager.sessionId}（epoch ${s.manager.epoch}）` +
        ` · ${s.manager.online ? `租约剩 ${fmtDur(s.manager.expiresInMs ?? 0)}` : '租约已过期'}`
      : 'Manager：无（问询会立刻兜底为 manager-offline）',
    '',
    `队列：pending ${s.queue.pending} · working ${s.queue.working}` +
      ` · escalated ${s.queue.escalated}` +
      (s.queue.overdue ? ` · **超期 ${s.queue.overdue}**` : ''),
    '',
    `会话 ${s.sessions.length} 个：`,
    ...s.sessions.map(
      (x) =>
        `  ${x.name} [${x.kind}/${x.state}/${x.policy}] 空闲 ${fmtDur(x.lastSeenAgoMs)}`,
    ),
  ];

  return ok(
    lines.join('\n'),
    s,
    // L3 必须说清代价，但不给「装系统服务」这种越界建议。
    // 我们的边界是自己的数据目录，不往用户系统里写东西。
    s.gate.level === 'L3' ? '进程不保证常在：机器刚启动时需有一次调用才会拉起' : undefined,
  );
}

export async function cmdDoctor(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ps = paths(straw.home);
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];

  // 1. 意图
  //
  // 「启用」本身是 ✓，但如果处在**冷却中**就不能算健康：冷却意味着上一次
  // 拉起失败了。旧代码只看 `intent.enabled`，于是「一直在启动失败、一直在
  // 冷却」的机器也显示 ✓，这恰好把最该被看见的问题盖住了。
  const intent = await readIntent(ps.intent);
  const cooling = intent.cooldownUntil > Date.now();
  checks.push({
    name: 'intent',
    ok: !cooling,
    detail: cooling
      ? `启用但有${Math.ceil((intent.cooldownUntil - Date.now()) / 1000)}s 冷却（上一次拉起失败，by ${intent.by}）`
      : intent.enabled
        ? `启用（by ${intent.by}）`
        : `关闭（by ${intent.by}）—— 任何路径都不会拉起`,
  });

  // 2. endpoint + 端口
  //
  // 注意这里有三层判断，不能只有「活着/没活着」两层：
  //
  // - **活着**：正常。
  // - **没活着 + 心跳也陈旧 + 锁里的 pid 已不存在**：残留文件。这是异常，
  //   因为下一次调用会被残留的 endpoint 误导（`prepare` 会先读它）。
  // - **从没启动过**（endpoint 不存在）：这是 L3 惰性设计的**正常状态**，
  //   不是异常。机器刚启动、还没有任何会话碰过它时就是这样。
  //
  // 早先的实现把后两种都算成 ✗，于是用户装的当天、还没跑过任何命令时
  // 一执行 `wbm doctor` 就看到「发现 2 项异常」—— 什么都没坏，纯粹吓人。
  const ep = await readEndpoint(ps.endpoint);
  const { readHeartbeat, isFresh } = await import('../gate/liveness.ts');
  const hbEarly = await readHeartbeat(straw.home);

  if (!ep) {
    checks.push({
      name: 'endpoint',
      ok: true,
      detail: '未运行（正常：L3 惰性，下次调用自动拉起）',
    });
  } else {
    const p = await pingGate(ep);
    if (p.alive) {
      checks.push({ name: 'endpoint', ok: true, detail: `127.0.0.1:${ep.port} nonce 匹配` });
    } else {
      // 没应答。要分清三种情况，措辞和处置都不同：
      // - 心跳还新鲜 → 可能正在启动/正在忙，别急着动它
      // - 心跳陈旧 + 锁里的 pid 已死 → 进程真的没了，`restart` 一步恢复
      // - 心跳陈旧但 pid 还活着 → 进程卡住（事件循环堵死），restart 才对
      const fresh = isFresh(hbEarly, Date.now());
      const { holderAlive } = await import('../gate/singleton.ts');
      const lockNow = await peekLock(ps.lock);
      const holderLive = lockNow ? await holderAlive(lockNow) : false;

      let detail: string;
      if (fresh) {
        detail = `127.0.0.1:${ep.port} 暂未应答（心跳还新鲜，可能正在启动或正忙）—— 稍等再试`;
      } else if (!holderLive) {
        detail = `127.0.0.1:${ep.port} 无响应（Gate 进程已退出）—— 执行 wbm restart 拉起`;
      } else {
        detail = `127.0.0.1:${ep.port} 无响应（进程 pid=${lockNow?.pid} 还在但不应答，可能卡住）—— 执行 wbm restart`;
      }
      checks.push({ name: 'endpoint', ok: false, detail });
    }
  }

  // 3. 端口占用情况（可见地告诉用户「固定端口为什么可能失败」）
  const base = portBase();
  const occupied: number[] = [];
  for (let i = 0; i < 20; i++) {
    const port = base + i;
    if (ep && port === ep.port) continue;
    // 逐个探太慢，只探前几个 + 有 endpoint 的那个
    if (i > 3) break;
    const r = await portResponds(port, 200);
    if (r.responds) occupied.push(port);
  }
  checks.push({
    name: 'port-range',
    ok: true,
    detail:
      `扫描 ${base}..${base + 19}` + (occupied.length ? `；已被占 ${occupied.join(',')}` : '；起点附近空闲'),
  });

  // 3b. 心跳文件：旁证，不是判活依据
  //
  // 这条的价值在于区分「进程死了」与「进程活着但没 listen」——
  // 只看 ping 的话这两种是同一个结果，但处置完全不同。
  //
  // 只在**Gate 本应活着**时才把它当异常：endpoint 不存在（从未启动）时
  // 心跳陈旧是必然的，报成 ✗ 就是纯粹吓人。
  const hb = hbEarly;
  const hbExpected = ep !== null;
  checks.push({
    name: 'heartbeat',
    ok: hb === null ? !hbExpected : isFresh(hb, Date.now()) || !hbExpected,
    detail:
      hb === null
        ? hbExpected
          ? '无（endpoint 存在但心跳缺失，可疑）'
          : '无（Gate 还没启动过，正常）'
        : `${isFresh(hb, Date.now()) ? '新鲜' : '陈旧'} pid=${hb.pid} ${Math.round((Date.now() - hb.ts) / 1000)}s 前` +
          (hbExpected && !isFresh(hb, Date.now()) ? '（进程可能已退出）' : ''),
  });

  // 3c. 钩子：没装不是错误，但必须说清代价
  const { readHookStatus } = await import('../hook/inspect.ts');
  const hookSt = await readHookStatus(straw.home);
  checks.push({
    name: 'hook',
    ok: true,
    detail: hookSt
      ? `有记录：已续 ${hookSt.rounds}/${hookSt.maxRounds} 轮`
      : '无记录（钩子未安装或 Manager 未跑到过轮末）—— Manager 不会被主动唤醒，只能靠 deadline 兜底',
  });

  // 4. journal
  try {
    const { Journal } = await import('../store/journal.ts');
    const j = new Journal({ dir: ps.journal });
    await j.open();
    const all = await j.readAll();
    await j.close();
    checks.push({
      name: 'journal',
      ok: true,
      detail: `${all.length} 条事件，max seq ${all.length ? all[all.length - 1]!.seq : 0}`,
    });
  } catch (err) {
    checks.push({ name: 'journal', ok: false, detail: `读失败：${String(err)}` });
  }

  // 5. 锁文件
  //
  // 这里必须真的判死锁的持有者是否活着，不能用 `|| true` 糊过去。
  // 早先的写法 `ok: !lock || lock.pid === process.pid || true` 结尾那个
  // `|| true` 让这一项**永远为真** —— 锁里写着一个早已退出的 pid 时，
  // doctor 照样打 ✓。这是最坏的一种绿：它恰好在你最需要它的时候骗你。
  const lock = await peekLock(ps.lock);
  if (!lock) {
    checks.push({ name: 'lock', ok: true, detail: '无（未运行，正常）' });
  } else {
    const { holderAlive } = await import('../gate/singleton.ts');
    const live = await holderAlive(lock);
    checks.push({
      name: 'lock',
      ok: live,
      detail: live
        ? `pid=${lock.pid} nonce=${lock.nonce} port=${lock.port}`
        : `pid=${lock.pid} 已退出但锁还在（残留）—— wbm restart 会清掉`,
    });
  }

  // 6. 会话态
  const me = await readMe(ps.me);
  checks.push({
    name: 'session',
    ok: true,
    detail: me ? `${me.name}（${me.sessionId.slice(0, 8)}）token=${me.token ? '有' : '无'}` : '未 join',
  });

  // 7. Node 版本
  const major = Number(process.versions.node.split('.')[0]);
  checks.push({
    name: 'node',
    ok: major >= 20,
    detail: `${process.version}（需要 >= v20.11）`,
  });

  const bad = checks.filter((c) => !c.ok);
  const text = [
    `wbm doctor  v${VERSION}`,
    `home: ${straw.home}`,
    '',
    ...checks.map((c) => `  ${c.ok ? '✓' : '✗'} ${c.name.padEnd(12)} ${c.detail}`),
    '',
    bad.length === 0 ? '自检通过' : `发现 ${bad.length} 项异常`,
  ].join('\n');

  return {
    text,
    data: { ok: bad.length === 0, checks },
    exit: bad.length === 0 ? EXIT_OK : EXIT_ENV,
  };
}

export async function cmdLogs(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const { readFile } = await import('node:fs/promises');
  const file = paths(straw.home).log;
  const tailN = num(p, 'tail') ?? 50;
  try {
    const text = await readFile(file, 'utf8');
    const lines = text.split('\n').filter(Boolean);
    const want = bool(p, 'follow') ? lines : lines.slice(-tailN);
    return ok(want.join('\n') || '（日志为空）', { lines: want });
  } catch {
    return ok('（还没有日志：Gate 未启动过）', { lines: [] });
  }
}

// ---------------------------------------------------------------- 会话

export async function cmdJoin(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ctx = await prepare(straw, { needGate: true, allowEnsure: true });
  if (!ctx.client) return offline(straw);

  // 已有会话 → 复用 id，只更新信息（避免每次 join 都是新会话）
  const prev = ctx.me;
  const body: Record<string, unknown> = {
    name: str(p, 'name') ?? prev?.name ?? defaultName(p),
    kind: str(p, 'kind'),
    pid: process.pid,
    cwd: process.cwd(),
    policy: str(p, 'policy'),
  };
  if (prev?.sessionId) body.session = prev.sessionId;

  const r = await ctx.client.post<{ session: { id: string; name: string; kind: string } }>(
    '/join',
    body,
  );
  if (!r.ok) return fail(r.error, 'join-failed', undefined, EXIT_ENV);

  const s = r.data.session;
  const me: Me = {
    sessionId: s.id,
    name: s.name,
    ...(prev?.token ? { token: prev.token } : {}),
    ...(prev?.epoch !== undefined ? { epoch: prev.epoch } : {}),
    port: ctx.endpoint?.port,
  };
  await writeMe(paths(straw.home).me, me);

  return ok(`已接入：${s.name}（${s.id.slice(0, 8)}）`, {
    ok: true,
    session: s,
    port: ctx.endpoint?.port,
  });
}

export async function cmdLeave(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ctx = await prepare(straw, { needGate: false, allowEnsure: false });
  if (ctx.client && ctx.me) {
    await ctx.client.post('/leave', { session: ctx.me.sessionId });
  }
  await clearMe(paths(straw.home).me);
  return ok('已离开', { ok: true });
}

export async function cmdWhoami(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ctx = await prepare(straw, { needGate: false, allowEnsure: false });
  if (!ctx.me) {
    return fail('还没有接入任何会话', 'no-session', '执行 wbm join --name <名字>');
  }
  const isManager = !!ctx.me.token;
  return ok(
    `${ctx.me.name}（${ctx.me.sessionId.slice(0, 8)}）` +
      (isManager ? ` · Manager epoch ${ctx.me.epoch}` : ' · worker'),
    { ok: true, ...ctx.me, isManager },
  );
}

// ---------------------------------------------------------------- 管理者

export async function cmdClaim(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ctx = await prepare(straw, { needGate: true, allowEnsure: true });
  if (!ctx.client) return offline(straw);
  if (!ctx.me) {
    return fail('还没有接入会话', 'no-session', '先执行 wbm join --name <名字>');
  }

  const r = await ctx.client.post<{
    epoch: number;
    token: string;
    expiresAt: number;
    renewed: boolean;
  }>('/claim', { session: ctx.me.sessionId, name: str(p, 'name') ?? ctx.me.name });

  if (!r.ok) return fail(r.error, 'claim-failed');

  const now = Date.now();
  await writeMe(paths(straw.home).me, {
    ...ctx.me,
    token: r.data.token,
    epoch: r.data.epoch,
    claimedAt: now,
  });

  return ok(
    `${r.data.renewed ? '租约已续期' : '已成为 Manager'}：epoch ${r.data.epoch}` +
      `，有效期 ${fmtDur(r.data.expiresAt - now)}`,
    { ok: true, epoch: r.data.epoch, expiresAt: r.data.expiresAt, renewed: r.data.renewed },
  );
}

export async function cmdRelease(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ctx = await prepare(straw, { needGate: false, allowEnsure: false });
  if (!ctx.me?.token) return fail('当前不是 Manager', 'not-manager');
  if (!ctx.client) return offline(straw);

  const r = await ctx.client.post('/release', {
    session: ctx.me.sessionId,
    token: ctx.me.token,
  });
  await dropToken(paths(straw.home).me, ctx.me);
  if (!r.ok) return fail(r.error, 'release-failed');
  return ok('已交还 Manager 角色', { ok: true });
}

export async function cmdHandoff(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ctx = await prepare(straw, { needGate: true, allowEnsure: false });
  if (!ctx.me?.token) return fail('当前不是 Manager', 'not-manager');
  if (!ctx.client) return offline(straw);

  const to = str(p, 'to') ?? p.positional[0];
  if (!to) return fail('需要 --to <session>', 'bad-args', 'wbm handoff --to <session>');

  const r = await ctx.client.post<{ epoch: number; expiresAt: number }>('/handoff', {
    session: ctx.me.sessionId,
    token: ctx.me.token,
    to,
  });
  if (!r.ok) return fail(r.error, 'handoff-failed');

  // 交出去就丢 token：不该还能用旧凭证继续判
  await dropToken(paths(straw.home).me, ctx.me);
  return ok(`已交给 ${to}：epoch ${r.data.epoch}`, { ok: true, to, epoch: r.data.epoch });
}

// ---------------------------------------------------------------- 消息

export async function cmdSend(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ctx = await prepare(straw, { needGate: true, allowEnsure: true });
  if (!ctx.client) return offline(straw);
  if (!ctx.me) return fail('还没有接入会话', 'no-session', '先执行 wbm join');

  const body = p.positional.join(' ');
  if (!body) return fail('消息内容不能为空', 'bad-args');

  const to = str(p, 'to');
  const level = (str(p, 'level') ?? 'info') as Level;
  const type = str(p, 'type') === 'notify' ? 'notify' : 'ask';
  const subject = str(p, 'subject') ?? firstLine(body);

  const r = await ctx.client.post<SendBody>('/send', {
    from: ctx.me.sessionId,
    to,
    toManager: !to,
    subject,
    body,
    level,
    type,
    // 声明依赖：我这条要等那条先有结论
    correlId: str(p, 'correl') ?? str(p, 'correlId'),
  });
  if (!r.ok) return fail(r.error, 'send-failed');

  return renderSendResult(r.data);
}

/**
 * `ask` 的四种返回（设计文档 §8）。
 *
 * 这里刻意把四种都显式写出来，且**没有第五种**：
 *
 * | # | 条件 | 调用方该做什么 |
 * |---|------|----------------|
 * | ① | 有 resolution | 直接用 |
 * | ② | resolution.kind=fallback 且 reason 含 manager-offline | 自行裁决 |
 * | ③ | 仍 pending，没升级 | 继续干活，稍后用 watch 取 |
 * | ④ | status=escalated | 已转人工，别干等 |
 *
 * ④ 和 ③ 的区别不是「等得久不久」，而是**责任人换了**：
 * ③ 是「Manager 还没看」，④ 是「Manager 也答不了，已交给人类」。
 * 把 ④ 混进 ③ 会让 Agent 一直傻等一个不会来的答案。
 */
export async function cmdAsk(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ctx = await prepare(straw, { needGate: true, allowEnsure: true });
  if (!ctx.client) return offline(straw);
  if (!ctx.me) return fail('还没有接入会话', 'no-session', '先执行 wbm join');

  const question = p.positional.join(' ');
  if (!question) return fail('问题不能为空', 'bad-args');

  const level = (str(p, 'level') ?? 'high') as Level;
  const waitMs = parseDuration(str(p, 'wait')) ?? 0;

  const r = await ctx.client.post<SendBody>('/send', {
    from: ctx.me.sessionId,
    subject: str(p, 'subject') ?? firstLine(question),
    body: question,
    level,
    toManager: true,
    type: 'ask',
  });
  if (!r.ok) return fail(r.error, 'send-failed');

  // ①② 当场就有答案（含「无人可问」与规则直判）：不必等
  if (r.data.resolution || r.data.status !== 'pending') {
    return renderSendResult(r.data);
  }

  // ③④ 挂起中。可选短等
  if (waitMs > 0) {
    const w = await waitForReply(ctx.client, r.data.id, waitMs);
    if (w) {
      // 等待期间升级到人工：按 ④ 报，不要伪装成 ①
      if (!w.resolution) {
        return renderEscalated(r.data.id, r.data.deadline, level, {
          escalatedAt: w.escalatedAt,
          humanSlaRemainingMs: w.humanSlaRemainingMs,
          waitedMs: w.waitedMs,
        });
      }
      if (w.kind === 'manager-offline') {
        return renderSendResult({ ...r.data, status: w.status, resolution: w.resolution ?? undefined });
      }
      return ok(
        `已有结论：${w.value}`,
        {
          ok: true,
          id: r.data.id,
          status: w.status,
          resolution: w.resolution,
          waitedMs: w.waitedMs,
          escalated: w.escalated,
        },
        `结论来源：${w.resolution?.kind ?? 'reply'}`,
      );
    }
  }

  // 超时且未升级 —— ③。再问一次当前状态，避免「刚在这瞬间升级了」被漏报
  const q = await ctx.client.post<QueryBody>('/query', { id: r.data.id });
  if (q.ok && q.data.message?.escalated) {
    return renderEscalated(r.data.id, q.data.message.deadline, level, {
      escalatedAt: q.data.message.escalatedAt,
      humanSlaRemainingMs: q.data.message.humanSlaRemainingMs,
      waitedMs: waitMs,
    });
  }

  const timing = timingFor(level);
  const deadline = q.ok && q.data.message ? q.data.message.deadline : r.data.deadline;
  const remaining = deadline !== null ? Math.max(0, deadline - Date.now()) : null;
  return {
    text:
      `已发出，等待裁决（${r.data.id}）\n` +
      `  最迟 ${remaining !== null ? formatRemaining(remaining) : '未知'} 会有结论\n` +
      `  继续等：wbm watch --id ${r.data.id}`,
    data: {
      ok: true,
      id: r.data.id,
      status: 'pending',
      escalated: false,
      deadline,
      remainingMs: remaining,
      worstCaseMs: worstCaseMs(timing),
      advice: r.data.advice ? r.data.advice.text : null,
    },
    exit: EXIT_OK,
  };
}

/**
 * ④ 已转人工。
 *
 * 关键：**不报错、退出码 0**。转人工是正常路径（Manager 明确表示答不了），
 * 不是失败。用非 0 退出码会让 Agent 以为是通道坏了，去重试。
 */
function renderEscalated(
  id: string,
  deadline: number | null,
  level: Level,
  o: { escalatedAt: number | null; humanSlaRemainingMs: number | null; waitedMs: number },
): CmdResult {
  const sla = o.humanSlaRemainingMs;
  return {
    text:
      `已转人工（${id}）\n` +
      `  Manager 无法裁决，已交给人类处理\n` +
      (sla !== null ? `  人类响应期限还剩 ${formatRemaining(Math.max(0, sla))}\n` : '') +
      `  别干等：先按你的判断继续，之后用 wbm query ${id} 取结论`,
    data: {
      ok: true,
      id,
      status: 'escalated',
      escalated: true,
      escalatedAt: o.escalatedAt,
      humanSlaRemainingMs: sla,
      deadline,
      waitedMs: o.waitedMs,
      level,
    },
    exit: EXIT_OK,
    hint: '这不是失败：挑一个可回退的方案先推进，结论到了再校正',
  };
}

export async function cmdReply(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);

  // 批量模式
  const batch = str(p, 'batch');
  if (batch !== undefined) return cmdReplyBatch(straw, batch);

  const ctx = await prepare(straw, { needGate: true, allowEnsure: false });
  if (!ctx.client) return offline(straw);

  const id = p.positional[0];
  const value = p.positional.slice(1).join(' ');
  if (!id) return fail('需要消息 id', 'bad-args', 'wbm reply <id> <结论>');
  if (!value) return fail('需要结论内容', 'bad-args');

  const kind = str(p, 'kind') === 'self' ? 'self' : 'reply';
  const body: Record<string, unknown> = {
    id,
    value,
    kind,
    by: str(p, 'by') ?? ctx.me?.name ?? 'human',
    reason: str(p, 'reason'),
  };
  if (ctx.me?.token) {
    body.session = ctx.me.sessionId;
    body.token = ctx.me.token;
  }

  const r = await ctx.client.post<{ status: string; overridden: boolean }>('/reply', body);
  if (!r.ok) {
    const code = errorCodeOf(r) ?? 'reply-failed';
    return fail(r.error, code, code === 'already-resolved' ? '用 wbm inbox 看当前结论' : undefined);
  }

  return ok(
    r.data.overridden ? `已覆盖兜底结论：${value}` : `已裁决：${value}`,
    { ok: true, id, status: r.data.status, overridden: r.data.overridden },
  );
}

async function cmdReplyBatch(straw: Straw, file: string): Promise<CmdResult> {
  const ctx = await prepare(straw, { needGate: true, allowEnsure: false });
  if (!ctx.client) return offline(straw);

  const { readFile } = await import('node:fs/promises');
  let text: string;
  if (file === '-') {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    text = Buffer.concat(chunks).toString('utf8');
  } else {
    try {
      text = await readFile(file, 'utf8');
    } catch {
      return fail(`读不到文件 ${file}`, 'bad-file');
    }
  }

  const lines: Array<Record<string, unknown>> = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    try {
      lines.push(JSON.parse(t) as Record<string, unknown>);
    } catch {
      return fail(`不是合法 JSON 行：${t.slice(0, 60)}`, 'bad-json');
    }
  }
  if (lines.length === 0) return fail('没有可提交的条目', 'empty');
  if (lines.length > 50) {
    return fail(`单次上限 50 条，实际 ${lines.length}`, 'too-many', '分多次提交');
  }

  const r = await ctx.client.post<{ applied: number; failed: number; results: Array<{ id: string; ok: boolean; error?: string }> }>(
    '/batch-reply',
    {
      lines,
      ...(ctx.me?.token ? { session: ctx.me.sessionId, token: ctx.me.token } : {}),
    },
  );
  if (!r.ok) return fail(r.error, 'batch-failed');

  const bad = r.data.results.filter((x) => !x.ok);
  return {
    text: [
      `批量裁决：成功 ${r.data.applied}，失败 ${r.data.failed}`,
      ...bad.map((x) => `  ✗ ${x.id}：${x.error}`),
    ].join('\n'),
    data: { ok: r.data.failed === 0, ...r.data },
    // 部分失败不算整体失败——逐条报告即可（§13.2 测试 29）
    exit: r.data.failed === 0 ? EXIT_OK : EXIT_USER,
  };
}

// ---------------------------------------------------------------- 取件

export async function cmdInbox(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ctx = await prepare(straw, { needGate: true, allowEnsure: true });
  if (!ctx.client) return offline(straw);
  if (!ctx.me) return fail('还没有接入会话', 'no-session', '先执行 wbm join');

  const state = (str(p, 'state') ?? 'pending') as 'pending' | 'working' | 'escalated' | 'all';
  const r = await ctx.client.post<InboxBody>('/inbox', {
    session: ctx.me.sessionId,
    state,
    limit: num(p, 'limit') ?? 50,
  });
  if (!r.ok) return fail(r.error, 'inbox-failed');

  const d = r.data;
  if (!d.items.length && !d.escalated.length) {
    return ok('没有待处理的请示', { ok: true, items: [], escalated: [] });
  }

  const lines: string[] = [];
  if (d.items.length) {
    lines.push(`待处理 ${d.items.length} 条（建议并发 ${d.suggestedConcurrency}）：`);
    for (const m of d.items) {
      lines.push(
        `  [${m.level}] ${m.id}  ${m.subject}`,
        `      ${m.remainingMs !== null ? `剩 ${formatRemaining(m.remainingMs)}` : '无时限'}` +
          (m.beatRounds ? ` · 心跳 ${m.beatRounds} 次` : '') +
          ` · 来自 ${m.from}`,
        `      ${m.body.length > 120 ? `${m.body.slice(0, 120)}…` : m.body}`,
        m.advice ? `      建议：${m.advice}` : '',
      );
    }
  }
  if (d.escalated.length) {
    lines.push('', `已转人工 ${d.escalated.length} 条（知情，不必你判）：`);
    for (const e of d.escalated) {
      lines.push(
        `  [${e.level}] ${e.id}  ${e.subject}`,
        `      已转 ${fmtDur(Date.now() - e.escalatedAt)}` +
          (e.remainingMs !== null ? ` · 人工 SLA 剩 ${formatRemaining(e.remainingMs)}` : ''),
        e.reason ? `      原因：${e.reason}` : '',
      );
    }
  }
  if (d.earliestRemainingMs !== null && d.earliestRemainingMs < 60_000) {
    lines.push('', `⚠ 最早一条只剩 ${formatRemaining(d.earliestRemainingMs)}`);
  }

  return ok(lines.filter(Boolean).join('\n'), { ok: true, ...d });
}

export async function cmdAdjudicate(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ctx = await prepare(straw, { needGate: true, allowEnsure: false });
  if (!ctx.client) return offline(straw);
  if (!ctx.me) return fail('还没有接入会话', 'no-session', '先执行 wbm join');
  if (!ctx.me.token) {
    return fail('需要先成为 Manager', 'not-manager', '执行 wbm claim');
  }

  const r = await ctx.client.post<AdjudicateBody>('/adjudicate', {
    session: ctx.me.sessionId,
    token: ctx.me.token,
    batch: bool(p, 'batch'),
    concurrency: num(p, 'concurrency'),
  });
  if (!r.ok) return fail(r.error, 'adjudicate-failed');

  const d = r.data;
  if (!d.claimed.length) {
    return ok('没有待认领的条目', { ok: true, claimed: [], plan: d.plan });
  }

  const lines = [
    `已认领 ${d.claimed.length} 条（并发 ${d.concurrency}，估计 ${formatRemaining(d.estimatedMs)}）`,
    d.plan,
    '',
    '逐条分派给子代理，各自判断后用 wbm reply --batch 汇总：',
    '',
    ...d.claimed.flatMap((m) => [
      `### ${m.id}  [${m.level}]  by=${m.subTag}`,
      `主题：${m.subject}`,
      `剩余：${m.remainingMs !== null ? formatRemaining(m.remainingMs) : '无时限'}`,
      m.advice ? `参考：${m.advice}` : '',
      '内容：',
      m.body,
      '',
    ]),
    '回写格式（每行一条）：',
    ...d.claimed.map(
      (m) => `{"ask_id":"${m.id}","decision":"...","kind":"reply","by":"${m.subTag}"}`,
    ),
    '',
    '然后：wbm reply --batch -',
  ].filter((x) => x !== '');

  return ok(lines.join('\n'), { ok: true, ...d });
}

// ---------------------------------------------------------------- 状态推进

export async function cmdStart(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ctx = await prepare(straw, { needGate: true, allowEnsure: false });
  if (!ctx.client) return offline(straw);
  if (!ctx.me) return fail('还没有接入会话', 'no-session', '先执行 wbm join');

  const ids = p.positional;
  if (!ids.length) return fail('需要消息 id', 'bad-args', 'wbm start <id>...');

  const r = await ctx.client.post<{ results: StartBody[] }>('/start', {
    ids,
    by: ctx.me.name,
    session: ctx.me.sessionId,
    ...(ctx.me.token ? { token: ctx.me.token } : {}),
  });
  if (!r.ok) return fail(r.error, 'start-failed');

  const done = r.data.results.filter((x) => x.ok);
  const bad = r.data.results.filter((x) => !x.ok);
  return {
    text: [
      done.length
        ? `已认领 ${done.length} 条，开始计时：\n` +
          done
            .map(
              (x) =>
                // 用 `!= null` 一并挡掉 null 与 undefined。
                // 只判 `!== null` 会漏掉「字段缺失」这一种：`formatRemaining(undefined)`
                // 算出来是 NaN，界面上就变成一个看不懂的倒计时，而且不报错。
                `  ${x.id}  剩 ${x.remainingMs != null ? formatRemaining(x.remainingMs) : '?'}` +
                `（wbm beat ${x.id} 可顺延）`,
            )
            .join('\n')
        : '',
      bad.length ? `失败 ${bad.length} 条：${bad.map((x) => `${x.id}(${x.error})`).join(', ')}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
    data: { ok: bad.length === 0, results: r.data.results },
    exit: bad.length === 0 ? EXIT_OK : EXIT_USER,
  };
}

export async function cmdBeat(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ctx = await prepare(straw, { needGate: true, allowEnsure: false });
  if (!ctx.client) return offline(straw);
  if (!ctx.me) return fail('还没有接入会话', 'no-session', '先执行 wbm join');

  const id = p.positional[0];
  if (!id) return fail('需要消息 id', 'bad-args', 'wbm beat <id> [--progress ...]');

  const r = await ctx.client.post<{
    status: string;
    deadline: number | null;
    remainingMs: number | null;
  }>('/beat', {
    id,
    by: ctx.me.name,
    session: ctx.me.sessionId,
    progress: str(p, 'progress'),
    asHuman: bool(p, 'as', 'human') || str(p, 'as') === 'human',
    ...(ctx.me.token ? { token: ctx.me.token } : {}),
  });

  if (!r.ok) {
    const body = httpErrorBody(r);
    const code = body?.code ?? 'beat-failed';
    // 优先用服务端的 hint：它知道当前状态（pending / escalated / 别人的），
    // CLI 只能靠 code 猜，猜出来就是「已转人工了还让你去 start」这种误导。
    const hint =
      body?.hint ??
      (code === 'heartbeat-exhausted'
        ? '顺延次数已用尽——这是异常信号，考虑 wbm escalate'
        : code === 'beat-too-soon'
          ? '心跳太频繁，等过了最小间隔再发；这不算出错'
          : code === 'not-owner'
            ? `这条不是你认领的；要接手请先 wbm start ${id}`
            : code === 'beat-rejected'
              ? `先 wbm start ${id} 认领`
              : undefined);
    return fail(r.error, code, hint);
  }

  return ok(
    `已顺延，剩 ${r.data.remainingMs !== null ? formatRemaining(r.data.remainingMs) : '?'}`,
    { ok: true, id, ...r.data },
  );
}

export async function cmdEscalate(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ctx = await prepare(straw, { needGate: true, allowEnsure: false });
  if (!ctx.client) return offline(straw);
  if (!ctx.me) return fail('还没有接入会话', 'no-session', '先执行 wbm join');

  const id = p.positional[0];
  if (!id) return fail('需要消息 id', 'bad-args', 'wbm escalate <id> --reason "..."');

  const r = await ctx.client.post<{ status: string; remainingMs: number | null }>('/escalate', {
    id,
    reason: str(p, 'reason') ?? '未说明原因',
    by: ctx.me.name,
    session: ctx.me.sessionId,
    // 人工干预可以不持 token（人不在 Agent 体系里），但必须显式声明，
    // 否则一个「忘了带 token」的调用会静默变成越权操作
    asHuman: bool(p, 'as', 'human') || str(p, 'as') === 'human',
    ...(ctx.me.token ? { token: ctx.me.token } : {}),
  });

  if (!r.ok) {
    const body = httpErrorBody(r);
    return fail(r.error, body?.code ?? 'escalate-failed', body?.hint);
  }

  return ok(
    `已转人工（不终止）：人工 SLA 剩 ${r.data.remainingMs !== null ? formatRemaining(r.data.remainingMs) : '?'}\n` +
      '  你可以继续处理别的事；发送方已被告知在等人',
    { ok: true, id, ...r.data, escalated: true },
  );
}

export async function cmdProgress(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ctx = await prepare(straw, { needGate: true, allowEnsure: false });
  if (!ctx.client) return offline(straw);
  if (!ctx.me) return fail('还没有接入会话', 'no-session', '先执行 wbm join');

  const id = p.positional[0];
  const note = p.positional.slice(1).join(' ');
  if (!id || !note) return fail('需要 id 与进展描述', 'bad-args');

  // progress 只更新可读进展，不参与计时——所以复用 beat 的 progress 通道，
  // 但**不推进 deadline**：这是有意的，否则就成了「说话就能续命」。
  const r = await ctx.client.post<{ status: string }>('/beat', {
    id,
    by: ctx.me.name,
    session: ctx.me.sessionId,
    progress: note,
    asHuman: true,
    ...(ctx.me.token ? { token: ctx.me.token } : {}),
  });
  if (!r.ok) {
    // 不在 escalated 时退化为纯记录
    return ok(`已记录进展（不参与计时）：${note}`, { ok: true, id, note });
  }
  return ok(`已记录进展：${note}`, { ok: true, id, note, status: r.data.status });
}

// ---------------------------------------------------------------- 钩子

/** 生成把 wbm 接进宿主钩子的配置片段，直接可粘。 */
function hookConfigSnippet(hookScript: string): string {
  const cmd = `node --experimental-strip-types "${hookScript}"`;
  return JSON.stringify(
    {
      hooks: {
        Stop: [
          {
            hooks: [
              {
                type: 'command',
                // 事件从 stdin 的 hook_event_name 读，这里不必再传参 ——
                // 传了反而会在宿主换了事件名时对不上。
                command: cmd,
                timeout: 5,
              },
            ],
          },
        ],
        UserPromptSubmit: [
          {
            hooks: [{ type: 'command', command: cmd, timeout: 5 }],
          },
        ],
      },
    },
    null,
    2,
  );
}

/**
 * `wbm hook` — 装钩子 / 手工跑一次 / 看当前预算。
 *
 * 三个子动作共用一个命令，因为它们操作的是同一个东西：
 * `install` 打印配置片段（**不自动改 settings.json**），
 * `run` 手工执行一次（排障用），`status` 看预算状态。
 */
export async function cmdHook(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const action = p.positional[0] ?? 'status';

  const { readHookStatus } = await import('../hook/inspect.ts');

  if (action === 'run') {
    // 手工跑一次：走和真钩子完全相同的代码路径，只是把结果打印出来。
    const { runHook } = await import('../hook/main.ts');
    const { readFile } = await import('node:fs/promises');
    const stdin = str(p, 'stdin');
    const raw = stdin ? await readFile(stdin, 'utf8').catch(() => '') : '{}';
    const event = str(p, 'event') ?? p.positional[1] ?? 'stop';
    const out = await runHook(raw, { home: straw.home, event });
    const body = [
      `exit ${out.exit}`,
      out.stdout ? `stdout:\n${prettyJson(out.stdout)}` : '',
      out.stderr ? `stderr:\n${out.stderr}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    return ok(body || '（无输出，exit 0）', { ok: out.exit === 0, ...out });
  }

  if (action === 'install' || action === 'config') {
    const entry = defaultGateEntry();
    const hookScript = entry
      ? entry.replace(/wbm-gate\.ts$/, 'wbm-hook.ts')
      : '<技能目录>/bin/wbm-hook.ts';
    const snippet = hookConfigSnippet(hookScript);
    return ok(
      [
        '把下面这段合并进宿主配置的 `hooks` 字段（通常是设置 → Hooks，或 settings.json）：',
        '',
        snippet,
        '',
        '注意：',
        '  · 这里**不会**替你改配置文件 —— 那是宿主的配置，不是插件的数据。',
        '  · 钩子不是必需的。没装它，所有 ask 仍会在 deadline 到点后兜底，',
        '    只是 Manager 不会被主动唤醒。',
        '  · 装完可以用 `wbm hook run stop` 手工验一次。',
      ].join('\n'),
      { ok: true, snippet, hookScript },
      'wbm hook status 查看续轮预算',
    );
  }

  // status：为什么在这里看，而不在 status 命令里？
  // 因为钩子预算只在「Manager 会话」这个上下文里有意义，
  // 而 `wbm status` 是给所有人看的。
  const st = await readHookStatus(straw.home);
  if (!st) {
    return ok(
      '还没有钩子记录：Manager 会话没跑到过 Stop 钩子',
      { ok: true, installed: false },
      'wbm hook install 看怎么装',
    );
  }

  const lines = [
    `会话   ${st.sessionId.slice(0, 12)}`,
    `已续轮 ${st.rounds} 轮（上限 ${st.maxRounds}）`,
    `空闲   ${st.idleRounds} 轮（超过 ${st.maxIdleRounds} 判定卡住）`,
    `待办   ${st.seenIds.length ? st.seenIds.join(' ') : '无'}`,
    st.lastAt ? `最近   ${formatTs(st.lastAt)}` : '',
  ].filter(Boolean);

  return ok(lines.join('\n'), { ok: true, installed: true, ...st });
}

function prettyJson(s: string): string {
  try {
    return JSON.stringify(JSON.parse(s), null, 2);
  } catch {
    return s;
  }
}

// ---------------------------------------------------------------- 运维

/**
 * `wbm gc` — 清理旧 journal。
 *
 * **默认只统计不删。** 这不是保守过头：journal 是唯一的审计真相，
 * 而「删掉之后才发现需要它」是不可逆的。真要删必须显式 `--apply`。
 */
export async function cmdGc(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ps = paths(straw.home);

  const { gc, applyGc, computeProtectFromSeq } = await import('../store/gc.ts');
  const { SnapshotStore } = await import('../store/snapshot.ts');

  // 快照覆盖到哪，决定了哪些段可以删
  const snap = await SnapshotStore.in(straw.home).load();
  const snapshotSeq = snap?.seq ?? 0;

  // 保护下界：还在等待的消息，其 msg.created 可能落在很早的段里。
  // 删掉那些段，恢复时就找不到这些消息了 —— 表现为「消息凭空消失」。
  //
  // 这里用与 recover() 同一套「快照 + 重放」拿真实投影状态，
  // 不另写一套判断。两处判断一旦分歧，代价是删掉活数据。
  const protectFromSeq = await computeProtectFromSeq(ps.journal, snap);

  const report = await gc({
    journalDir: ps.journal,
    snapshotSeq,
    protectFromSeq,
    keepDays: num(p, 'keep-days') ?? 7,
  });

  const apply = bool(p, 'apply');
  let deleted = 0;
  if (apply) deleted = await applyGc(ps.journal, report);

  const mb = (n: number): string => `${(n / 1024 / 1024).toFixed(2)} MB`;
  const lines = [
    `journal  ${report.segments.length} 段，共 ${mb(report.totalBytes)}`,
    `快照覆盖到 seq=${snapshotSeq || '（无快照）'}`,
    `保护下界 seq=${protectFromSeq}`,
  ];

  // 没有快照时，说明白「为什么一条都不删」。
  // 否则用户只看到一堆「保留」，会以为 gc 坏了。
  if (report.blockedBy === 'no-snapshot') {
    lines.push(
      '',
      '一条都不会删：还没有快照。',
      'journal 是唯一的真相来源，没有快照就无法安全地丢弃历史。',
      '先让 Gate 跑一段时间（它会自动打快照），再来清理。',
    );
    // report 里已经带了 blockedBy='no-snapshot'，不要在这里再写一遍 ——
    // 写在 `...report` 前面会被覆盖（TS2783 正是在提示这件事）。
    return ok(lines.join('\n'), { ok: true, deleted: 0, ...report });
  }

  lines.push(
    '',
    report.droppable.length
      ? `${apply ? '已删除' : '可删除'} ${report.droppable.length} 段（${mb(report.droppableBytes)}）：`
      : '没有可删除的段',
    ...report.droppable.map((d) => `  ${d.file}  ${mb(d.bytes)}  ${d.why}`),
    '',
    `保留 ${report.kept.length} 段：`,
    ...report.kept.map((k) => `  ${k.file}  ${k.why}`),
  );

  if (!apply && report.droppable.length) {
    lines.push('', '确认无误后执行：wbm gc --apply');
  }

  return ok(lines.join('\n'), { ok: true, deleted, ...report });
}


/**
 * `wbm panel` — 起 Web 面板。
 *
 * 面板是**只读为主的便利**，不是依赖：它挂了不影响 CLI 的任何行为。
 * 所以这里刻意不做「面板保活」「面板崩溃重启」之类的机制。
 */
export async function cmdPanel(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ctx = await prepare(straw, { needGate: true, allowEnsure: true });
  if (!ctx.client) return offline(straw);

  const port = num(p, 'port') ?? 48732;
  const { startPanel } = await import('../panel/serve.ts');

  const r = await startPanel({
    port,
    gatePort: ctx.endpoint!.port,
    gateNonce: ctx.endpoint!.nonce,
    home: straw.home,
  });

  if (!r.ok) {
    return fail(r.error, 'panel-failed', '换个端口：wbm panel --port 48733', EXIT_ENV);
  }

  // Ctrl-C 时先收掉 server 再退。不这么做的话，SSE 连接会吊着，
  // 浏览器那边的 EventSource 要等它自己超时才会显示"断开"。
  const close = (): void => {
    r.server.close();
    r.server.closeAllConnections?.();
  };
  process.once('SIGINT', () => {
    close();
    process.exit(0);
  });
  process.once('SIGTERM', () => {
    close();
    process.exit(0);
  });

  // keepAlive：面板靠监听端口活着，入口层不能在这里 exit
  return {
    ...ok(
      `面板已启动：http://127.0.0.1:${r.port}`,
      { ok: true, url: `http://127.0.0.1:${r.port}`, port: r.port },
      'Ctrl-C 停止；它只读，不会改变任何状态',
    ),
    keepAlive: true,
  };
}

/** 等一条回复的结果。四种返回里 ①②④ 都能靠它判定，③ 由超时体现。 */
interface WaitOutcome {
  /** 已出结论（含兜底/规则/自裁/人工） */
  kind: 'resolved' | 'manager-offline';
  value: string;
  status: MessageStatus;
  /**
   * `by` 必填，与 `core/types.ts` 的 `Resolution` 保持一致。
   *
   * 早先这里写成 `by?: string`，比权威定义宽松 —— 于是把 WaitOutcome
   * 的结果摊进 SendBody 时就撞类型（TS2322）。收紧到权威定义是对的：
   * 任何结论都有作出者，兜底时它是 'gate'，不是"没有"。
   */
  resolution: { value: string; kind: string; by: string; reason?: string } | null;
  waitedMs: number;
  escalated: boolean;
  escalatedAt: number | null;
  humanSlaRemainingMs: number | null;
}

/**
 * 轮询等一条消息落到终态。有硬超时——绝不无限等。
 *
 * 用 `/query` 单条精确查询，不用 `/inbox` 猜：
 * `inbox` 只列还在等的，一旦出结论条目就消失，
 * 客户端于是无法区分「刚出结论」与「从来没见过这条」。
 *
 * escalated 是**中间态不是终态**：转人工后仍可能被人工答复，
 * 所以不能一见 escalated 就返回，必须继续等 `resolution` 或超时。
 */
async function waitForReply(
  client: GateClient,
  id: string,
  timeoutMs: number,
): Promise<WaitOutcome | null> {
  const t0 = Date.now();
  const deadline = t0 + Math.min(timeoutMs, MAX_WAIT_MS);
  let delay = 120;
  let last: QueryBody['message'] = null;

  while (Date.now() < deadline) {
    const r = await client.post<QueryBody>('/query', { id });
    if (r.ok) {
      const m = r.data.message;
      if (m) {
        last = m;
        // ① 终态：有结论就是有了，不管来源是 reply / fallback / policy / self
        if (m.resolution) {
          const offline = m.resolution.kind === 'fallback' && /manager-offline/.test(m.resolution.reason ?? '');
          return {
            kind: offline ? 'manager-offline' : 'resolved',
            value: m.resolution.value,
            status: m.status,
            resolution: m.resolution,
            waitedMs: Date.now() - t0,
            escalated: m.escalated,
            escalatedAt: m.escalatedAt,
            humanSlaRemainingMs: m.humanSlaRemainingMs,
          };
        }
        // escalated 但没有结论：可能人工正在答，也可能已经过了 humanSla 等兜底。
        // 两种情况都不该提前返回 —— 继续等，让超时或兜底给答案。
      }
    }
    await sleep(delay);
    delay = Math.min(Math.round(delay * 1.5), 1000);
  }

  // 超时。若此时已 escalated，把这点带出去，让调用方知道该转人工了
  if (last && last.escalated) {
    return {
      kind: 'resolved',
      value: '(仍未答复)',
      status: last.status,
      resolution: null,
      waitedMs: Date.now() - t0,
      escalated: true,
      escalatedAt: last.escalatedAt,
      humanSlaRemainingMs: last.humanSlaRemainingMs,
    };
  }
  return null;
}

/**
 * 单条消息的当前状态。**不阻塞**，也不推进任何状态。
 *
 * 存在的理由：Agent 需要在一个工具调用里拿到「这条到底怎么样了」的确定答案，
 * 而不是靠 inbox 里有没有这条去反推。反推会在两种情况下出错：
 * 一是刚出结论（条目已从 inbox 消失），二是 id 根本不存在。
 */
export async function cmdQuery(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ctx = await prepare(straw, { needGate: true, allowEnsure: false });
  if (!ctx.client) return offline(straw);

  const id = p.positional[0] ?? str(p, 'id');
  if (!id) return fail('需要消息 id', 'bad-args', 'wbm query <id>');

  const r = await ctx.client.post<QueryBody>('/query', { id });
  if (!r.ok) return fail(r.error, 'query-failed');

  const m = r.data.message;
  if (!m) {
    return {
      text: `没有这条消息：${id}`,
      data: { ok: false, code: 'not-found', id },
      exit: EXIT_USER,
      hint: 'id 可能写错了，或者这条已经被 gc 清掉',
    };
  }

  const lines = [`${m.status}  ${m.id}  [${m.level}]  ${m.subject}`];
  if (m.resolution) {
    lines.push(`  结论：${m.resolution.value}（${m.resolution.kind}${m.resolution.by ? ` / ${m.resolution.by}` : ''}）`);
  } else if (m.escalated) {
    lines.push(
      `  已转人工${m.humanSlaRemainingMs !== null ? `，响应期限还剩 ${formatRemaining(Math.max(0, m.humanSlaRemainingMs))}` : ''}`,
    );
  } else if (m.remainingMs !== null) {
    lines.push(`  剩余 ${formatRemaining(Math.max(0, m.remainingMs))}`);
  }
  if (m.beatRounds > 0) lines.push(`  已心跳 ${m.beatRounds} 次`);

  return {
    text: lines.join('\n'),
    data: { ok: true, ...m },
    exit: EXIT_OK,
  };
}

export async function cmdWatch(p: Parsed): Promise<CmdResult> {
  const straw = new Straw(p);
  const ctx = await prepare(straw, { needGate: true, allowEnsure: false });
  if (!ctx.client) return offline(straw);

  const id = str(p, 'id');
  const timeoutMs = parseDuration(str(p, 'timeout')) ?? 120_000;

  if (id) {
    const r = await waitForReply(ctx.client, id, timeoutMs);
    if (!r) {
      // 超时且未升级：如实报「还在等」，不要伪造结论
      return {
        text: `等了 ${fmtDur(timeoutMs)} 仍无结论（${id}）\n  继续等：wbm watch --id ${id}`,
        data: { ok: true, id, status: 'pending', timedOut: true, escalated: false },
        exit: EXIT_OK,
      };
    }
    // 超时但已转人工：这是有效信息，必须带出来
    if (!r.resolution) {
      return {
        text:
          `等了 ${fmtDur(r.waitedMs)} 仍无结论，但已转人工（${id}）\n` +
          (r.humanSlaRemainingMs !== null
            ? `  人类响应期限还剩 ${formatRemaining(Math.max(0, r.humanSlaRemainingMs))}`
            : '  等人类答复'),
        data: {
          ok: true,
          id,
          status: r.status,
          timedOut: true,
          escalated: true,
          escalatedAt: r.escalatedAt,
          humanSlaRemainingMs: r.humanSlaRemainingMs,
          waitedMs: r.waitedMs,
        },
        exit: EXIT_OK,
      };
    }
    return ok(
      `结论：${r.value}`,
      {
        ok: true,
        id,
        status: r.status,
        resolution: r.resolution,
        waitedMs: r.waitedMs,
        escalated: r.escalated,
      },
    );
  }

  // 无 id：等任意新事件
  const since = num(p, 'since') ?? 0;
  const events = await tailEvents(ctx.endpoint!, since, timeoutMs);
  if (!events.length) {
    return ok(`等了 ${fmtDur(timeoutMs)} 没有新事件`, { ok: true, events: [] });
  }
  return ok(
    events.map((e) => `${e.seq}  ${e.type}`).join('\n'),
    { ok: true, events },
  );
}

async function tailEvents(
  ep: Endpoint,
  since: number,
  timeoutMs: number,
): Promise<Array<{ seq: number; type: string; ts: number }>> {
  // 用 SSE 而不是轮询：一条连接就够，且不会因为轮询间隔丢掉瞬时事件
  const { request } = await import('node:http');
  return new Promise((resolve) => {
    const out: Array<{ seq: number; type: string; ts: number }> = [];
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.destroy();
      resolve(out);
    };

    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();

    const req = request(
      {
        host: '127.0.0.1',
        port: ep.port,
        path: `/events?since=${since}`,
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
        timeout: timeoutMs,
      },
      (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          for (const block of chunk.split('\n\n')) {
            const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
            if (!dataLine) continue;
            try {
              const ev = JSON.parse(dataLine.slice(6)) as { seq: number; type: string; ts: number };
              out.push({ seq: ev.seq, type: ev.type, ts: ev.ts });
            } catch {
              /* 忽略坏帧 */
            }
          }
          // 收到第一批就返回，不占住连接
          if (out.length >= 20) finish();
        });
        res.on('end', finish);
      },
    );
    req.on('error', finish);
    req.on('timeout', finish);
    req.end();
  });
}

// ---------------------------------------------------------------- 渲染

function renderSendResult(d: SendBody): CmdResult {
  const res = d.resolution;

  // ② 无人可问
  if (res && res.kind === 'fallback' && /manager-offline/.test(res.reason ?? '')) {
    return {
      text: `没有 Manager 在线，请自行裁决（${d.id}）`,
      data: {
        ok: false,
        code: 'manager-offline',
        id: d.id,
        resolution: res,
        hint: `可自行决定后继续；或用 wbm reply ${d.id} <结论> --kind self 落档`,
      },
      exit: EXIT_OK,
      hint: '这不是错误：没人可问时 Gate 会当场回信，不会让你干等',
    };
  }

  // ① 有结论
  if (res) {
    const src =
      res.kind === 'reply'
        ? `由 ${res.by} 裁决`
        : res.kind === 'self'
          ? '你自裁'
          : res.kind === 'policy'
            ? '规则裁决'
            : 'Gate 兜底';
    return ok(
      `结论：${res.value}（${src}）`,
      { ok: true, id: d.id, status: d.status, resolution: res },
      res.reason ? `因为：${res.reason}` : undefined,
    );
  }

  // notify 之类
  return ok(
    `已送出（${d.id}）`,
    { ok: true, id: d.id, status: d.status, advice: d.advice?.text ?? null },
  );
}

function firstLine(s: string): string {
  const line = s.split('\n')[0] ?? s;
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
}

export function fmtDur(ms: number): string {
  if (ms < 0) return '已超期';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}h${m % 60}m`;
  return `${m}m${s % 60 ? `${s % 60}s` : ''}`;
}

function defaultName(p: Parsed): string {
  // 用目录名 + 时间后缀，便于人辨认；不追求唯一（id 才是唯一）
  const base = process.cwd().split(/[\\/]/).filter(Boolean).pop() ?? 'session';
  return `${base}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => {
    // 不 unref：CLI 在主动等待时必须活着。
    // unref 会让事件循环提前退出，表现为退出码 13 + unsettled top-level await。
    setTimeout(r, ms);
  });
}

async function waitGone(ep: Endpoint, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const p = await pingGate(ep, 300);
    if (!p.alive) return true;
    await sleep(200);
  }
  return false;
}

// ---------------------------------------------------------------- 响应体类型

interface SendBody {
  id: string;
  status: MessageStatus;
  seq: number;
  deadline: number | null;
  resolution?: { by: string; value: string; kind: string; reason?: string };
  advice?: { text: string; confidence: string };
  escalated?: boolean;
}

/** `/query` 的返回。message 为 null 表示这条 id 在 Gate 里根本不存在。 */
interface QueryBody {
  ok: true;
  found: boolean;
  message: {
    id: string;
    status: MessageStatus;
    level: string;
    subject: string;
    createdAt: number;
    deadline: number | null;
    remainingMs: number | null;
    resolution: { by: string; value: string; kind: string; reason?: string } | null;
    escalated: boolean;
    escalatedAt: number | null;
    humanSlaRemainingMs: number | null;
    startedAt: number | null;
    beatRounds: number;
  } | null;
}

interface StatusBody {
  version: string;
  gate: { state: string; port: number | null; level: string; levelNote: string; uptimeMs: number };
  manager: {
    online: boolean;
    sessionId: string;
    name: string | null;
    epoch: number;
    expiresInMs: number | null;
  } | null;
  sessions: Array<{
    id: string;
    name: string;
    kind: string;
    state: string;
    policy: string;
    lastSeenAgoMs: number;
  }>;
  queue: { pending: number; working: number; escalated: number; overdue: number };
  intent: { enabled: boolean; concurrency: number; by: string };
}

interface InboxBody {
  state: string;
  items: Array<{
    id: string;
    state: string;
    level: Level;
    subject: string;
    body: string;
    from: string;
    createdAt: number;
    deadline: number | null;
    remainingMs: number | null;
    startedAt: number | null;
    beatRounds: number;
    advice: string | null;
  }>;
  escalated: Array<{
    id: string;
    level: Level;
    subject: string;
    escalatedAt: number;
    remainingMs: number | null;
    reason: string | null;
  }>;
  suggestedConcurrency: number;
  earliestRemainingMs: number | null;
}

interface StartBody {
  ok: boolean;
  id?: string;
  error?: string;
  remainingMs?: number | null;
}

interface AdjudicateBody {
  claimed: Array<{
    id: string;
    level: Level;
    subject: string;
    body: string;
    remainingMs: number | null;
    advice: string | null;
    subTag: string;
  }>;
  concurrency: number;
  estimatedMs: number;
  plan: string;
  skipped: Array<{ id: string; why: string }>;
}

export type { Message, MessageStatus, Level };
export { formatTs, writeIntent };