/**
 * 钩子的续轮预算与空闲检测。
 *
 * ## 为什么必须有这个
 *
 * `Stop` 钩子返回 `exit 2` 是唯一能让会话「不结束」的原生机制。
 * 它同时也是唯一能让会话**永不结束**的机制 —— 一旦写错，
 * 用户看到的是一个停不下来、每轮都在烧额度的会话。
 *
 * 所以续轮不能是无条件的。两道闸门：
 *
 * 1. **预算**：最多续 `MAX_ROUNDS` 轮。到顶就放手，让会话正常结束。
 * 2. **空闲**：连续 `MAX_IDLE_ROUNDS` 轮看到的待办集合**完全没变**，说明
 *    Manager 拿着活却没往前推（可能卡在某个工具上、可能在等用户），
 *    再续下去只是空转。
 *
 * ## 为什么用「集合没变」而不是「多久没动」
 *
 * 时间判断会误伤：会话一轮可能几秒也可能几分钟，用时间做阈值
 * 必然在某一侧出错。而「同一批 id 连续出现」是**无关于速度**的事实 ——
 * 快慢都不影响它是否算空转。
 *
 * ## 为什么状态要落盘
 *
 * 钩子是**独立进程**，每次执行都是新的 Node 进程，内存计数活不过一轮。
 * 必须写文件，且必须原子写（并发 Stop 钩子会互相覆盖）。
 */
import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../core/atomic.ts';

/** 最多连续续多少轮。到顶必须放手。 */
export const MAX_ROUNDS = 12;
/** 连续多少轮「待办没变」判定为空转。 */
export const MAX_IDLE_ROUNDS = 3;

export interface HookState {
  /** 本次连续续轮计数（无待办时归零） */
  rounds: number;
  /** 连续「待办集合没变」的轮数 */
  idleRounds: number;
  /** 上一轮看到的待办 id（排序后），用于判断有没有进展 */
  seenIds: string[];
  /** 归属的会话 id：换人就重置，避免上一个 Manager 的预算被继承 */
  sessionId: string;
  /** 最近一次续轮的时刻（墙钟，仅用于展示与排障） */
  lastAt: number;
}

const EMPTY: HookState = {
  rounds: 0,
  idleRounds: 0,
  seenIds: [],
  sessionId: '',
  lastAt: 0,
};

export function budgetPath(home: string): string {
  return join(home, 'hook-state.json');
}

/** 读状态。读不到/坏掉/换了会话都返回干净状态——不猜，直接重来。 */
export async function readState(home: string, sessionId: string): Promise<HookState> {
  try {
    const raw = await readFile(budgetPath(home), 'utf8');
    const o = JSON.parse(raw) as HookState;
    if (!Array.isArray(o?.seenIds) || typeof o?.rounds !== 'number') return { ...EMPTY, sessionId };
    // 换了 Manager 会话：预算是「这个会话还能续几轮」，不是全局额度
    if (o.sessionId !== sessionId) return { ...EMPTY, sessionId };
    return {
      rounds: o.rounds,
      idleRounds: o.idleRounds,
      seenIds: o.seenIds,
      sessionId,
      lastAt: o.lastAt,
    };
  } catch {
    return { ...EMPTY, sessionId };
  }
}

export async function writeState(home: string, st: HookState): Promise<void> {
  await writeFileAtomic(budgetPath(home), JSON.stringify(st, null, 1)).catch(() => {});
}

export async function clearState(home: string): Promise<void> {
  await unlink(budgetPath(home)).catch(() => {});
}

export type HookDecision =
  /** 续轮：有待办且还在预算内 */
  | { kind: 'continue'; rounds: number; remainingRounds: number }
  /** 不续轮：没有待办（正常收工） */
  | { kind: 'idle'; reason: 'no-pending' }
  /** 不续轮：预算用尽 */
  | { kind: 'stop'; reason: 'budget-exhausted'; rounds: number }
  /** 不续轮：连续无进展 */
  | { kind: 'stop'; reason: 'no-progress'; idleRounds: number };

/**
 * 根据当前待办决定要不要续轮。
 *
 * 这个函数是纯函数（状态进、决策出），便于单测；落盘由调用方负责。
 * `pendingIds` 必须是**已经排序**的，否则同一批待办换个顺序就会被当成「有进展」。
 */
export function decide(
  st: HookState,
  pendingIds: string[],
): { decision: HookDecision; next: HookState } {
  if (pendingIds.length === 0) {
    // 没有待办 = 正常收工，计数必须归零。
    // 不归零的话，下次 Manager 上任会继承上次的预算，续几轮就停了。
    return {
      decision: { kind: 'idle', reason: 'no-pending' },
      next: { ...EMPTY, sessionId: st.sessionId },
    };
  }

  const same =
    st.seenIds.length === pendingIds.length &&
    st.seenIds.every((id, i) => id === pendingIds[i]);
  const idleRounds = same ? st.idleRounds + 1 : 0;

  // 空转优先判定：即使预算还剩很多，卡住就是卡住
  if (idleRounds >= MAX_IDLE_ROUNDS) {
    return {
      decision: { kind: 'stop', reason: 'no-progress', idleRounds },
      next: { ...EMPTY, sessionId: st.sessionId },
    };
  }

  if (st.rounds >= MAX_ROUNDS) {
    return {
      decision: { kind: 'stop', reason: 'budget-exhausted', rounds: st.rounds },
      next: { ...EMPTY, sessionId: st.sessionId },
    };
  }

  const rounds = st.rounds + 1;
  return {
    decision: {
      kind: 'continue',
      rounds,
      remainingRounds: MAX_ROUNDS - rounds,
    },
    next: { rounds, idleRounds, seenIds: pendingIds, sessionId: st.sessionId, lastAt: Date.now() },
  };
}
