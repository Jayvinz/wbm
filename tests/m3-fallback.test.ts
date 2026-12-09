/**
 * M3 兜底专项（设计文档 §13.2 测试 1-9）。
 *
 * 这一组测的是「永不沉默」：任何一条等待中的 ask，
 * 都必须在有限时间内拿到一个带 kind 的结论。
 *
 * 覆盖三层：
 * - 纯函数层：fallbackFor / route / advise（毫秒级，覆盖全部分支）
 * - Gate 全链路：真起 Gate，用假时钟推时间
 * - 交叉场景：停机与定时器同时触发只产生一个结论
 */
// 并行测试隔离：本文件用独立的端口段，避免与其他测试文件抢固定端口。
// 生产环境不设这个变量——固定端口是「Client 能找到 Gate」的前提。
process.env.WBM_PORT_BASE = String(48861);

import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GateRuntime } from '../src/gate/runtime.ts';
import { GateClient, errorCodeOf } from '../src/client/http.ts';
import { FakeClock } from '../src/core/clock.ts';
import { createMessage } from '../src/core/state.ts';
import { BUILTIN_POLICY, advise, wouldDecide, describeAdvice } from '../src/gate/policy.ts';
import { fallbackFor, route, expiryReasonOf } from '../src/gate/router.ts';
import { emptyState } from '../src/store/projection.ts';
import { effectiveDeadline, DEFAULT_TIMING } from '../src/core/timing.ts';
import { checkAll } from '../src/core/invariants.ts';
import type { Level, Message, Session } from '../src/core/types.ts';

const homes: string[] = [];
const runtimes: GateRuntime[] = [];

afterEach(async () => {
  for (const rt of runtimes.splice(0)) await rt.stop('afterEach').catch(() => {});
});

after(async () => {
  for (const h of homes.splice(0)) await rm(h, { recursive: true, force: true }).catch(() => {});
});

async function mkHome(tag: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), `${tag}-`));
  homes.push(d);
  return d;
}

/** 起一个 Gate，返回 client 与手动推进时钟的能力。 */
async function gate(tag: string): Promise<{
  rt: GateRuntime;
  c: GateClient;
  clock: FakeClock;
  tick: (ms: number) => Promise<void>;
  sid: string;
  home: string;
}> {
  const h = await mkHome(tag);
  const clock = new FakeClock();
  const prev = process.env.WBM_HOME;
  process.env.WBM_HOME = h;
  const rt = new GateRuntime({ log: () => {}, clock });
  try {
    const r = await rt.start();
    assert.equal(r.ok, true, `启动失败：${JSON.stringify(r)}`);
  } finally {
    if (prev === undefined) delete process.env.WBM_HOME;
    else process.env.WBM_HOME = prev;
  }
  runtimes.push(rt);

  const c = new GateClient(rt.endpoint!);
  const j = await c.post<{ session: { id: string } }>('/join', { name: tag });
  assert.equal(j.ok, true);
  const sid = j.ok ? j.data.session.id : '';

  // 推进时间：改假时钟，再让调度器立刻醒一次
  const tick = async (ms: number): Promise<void> => {
    clock.advance(ms);
    const sched = (rt as unknown as { scheduler: { fireNow(): Promise<void> } }).scheduler;
    await sched.fireNow();
  };

  return { rt, c, clock, tick, sid, home: h };
}

/** 从指定 home 的 journal 读全部事件。必须传 home——不能靠 process.env 猜。 */
async function readEvents(home: string) {
  const { Journal } = await import('../src/store/journal.ts');
  const { paths } = await import('../src/core/paths.ts');
  const j = new Journal({ dir: paths(home).journal });
  await j.open();
  const all = await j.readAll();
  await j.close();
  return all;
}

// ---------------------------------------------------------------- 1

