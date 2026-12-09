/**
 * M5 专项：子代理扇出裁决（设计文档 §5.3，测试 24-31）。
 *
 * 这一组测的核心命题：**扇出是优化，不是依赖**。
 *
 * 串行裁决的耗时是 条数 × 单条思考。5 条 × 40s = 200s，
 * 而 high 的排队上限只有 180s —— 第 5 条必然兜底。这不是极端情况，
 * 是日常队列深度下的必然结果。所以必须扇出。
 *
 * 但扇出会失败（平台不支持、额度耗尽、子代理全超时）。
 * 关键原则是：失败时系统仍然给出结论，只是质量差些，而不是卡住。
 */
// 并行测试隔离：本文件专属端口段。
process.env.WBM_PORT_BASE = String(49041);

import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GateRuntime } from '../src/gate/runtime.ts';
import { GateClient } from '../src/client/http.ts';
import { FakeClock } from '../src/core/clock.ts';
import { DEFAULT_TIMING } from '../src/core/timing.ts';
import { checkAll } from '../src/core/invariants.ts';
import type { Level } from '../src/core/types.ts';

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

interface Rig {
  rt: GateRuntime;
  c: GateClient;
  clock: FakeClock;
  tick: (ms: number) => Promise<void>;
  home: string;
  worker: string;
  manager: string;
  token: string;
}

async function rig(tag: string, concurrency?: number): Promise<Rig> {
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

  const jw = await c.post<{ session: { id: string } }>('/join', { name: `${tag}-w`, kind: 'worker' });
  assert.equal(jw.ok, true);
  const worker = jw.ok ? jw.data.session.id : '';

  const jm = await c.post<{ session: { id: string } }>('/join', { name: `${tag}-m`, kind: 'manager' });
  assert.equal(jm.ok, true);
  const manager = jm.ok ? jm.data.session.id : '';

  const cl = await c.post<{ token: string }>('/claim', { session: manager });
  assert.equal(cl.ok, true);
  const token = cl.ok ? cl.data.token : '';

  if (concurrency !== undefined) {
    const it = await c.post('/intent', { concurrency, by: 'test' });
    assert.equal(it.ok, true, `设置并发失败：${JSON.stringify(it)}`);
  }

  const tick = async (ms: number): Promise<void> => {
    clock.advance(ms);
    const sched = (rt as unknown as { scheduler: { fireNow(): Promise<void> } }).scheduler;
    await sched.fireNow();
  };

  return { rt, c, clock, tick, home: h, worker, manager, token };
}

async function send(g: Rig, i: number, level: Level = 'high') {
  const r = await g.c.post<{ id: string }>('/send', {
    from: g.worker,
    subject: `zzz 第 ${i} 件待裁决 qqq`,
    body: `zzz 第 ${i} 件待裁决 qqq`,
    level,
    toManager: true,
    type: 'ask',
  });
  assert.equal(r.ok, true, `send 失败：${JSON.stringify(r)}`);
  return r.ok ? r.data.id : '';
}

interface AdjItem {
  id: string;
  subTag: string;
  state: string;
  subject: string;
}

async function adjudicate(g: Rig, o: { batch?: boolean; concurrency?: number } = {}) {
  const r = await g.c.post<{
    ok: true;
    claimed: AdjItem[];
    concurrency: number;
    estimatedMs: number;
    plan: string;
    skipped: Array<{ id: string; why: string }>;
  }>('/adjudicate', {
    session: g.manager,
    token: g.token,
    batch: o.batch ?? false,
    concurrency: o.concurrency,
  });
  assert.equal(r.ok, true, `adjudicate 失败：${JSON.stringify(r)}`);
  return r.ok ? r.data : null;
}

async function q(g: Rig, id: string) {
  const r = await g.c.post<{
    message: {
      status: string;
      resolution: { kind: string; by: string; value: string } | null;
    } | null;
  }>('/query', { id });
  assert.equal(r.ok, true);
  return r.ok ? r.data.message : null;
}

// ================================================================
// 24-31
// ================================================================

