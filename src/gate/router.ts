/**
 * 路由与兜底决策树。
 *
 * 这是 Gate 的核心价值所在：询问方不必等一个不存在的人。
 *
 * 三条硬规则：
 * 1. 无人可问时立刻回信，不让发送方等
 * 2. 回信内容说明可行动选项，不是干巴巴的 error
 * 3. 超时必须回信，标注 kind=policy|fallback
 */
import type { Message } from '../core/types.ts';
import type { ProjectedState } from '../store/projection.ts';
import { isOverdue } from '../core/timing.ts';

export type RouteDecision =
  | { action: 'deliver'; to: string }
  | { action: 'bounce'; reason: 'manager-offline' }
  | { action: 'store-only'; reason: 'target-gone' }
  | { action: 'reject'; reason: 'bad-target' };

/**
 * 决定一条消息该往哪去。
 *
 * store-only 是「至少一次投递」的体现：目标不在也不报错，
 * 消息进队列，目标上线按 cursor 取走。
 */
export function route(msg: Message, s: ProjectedState, now: number): RouteDecision {
  if (msg.to.kind === 'manager') {
    const lease = s.lease;
    if (!lease || lease.expiresAt <= now) {
      return { action: 'bounce', reason: 'manager-offline' };
    }
    const target = s.sessions.get(lease.sessionId);
    if (!target || target.state === 'gone') {
      return { action: 'bounce', reason: 'manager-offline' };
    }
    return { action: 'deliver', to: lease.sessionId };
  }

  if (msg.to.kind === 'session') {
    const id = msg.to.id;
    const t = s.sessions.get(id);
    if (!t || t.state === 'gone') {
      return { action: 'store-only', reason: 'target-gone' };
    }
    return { action: 'deliver', to: id };
  }

  return { action: 'reject', reason: 'bad-target' };
}

export type ExpiryReason =
  | 'queue-timeout' // pending 到期，一直没人认领
  | 'think-timeout' // working 到期，认领了但没进展
  | 'human-timeout' // escalated 到期，人也没答
  | 'gate-shutdown' // Gate 停机
  | 'recovered-overdue' // 重启时发现已超期
  | 'heartbeat-exhausted' // 心跳顺延到顶
  | 'escalated'; // 主动转人工且超时

export interface FallbackOutcome {
  value: string;
  reason: string;
  kind: 'fallback' | 'policy';
}

/**
 * 到期时给什么结论。
 *
 * critical 一律 halt（干净停下并报告），其余按 policy 建议，
 * 无建议则用保守值。这样「永不给错结论」优先于「尽量给个结论」。
 */
export function fallbackFor(
  msg: Message,
  expiry: ExpiryReason,
  policySuggest: { suggested: string | null; confidence: string; reason: string },
): FallbackOutcome {
  if (msg.level === 'critical') {
    return {
      value: 'halt',
      reason: `需你确认（critical ${expiry}）`,
      kind: 'fallback',
    };
  }

  if (policySuggest.suggested === null) {
    return {
      value: msg.level === 'high' ? 'halt' : 'continue',
      reason: `无规则可依（${expiry}），取保守值`,
      kind: 'fallback',
    };
  }

  return {
    value: policySuggest.suggested,
    reason: `规则引擎裁决（${expiry}）${policySuggest.reason ? `：${policySuggest.reason}` : ''}`,
    kind: policySuggest.confidence === 'rule' ? 'policy' : 'fallback',
  };
}

/** 依据当前状态推断超期原因。 */
export function expiryReasonOf(msg: Message): ExpiryReason {
  if (msg.status === 'working') return 'think-timeout';
  if (msg.status === 'escalated') return 'human-timeout';
  return 'queue-timeout';
}

/** 扫出所有已超期、仍处于等待态的消息。 */
export function overdueMessages(s: ProjectedState, now: number): Message[] {
  return [...s.messages.values()].filter(
    (m) =>
      m.requiresReply &&
      (m.status === 'pending' || m.status === 'working' || m.status === 'escalated') &&
      isOverdue(m, now),
  );
}

/**
 * 回信文案。
 *
 * 每条都要能指导调用方「接下来能做什么」，不是只说哪里错了。
 * 空泛的 error 会逼着 Agent 乱猜，猜测的代价通常比等待更高。
 */
export function bouncePayload(reason: 'manager-offline') {
  if (reason === 'manager-offline') {
    return {
      ok: false as const,
      code: 'manager-offline',
      hint: '可自行裁决（wbm reply <id> <答案> --kind self），或用 wbm claim 接管后处理',
    };
  }
  return { ok: false as const, code: reason };
}