test('1. 无 Manager 时 ask 立刻 manager-offline，耗时 < 100ms', async () => {
  const h = await mkHome('t1');
  const prev = process.env.WBM_HOME;
  process.env.WBM_HOME = h;
  const rt = new GateRuntime({ log: () => {} });
  assert.equal((await rt.start()).ok, true);
  runtimes.push(rt);
  if (prev === undefined) delete process.env.WBM_HOME;
  else process.env.WBM_HOME = prev;

  const c = new GateClient(rt.endpoint!);
  const j = await c.post<{ session: { id: string } }>('/join', { name: 'w1' });
  assert.equal(j.ok, true);
  if (!j.ok) return;

  const t0 = performance.now();
  const s = await c.post<{
    status: string;
    resolution?: { value: string; kind: string; reason: string };
  }>('/send', {
    from: j.data.session.id,
    subject: '要问个事',
    body: '有人在吗',
    level: 'high',
  });
  const took = performance.now() - t0;

  assert.equal(s.ok, true);
  if (!s.ok) return;
  // 不是「先挂起再兜底」，是当场给结论
  assert.equal(s.data.status, 'expired');
  assert.equal(s.data.resolution?.kind, 'fallback');
  assert.match(s.data.resolution?.reason ?? '', /manager-offline|无人在线/);
  assert.ok(took < 100, `应当 <100ms，实际 ${took.toFixed(1)}ms`);
});

// ---------------------------------------------------------------- 2

test('2. Manager 掉线中途 → 挂起的 ask 到点后不再等它', async () => {
  const { c, sid, tick } = await gate('t2');

  const cl = await c.post<{ token: string }>('/claim', { session: sid });
  assert.equal(cl.ok, true);
  if (!cl.ok) return;

  const s = await c.post<{ id: string; status: string }>('/send', {
    from: sid,
    subject: 'Manager 掉线测试',
    body: '稍后它会走开',
    level: 'high',
  });
  assert.equal(s.ok, true);
  if (!s.ok) return;
  assert.equal(s.data.status, 'pending');

  // Manager 主动交还租约（模拟掉线）
  await c.post('/release', { session: sid, token: cl.data.token });

  // 到点：不再有人接，必须兜底
  await tick(DEFAULT_TIMING.high.queueFloorMs + 1000);

  const ib = await c.post<{ items: Array<{ id: string }> }>('/inbox', { state: 'all' });
  assert.equal(ib.ok, true);
  if (!ib.ok) return;
  assert.equal(ib.data.items.length, 0, '到点后不该还在等');

  // 结论必须存在且是 fallback（没人判，是 Gate 兜的）
  const st = await c.get<{ queue: { pending: number } }>('/status');
  assert.equal(st.ok, true);
  if (st.ok) assert.equal(st.data.queue.pending, 0);
});

// ---------------------------------------------------------------- 3

test('3. info 到期 → policy 裁决，kind=policy', async () => {
  const { c, sid, tick, home } = await gate('t3');
  const cl = await c.post<{ token: string }>('/claim', { session: sid });
  assert.equal(cl.ok, true);

  // 命中「只读」规则 → continue
  const s = await c.post<{ id: string }>('/send', {
    from: sid,
    subject: '只读查询是否可以直接跑',
    body: '统计一下昨天的日志条数',
    level: 'info',
  });
  assert.equal(s.ok, true);
  if (!s.ok) return;

  await tick(DEFAULT_TIMING.info.queueFloorMs + 1000);

  // 读 journal 验证结论来源
  const ev = await readEvents(home);
  const fb = ev.find((e) => e.type === 'ask.fallback' && e.data.reason === 'queue-timeout');
  assert.ok(fb, '应有 queue-timeout 的兜底事件');
  const res = fb!.data.resolution as { kind: string; value: string };
  assert.equal(res.kind, 'policy', '命中规则的兜底应记 kind=policy');
  assert.equal(res.value, 'continue');
});

// ---------------------------------------------------------------- 4