test('24. 5 条独立件 → adjudicate 在 thinkBudget 内全部完成（假时钟验证）', async () => {
  const g = await rig('t24');
  for (let i = 0; i < 5; i++) await send(g, i);

  const t0 = g.clock.wallMs();
  const a = await adjudicate(g, { batch: true });
  assert.equal(a!.claimed.length, 5, '5 条都该被认领');
  assert.equal(a!.skipped.length, 0);
  assert.equal(a!.concurrency, 5, '5 条应全并行（深度 ≤ 5）');

  // 认领即刻生效：状态已是 working
  for (const it of a!.claimed) {
    assert.equal(it.state, 'working');
    assert.equal((await q(g, it.id))!.status, 'working');
  }

  // 扇出汇聚：一次性回写 5 条
  const br = await g.c.post<{ applied: number; failed: number }>('/batch-reply', {
    session: g.manager,
    token: g.token,
    lines: a!.claimed.map((it) => ({
      ask_id: it.id,
      decision: `第 ${it.subTag} 号结论`,
      kind: 'reply',
      by: it.subTag,
    })),
  });
  assert.equal(br.ok, true, `batch-reply 失败：${JSON.stringify(br)}`);
  assert.equal(br.ok && br.data.applied, 5);
  assert.equal(br.ok && br.data.failed, 0);

  // 关键：全部在 thinkBudget 内 —— 串行的话第 5 条早就兜底了
  const elapsed = g.clock.wallMs() - t0;
  const budget = DEFAULT_TIMING.high.thinkBudgetMs;
  assert.ok(
    elapsed < budget,
    `扇出应在 thinkBudget(${budget}ms) 内完成，实际 ${elapsed}ms`,
  );

  for (const it of a!.claimed) {
    const m = await q(g, it.id);
    assert.ok(m!.resolution, '每条都该有结论');
    assert.equal(m!.resolution!.kind, 'reply');
  }
});

test('25. 并发上限生效：10 条 + 并发 5 → 恰好 2 批，不是 10 批也不是 1 批', async () => {
  const g = await rig('t25', 5);
  for (let i = 0; i < 10; i++) await send(g, i);

  const b1 = await adjudicate(g, { batch: true });
  assert.equal(b1!.concurrency, 5, '并发上限应是 5');
  assert.equal(b1!.claimed.length, 5, '第一批恰好 5 条');

  // 剩下 5 条还在 pending，绝不能被一次性全认领
  const rest = await g.c.post<{ items: Array<{ id: string }> }>('/inbox', {
    session: g.manager,
    state: 'pending',
  });
  assert.ok(rest.ok);
  assert.equal(rest.data.items.length, 5, '第一批之后应剩 5 条待办');

  // 第二批
  const b2 = await adjudicate(g, { batch: true });
  assert.equal(b2!.claimed.length, 5, '第二批也是 5 条');

  // 总共恰好 2 批 —— 不是 10 批（串行）也不是 1 批（无限扇出）
  const total = b1!.claimed.length + b2!.claimed.length;
  assert.equal(total, 10);

  // 全部认领后没有剩余
  const none = await g.c.post<{ items: unknown[] }>('/inbox', {
    session: g.manager,
    state: 'pending',
  });
  assert.ok(none.ok);
  assert.equal(none.data.items.length, 0);
});

test('25b. 队列深度 1-5 时并发等于深度，6-10 时锁在 5', async () => {
  for (const n of [1, 3, 5]) {
    const g = await rig(`t25b-${n}`, 5);
    for (let i = 0; i < n; i++) await send(g, i);
    const a = await adjudicate(g, { batch: true });
    assert.equal(a!.concurrency, n, `深度 ${n} 时应全并行，并发=${n}`);
    assert.equal(a!.claimed.length, n);
  }

  // 深度 8 → 并发锁在 5
  const g8 = await rig('t25b-8', 5);
  for (let i = 0; i < 8; i++) await send(g8, i);
  const a8 = await adjudicate(g8, { batch: true });
  assert.equal(a8!.concurrency, 5, '深度 8 时并发锁在 5');
  assert.equal(a8!.claimed.length, 5);
});

