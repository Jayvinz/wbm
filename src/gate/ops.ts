/**
 * Gate 的业务操作。
 *
 * 所有操作都遵守同一条时序：校验 → 变更 → emit → commit。
 * commit 必须在返回前完成，否则客户端拿到 ok 而事件还没落盘，
 * 崩溃后就会出现「客户端以为成功、Gate 不知道」的分歧。
 *
 * 权限模型（这是 v1 最弱的一环，这里从设计上收紧）：
 * - epoch 是公开的（注入上下文里就有），单靠它无法证明身份
 * - 所有 Manager 写操作都要求 token —— 私密凭证，只在持有者进程里
 * - 人工操作（无 token）走单独分支，记为 kind='reply' 但 by='human'
 */
import type {
  Intent,
  Lease,
  Level,
  Message,
  MessageStatus,
  Resolution,
  Session,
  Timing,
} from '../core/types.ts';
import type { ProjectedState } from '../store/projection.ts';
import type { GateStore } from './store.ts';
import {
  applyBeat,
  applyEscalate,
  applyExpire,
  applyHumanBeat,
  applyResolve,
  applyStart,
  createMessage,
  TransitionError,
} from '../core/state.ts';
import { announceAdvice, advise, wouldDecide, type Policy } from './policy.ts';
import {
  bouncePayload,
  expiryReasonOf,
  fallbackFor,
  route,
} from './router.ts';
import { effectiveDeadline } from '../core/timing.ts';
import { newLeaseToken, newSessionId } from '../core/ids.ts';
import { formatRemaining } from '../core/clock.ts';

export const LEASE_TTL_MS = 15 * 60_000;
/** 租约续期的下限：太频繁没意义，太稀疏会掉权 */
export const LEASE_RENEW_THRESHOLD_MS = 2 * 60_000;

export interface OpCtx {
  store: GateStore;
  policy: Policy;
  intent: () => Intent;
  /** 通知定时器重算（新增/变更等待项时调用） */
  reschedule: () => void;
}

export interface OpError {
  ok: false;
  error: string;
  code: string;
  hint?: string;
}

export interface Actor {
  /** 身份：租约里记的 sessionId，用于校验归属 */
  sessionId: string;
  /** 审计标签：写进 resolution.by / 事件，不参与权限判断 */
  by: string;
}

export function err(code: string, error: string, hint?: string): OpError {
  const r: OpError = { ok: false, code, error };
  if (hint) r.hint = hint;
  return r;
}

// ---------------------------------------------------------------- 会话

export interface JoinInput {
  session?: string;
  name?: string;
  kind?: 'worker' | 'manager';
  pid?: number;
  cwd?: string;
  policy?: 'auto' | 'agent';
}

export function join(ctx: OpCtx, input: JoinInput): { ok: true; session: Session } | OpError {
  const id = (input.session ?? '').trim() || newSessionId();
  const st = ctx.store.current;
  const prev = st.sessions.get(id);

  ctx.store.emit('session.join', {
    id,
    name: input.name ?? prev?.name ?? id.slice(0, 8),
    // 关键：不带 kind 时沿用旧值，不要无条件回落 worker。
    // v1 的 join 会把 Manager 降级成 worker，造成「名义上管事、kind 是下属」的分裂。
    kind: input.kind ?? prev?.kind ?? 'worker',
    state: 'idle',
    pid: input.pid ?? prev?.pid ?? null,
    cwd: input.cwd ?? prev?.cwd ?? null,
    policy: input.policy ?? prev?.policy ?? 'agent',
  });

  const s = ctx.store.current.sessions.get(id)!;
  return { ok: true, session: s };
}

export function leave(ctx: OpCtx, session: string): { ok: true } | OpError {
  const st = ctx.store.current;
  if (!st.sessions.has(session)) return err('no-session', '会话不存在');
  ctx.store.emit('session.leave', { id: session });
  return { ok: true };
}

// ---------------------------------------------------------------- 租约

export interface ClaimResult {
  ok: true;
  epoch: number;
  token: string;
  expiresAt: number;
  renewed: boolean;
}

export function claim(ctx: OpCtx, session: string, name?: string): ClaimResult | OpError {
  const st = ctx.store.current;
  if (!st.sessions.has(session)) {
    return err(
      'no-session',
      '会话未接入',
      '先执行 wbm join --name <名字>',
    );
  }

  const now = ctx.store.now;
  const cur = st.lease;

  // 已持有且未过期 → 续期，不换 epoch（避免下游缓存的 epoch 全部失效）
  if (cur && cur.sessionId === session && cur.expiresAt > now) {
    const expiresAt = now + LEASE_TTL_MS;
    ctx.store.emit('manager.lease-renewed', { epoch: cur.epoch, expiresAt });
    return {
      ok: true,
      epoch: cur.epoch,
      token: cur.token,
      expiresAt,
      renewed: true,
    };
  }

  // 换人：epoch 必须递增
  const epoch = (cur?.epoch ?? 0) + 1;
  const token = newLeaseToken();
  const expiresAt = now + LEASE_TTL_MS;

  ctx.store.emit('manager.claim', {
    sessionId: session,
    epoch,
    token,
    expiresAt,
    name: name ?? st.sessions.get(session)?.name ?? null,
    previous: cur
      ? { sessionId: cur.sessionId, epoch: cur.epoch }
      : null,
  });

  return { ok: true, epoch, token, expiresAt, renewed: false };
}