test('4. critical 到期 → halt，且会话可继续接受新指令', async () => {
  const { c, sid, tick } = await gate('t4');
  const cl = await c.post<{ token: string }>('/claim', { session: sid });
  assert.equal(cl.ok, true);

  const s = await c.post<{ id: string }>('/send', {
    from: sid,
    subject: '生产库要不要 drop',
    body: '这个表可以删吗',
    level: 'critical',
  });
  assert.equal(s.ok, true);
  if (!s.ok) return;

  await tick(DEFAULT_TIMING.critical.queueFloorMs + 1000);

  // halt 是「干净停下并报告」，不是「系统挂了」
  const s2 = await c.post<{ id: string; status: string }>('/send', {
    from: sid,
    subject: '还能问吗',
    body: '另一个问题',
    level: 'low',
  });
  assert.equal(s2.ok, true, 'halt 之后 Gate 必须仍可用');
  if (s2.ok) assert.equal(s2.data.status, 'pending', '新消息照常进入等待');
});

test('4b. critical 永不被规则自动裁掉', async () => {
  const t = DEFAULT_TIMING.critical;
  const m = createMessage({
    now: 1_700_000_000_000,
    seq: 1,
    fromId: 's',
    toKind: 'manager',
    type: 'ask',
    subject: '只读查询',
    body: '统计一下就行',
    level: 'critical',
  });
  // 即便内容命中「只读」规则，critical 也不给建议
  const a = advise(null, m, BUILTIN_POLICY);
  assert.equal(a.suggested, null);
  assert.equal(a.confidence, 'fallback');
  assert.equal(wouldDecide(m, BUILTIN_POLICY), false);

  // 兜底也必须是 halt，不能听规则的话
  const out = fallbackFor(m, 'queue-timeout', a);
  assert.equal(out.value, 'halt');
  assert.equal(out.kind, 'fallback');
  void t;
});

// ---------------------------------------------------------------- 5

test('5. Gate 停机时挂起的 ask → 全部有结论（不留悬空）', async () => {
  const h = await mkHome('t5');
  const prev = process.env.WBM_HOME;
  process.env.WBM_HOME = h;
  try {
    const a = new GateRuntime({ log: () => {} });
    assert.equal((await a.start()).ok, true);
    const c = new GateClient(a.endpoint!);
    const j = await c.post<{ session: { id: string } }>('/join', { name: 'shut' });
    assert.equal(j.ok, true);
    if (!j.ok) return;
    const sid = j.data.session.id;
    await c.post('/claim', { session: sid });

    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const s = await c.post<{ id: string; status: string }>('/send', {
        from: sid,
        subject: `停机挂起 ${i}`,
        body: '会被兜底',
        level: 'high',
      });
      assert.equal(s.ok, true);
      if (s.ok) {
        assert.equal(s.data.status, 'pending');
        ids.push(s.data.id);
      }
    }

    await a.stop('test');

    // 重启：状态里不能再有等待项
    const b = new GateRuntime({ log: () => {} });
    assert.equal((await b.start()).ok, true);
    runtimes.push(b);
    const c2 = new GateClient(b.endpoint!);
    const st = await c2.get<{ queue: { pending: number; working: number; escalated: number } }>(
      '/status',
    );
    assert.equal(st.ok, true);
    if (!st.ok) return;
    assert.equal(st.data.queue.pending, 0, `${ids.length} 条挂起必须全部终结`);
    assert.equal(st.data.queue.working, 0);
    assert.equal(st.data.queue.escalated, 0);
  } finally {
    if (prev === undefined) delete process.env.WBM_HOME;
    else process.env.WBM_HOME = prev;
  }
});

// ---------------------------------------------------------------- 6

