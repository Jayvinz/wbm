/**
 * 通用测试辅助。
 *
 * 这里的每一项都对应一个「我们踩过的坑」：
 * - tmpHome：每个用例独立目录，避免上一条残留影响下一条
 * - mkAsk：构造一条即将超时的 ask，省去手写全部字段
 * - assertNoInvariant：每条用例结束自动校验全局不变式
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { FakeClock } from '../src/core/clock.ts';
import { createMessage } from '../src/core/state.ts';
import { checkAll } from '../src/core/invariants.ts';
import type { Level, Message } from '../src/core/types.ts';
import type { ProjectedState } from '../src/store/projection.ts';
import { emptyState } from '../src/store/projection.ts';

export const homes: string[] = [];

export async function tmpHome(tag = 'wbm'): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), `${tag}-`));
  homes.push(d);
  return d;
}

export async function cleanupHomes(): Promise<void> {
  for (const d of homes.splice(0)) {
    await rm(d, { recursive: true, force: true }).catch(() => {});
  }
}

export { assert };

export function clock(start = 1_700_000_000_000): FakeClock {
  return new FakeClock(start);
}

let seq = 0;

export interface AskOpts {
  level?: Level;
  from?: string;
  to?: 'manager' | string;
  subject?: string;
  body?: string;
  now: number;
}

/** 构造一条 ask。 */
export function mkAsk(o: AskOpts): Message {
  seq += 1;
  return createMessage({
    now: o.now,
    seq,
    fromId: o.from ?? 'sess-a',
    toKind: o.to && o.to !== 'manager' ? 'session' : 'manager',
    toId: o.to && o.to !== 'manager' ? o.to : undefined,
    type: 'ask',
    subject: o.subject ?? '测试请示',
    body: o.body ?? '这样可以吗？',
    level: o.level ?? 'high',
  });
}

export function mkNotify(o: Omit<AskOpts, 'level'> & { level?: Level }): Message {
  seq += 1;
  return createMessage({
    now: o.now,
    seq,
    fromId: o.from ?? 'sess-a',
    toKind: o.to && o.to !== 'manager' ? 'session' : 'manager',
    toId: o.to && o.to !== 'manager' ? o.to : undefined,
    type: 'notify',
    subject: o.subject ?? '通知',
    body: o.body ?? '仅告知',
    level: o.level ?? 'info',
  });
}

/** 断言状态里没有不变式违规。 */
export function assertInvariants(s: ProjectedState): void {
  const p = checkAll(s);
  assert.equal(p.length, 0, `不变式违规：\n${p.join('\n')}`);
}

export function stateWith(...ms: Message[]): ProjectedState {
  const s = emptyState(1_700_000_000_000);
  for (const m of ms) s.messages.set(m.id, m);
  return s;
}