export function release(ctx: OpCtx, session: string, token: string): { ok: true } | OpError {
  const lease = ctx.store.current.lease;
  if (!lease) return err('no-lease', '当前没有 Manager');
  if (lease.sessionId !== session || lease.token !== token) {
    ctx.store.emit('manager.rejected', {
      sessionId: session,
      reason: 'release-without-lease',
    });
    return err('not-manager', '不是当前 Manager');
  }
  ctx.store.emit('manager.release', { sessionId: session, epoch: lease.epoch });
  return { ok: true };
}

export function handoff(
  ctx: OpCtx,
  from: string,
  token: string,
  to: string,
): ClaimResult | OpError {
  const lease = ctx.store.current.lease;
  if (!lease) return err('no-lease', '当前没有 Manager');
  if (lease.sessionId !== from || lease.token !== token) {
    ctx.store.emit('manager.rejected', { sessionId: from, reason: 'handoff-without-lease' });
    return err('not-manager', '不是当前 Manager');
  }
  const target = ctx.store.current.sessions.get(to);
  if (!target || target.state === 'gone') {
    return err('no-session', `目标会话 ${to} 不在`, '让对方先 join');
  }

  const now = ctx.store.now;
  const epoch = lease.epoch + 1;
  const newToken = newLeaseToken();
  const expiresAt = now + LEASE_TTL_MS;

  ctx.store.emit('manager.handoff', {
    from,
    to,
    epoch,
    token: newToken,
    expiresAt,
  });

  return { ok: true, epoch, token: newToken, expiresAt, renewed: false };
}

/** 校验 token 是否是当前租约。所有 Manager 写操作的守卫。 */
export function verifyLease(
  ctx: OpCtx,
  session: string,
  token: string,
): { ok: true; lease: Lease } | OpError {
  const lease = ctx.store.current.lease;
  const now = ctx.store.now;
  if (!lease) return err('no-lease', '当前没有 Manager');
  if (lease.expiresAt <= now) {
    return err('lease-expired', '租约已过期', '重新执行 wbm claim');
  }
  if (lease.sessionId !== session) {
    ctx.store.emit('manager.rejected', {
      sessionId: session,
      reason: 'wrong-session',
      current: lease.sessionId,
    });
    return err('not-manager', '你已被接管', `当前 Manager 是 ${lease.sessionId}`);
  }
  if (lease.token !== token) {
    ctx.store.emit('manager.rejected', { sessionId: session, reason: 'bad-token' });
    return err('bad-token', '凭证不匹配', 'epoch 是公开的，不能用来冒充');
  }
  return { ok: true, lease };
}

/** 顺带续期：Manager 的任何一次成功写操作都延长租约。 */
export function touchLease(ctx: OpCtx, lease: Lease): void {
  const now = ctx.store.now;
  if (lease.expiresAt - now > LEASE_RENEW_THRESHOLD_MS) return;
  ctx.store.emit('manager.lease-renewed', {
    epoch: lease.epoch,
    expiresAt: now + LEASE_TTL_MS,
  });
}

// ---------------------------------------------------------------- 发消息

export interface SendInput {
  from: string;
  to?: string;
  toManager?: boolean;
  subject: string;
  body: string;
  level: Level;
  type?: 'notify' | 'ask';
  /**
   * 依赖指针：这条在等另一条先有结论。
   *
   * 扇出前必须靠它分组。丢掉它，Manager 只能看到一堆平铺的待办，
   * 于是把有依赖的两条并行派出去，得到两个互相矛盾的结论。
   */
  correlId?: string;
}

export interface SendOk {
  ok: true;
  id: string;
  status: Message['status'];
  seq: number;
  deadline: number | null;
  /** 若被兜底或自动裁决，带上结论 */
  resolution?: Resolution;
  advice?: { text: string; confidence: string };
  escalated?: boolean;
}