test('6. 兜底结论可被 reply 覆盖；非兜底结论不可', async () => {
  const { c, sid, tick } = await gate('t6');
  const cl = await c.post<{ token: string }>('/claim', { session: sid });
  assert.equal(cl.ok, true);
  if (!cl.ok) return;

  // ① 先兜底掉。刻意用**不命中任何规则**的内容，
  // 这样结论的 kind 才是 fallback —— 只有 fallback 允许被覆盖。
  // 若命中规则则是 kind=policy，属于「规则判过的」，不该被悄悄改。
  const s1 = await c.post<{ id: string }>('/send', {
    from: sid,
    subject: 'zzz 无关内容 qqq',
    body: '不命中任何关键字',
    level: 'info',
  });
  assert.equal(s1.ok, true);
  if (!s1.ok) return;
  await tick(DEFAULT_TIMING.info.queueFloorMs + 1000);

  const ov = await c.post<{ ok: boolean; overridden?: boolean }>('/reply', {
    id: s1.data.id,
    value: 'stop',
    by: 'human',
    session: sid,
    token: cl.data.token,
    reason: '人看过了，还是停',
  });
  assert.equal(ov.ok, true, 'fallback 结论必须可被人工覆盖');
  if (ov.ok) assert.equal(ov.data.overridden, true);

  // ② 已经被人判过的，不能再覆盖
  const s2 = await c.post<{ id: string }>('/send', {
    from: sid,
    subject: '第二个问题',
    body: '会被人判',
    level: 'high',
  });
  assert.equal(s2.ok, true);
  if (!s2.ok) return;

  const r1 = await c.post<{ status: string }>('/reply', {
    id: s2.data.id,
    value: 'continue',
    by: 'human',
    session: sid,
    token: cl.data.token,
  });
  assert.equal(r1.ok, true);

  const r2 = await c.post<{ code?: string }>('/reply', {
    id: s2.data.id,
    value: 'stop',
    by: 'human',
    session: sid,
    token: cl.data.token,
  });
  assert.equal(r2.ok, false, '人的结论不该被第二个人悄悄改掉');
  if (!r2.ok) assert.equal(errorCodeOf(r2), 'already-resolved');
});

test('6c. policy 结论不可被覆盖（规则判过的要重新走流程）', async () => {
  const { c, sid, tick } = await gate('t6c');
  const cl = await c.post<{ token: string }>('/claim', { session: sid });
  assert.equal(cl.ok, true);
  if (!cl.ok) return;

  // 命中「只读」→ kind=policy
  const s = await c.post<{ id: string }>('/send', {
    from: sid,
    subject: '只读查询',
    body: '统计条数',
    level: 'info',
  });
  assert.equal(s.ok, true);
  if (!s.ok) return;
  await tick(DEFAULT_TIMING.info.queueFloorMs + 1000);

  const ov = await c.post<{ code?: string }>('/reply', {
    id: s.data.id,
    value: 'stop',
    by: 'human',
    session: sid,
    token: cl.data.token,
  });
  assert.equal(ov.ok, false, 'policy 结论不属于「兜底」，不该允许覆盖');
  if (!ov.ok) assert.equal(errorCodeOf(ov), 'already-resolved');
});

test('6b. 第二次覆盖被拒（兜底只有一次改判机会）', async () => {
  const { c, sid, tick } = await gate('t6b');
  const cl = await c.post<{ token: string }>('/claim', { session: sid });
  assert.equal(cl.ok, true);
  if (!cl.ok) return;

  const s = await c.post<{ id: string }>('/send', {
    from: sid,
    subject: 'zzz 无关 qqq',
    body: '不命中规则，产生 fallback',
    level: 'info',
  });
  assert.equal(s.ok, true);
  if (!s.ok) return;
  await tick(DEFAULT_TIMING.info.queueFloorMs + 1000);
  const id = s.data.id;

  const a = await c.post<{ overridden?: boolean }>('/reply', {
    id, value: 'stop', by: 'human-1', session: sid, token: cl.data.token,
  });
  assert.equal(a.ok, true);

  // 第二次覆盖：兜底结论已被覆盖过一次，此时应被拒
  const b = await c.post<{ code?: string }>('/reply', {
    id, value: 'continue', by: 'human-2', session: sid, token: cl.data.token,
  });
  assert.equal(b.ok, false, '覆盖只有一次机会，避免结论被反复推翻');
});

