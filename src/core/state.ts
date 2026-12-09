/**
 * 消息状态机。
 *
 * 所有状态变更都必须经过这里，不允许调用方直接改 m.status。
 * 理由：状态与 deadline 是绑定的——改了状态却不重算 deadline，
 * 就会出现「状态是 working 但截止时间还是 queueDeadline」这种半死状态。
 *
 * 非法迁移一律拒绝并抛错，由上层记 msg.invalid-transition 事件后返回错误。
 * 静默接受非法迁移是 v1 最隐蔽的 bug 来源。
 */
import type {
  Level,
  Message,
  MessageStatus,
  Resolution,
  Timing,
} from './types.ts';
import {
  BEAT_MIN_INTERVAL_MS,
  initialDeadlines,
  onBeat,
  onEscalate,
  onHumanBeat,
  onStart,
  timingFor,
} from './timing.ts';
import { newMessageId } from './ids.ts';

export class TransitionError extends Error {
  readonly from: MessageStatus;
  readonly to: MessageStatus;

  constructor(from: MessageStatus, to: MessageStatus, why: string) {
    super(`非法迁移 ${from} → ${to}：${why}`);
    this.name = 'TransitionError';
    this.from = from;
    this.to = to;
  }
}

// ---------------------------------------------------------------- 创建

export interface CreateInput {
  now: number;
  seq: number;
  fromId: string;
  toKind: 'session' | 'manager';
  toId?: string;
  type: 'notify' | 'ask' | 'reply';
  subject: string;
  body: string;
  level: Level;
  correlId?: string | null;
  id?: string;
}

export function createMessage(input: CreateInput): Message {
  const t = timingFor(input.level);
  const requiresReply = input.type !== 'notify';
  const { queueDeadline, deadline } = initialDeadlines(input.now, t);

  return {
    id: input.id ?? newMessageId(input.now),
    seq: input.seq,
    createdAt: input.now,
    from: { kind: 'session', id: input.fromId },
    to:
      input.toKind === 'manager'
        ? { kind: 'manager' }
        : { kind: 'session', id: input.toId ?? '' },
    type: input.type,
    requiresReply,
    subject: input.subject,
    body: input.body,
    level: input.level,
    deadline: requiresReply ? deadline : null,
    timing: t,
    correlId: input.correlId ?? null,
    // 不需要回复的消息直接算已投递（没有等待状态可言）
    status: requiresReply ? 'pending' : 'delivered',
    resolution: null,
    queueDeadline: requiresReply ? queueDeadline : null,
    startedAt: null,
    startedBy: null,
    thinkDeadline: null,
    escalatedAt: null,
    escalationDeadline: null,
    escalateReason: null,
    heartbeat: null,
    attempts: 0,
  };
}

// ---------------------------------------------------------------- 迁移

function assertFrom(m: Message, allowed: MessageStatus[], to: MessageStatus): void {
  if (!allowed.includes(m.status)) {
    throw new TransitionError(
      m.status,
      to,
      `只允许从 ${allowed.join('/')} 迁入`,
    );
  }
}

/** 认领：pending → working。也可用于 escalated 收回。 */
export function applyStart(m: Message, by: string, now: number): Message {
  assertFrom(m, ['pending', 'escalated'], 'working');
  // 从 escalated 收回时，人工侧计时作废
  return {
    ...m,
    status: 'working',
    startedAt: now,
    startedBy: by,
    thinkDeadline: onStart(now, m.timing),
    deadline: onStart(now, m.timing),
    escalatedAt: m.status === 'escalated' ? null : m.escalatedAt,
    escalationDeadline: m.status === 'escalated' ? null : m.escalationDeadline,
    heartbeat: null,
  };
}

/**
 * 心跳被拒的原因。
 *
 * 必须细分：`too-soon` 是「等会儿再来」，`not-mine` 是「这不归你管」，
 * `not-working` 是「状态不对，先 start」。三者对调用方的处置完全不同。
 * 早先只有一个 `accepted: false`，结果 10 秒内的心跳被报成
 * 「先 wbm start 认领」—— 明明已经认领了，纯属误导。
 */
export type BeatReject =
  | 'not-working'
  | 'not-mine'
  | 'too-soon'
  | 'exhausted';

export interface BeatResult {
  message: Message;
  accepted: boolean;
  exhausted: boolean;
  /** accepted=false 时说明原因；accepted=true 时为 null */
  reason: BeatReject | null;
  /** too-soon 时还差多少毫秒才能再心跳 */
  retryInMs: number | null;
}

/** 心跳：只对 working 有效。escalated 下无效（已交出去，不该继续占）。 */
export function applyBeat(
  m: Message,
  by: string,
  now: number,
  progress?: string,
): BeatResult {
  if (m.status !== 'working') {
    return {
      message: m,
      accepted: false,
      exhausted: false,
      reason: 'not-working',
      retryInMs: null,
    };
  }
  if (m.startedBy && m.startedBy !== by) {
    return {
      message: m,
      accepted: false,
      exhausted: false,
      reason: 'not-mine',
      retryInMs: null,
    };
  }

  const current = m.thinkDeadline ?? m.deadline ?? now;
  const res = onBeat(
    current,
    now,
    m.heartbeat?.at ?? null,
    m.heartbeat?.round ?? 0,
    m.timing,
    m.startedAt,
  );

  if (!res.accepted) {
    // 区分「太频繁」与「次数用尽」：前者等一会儿还能用，后者只能 escalate
    const ref = m.heartbeat?.at ?? m.startedAt;
    const tooSoon =
      !res.exhausted && ref !== null && now - ref < BEAT_MIN_INTERVAL_MS;
    return {
      message: m,
      accepted: false,
      exhausted: res.exhausted,
      reason: res.exhausted ? 'exhausted' : tooSoon ? 'too-soon' : 'not-mine',
      retryInMs: tooSoon ? BEAT_MIN_INTERVAL_MS - (now - (ref ?? now)) : null,
    };
  }

  return {
    message: {
      ...m,
      thinkDeadline: res.deadline,
      deadline: res.deadline,
      heartbeat: { at: now, progress, round: res.rounds },
    },
    accepted: true,
    exhausted: false,
    reason: null,
    retryInMs: null,
  };
}