export function send(ctx: OpCtx, input: SendInput): SendOk | OpError {
  const st = ctx.store.current;
  const now = ctx.store.now;
  const sender = st.sessions.get(input.from);
  if (!sender) {
    return err('no-session', '发送方会话未接入', '先执行 wbm join');
  }

  const type = input.type ?? 'ask';
  const msg = createMessage({
    now,
    seq: 0, // 真实 seq 由 emit 分配，这里占位
    fromId: input.from,
    toKind: input.toManager || !input.to ? 'manager' : 'session',
    toId: input.to,
    type,
    subject: input.subject,
    body: input.body,
    level: input.level,
    correlId: input.correlId,
  });

  // notify 不需要 reply，直接落盘
  if (!msg.requiresReply) {
    const ev = ctx.store.emit('msg.created', { message: msg });
    return {
      ok: true,
      id: msg.id,
      status: msg.status,
      seq: ev.seq,
      deadline: null,
    };
  }

  // ---- requiresReply：先判路由，无人则立刻回信 ----
  const decision = route(msg, st, now);

  if (decision.action === 'bounce') {
    // 无人可问：立刻兜底，不让发送方等
    const res: Resolution = {
      by: 'gate',
      at: now,
      value: 'self',
      kind: 'fallback',
      reason: 'manager-offline：无人在线，请自行裁决',
    };
    const expired = applyExpire(msg, res, now);
    const ev = ctx.store.emit('ask.fallback', {
      message: expired,
      reason: 'manager-offline',
    });
    return {
      ok: true,
      id: msg.id,
      status: expired.status,
      seq: ev.seq,
      deadline: null,
      resolution: res,
    };
  }

  // ---- 规则能否当场裁掉？只有发送方 policy=auto 时才可以 ----
  const advice = advise(sender, msg, ctx.policy);
  if (sender.policy === 'auto' && wouldDecide(msg, ctx.policy) && advice.suggested) {
    const res: Resolution = {
      by: 'gate',
      at: now,
      value: advice.suggested,
      kind: 'policy',
      reason: `${advice.reason}（规则 ${advice.matchedRule}）`,
    };
    const resolved = applyResolve(msg, res, now);
    const ev = ctx.store.emit('ask.auto', {
      message: resolved,
      matchedRule: advice.matchedRule,
    });
    return {
      ok: true,
      id: msg.id,
      status: resolved.status,
      seq: ev.seq,
      deadline: null,
      resolution: res,
      advice: { text: announceAdvice(advice), confidence: advice.confidence },
    };
  }

  // ---- 正常挂起，等 Manager ----
  const ev = ctx.store.emit('msg.created', { message: msg });
  ctx.store.emit('ask.pending', {
    message: msg,
    advice: {
      suggested: advice.suggested,
      confidence: advice.confidence,
      matchedRule: advice.matchedRule ?? null,
      reason: advice.reason,
      text: announceAdvice(advice),
    },
  });
  ctx.reschedule();

  return {
    ok: true,
    id: msg.id,
    status: msg.status,
    seq: ev.seq,
    deadline: msg.queueDeadline,
    advice: { text: announceAdvice(advice), confidence: advice.confidence },
  };
}

// ---------------------------------------------------------------- 裁决

export interface ReplyInput {
  id: string;
  value: string;
  kind: 'reply' | 'self';
  by: string;
  /** Manager 传 token；人工不传 */
  session?: string;
  token?: string;
  reason?: string;
}

export interface ReplyOk {
  ok: true;
  id: string;
  status: Message['status'];
  overridden: boolean;
}

export function reply(ctx: OpCtx, input: ReplyInput): ReplyOk | OpError {
  const msg = ctx.store.message(input.id);
  if (!msg) return err('no-message', `消息 ${input.id} 不存在`);
  if (!msg.requiresReply) {
    return err('not-ask', '这条消息不需要回复');
  }

  const now = ctx.store.now;

  // ---- 权限 ----
  let by = input.by;
  let epoch: number | undefined;
  if (input.token) {
    const v = verifyLease(ctx, input.session ?? '', input.token);
    if (!v.ok) return v;
    epoch = v.lease.epoch;
    by = input.session ?? 'manager';
    touchLease(ctx, v.lease);
  }

  // ---- 已终结：兜底结论可被 reply 覆盖（唯一例外）----
  if (msg.status === 'resolved' || msg.status === 'expired') {
    const cur = msg.resolution;
    const canOverride = cur?.kind === 'fallback' && input.kind === 'reply';
    if (!canOverride) {
      return err(
        'already-resolved',
        '已有结论且不可覆盖',
        `当前结论：${cur?.value}（${cur?.kind}）`,
      );
    }
    const res: Resolution = {
      by,
      at: now,
      value: input.value,
      kind: 'reply',
      reason: input.reason ?? '覆盖兜底结论',
      epoch,
    };
    const next = { ...msg, status: 'resolved' as const, resolution: res };
    ctx.store.emit('ask.overridden', {
      message: next,
      previous: cur,
      resolution: res,
    });
    return { ok: true, id: msg.id, status: 'resolved', overridden: true };
  }

  const res: Resolution = {
    by,
    at: now,
    value: input.value,
    kind: input.kind,
    reason: input.reason,
    epoch,
  };

  try {
    const next = applyResolve(msg, res, now);
    ctx.store.emit('msg.resolved', { message: next, resolution: res });
    ctx.store.emit('ask.answered', {
      id: msg.id,
      by,
      kind: input.kind,
      value: input.value,
    });
    ctx.reschedule();
    return { ok: true, id: msg.id, status: next.status, overridden: false };
  } catch (e) {
    if (e instanceof TransitionError) {
      ctx.store.emit('msg.invalid-transition', {
        id: msg.id,
        from: e.from,
        to: e.to,
        why: e.message,
      });
      return err('invalid-transition', e.message);
    }
    throw e;
  }
}