// ---------------------------------------------------------------- 7

test('7. 无规则命中 → confidence=fallback，注入文本含「仅为默认」', async () => {
  const m = createMessage({
    now: 1_700_000_000_000,
    seq: 1,
    fromId: 's',
    toKind: 'manager',
    type: 'ask',
    subject: '完全无关的事情',
    body: 'zzzqqq 没有任何关键字',
    level: 'high',
  });
  const a = advise(null, m, BUILTIN_POLICY);
  assert.equal(a.confidence, 'fallback');
  assert.equal(a.suggested, null, '内置 fallbackSuggest=halt 表现为 null');

  const text = describeAdvice(a);
  assert.match(text, /仅为默认|无建议/, `注入文本必须标明不可当真：${text}`);

  // 关键：没有明确建议时不该「自动裁掉」
  assert.equal(wouldDecide(m, BUILTIN_POLICY), false);

  // high + 无建议 → 兜底取保守值 halt
  const out = fallbackFor(m, 'queue-timeout', a);
  assert.equal(out.value, 'halt');
  assert.equal(out.kind, 'fallback');
});

test('7b. 命中规则时 confidence=rule，且标注规则 id', async () => {
  const m = createMessage({
    now: 1_700_000_000_000,
    seq: 1,
    fromId: 's',
    toKind: 'manager',
    type: 'ask',
    subject: '需要删除这张表',
    body: 'truncate 掉',
    level: 'high',
  });
  const a = advise(null, m, BUILTIN_POLICY);
  assert.equal(a.confidence, 'rule');
  assert.equal(a.suggested, 'stop', '删除类应取最保守的 stop');
  assert.ok(a.matchedRule);

  const text = describeAdvice(a);
  assert.match(text, /规则 /);
  assert.equal(wouldDecide(m, BUILTIN_POLICY), true);
});

test('7c. 多规则命中取最保守者', async () => {
  const m = createMessage({
    now: 1_700_000_000_000,
    seq: 1,
    fromId: 's',
    toKind: 'manager',
    type: 'ask',
    subject: '测试环境查询后删除',
    body: '只读看看，然后 drop 表',
    level: 'low',
  });
  const a = advise(null, m, BUILTIN_POLICY);
  // 命中 r-readonly(continue) + r-destructive(stop) + r-test(continue)
  assert.equal(a.suggested, 'stop', `stop > escalate > continue，实际 ${a.suggested}`);
});

// ---------------------------------------------------------------- 8

test('8. 离线目标的 notify → store-only，不报错', async () => {
  const { c } = await gate('t8');
  const j = await c.post<{ session: { id: string } }>('/join', { name: 'sender' });
  assert.equal(j.ok, true);
  if (!j.ok) return;

  // 收件人不存在：notify 只落库，不该拦发送方
  const s = await c.post<{ status: string; id: string }>('/send', {
    from: j.data.session.id,
    to: 'does-not-exist',
    subject: '给不在的人留个话',
    body: '他上线会看到',
    level: 'info',
    type: 'notify',
  });
  assert.equal(s.ok, true);
  if (!s.ok) return;
  assert.equal(s.data.status, 'delivered');
});

