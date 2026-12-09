/**
 * 时限配置与计算。纯函数，无 IO，可完整单测。
 *
 * 整个设计的核心取舍在这里：pending 在等一个「可能不存在的人」，
 * working 在等一个「已经开始的工作」，escalated 在等「人的答复」。
 * 三者的合理时限差 3 倍以上，所以必须分段计时。
 *
 * 特别注意 `high` 的两段是反的（排队 180s < 思考 300s）：
 * 宁可让发送方早点拿到兜底结论，一旦有人接手就给足时间想清楚。
 * 旧设计把两者塞进同一个 180s，等于强迫 Manager 在「刚认领就快超时」下工作。
 */
import type { Level, Timing, Message } from './types.ts';

export const DEFAULT_TIMING: Record<Level, Timing> = {
  info: {
    queueFloorMs: 600_000,
    thinkBudgetMs: 300_000,
    humanSlaMs: 1_800_000,
    beatExtensionMs: 60_000,
    beatMaxRounds: 6,
  },
  low: {
    queueFloorMs: 300_000,
    thinkBudgetMs: 240_000,
    humanSlaMs: 1_200_000,
    beatExtensionMs: 60_000,
    beatMaxRounds: 6,
  },
  high: {
    queueFloorMs: 180_000,
    thinkBudgetMs: 300_000,
    humanSlaMs: 900_000,
    beatExtensionMs: 60_000,
    beatMaxRounds: 6,
  },
  critical: {
    // 顺延更保守：critical 的兜底是 halt，本身就是安全结论，
    // 拖久只延长卡住时间；给太长反而诱导 Agent 强行给不确定的答案。
    queueFloorMs: 300_000,
    thinkBudgetMs: 600_000,
    humanSlaMs: 1_800_000,
    beatExtensionMs: 120_000,
    beatMaxRounds: 4,
  },
};

/** 心跳最小间隔：防止刷计时把顺延次数耗尽（也可能反过来被用来无限续命）。 */
export const BEAT_MIN_INTERVAL_MS = 10_000;

export function timingFor(level: Level): Timing {
  return DEFAULT_TIMING[level] ?? DEFAULT_TIMING.info;
}

/** 消息创建时算出 queueDeadline 与初版 deadline。 */
export function initialDeadlines(
  createdAt: number,
  t: Timing,
): { queueDeadline: number; deadline: number } {
  const q = createdAt + t.queueFloorMs;
  return { queueDeadline: q, deadline: q };
}

/**
 * 认领后重算 working 段上限。
 *
 * 这里刻意不参考 createdAt：一旦有人接手，排队等了多久就不重要了，
 * 重要的是「从现在起还能想多久」。参考 createdAt 会让排队久的消息
 * 一认领就快超期，等于变相惩罚耐心等待。
 */
export function onStart(startedAt: number, t: Timing): number {
  return startedAt + t.thinkBudgetMs;
}

/**
 * 心跳顺延。
 *
 * 语义是「从当前时刻起再给一个 extension」，不是「在当前 deadline 上加法」。
 * 所以取 `now + extension` 而不是 `deadline + extension`——后者会让
 * 心跳发生在临近截止时反而延得更久，且无法收敛。
 *
 * 与当前 deadline 取大只为避免一种退化：deadline 本来就很远时，
 * 心跳反而把它拉近。
 *
 * 返回 rounds 为累计心跳次数，到 beatMaxRounds 后不再顺延。
 * 这是不变式 I3 的要求：任何流程都不能无限续命。
 * 到顶本身是异常信号，调用方应记 ask.heartbeat-exhausted。
 */
export function onBeat(
  currentDeadline: number,
  now: number,
  lastBeatAt: number | null,
  roundsDone: number,
  t: Timing,
  startedAt: number | null = null,
): { deadline: number; rounds: number; exhausted: boolean; accepted: boolean } {
  // 间隔太短：忽略，不计次、不推进。
  // 首次心跳的参照点是 startedAt——否则认领后立刻连发就能秒耗尽次数。
  const ref = lastBeatAt ?? startedAt;
  if (ref !== null && now - ref < BEAT_MIN_INTERVAL_MS) {
    return {
      deadline: currentDeadline,
      rounds: roundsDone,
      exhausted: false,
      accepted: false,
    };
  }

  if (roundsDone >= t.beatMaxRounds) {
    return {
      deadline: currentDeadline,
      rounds: roundsDone,
      exhausted: true,
      accepted: false,
    };
  }

  // 在现有 deadline 上追加，而不是「从现在起算」。
  // 后者的问题：thinkBudget 是 300s，若在第 30s 心跳，now+60s 只有 90s，
  // 取大后仍是 300s——心跳形同虚设。追加才符合「再给我一点时间」的语义，
  // 且总量可算：thinkBudget + maxRounds × extension。
  const next = currentDeadline + t.beatExtensionMs;
  return {
    deadline: next,
    rounds: roundsDone + 1,
    exhausted: false,
    accepted: true,
  };
}

/** 转人工后的人工响应上限。 */
export function onEscalate(escalatedAt: number, t: Timing): number {
  return escalatedAt + t.humanSlaMs;
}

/** 人工顺延（beat --as human）的上限保护：同样不能无限。 */
export function onHumanBeat(
  currentDeadline: number,
  now: number,
  roundsDone: number,
  t: Timing,
): { deadline: number; rounds: number; exhausted: boolean; accepted: boolean } {
  if (roundsDone >= t.beatMaxRounds) {
    return {
      deadline: currentDeadline,
      rounds: roundsDone,
      exhausted: true,
      accepted: false,
    };
  }
  // 同样是在现有 deadline 上追加，语义与 Agent 心跳一致
  const next = currentDeadline + t.beatExtensionMs;
  return {
    deadline: next,
    rounds: roundsDone + 1,
    exhausted: false,
    accepted: true,
  };
}

/**
 * 当前生效的 deadline。
 *
 * 按状态取值，不做任何推断。这是把「三种等待」分开之后的直接收益：
 * 查超时只需看一个字段，不用综合判断。
 */
export function effectiveDeadline(m: Message): number | null {
  switch (m.status) {
    case 'pending':
      return m.queueDeadline ?? m.deadline;
    case 'working':
      return m.thinkDeadline ?? m.deadline;
    case 'escalated':
      return m.escalationDeadline ?? m.deadline;
    default:
      return null;
  }
}

/** 是否已超期（按当前状态对应的 deadline）。终态一律不算超期。 */
export function isOverdue(m: Message, now: number): boolean {
  const d = effectiveDeadline(m);
  return d !== null && now >= d;
}

/**
 * 最坏耗时上限，用于给用户解释「最迟多久」。
 *
 * = queueFloor + thinkBudget + beatMaxRounds × beatExtension
 * 加上 humanSla 是含转人工的完整路径（但转人工后 Agent 侧不再计时，两者是分支不是累加）。
 */
export function worstCaseMs(t: Timing, includeHuman = false): number {
  const agent = t.queueFloorMs + t.thinkBudgetMs + t.beatMaxRounds * t.beatExtensionMs;
  return includeHuman ? Math.max(agent, t.humanSlaMs) : agent;
}