// ---------------------------------------------------------------- 状态推进

export interface IdOk {
  ok: true;
  id: string;
  status: Message['status'];
  deadline: number | null;
  /** 剩余时间（毫秒），便于调用方决定要不要继续等 */
  remainingMs: number | null;
}

export function start(
  ctx: OpCtx,
  id: string,
  actor: Actor,
  token?: string,
): IdOk | OpError {
  const msg = ctx.store.message(id);
  if (!msg) return err('no-message', `消息 ${id} 不存在`);
  if (!msg.requiresReply) return err('not-ask', '这条消息不需要回复');

  if (token) {
    // 身份用 sessionId，不是展示名
    const v = verifyLease(ctx, actor.sessionId, token);
    if (!v.ok) return v;
  }

  const now = ctx.store.now;
  try {
    // startedBy 记身份：verifyLease 与心跳核对都要用它
    const next = applyStart(msg, actor.sessionId, now);
    ctx.store.emit('ask.started', { message: next, by: actor.by, session: actor.sessionId });
    ctx.reschedule();
    return {
      ok: true,
      id: next.id,
      status: next.status,
      deadline: next.thinkDeadline,
      remainingMs: next.thinkDeadline ? next.thinkDeadline - now : null,
    };
  } catch (e) {
    if (e instanceof TransitionError) {
      ctx.store.emit('msg.invalid-transition', {
        id: msg.id,
        from: e.from,
        to: e.to,
        why: e.message,
      });
      return err('invalid-transition', e.message);
    }
    throw e;
  }
}

export function beat(
  ctx: OpCtx,
  id: string,
  options: { actor: Actor; token?: string; progress?: string; asHuman?: boolean },
): IdOk | OpError {
  const msg = ctx.store.message(id);
  if (!msg) return err('no-message', `消息 ${id} 不存在`);

  if (options.token) {
    const v = verifyLease(ctx, options.actor.sessionId, options.token);
    if (!v.ok) return v;
    touchLease(ctx, v.lease);
  }

  const now = ctx.store.now;

  // 人工顺延：只对 escalated 有效
  if (options.asHuman) {
    const r = applyHumanBeat(msg, now);
    if (!r.accepted) {
      if (r.exhausted) {
        ctx.store.emit('ask.heartbeat-exhausted', { id, asHuman: true });
        return err('heartbeat-exhausted', '人工顺延次数已用尽', '将按 humanSla 兜底');
      }
      return err(
        'not-escalated',
        '只有已转人工的消息可以人工顺延',
        `当前状态 ${msg.status}`,
      );
    }
    ctx.store.emit('ask.beat', { message: r.message, asHuman: true });
    ctx.reschedule();
    return {
      ok: true,
      id,
      status: r.message.status,
      deadline: r.message.escalationDeadline,
      remainingMs: r.message.escalationDeadline
        ? r.message.escalationDeadline - now
        : null,
    };
  }

  // startedBy 存的是身份；这里必须用 sessionId 比对，用展示名会永远不匹配
  const r = applyBeat(msg, options.actor.sessionId, now, options.progress);
  if (!r.accepted) {
    if (r.exhausted) {
      ctx.store.emit('ask.heartbeat-exhausted', { id });
      return err(
        'heartbeat-exhausted',
        '顺延次数已用尽',
        '这是异常信号：某条裁决失控，将按 deadline 兜底',
      );
    }
    // 必须把真实原因传出去。早先一律报「先 start 认领」，
    // 于是 10 秒内的正常心跳被说成没认领 —— 用户会重复 start，把状态搅乱。
    if (r.reason === 'too-soon') {
      return err(
        'beat-too-soon',
        `心跳太频繁：还差 ${Math.ceil((r.retryInMs ?? 0) / 1000)}s`,
        '同一个 deadline 周期内的心跳不叠加，等一会儿再发即可',
      );
    }
    if (r.reason === 'not-mine') {
      return err(
        'not-owner',
        '这条不是你认领的',
        `认领者才能心跳；需要接手请 wbm start ${id} 重新认领`,
      );
    }
    return err(
      'beat-rejected',
      '心跳无效',
      msg.status === 'pending'
        ? '先执行 wbm start <id> 认领'
        : `当前状态 ${msg.status}，只有 working 可心跳`,
    );
  }

  ctx.store.emit('ask.beat', {
    message: r.message,
    progress: options.progress ?? null,
    by: options.actor.by,
  });
  ctx.reschedule();
  return {
    ok: true,
    id,
    status: r.message.status,
    deadline: r.message.thinkDeadline,
    remainingMs: r.message.thinkDeadline ? r.message.thinkDeadline - now : null,
  };
}