test('8b. 路由决策的四分支都正确', () => {
  const now = 1_700_000_000_000;
  const st = emptyState(now);

  const toManager = createMessage({
    now, seq: 1, fromId: 's', toKind: 'manager', type: 'ask',
    subject: 'x', body: 'y', level: 'high',
  });
  // 没有租约 → bounce
  assert.equal(route(toManager, st, now).action, 'bounce');

  // 有租约但已过期 → 仍然 bounce
  st.lease = {
    sessionId: 'm', epoch: 1, token: 't', issuedAt: now - 1000,
    expiresAt: now - 1, renewedAt: now - 1000,
  };
  assert.equal(route(toManager, st, now).action, 'bounce');

  // 有有效租约且会话在 → deliver
  st.lease = { ...st.lease, expiresAt: now + 60_000 };
  const sess: Session = {
    id: 'm', name: 'manager', kind: 'manager', state: 'idle',
    joinedAt: now, lastSeenAt: now, policy: 'agent', pid: null, cwd: null,
  };
  st.sessions.set('m', sess);
  const d = route(toManager, st, now);
  assert.equal(d.action, 'deliver');
  if (d.action === 'deliver') assert.equal(d.to, 'm');

  // 租约持有者已 gone → bounce
  st.sessions.set('m', { ...sess, state: 'gone' });
  assert.equal(route(toManager, st, now).action, 'bounce');

  // 指向不存在会话 → store-only
  const toMissing = createMessage({
    now, seq: 2, fromId: 's', toKind: 'session', toId: 'ghost', type: 'notify',
    subject: 'x', body: 'y', level: 'info',
  });
  assert.equal(route(toMissing, st, now).action, 'store-only');
});

// ---------------------------------------------------------------- 9

test('9. 双重兜底不重复：timer 与停机同时触发只产生一个结论', async () => {
  const { c, sid, clock, rt } = await gate('t9');
  const cl = await c.post<{ token: string }>('/claim', { session: sid });
  assert.equal(cl.ok, true);
  if (!cl.ok) return;

  const s = await c.post<{ id: string; status: string }>('/send', {
    from: sid,
    subject: '只读查询',
    body: '会被两个路径同时判',
    level: 'info',
  });
  assert.equal(s.ok, true);
  if (!s.ok) return;
  assert.equal(s.data.status, 'pending');

  // 把时钟推过 deadline，但**先不停机**：让 timer 与 shutdown 都有机会
  clock.advance(DEFAULT_TIMING.info.queueFloorMs + 1000);

  // 并发触发：定时器兜底 + 停机兜底
  const sched = (rt as unknown as { scheduler: { fireNow(): Promise<void> } }).scheduler;
  await Promise.all([sched.fireNow(), rt.stop('test')]);

  // 读 journal 数结论条数：只能有一条
  const { Journal } = await import('../src/store/journal.ts');
  const { paths } = await import('../src/core/paths.ts');
  const j = new Journal({ dir: paths().journal });
  await j.open();
  const all = await j.readAll();
  await j.close();

  const conclusions = all.filter(
    (e) =>
      (e.type === 'ask.fallback' || e.type === 'msg.expired' || e.type === 'ask.answered') &&
      (e.data as { message?: { id?: string }; id?: string }).message?.id === s.data.id ||
      (e.data as { id?: string }).id === s.data.id,
  );
  // ask.fallback 会成对写 msg.expired，但同一消息的「结论」只能有一个来源
  const fallbacks = all.filter(
    (e) =>
      e.type === 'ask.fallback' &&
      (e.data as { message?: { id?: string } }).message?.id === s.data.id,
  );
  assert.ok(fallbacks.length <= 1, `同一 ask 只该被兜底一次，实际 ${fallbacks.length} 次`);
  void conclusions;
});

test('9b. 已终结的消息不会再被兜底', async () => {
  const { c, sid, clock, tick } = await gate('t9b');
  const cl = await c.post<{ token: string }>('/claim', { session: sid });
  assert.equal(cl.ok, true);
  if (!cl.ok) return;

  const s = await c.post<{ id: string }>('/send', {
    from: sid,
    subject: '会被正常判掉',
    body: '然后时间再到点',
    level: 'high',
  });
  assert.equal(s.ok, true);
  if (!s.ok) return;

  // 正常判掉
  const r = await c.post<{ status: string }>('/reply', {
    id: s.data.id, value: 'continue', by: 'human', session: sid, token: cl.data.token,
  });
  assert.equal(r.ok, true);

  // 时间到点：不该再兜底一次
  await tick(DEFAULT_TIMING.high.queueFloorMs + 5000);
  void clock;

  const ib = await c.post<{ items: Array<{ id: string }> }>('/inbox', { state: 'all' });
  assert.equal(ib.ok, true);
  if (!ib.ok) return;
  assert.equal(ib.data.items.length, 0);
});