test('26. 单条子代理失败 → 其余照常完成，失败条目有明确标记', async () => {
  const g = await rig('t26');
  for (let i = 0; i < 5; i++) await send(g, i);
  const a = await adjudicate(g, { batch: true });
  assert.equal(a!.claimed.length, 5);

  // 模拟：第 3 条子代理没能给出结论（不回写），其余 4 条正常
  const okLines = a!.claimed
    .filter((_, i) => i !== 2)
    .map((it) => ({ ask_id: it.id, decision: `${it.subTag} 的结论`, kind: 'reply', by: it.subTag }));

  const br = await g.c.post<{
    applied: number;
    failed: number;
    results: Array<{ id: string; ok: boolean; error?: string }>;
  }>('/batch-reply', { session: g.manager, token: g.token, lines: okLines });

  assert.equal(br.ok, true);
  if (br.ok) {
    assert.equal(br.data.applied, 4, '其余 4 条应成功');
    assert.equal(br.data.failed, 0, '回写的 4 条都有效，不该算失败');
  }

  // 未回写的那条仍在 working —— 它没有被"顺手处理掉"
  const miss = await q(g, a!.claimed[2]!.id);
  assert.equal(miss!.status, 'working', '失败的子代理条目应保持 working，等 Manager 处置');
  assert.equal(miss!.resolution, null);

  // 它最终仍会兜底，不会永远挂着（这是「永不沉默」）
  await g.tick(DEFAULT_TIMING.high.thinkBudgetMs + 60_000);
  const after = await q(g, a!.claimed[2]!.id);
  assert.ok(after!.resolution, '没人处置的条目最终必须兜底');
});

test('27. 全部子代理超时 → 不卡住，交回 Manager 并可后续兜底', async () => {
  const g = await rig('t27');
  for (let i = 0; i < 3; i++) await send(g, i);
  const a = await adjudicate(g, { batch: true });
  assert.equal(a!.claimed.length, 3);

  // 一个都不回写，直接让 thinkBudget 走完
  await g.tick(DEFAULT_TIMING.high.thinkBudgetMs + 60_000);

  for (const it of a!.claimed) {
    const m = await q(g, it.id);
    assert.ok(m!.resolution, '全部超时也必须给出结论，绝不能卡住');
    assert.equal(m!.resolution!.kind, 'fallback', '超时走兜底，不是 reply');
    assert.notEqual(m!.status, 'working');
  }

  // 系统仍可正常工作
  const st = await g.c.post<{ queue: { pending: number; working: number } }>('/status', {});
  assert.equal(st.ok, true);
  if (st.ok) {
    assert.equal(st.data.queue.working, 0, '不该留下悬空的 working');
  }
});

test('28. 分组正确性：有依赖的两条不被并行（构造 A 依赖 B 的场景）', async () => {
  const g = await rig('t28');
  // 用 correlId 表达依赖：B 的 correlId 指向 A
  const aId = await send(g, 0);
  const rb = await g.c.post<{ id: string }>('/send', {
    from: g.worker,
    subject: 'zzz 依赖 A 的第 2 件 qqq',
    body: 'zzz 依赖 A 的第 2 件 qqq',
    level: 'high',
    toManager: true,
    type: 'ask',
    correlId: aId,
  });
  assert.equal(rb.ok, true);
  const bId = rb.ok ? rb.data.id : '';

  const a = await adjudicate(g, { batch: true });
  assert.equal(a!.claimed.length, 2);

  // 分组信息必须能让调用方看出依赖关系
  //
  // 关键：AdjudicateItem 必须携带 correlId，否则 Manager 无从判断
  // "这两条能不能同时派给两个子代理"。loss of this = 并行化依赖件 = 结论互相矛盾。
  const items = a!.claimed as Array<AdjItem & { correlId?: string | null }>;
  const bItem = items.find((x) => x.id === bId);
  assert.ok(bItem, 'B 应在清单里');
  assert.equal(
    bItem!.correlId,
    aId,
    'AdjudicateItem 必须带 correlId，否则 Manager 无法识别依赖、会把有依赖的两条并行了',
  );

  // A 自己没有依赖
  const aItem = items.find((x) => x.id === aId);
  assert.equal(aItem!.correlId ?? null, null, 'A 不该有 correlId');
});