export function escalate(
  ctx: OpCtx,
  id: string,
  reason: string,
  actor: Actor,
  token?: string,
  options?: { asHuman?: boolean },
): IdOk | OpError {
  const msg = ctx.store.message(id);
  if (!msg) return err('no-message', `消息 ${id} 不存在`);
  if (!msg.requiresReply) return err('not-ask', '这条消息不需要回复');

  // escalate 是 Manager 写操作，**必须**带 token。
  //
  // 早先写成 `if (token) {...}`，于是不传 token 就绕过全部校验 ——
  // 任何人都能把别人的裁决一脚踢给人类，把 Manager 架空。
  // 这条路径要么是 Manager（有 token），要么是人工干预（带 `asHuman`）。
  if (!token) {
    if (!options?.asHuman) {
      return err(
        'token-required',
        'escalate 需要 Manager 凭证',
        '先 wbm claim 拿 token；或以 --as human 表示人工干预',
      );
    }
  } else {
    const v = verifyLease(ctx, actor.sessionId, token);
    if (!v.ok) return v;
    touchLease(ctx, v.lease);
  }

  const now = ctx.store.now;
  try {
    const next = applyEscalate(msg, reason, now);
    ctx.store.emit('ask.escalated', { message: next, reason, by: actor.by });
    ctx.reschedule();
    return {
      ok: true,
      id: next.id,
      status: next.status,
      deadline: next.escalationDeadline,
      remainingMs: next.escalationDeadline
        ? next.escalationDeadline - now
        : null,
    };
  } catch (e) {
    if (e instanceof TransitionError) {
      ctx.store.emit('msg.invalid-transition', {
        id: msg.id,
        from: e.from,
        to: e.to,
        why: e.message,
      });
      return err('invalid-transition', e.message);
    }
    throw e;
  }
}

// ---------------------------------------------------------------- 取件

export interface InboxItem {
  id: string;
  state: Message['status'];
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
  /**
   * 依赖指针：这条在等另一条先有结论。
   *
   * 必须暴露出来，否则 Manager 无从判断「这两条能不能同时派子代理」。
   * 把有依赖的两条并行，会得到两个互相矛盾的结论 —— 而且要等到
   * 发送方都用完了才发现。分组是扇出的前置条件，不是可选优化。
   */
  correlId: string | null;
}

export interface InboxOk {
  ok: true;
  state: 'pending' | 'working' | 'escalated' | 'all';
  items: InboxItem[];
  /** 单独一组，不混入 items —— 否则 Manager 每轮都要判断这些要不要它管 */
  escalated: Array<{
    id: string;
    level: Level;
    subject: string;
    escalatedAt: number;
    remainingMs: number | null;
    reason: string | null;
  }>;
  /** 建议的扇出并发（取 min(待办数, intent.concurrency)） */
  suggestedConcurrency: number;
  /** 最早一条的剩余时间，用于注入文本的「还剩多久」 */
  earliestRemainingMs: number | null;
}

export function inbox(
  ctx: OpCtx,
  opts: {
    session: string;
    state?: 'pending' | 'working' | 'escalated' | 'all';
    limit?: number;
  },
): InboxOk {
  const now = ctx.store.now;
  const want = opts.state ?? 'pending';
  const st = ctx.store.current;
  const policy = ctx.policy;

  const toItem = (m: Message): InboxItem => {
    const d = effectiveDeadline(m);
    const adv = advise(st.sessions.get(m.from.kind === 'session' ? m.from.id : '') ?? null, m, policy);
    return {
      id: m.id,
      state: m.status,
      level: m.level,
      subject: m.subject,
      body: m.body,
      from: m.from.kind === 'session' ? m.from.id : m.from.kind,
      createdAt: m.createdAt,
      deadline: d,
      remainingMs: d ? d - now : null,
      startedAt: m.startedAt,
      beatRounds: m.heartbeat?.round ?? 0,
      advice: announceAdvice(adv),
      correlId: m.correlId,
    };
  };

  const all = ctx.store.awaiting();
  const items = all
    .filter((m) => (want === 'all' ? m.status !== 'escalated' : m.status === want))
    .sort((a, b) => {
      // critical 优先，其次按 deadline 升序
      const rank = { critical: 0, high: 1, low: 2, info: 3 } as const;
      const ra = rank[a.level] ?? 9;
      const rb = rank[b.level] ?? 9;
      if (ra !== rb) return ra - rb;
      const da = effectiveDeadline(a) ?? Infinity;
      const db = effectiveDeadline(b) ?? Infinity;
      return da - db;
    })
    .slice(0, opts.limit ?? 50)
    .map(toItem);

  const escalated = all
    .filter((m) => m.status === 'escalated')
    .map((m) => ({
      id: m.id,
      level: m.level,
      subject: m.subject,
      escalatedAt: m.escalatedAt ?? m.createdAt,
      remainingMs: m.escalationDeadline ? m.escalationDeadline - now : null,
      reason: m.escalateReason,
    }));

  const remaining = items
    .map((i) => i.remainingMs)
    .filter((x): x is number => typeof x === 'number');
  const earliest = remaining.length ? Math.min(...remaining) : null;

  const concurrency = Math.max(
    1,
    Math.min(items.length, ctx.intent().concurrency),
  );

  return {
    ok: true,
    state: want,
    items,
    escalated,
    suggestedConcurrency: items.length ? concurrency : 0,
    earliestRemainingMs: earliest,
  };
}

