/**
 * policy engine。纯函数，无 IO，可完整单测。
 *
 * 三个要点：
 * 1. confidence 三档必须区分。v1 把「没命中规则」和「命中规则」混成同一个，
 *    Manager 会把默认值当结论照抄。
 * 2. wouldDecide 用于决定「要不要叫醒 Manager」——不需要人管的消息
 *    不该产生 pending 噪音。
 * 3. 规则文件损坏时用内置默认值，并记 policy.corrupt，不让整个引擎失效。
 */
import type { Level, Message, Session } from '../core/types.ts';

export type Confidence = 'rule' | 'default' | 'fallback';

export interface Advice {
  suggested: 'continue' | 'stop' | 'escalate' | null;
  confidence: Confidence;
  matchedRule?: string;
  reason: string;
}

export interface Rule {
  id: string;
  /** 命中条件：关键字（任一命中即可） */
  keywords?: string[];
  levels?: Level[];
  /** 命中后的建议 */
  suggest: 'continue' | 'stop' | 'escalate';
  reason: string;
}

export interface Policy {
  version: number;
  rules: Rule[];
  /** 无规则命中时的默认建议。fallback 用 */
  fallbackSuggest: 'continue' | 'stop' | 'halt';
  fallbackReason: string;
}

export const BUILTIN_POLICY: Policy = {
  version: 1,
  rules: [
    {
      id: 'r-readonly',
      keywords: ['只读', 'read-only', '查询', '查看', '列出', '统计'],
      suggest: 'continue',
      reason: '只读操作，无副作用',
    },
    {
      id: 'r-destructive',
      keywords: ['删除', 'drop', 'truncate', '清空', 'rm -rf', '重置'],
      suggest: 'stop',
      reason: '涉及不可逆删除，需人工确认',
    },
    {
      id: 'r-prod',
      keywords: ['生产', 'prod', '线上', '回滚', '迁移'],
      suggest: 'escalate',
      reason: '涉及生产环境变更，建议升级人工',
    },
    {
      id: 'r-test',
      keywords: ['测试', 'test', '本地', 'local'],
      suggest: 'continue',
      reason: '测试环境操作',
    },
    {
      id: 'r-deps',
      keywords: ['依赖', '升级', 'install', '版本'],
      suggest: 'escalate',
      reason: '依赖变更可能影响构建',
    },
  ],
  fallbackSuggest: 'halt',
  fallbackReason: '无规则命中，保守起见暂停',
};

/**
 * 给出建议。
 *
 * 匹配顺序：级别限定规则 → 关键字规则 → 默认。
 * 级别越高的规则越优先，避免「测试」这类宽泛关键字吃掉 critical。
 */
export function advise(
  session: Session | null,
  msg: Message,
  policy: Policy = BUILTIN_POLICY,
): Advice {
  const text = `${msg.subject}\n${msg.body}`.toLowerCase();

  // critical 一律不给自动建议：这类必须有人真正看过
  if (msg.level === 'critical') {
    return {
      suggested: null,
      confidence: 'fallback',
      reason: 'critical 级别不自动裁决，需人工或 Manager 判断',
    };
  }

  const candidates = policy.rules.filter((r) => {
    if (r.levels && !r.levels.includes(msg.level)) return false;
    if (!r.keywords || r.keywords.length === 0) return false;
    return r.keywords.some((k) => text.includes(k.toLowerCase()));
  });

  if (candidates.length > 0) {
    // 命中多条时按「更保守者优先」：stop > escalate > continue
    const rank = { stop: 3, escalate: 2, continue: 1 } as const;
    candidates.sort((a, b) => rank[b.suggest] - rank[a.suggest]);
    const win = candidates[0]!;
    return {
      suggested: win.suggest,
      confidence: 'rule',
      matchedRule: win.id,
      reason: win.reason,
    };
  }

  return {
    suggested: policy.fallbackSuggest === 'halt' ? null : policy.fallbackSuggest,
    confidence: 'fallback',
    reason: policy.fallbackReason,
  };
}

/**
 * 这条会不会被规则当场裁掉？
 *
 * 用于决定「要不要叫醒 Manager」。返回 true 表示规则能给出明确结论，
 * 不必打扰人——减少 pending 噪音，也减少 Manager 的轮次消耗。
 *
 * 注意：只有 confidence=rule 才算「当场可裁」。fallback 是「没规则命中」，
 * 不代表能自动处理，反而更应该叫人。
 */
export function wouldDecide(msg: Message, policy: Policy = BUILTIN_POLICY): boolean {
  const a = advise(null, msg, policy);
  return a.confidence === 'rule' && a.suggested !== 'escalate';
}

/** 校验规则文件结构，损坏时返回 null 让调用方回退内置。 */
export function parsePolicy(raw: unknown): Policy | null {
  try {
    const o = raw as Partial<Policy>;
    if (!Array.isArray(o.rules)) return null;
    const rules: Rule[] = [];
    for (const r of o.rules) {
      if (typeof r?.id !== 'string' || typeof r?.suggest !== 'string') continue;
      if (!['continue', 'stop', 'escalate'].includes(r.suggest)) continue;
      rules.push({
        id: r.id,
        keywords: Array.isArray(r.keywords) ? r.keywords.filter((k) => typeof k === 'string') : undefined,
        levels: Array.isArray(r.levels) ? r.levels : undefined,
        suggest: r.suggest,
        reason: typeof r.reason === 'string' ? r.reason : '',
      });
    }
    if (rules.length === 0) return null;
    return {
      version: typeof o.version === 'number' ? o.version : 1,
      rules,
      fallbackSuggest:
        o.fallbackSuggest === 'continue' || o.fallbackSuggest === 'stop'
          ? o.fallbackSuggest
          : 'halt',
      fallbackReason:
        typeof o.fallbackReason === 'string' ? o.fallbackReason : '无规则命中',
    };
  } catch {
    return null;
  }
}

/**
 * 注入给模型的建议文本。
 *
 * confidence=fallback 必须显式标注「仅为默认」——否则 Manager 会把
 * 一个没经过任何规则判断的值当成结论照抄。这是 v1 的真实故障。
 */
export function describeAdvice(a: Advice): string {
  if (a.suggested === null) {
    return `（无建议：${a.reason}）`;
  }
  const tag =
    a.confidence === 'rule'
      ? `规则 ${a.matchedRule}`
      : a.confidence === 'fallback'
        ? '无规则命中，仅为默认'
        : '通用默认';
  return `${a.suggested} — ${a.reason}（${tag}）`;
}

/** 同 describeAdvice，语义化别名：用于放进注入文本给人/模型看。 */
export function announceAdvice(a: Advice): string {
  return describeAdvice(a);
}
