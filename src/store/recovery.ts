/**
 * 启动恢复。
 *
 * 最关键的一步是第 3 条：扫出所有仍处于等待中的 requiresReply，
 * 已超期的当场兜底。这是「永不沉默」在重启场景下的落实——
 * Gate 崩了重启，挂着的 ask 不会烂在那儿等一个永远不来的答案。
 *
 * 顺序刻意如此：先建状态（快照 + 重放），再修 deadline，最后兜底。
 * 如果先兜底再建状态，兜底产生的事件会被重放覆盖。
 */
import type { ProjectedState } from './projection.ts';
import { replay } from './projection.ts';
import type { Journal } from './journal.ts';
import type { SnapshotStore } from './snapshot.ts';

export interface RecoverReport {
  state: ProjectedState;
  /** 本次恢复走了快照还是全量重放 */
  mode: 'snapshot+journal' | 'journal-only';
  replayed: number;
  /** 已超期、已当场兜底的消息 id */
  expiredNow: string[];
  /** 仍有效、需要重建 timer 的消息 id */
  rearmered: string[];
  /** 恢复了租约但已过期 */
  leaseExpired: boolean;
  tookMs: number;
}

export interface RecoverDeps {
  journal: Journal;
  snapshot: SnapshotStore;
  now: number;
  /** 兜底回调：由 Gate 注入，产生 resolution 并落盘 */
  expire: (messageId: string, reason: string, now: number) => Promise<void>;
}

export async function recover(deps: RecoverDeps): Promise<RecoverReport> {
  const t0 = Date.now();

  const snap = await deps.snapshot.load();
  const events = await deps.journal.readAll();

  let state: ProjectedState;
  let replayed = 0;
  let mode: RecoverReport['mode'];

  if (snap) {
    // 只要 seq > snapshotSeq 的事件，避免重复应用
    const tail = events.filter((e) => e.seq > snap.seq);
    state = replay(tail, deps.now);
    // replay 从空态开始，需要先并入快照
    state = mergeSnapshot(snap.state, state);
    replayed = tail.length;
    mode = 'snapshot+journal';
  } else {
    state = replay(events, deps.now);
    replayed = events.length;
    mode = 'journal-only';
  }

  // ---- 修 deadline 并分类 ----
  const expiredNow: string[] = [];
  const rearmered: string[] = [];

  const awaiting = [...state.messages.values()].filter(
    (m) =>
      m.requiresReply &&
      (m.status === 'pending' || m.status === 'working' || m.status === 'escalated'),
  );

  for (const m of awaiting) {
    const d =
      m.status === 'pending'
        ? m.queueDeadline
        : m.status === 'working'
          ? m.thinkDeadline
          : m.escalationDeadline;

    if (d !== null && d <= deps.now) {
      expiredNow.push(m.id);
    } else {
      rearmered.push(m.id);
    }
  }

  // ---- 当场兜底（在状态修好之后）----
  for (const id of expiredNow) {
    await deps.expire(id, 'recovered-overdue', deps.now);
  }

  // ---- 租约检查 ----
  const leaseExpired = !!state.lease && state.lease.expiresAt <= deps.now;
  if (leaseExpired) {
    // 只标记不落盘，让 Gate 决定是否记事件（保持恢复函数的纯粹性）
    state.lease = null;
  }

  return {
    state,
    mode,
    replayed,
    expiredNow,
    rearmered,
    leaseExpired,
    tookMs: Date.now() - t0,
  };
}

/** 把重放结果叠加到快照状态上：重放的事件优先。 */
function mergeSnapshot(base: ProjectedState, tail: ProjectedState): ProjectedState {
  const out: ProjectedState = {
    sessions: new Map(base.sessions),
    messages: new Map(base.messages),
    lease: base.lease,
    intent: base.intent,
    gateState: base.gateState,
    overrides: new Map(base.overrides),
    lastSeq: Math.max(base.lastSeq, tail.lastSeq),
  };
  for (const [k, v] of tail.sessions) out.sessions.set(k, v);
  for (const [k, v] of tail.messages) out.messages.set(k, v);
  for (const [k, v] of tail.overrides) out.overrides.set(k, v);
  if (tail.lease) out.lease = tail.lease;
  if (tail.intent) out.intent = tail.intent;
  out.gateState = tail.gateState;
  return out;
}