// ---------------------------------------------------------------- 超期兜底

/**
 * 处理所有已超期的等待项。
 *
 * 由定时器调用，也在停机与恢复时调用。幂等：同一条只会被兜底一次
 * （applyExpire 会因状态已变而抛错，这里捕获后忽略）。
 */
export async function expireDue(ctx: OpCtx): Promise<string[]> {
  const now = ctx.store.now;
  const done: string[] = [];

  for (const m of ctx.store.awaiting()) {
    const d = effectiveDeadline(m);
    if (d === null || now < d) continue;

    const reason = expiryReasonOf(m);
    const advice = advise(null, m, ctx.policy);
    const out = fallbackFor(m, reason, advice);

    const res: Resolution = {
      by: 'gate',
      at: now,
      value: out.value,
      kind: out.kind,
      reason: out.reason,
    };

    try {
      const next = applyExpire(m, res, now);
      ctx.store.emit('ask.fallback', {
        message: next,
        reason,
        resolution: res,
      });
      ctx.store.emit('msg.expired', { message: next });
      if (out.value === 'halt') {
        ctx.store.emit('ask.halt', { id: m.id, reason: out.reason });
      }
      done.push(m.id);
    } catch {
      // 状态已变（被别处处理了），跳过
    }
  }

  if (done.length) {
    await ctx.store.commit();
    ctx.reschedule();
  }
  return done;
}

/** 停机/恢复时把挂起项全部兜底，绝不留悬空。 */
export async function resolveAllPending(
  ctx: OpCtx,
  reason: string,
): Promise<string[]> {
  const now = ctx.store.now;
  const done: string[] = [];

  for (const m of ctx.store.awaiting()) {
    const res: Resolution = {
      by: 'gate',
      at: now,
      value: 'halt',
      kind: 'fallback',
      reason: `Gate 停机/恢复：${reason}，需重新发起`,
    };
    try {
      const next = applyExpire(m, res, now);
      ctx.store.emit('ask.fallback', { message: next, reason, resolution: res });
      done.push(m.id);
    } catch {
      /* 已终结 */
    }
  }
  return done;
}

// ---------------------------------------------------------------- 扇出

export interface AdjudicateItem extends InboxItem {
  /** 建议的子代理标识，回写时用作 by */
  subTag: string;
}

export interface AdjudicateOk {
  ok: true;
  /** 已认领的条目，可直接扇出 */
  claimed: AdjudicateItem[];
  /** 建议并发 */
  concurrency: number;
  /** 本批预计耗时上界（毫秒），便于调用方判断是否来得及 */
  estimatedMs: number;
  /** 可读的执行建议，直接放进注入文本 */
  plan: string;
  /** 认领失败的条目（例如状态已变） */
  skipped: Array<{ id: string; why: string }>;
}

/**
 * 取一批待办并认领，返回可直接扇出给子代理的清单。
 *
 * 为什么在 Gate 侧做认领而不是让 Manager 自己 start 每一条：
 * 认领是一个批次动作，N 条逐个 start 就是 N 次 HTTP。
 * 批量认领让「一轮处理完」成为可能，这正是扇出要解决的问题。
 */