/** 人工顺延：只对 escalated 有效。 */
export function applyHumanBeat(m: Message, now: number): BeatResult {
  if (m.status !== 'escalated') {
    return {
      message: m,
      accepted: false,
      exhausted: false,
      reason: 'not-working',
      retryInMs: null,
    };
  }
  const current = m.escalationDeadline ?? m.deadline ?? now;
  const res = onHumanBeat(
    current,
    now,
    m.heartbeat?.round ?? 0,
    m.timing,
  );

  if (!res.accepted) {
    return {
      message: m,
      accepted: false,
      exhausted: res.exhausted,
      reason: res.exhausted ? 'exhausted' : 'not-working',
      retryInMs: null,
    };
  }

  return {
    message: {
      ...m,
      escalationDeadline: res.deadline,
      deadline: res.deadline,
      heartbeat: { at: now, round: res.rounds },
    },
    accepted: true,
    exhausted: false,
    reason: null,
    retryInMs: null,
  };
}

/**
 * 转交人工：working → escalated。不终止，不产生 resolution。
 *
 * 这是与其他设计的核心差异：Agent 交出去之后可以继续做别的事，
 * 发送方仍在等但已知情（收到 status=escalated + humanSla）。
 */
export function applyEscalate(
  m: Message,
  reason: string,
  now: number,
): Message {
  assertFrom(m, ['working', 'pending'], 'escalated');
  const sla = onEscalate(now, m.timing);
  return {
    ...m,
    status: 'escalated',
    escalatedAt: now,
    escalationDeadline: sla,
    deadline: sla,
    escalateReason: reason,
    heartbeat: null,
  };
}

/** 裁决：→ resolved。有结论的唯一正常路径。 */
export function applyResolve(m: Message, r: Resolution, now: number): Message {
  assertFrom(m, ['pending', 'working', 'escalated', 'acked', 'delivered'], 'resolved');

  // 兜底结论可被 reply 覆盖；其余不可。这是唯一的例外规则。
  if (m.status === 'resolved' && m.resolution) {
    const canOverride =
      m.resolution.kind === 'fallback' && r.kind === 'reply';
    if (!canOverride) {
      throw new TransitionError('resolved', 'resolved', '已有非兜底结论，不可覆盖');
    }
  }

  return {
    ...m,
    status: 'resolved',
    resolution: r,
    deadline: m.deadline,
  };
}

/** 兜底：→ expired。时间到了，Gate 替它给结论。必须带 resolution。 */
export function applyExpire(
  m: Message,
  r: Resolution,
  now: number,
): Message {
  assertFrom(m, ['pending', 'working', 'escalated'], 'expired');
  return {
    ...m,
    status: 'expired',
    resolution: r,
  };
}

/** 撤回：只允许 queued / pending。已经有人接手的不该被单方面撤掉。 */
export function applyRevoke(m: Message): Message {
  assertFrom(m, ['queued', 'pending'], 'revoked');
  return { ...m, status: 'revoked' };
}

/** 投递：queued → delivered（只对 notify 有意义）。 */
export function applyDeliver(m: Message): Message {
  if (m.status !== 'queued') return m;
  return { ...m, status: 'delivered', attempts: m.attempts + 1 };
}

// ---------------------------------------------------------------- 审计

/**
 * 检查消息是否满足不变式。
 *
 * 在测试里对每条消息调用；生产环境通过 invariants.assertAll() 按开关启用。
 * I2：有终态必有 resolution；未终结必无 resolution。
 */
export function checkMessage(m: Message): string[] {
  const errs: string[] = [];

  const terminal = m.status === 'resolved' || m.status === 'expired';
  if (terminal && !m.resolution) {
    errs.push(`I2: ${m.id} 处于 ${m.status} 但没有 resolution`);
  }
  if (!terminal && m.status !== 'revoked' && m.resolution) {
    errs.push(`I2: ${m.id} 处于 ${m.status} 却已有 resolution（悬挂态不该有结论）`);
  }

  if (m.requiresReply) {
    const d =
      m.status === 'pending'
        ? m.queueDeadline
        : m.status === 'working'
          ? m.thinkDeadline
          : m.status === 'escalated'
            ? m.escalationDeadline
            : null;
    if (m.status !== 'resolved' && m.status !== 'expired' && m.status !== 'revoked' && d === null) {
      errs.push(`I3: ${m.id} 处于 ${m.status} 但没有对应 deadline`);
    }
  }

  if (m.status === 'working' && m.startedAt === null) {
    errs.push(`${m.id} 处于 working 但没有 startedAt`);
  }
  if (m.status === 'escalated' && m.escalatedAt === null) {
    errs.push(`${m.id} 处于 escalated 但没有 escalatedAt`);
  }

  return errs;
}