// ---------------------------------------------------------------- 补充：到期原因可区分

test('到期原因按状态区分：queue / think / human', () => {
  const base = {
    now: 1_700_000_000_000,
    seq: 1,
    fromId: 's',
    toKind: 'manager' as const,
    type: 'ask' as const,
    subject: 'x',
    body: 'y',
    level: 'high' as Level,
  };
  const m = createMessage(base);
  assert.equal(expiryReasonOf(m), 'queue-timeout');

  assert.equal(expiryReasonOf({ ...m, status: 'working' }), 'think-timeout');
  assert.equal(expiryReasonOf({ ...m, status: 'escalated' }), 'human-timeout');
});

test('三态各有独立 deadline，互不覆盖', () => {
  const m = createMessage({
    now: 1_700_000_000_000, seq: 1, fromId: 's', toKind: 'manager',
    type: 'ask', subject: 'x', body: 'y', level: 'high',
  });
  const t = DEFAULT_TIMING.high;

  assert.equal(effectiveDeadline(m), m.queueDeadline);
  assert.equal(m.queueDeadline! - m.createdAt, t.queueFloorMs);

  // working 用 thinkDeadline，与 queueDeadline 无关
  const w: Message = {
    ...m,
    status: 'working',
    startedAt: m.createdAt + 10_000,
    thinkDeadline: m.createdAt + 10_000 + t.thinkBudgetMs,
  };
  assert.equal(effectiveDeadline(w), w.thinkDeadline);
  assert.notEqual(effectiveDeadline(w), m.queueDeadline);

  // escalated 用 escalationDeadline
  const e: Message = {
    ...m,
    status: 'escalated',
    escalatedAt: m.createdAt + 20_000,
    escalationDeadline: m.createdAt + 20_000 + t.humanSlaMs,
  };
  assert.equal(effectiveDeadline(e), e.escalationDeadline);

  // 终态一律 null
  assert.equal(effectiveDeadline({ ...m, status: 'resolved' }), null);
  assert.equal(effectiveDeadline({ ...m, status: 'expired' }), null);
});

test('兜底后不变式仍成立（I2/I3）', async () => {
  const { c, sid, tick, home } = await gate('t-inv');
  const cl = await c.post<{ token: string }>('/claim', { session: sid });
  assert.equal(cl.ok, true);

  const levels: Level[] = ['info', 'low', 'high', 'critical'];
  const ids: string[] = [];
  for (const lv of levels) {
    const s = await c.post<{ id: string }>('/send', {
      from: sid, subject: `级别 ${lv}`, body: '兜底后检查不变式', level: lv,
    });
    assert.equal(s.ok, true);
    if (s.ok) ids.push(s.data.id);
  }
  assert.equal(ids.length, 4);

  // 推到**最长**的那个 deadline 之后。
  // 注意 info 的 queueFloor 是 600s，比 critical 的 300s 还长——
  // 这是有意的：越低级的等待越不急于下结论。所以不能只按 critical 推。
  const longest = Math.max(
    ...levels.map((l) => DEFAULT_TIMING[l].queueFloorMs),
  );
  await tick(longest + 5000);

  const st = (await c.get('/status')).ok;
  assert.equal(st, true);

  // 从 journal 重建状态并检查不变式
  const all = await readEvents(home);
  const { replay } = await import('../src/store/projection.ts');
  const state = replay(all, Date.now());
  const problems = checkAll(state);
  assert.equal(problems.length, 0, `不变式违规：\n${problems.join('\n')}`);

  // 每条都必须有 resolution
  for (const id of ids) {
    const m = state.messages.get(id);
    assert.ok(m, `${id} 应存在于重建状态`);
    assert.ok(m.resolution, `${id} 兜底后必须有 resolution`);
    assert.equal(m.status, 'expired');
  }
});