export function adjudicate(
  ctx: OpCtx,
  opts: {
    session: string;
    token?: string;
    batch?: boolean;
    concurrency?: number;
  },
): AdjudicateOk | OpError {
  if (opts.token) {
    const v = verifyLease(ctx, opts.session, opts.token);
    if (!v.ok) return v;
    touchLease(ctx, v.lease);
  } else {
    // 无 token 时**必须**确认调用者就是租约持有者。
    //
    // 早先这里只检查「有没有租约」，不看「租约是不是你的」，
    // 于是任何 worker 都能调 adjudicate 把整个队列一次性认领走，
    // 真正的 Manager 反而没活了。认领是排他动作，身份必须核对。
    const lease = ctx.store.current.lease;
    if (!lease || lease.expiresAt <= ctx.store.now) {
      return err('no-lease', '当前没有 Manager', '先执行 wbm claim');
    }
    if (lease.sessionId !== opts.session) {
      ctx.store.emit('manager.rejected', {
        sessionId: opts.session,
        reason: 'adjudicate-without-token',
        current: lease.sessionId,
      });
      return err(
        'not-manager',
        '只有 Manager 可以批量认领',
        `当前 Manager 是 ${lease.sessionId}；需要 token 或先 claim`,
      );
    }
  }

  const limit = opts.batch ? 50 : (opts.concurrency ?? ctx.intent().concurrency);
  const box = inbox(ctx, { session: opts.session, state: 'pending', limit });
  const maxConc = opts.concurrency ?? Math.max(1, Math.min(box.items.length, ctx.intent().concurrency));

  const claimed: AdjudicateItem[] = [];
  const skipped: Array<{ id: string; why: string }> = [];
  const now = ctx.store.now;

  // 只认领并发上限内的条目，其余留待下一批
  const take = box.items.slice(0, Math.max(1, maxConc));

  for (const [i, item] of take.entries()) {
    const msg = ctx.store.message(item.id);
    if (!msg) {
      skipped.push({ id: item.id, why: 'no-message' });
      continue;
    }
    try {
      const next = applyStart(msg, opts.session, now);
      ctx.store.emit('ask.started', { message: next, by: opts.session, batch: true });
      claimed.push({ ...item, state: 'working', subTag: `manager:sub-${i + 1}` });
    } catch (e) {
      skipped.push({
        id: item.id,
        why: e instanceof TransitionError ? e.message : String(e),
      });
    }
  }

  ctx.reschedule();

  const thinkBudget = claimed.length
    ? (ctx.store.message(claimed[0]!.id)?.timing.thinkBudgetMs ?? 300_000)
    : 0;
  const rounds = Math.ceil(claimed.length / Math.max(1, maxConc));
  const estimatedMs = rounds * Math.min(thinkBudget, 60_000);

  const plan =
    claimed.length === 0
      ? '没有待认领的条目'
      : claimed.length <= maxConc
        ? `建议一次扇出 ${claimed.length} 条（并发 ${maxConc}），预计 ${formatRemaining(estimatedMs)} 内完成`
        : `共 ${claimed.length} 条，并发 ${maxConc} 需 ${rounds} 轮，预计 ${formatRemaining(estimatedMs)}`;

  return {
    ok: true,
    claimed,
    concurrency: maxConc,
    estimatedMs,
    plan,
    skipped,
  };
}

// ---------------------------------------------------------------- 批量回复

export interface BatchReplyInput {
  lines: Array<{
    ask_id: string;
    decision: string;
    kind?: 'reply' | 'self';
    by?: string;
    reason?: string;
  }>;
  session?: string;
  token?: string;
}

export interface BatchReplyOk {
  ok: true;
  applied: number;
  failed: number;
  results: Array<{ id: string; ok: boolean; error?: string }>;
}

/**
 * 批量 reply。扇出汇聚的专用入口。
 *
 * 允许部分失败：一条无效不回滚整批。
 * 回滚整批会让「9 条成功、1 条 ID 写错」变成全部重来，代价远大于收益。
 */
export function batchReply(
  ctx: OpCtx,
  input: BatchReplyInput,
): BatchReplyOk | OpError {
  const now = ctx.store.now;
  let epoch: number | undefined;

  if (input.token) {
    const v = verifyLease(ctx, input.session ?? '', input.token);
    if (!v.ok) return v;
    epoch = v.lease.epoch;
    touchLease(ctx, v.lease);
  }

  const results: BatchReplyOk['results'] = [];
  let applied = 0;
  let failed = 0;

  for (const line of input.lines.slice(0, 50)) {
    const msg = ctx.store.message(line.ask_id);
    if (!msg) {
      results.push({ id: line.ask_id, ok: false, error: 'no-message' });
      failed += 1;
      continue;
    }
    if (!msg.requiresReply) {
      results.push({ id: line.ask_id, ok: false, error: 'not-ask' });
      failed += 1;
      continue;
    }

    const isOverride =
      msg.status === 'resolved' || msg.status === 'expired';
    if (isOverride && msg.resolution?.kind !== 'fallback') {
      results.push({ id: line.ask_id, ok: false, error: 'already-resolved' });
      failed += 1;
      continue;
    }

    const by = line.by ?? input.session ?? 'manager';
    const res: Resolution = {
      by,
      at: now,
      value: line.decision,
      kind: line.kind ?? 'reply',
      reason: line.reason,
      epoch,
    };

    try {
      if (isOverride) {
        const next = { ...msg, status: 'resolved' as const, resolution: res };
        ctx.store.emit('ask.overridden', { message: next, previous: msg.resolution, resolution: res });
      } else {
        const next = applyResolve(msg, res, now);
        ctx.store.emit('msg.resolved', { message: next, resolution: res });
        ctx.store.emit('ask.answered', {
          id: msg.id,
          by,
          kind: res.kind,
          value: line.decision,
          batch: true,
        });
      }
      results.push({ id: line.ask_id, ok: true });
      applied += 1;
    } catch (e) {
      results.push({
        id: line.ask_id,
        ok: false,
        error: e instanceof TransitionError ? e.message : String(e),
      });
      failed += 1;
    }
  }

  ctx.reschedule();
  return { ok: true, applied, failed, results };
}