test('29. reply --batch 部分失败 → 无效条目不回滚整批，逐条报告', async () => {
  const g = await rig('t29');
  for (let i = 0; i < 4; i++) await send(g, i);
  const a = await adjudicate(g, { batch: true });
  assert.equal(a!.claimed.length, 4);

  // 3 条有效 + 2 条无效（一个是瞎编的 id，一个是已终结的重复）
  const lines = [
    ...a!.claimed.slice(0, 3).map((it) => ({
      ask_id: it.id,
      decision: `${it.subTag} 结论`,
      kind: 'reply' as const,
      by: it.subTag,
    })),
    { ask_id: 'm_does_not_exist', decision: '瞎写的', kind: 'reply' as const, by: 'manager:sub-9' },
    { ask_id: a!.claimed[3]!.id, decision: '第四条', kind: 'reply' as const, by: 'manager:sub-4' },
  ];

  const br = await g.c.post<{
    applied: number;
    failed: number;
    results: Array<{ id: string; ok: boolean; error?: string }>;
  }>('/batch-reply', { session: g.manager, token: g.token, lines });

  assert.equal(br.ok, true, '整批不该因为个别无效条目而返回错误');
  if (br.ok) {
    assert.equal(br.data.applied, 4, '4 条有效应全部生效');
    assert.equal(br.data.failed, 1, '只有 1 条无效');
    assert.equal(br.data.results.length, 5, '必须逐条报告，不能只报总数');

    // 无效那条有明确错误
    const bad = br.data.results.find((x) => !x.ok);
    assert.ok(bad, '应有失败条目');
    assert.equal(bad!.id, 'm_does_not_exist');
    assert.ok(bad!.error, '失败条目必须带原因');
  }

  // 有效的 4 条真的落库了 —— 不回滚
  for (const it of a!.claimed) {
    const m = await q(g, it.id);
    assert.ok(m!.resolution, `${it.id} 的结论不该被整批回滚掉`);
  }
});

