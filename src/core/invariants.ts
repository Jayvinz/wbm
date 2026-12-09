/**
 * 不变式断言。
 *
 * 设计里的 I1-I8 是「实现必须满足」的承诺，这里把它们变成可执行的检查。
 * 生产环境默认关闭（有性能开销），测试与 doctor 里全开。
 */
import type { Message, Resolution } from './types.ts';
import { checkMessage } from './state.ts';
import type { ProjectedState } from '../store/projection.ts';

export class InvariantError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`不变式被破坏：\n- ${problems.join('\n- ')}`);
    this.name = 'InvariantError';
    this.problems = problems;
  }
}

/** I2/I3 在单条消息上的落实。 */
export function checkOne(m: Message): string[] {
  return checkMessage(m);
}

/**
 * 全局检查。当前覆盖 I2（永不沉默）、I3（永不无限等待）、I5（幂等前提）。
 * I1/I4/I6/I7/I8 需要外部信息，由各自模块的测试覆盖。
 */
export function checkAll(s: ProjectedState): string[] {
  const problems: string[] = [];

  for (const m of s.messages.values()) {
    problems.push(...checkMessage(m));
  }

  // I5：同一消息的裁决历史若存在，第一个必须是 fallback（否则不存在「覆盖」）
  for (const [id, list] of s.overrides) {
    if (list.length > 1) {
      const first = list[0] as Resolution;
      if (first.kind !== 'fallback') {
        problems.push(`I5: ${id} 有 ${list.length} 次裁决，但首次不是 fallback`);
      }
    }
  }

  // 租约自洽：expiresAt 必须晚于 issuedAt
  if (s.lease && s.lease.expiresAt <= s.lease.issuedAt) {
    problems.push(`租约异常：expiresAt <= issuedAt（session=${s.lease.sessionId}）`);
  }

  return problems;
}

export function assertAll(s: ProjectedState): void {
  const p = checkAll(s);
  if (p.length) throw new InvariantError(p);
}

/** 便于测试：开启后每次状态变更都校验（很慢，只用于小规模用例）。 */
let enabled = false;
export function setInvariantChecks(on: boolean): void {
  enabled = on;
}
export function invariantsEnabled(): boolean {
  return enabled;
}