// ---------------------------------------------------------------- 查询

export interface StatusOk {
  ok: true;
  version: string;
  gate: {
    state: string;
    port: number | null;
    level: string;
    levelNote: string;
    uptimeMs: number;
  };
  manager: {
    online: boolean;
    sessionId: string | null;
    name: string | null;
    epoch: number | null;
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
  queue: {
    pending: number;
    working: number;
    escalated: number;
    overdue: number;
  };
  intent: { enabled: boolean; concurrency: number; by: string };
}

export function status(
  ctx: OpCtx,
  meta: { port: number | null; level: string; levelNote: string; startedAt: number; version: string },
): StatusOk {
  const st = ctx.store.current;
  const now = ctx.store.now;
  const lease = st.lease;
  const online = !!lease && lease.expiresAt > now;

  const all = ctx.store.awaiting();
  const overdue = all.filter((m) => {
    const d = effectiveDeadline(m);
    return d !== null && now >= d;
  }).length;

  const intent = ctx.intent();

  return {
    ok: true,
    version: meta.version,
    gate: {
      state: st.gateState,
      port: meta.port,
      level: meta.level,
      levelNote: meta.levelNote,
      uptimeMs: now - meta.startedAt,
    },
    manager: lease
      ? {
          online,
          sessionId: lease.sessionId,
          name: st.sessions.get(lease.sessionId)?.name ?? null,
          epoch: lease.epoch,
          expiresInMs: Math.max(0, lease.expiresAt - now),
        }
      : null,
    sessions: [...st.sessions.values()].map((s) => ({
      id: s.id,
      name: s.name,
      kind: s.kind,
      state: s.state,
      policy: s.policy,
      lastSeenAgoMs: now - s.lastSeenAt,
    })),
    queue: {
      pending: all.filter((m) => m.status === 'pending').length,
      working: all.filter((m) => m.status === 'working').length,
      escalated: all.filter((m) => m.status === 'escalated').length,
      overdue,
    },
    intent: {
      enabled: intent.enabled,
      concurrency: intent.concurrency,
      by: intent.by,
    },
  };
}

// ---------------------------------------------------------------- 单条查询

/**
 * 单条消息的精确状态。
 *
 * `inbox` 只能看到「还在等的」，一旦得出结论就从列表里消失，
 * 客户端于是无法区分「刚出结论」和「压根没见过这条」。
 * 这个接口专门补上这个洞：只要消息还在 store 里，就能拿到准确答案。
 *
 * 必须返回 `found` 而不是 404：调用方（CLI 轮询）需要区分
 * 「还没轮到」与「id 根本不存在」，两者的处置完全不同。
 */
export interface QueryOk {
  ok: true;
  found: boolean;
  message: {
    id: string;
    status: MessageStatus;
    level: Level;
    subject: string;
    createdAt: number;
    /** 当前状态对应的 deadline（三态各自的，不是统一取 deadline 字段） */
    deadline: number | null;
    remainingMs: number | null;
    resolution: Resolution | null;
    escalated: boolean;
    escalatedAt: number | null;
    /** escalated 段还剩多久（只有 escalated 时非 null） */
    humanSlaRemainingMs: number | null;
    startedAt: number | null;
    beatRounds: number;
  } | null;
}

export function query(ctx: OpCtx, id: string): QueryOk {
  const now = ctx.store.now;
  const m = ctx.store.message(id);
  if (!m) return { ok: true, found: false, message: null };

  const escalated = m.status === 'escalated';
  const d = effectiveDeadline(m);

  return {
    ok: true,
    found: true,
    message: {
      id: m.id,
      status: m.status,
      level: m.level,
      subject: m.subject,
      createdAt: m.createdAt,
      deadline: d,
      remainingMs: d === null ? null : d - now,
      resolution: m.resolution,
      escalated,
      escalatedAt: m.escalatedAt,
      humanSlaRemainingMs:
        escalated && m.escalationDeadline !== null ? m.escalationDeadline - now : null,
      startedAt: m.startedAt,
      beatRounds: m.heartbeat?.round ?? 0,
    },
  };
}