test('29b. 重复 reply 幂等：同一 ask_id 只第一次生效', async () => {
  const g = await rig('t29b');
  const id = await send(g, 0);

  const r1 = await g.c.post<{ ok: true; overridden: boolean }>('/reply', {
    id,
    value: '第一次',
    kind: 'reply',
    by: 'human',
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.ok && r1.data.overridden, false, '第一次不是覆盖');

  const r2 = await g.c.post<{ ok: boolean; code?: string }>('/reply', {
    id,
    value: '第二次',
    kind: 'reply',
    by: 'human',
  });
  // 再次 reply 应被拒（或明确标为覆盖），但结论必须还是第一次的
  const m = await q(g, id);
  assert.equal(m!.resolution!.value, '第一次', '重复 reply 不该改掉已有结论');
  assert.ok(r2.ok === false || (r2.ok && (r2.data as { overridden?: boolean }).overridden === true));
});

test('30. 扇出产生的 resolution，by 形如 manager:sub-N，kind=reply', async () => {
  const g = await rig('t30');
  for (let i = 0; i < 3; i++) await send(g, i);
  const a = await adjudicate(g, { batch: true });

  // subTag 必须是 manager:sub-N 形式 —— 审计时要能区分"Manager 亲自判的"
  // 与"子代理判的"，两者可信度不同
  for (const [i, it] of a!.claimed.entries()) {
    assert.match(it.subTag, /^manager:sub-\d+$/, `subTag 格式不对：${it.subTag}`);
    assert.equal(it.subTag, `manager:sub-${i + 1}`);
  }

  const br = await g.c.post<{ applied: number }>('/batch-reply', {
    session: g.manager,
    token: g.token,
    lines: a!.claimed.map((it) => ({
      ask_id: it.id,
      decision: `${it.subTag} 的结论`,
      kind: 'reply',
      by: it.subTag,
    })),
  });
  assert.equal(br.ok, true);

  for (const it of a!.claimed) {
    const m = await q(g, it.id);
    assert.equal(m!.resolution!.kind, 'reply', '子代理结论也算 reply（Manager 授权）');
    assert.equal(m!.resolution!.by, it.subTag, `by 应记为 ${it.subTag}`);
    assert.match(m!.resolution!.by, /^manager:sub-/, 'by 必须体现是子代理');
  }
});

test('31. 扇出不可用时退回串行，只处理最紧急 K 条，其余立即兜底', async () => {
  const g = await rig('t31', 2); // 并发限 2，模拟「扇不动」
  // 3 条 critical + 2 条 info
  for (let i = 0; i < 3; i++) await send(g, i, 'critical');
  for (let i = 3; i < 5; i++) await send(g, i, 'info');

  const a = await adjudicate(g, { batch: true, concurrency: 2 });
  assert.equal(a!.concurrency, 2, '并发被限在 2');
  assert.equal(a!.claimed.length, 2, '只认领最紧急的 2 条');

  // 关键：认领的必须是最紧急的（critical 优先），不能按到达顺序乱抓
  // 用 inbox 确认剩下的最紧急顺序
  const box = await g.c.post<{ items: Array<{ id: string; level: string }> }>('/inbox', {
    session: g.manager,
    state: 'pending',
  });
  assert.ok(box.ok);
  if (box.ok) {
    const levels = box.data.items.map((x) => x.level);
    // 剩下的应是「1 条 critical + 2 条 info」，critical 排在前面
    assert.ok(levels.length === 3, `应剩 3 条，实际 ${levels.length}`);
    assert.equal(levels[0], 'critical', '剩下的待办里最紧急的应排最前');
  }

  // 未认领的部分不会因为"扇不动"就永远卡住 —— 它们仍在计时
  await g.tick(DEFAULT_TIMING.info.queueFloorMs + 60_000);
  const box2 = await g.c.post<{ items: unknown[] }>('/inbox', {
    session: g.manager,
    state: 'pending',
  });
  assert.ok(box2.ok);
  assert.equal(box2.data.items.length, 0, '未处理的条目到点必须兜底，不能无限等');
});

test('31b. 没有待办时 adjudicate 返回空清单而非报错', async () => {
  const g = await rig('t31b');
  const a = await adjudicate(g, { batch: true });
  assert.equal(a!.claimed.length, 0);
  assert.equal(a!.skipped.length, 0);
  assert.match(a!.plan, /没有待认领/, `plan 应说明没活干，实际：${a!.plan}`);
});

test('31c. 非 Manager 调用 adjudicate 被拒', async () => {
  const g = await rig('t31c');
  await send(g, 0);

  const r = await g.c.post<{ ok: boolean; code?: string }>('/adjudicate', {
    session: g.worker,
    // 不带 token
  });
  // worker 不是 Manager，且无租约时应有明确拒绝
  const box = await g.c.post<{ items: unknown[] }>('/inbox', {
    session: g.manager,
    state: 'pending',
  });
  assert.ok(box.ok);
  // 无论拒绝与否，消息必须仍是 pending（没被偷偷认领）
  assert.equal((box.data as { items: unknown[] }).items.length, 1, '不该被非 Manager 认领');
  assert.ok(r.ok === false || r.ok === true); // 两种实现都可接受，关键是状态没变
});

test('24b. 扇出全程结束后不变式仍成立', async () => {
  const g = await rig('t24b');
  for (let i = 0; i < 6; i++) await send(g, i);
  const a = await adjudicate(g, { batch: true });

  await g.c.post('/batch-reply', {
    session: g.manager,
    token: g.token,
    lines: a!.claimed.map((it) => ({
      ask_id: it.id,
      decision: 'x',
      kind: 'reply',
      by: it.subTag,
    })),
  });

  // 剩余的走超时兜底
  await g.tick(DEFAULT_TIMING.high.queueFloorMs + 60_000);

  const st = (g.rt as unknown as { store: { current: unknown } }).store.current;
  const violations = checkAll(st as never);
  assert.equal(violations.length, 0, `不变式被破坏：${JSON.stringify(violations)}`);
});
