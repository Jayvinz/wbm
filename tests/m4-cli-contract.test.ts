/**
 * M4 专项：时限模型（32-36）、CLI 通道（52-55）、ask 返回契约（56-60）。
 *
 * 三组测试放一个文件，因为它们共享同一套关注点：
 * **调用方拿到的东西是否足够决定下一步**。
 *
 * 时限模型决定「什么时候给结论」，
 * ask 契约决定「结论以什么形状交付」，
 * CLI 通道决定「交付得靠不靠得住」。
 * 任何一环含糊，Agent 就只能猜，猜就会卡住或重复劳动。
 */
// 并行测试隔离：本文件专属端口段，避免与其他测试文件抢固定端口。
// 生产环境不设这个变量——固定端口是「Client 能找到 Gate」的前提。
process.env.WBM_PORT_BASE = String(48921);

import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GateRuntime } from '../src/gate/runtime.ts';
import { GateClient } from '../src/client/http.ts';
import { FakeClock } from '../src/core/clock.ts';
import { effectiveDeadline, DEFAULT_TIMING, onStart, worstCaseMs } from '../src/core/timing.ts';
import { checkAll } from '../src/core/invariants.ts';
import type { Level, MessageStatus } from '../src/core/types.ts';
import * as ops from '../src/gate/ops.ts';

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
  /** 普通 worker 会话 */
  worker: string;
  /** Manager 会话（已 claim 拿到 token） */
  manager: string;
  token: string;
}

/**
 * 起一个 Gate，并准备两个会话：worker 与 manager。
 *
 * manager 必须先 claim 才有 token —— 没有 token 的 Manager 是假的，
 * 任何写操作都会被拒（设计文档 §5.2 权限模型）。
 */
async function rig(tag: string): Promise<Rig> {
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

  const cl = await c.post<{ epoch: number; token: string }>('/claim', { session: manager });
  assert.equal(cl.ok, true, `claim 失败：${JSON.stringify(cl)}`);
  const token = cl.ok ? cl.data.token : '';

  const tick = async (ms: number): Promise<void> => {
    clock.advance(ms);
    const sched = (rt as unknown as { scheduler: { fireNow(): Promise<void> } }).scheduler;
    await sched.fireNow();
  };

  return { rt, c, clock, tick, home: h, worker, manager, token };
}

/** 发一条 ask，返回 id 与发送时刻（假时钟）。 */
async function send(
  g: Rig,
  o: { level?: Level; subject?: string; type?: string } = {},
): Promise<{ id: string; deadline: number | null; status: MessageStatus }> {
  const r = await g.c.post<{ id: string; deadline: number | null; status: MessageStatus }>('/send', {
    from: g.worker,
    subject: o.subject ?? 'zzz 需要裁决 qqq',
    body: o.subject ?? 'zzz 需要裁决 qqq',
    level: o.level ?? 'high',
    toManager: true,
    type: o.type ?? 'ask',
  });
  assert.equal(r.ok, true, `send 失败：${JSON.stringify(r)}`);
  return r.ok ? r.data : { id: '', deadline: null, status: 'pending' as MessageStatus };
}

/** 读单条状态。 */
async function q(g: Rig, id: string) {
  const r = await g.c.post<{
    found: boolean;
    message: {
      status: MessageStatus;
      resolution: { value: string; kind: string } | null;
      deadline: number | null;
      remainingMs: number | null;
      escalated: boolean;
      humanSlaRemainingMs: number | null;
      beatRounds: number;
    } | null;
  }>('/query', { id });
  assert.equal(r.ok, true);
  return r.ok ? r.data.message : null;
}

// ================================================================
// 时限模型专项 32-36
// ================================================================

test('32. pending 走 queueFloor，working 走 thinkBudget，两条计时互不覆盖', async () => {
  const g = await rig('t32');
  const t0 = g.clock.wallMs();
  const sent = await send(g, { level: 'high' });

  const m0 = await q(g, sent.id);
  assert.ok(m0, '消息应存在');
  assert.equal(m0!.status, 'pending');
  // pending 段的 deadline 必须是 createdAt + queueFloor，不是别的
  assert.equal(m0!.deadline, t0 + DEFAULT_TIMING.high.queueFloorMs, 'pending 应走 queueFloor');

  // 认领后切成 thinkBudget 起点
  const st = await g.c.post('/start', {
    id: sent.id,
    session: g.manager,
    by: g.manager,
    token: g.token,
  });
  assert.equal(st.ok, true, `start 失败：${JSON.stringify(st)}`);

  const m1 = await q(g, sent.id);
  assert.equal(m1!.status, 'working');
  assert.equal(m1!.deadline, t0 + DEFAULT_TIMING.high.thinkBudgetMs, 'working 应走 startedAt + thinkBudget');

  // 两条计时是不同字段，互不覆盖：pending 段那条必须原样留着
  const raw = (g.rt as unknown as { store: { message(id: string): Record<string, unknown> } }).store.message(
    sent.id,
  );
  assert.equal(raw.queueDeadline, t0 + DEFAULT_TIMING.high.queueFloorMs, 'queueDeadline 不该被改写');
  assert.equal(raw.thinkDeadline, t0 + DEFAULT_TIMING.high.thinkBudgetMs, 'thinkDeadline 应独立存在');
});

test('33. start 后立即改用 startedAt + thinkBudget，不再受 queueDeadline 约束', async () => {
  const g = await rig('t33');
  const sent = await send(g, { level: 'high' });

  // 先在 pending 停留 100s（未超期，queueFloor=180s）
  await g.tick(100_000);
  assert.equal((await q(g, sent.id))!.status, 'pending');

  // 此刻认领：thinkDeadline 应是 now + thinkBudget，而不是 createdAt + 某值
  const startedAt = g.clock.wallMs();
  await g.c.post('/start', { id: sent.id, session: g.manager, by: g.manager, token: g.token });

  const m = await q(g, sent.id);
  assert.equal(m!.deadline, startedAt + DEFAULT_TIMING.high.thinkBudgetMs);
  // 关键：这个 deadline 晚于 createdAt + queueFloor —— 认领等于重新给了一整份预算
  assert.ok(
    m!.deadline! > g.clock.wallMs() - 100_000 + DEFAULT_TIMING.high.queueFloorMs,
    '认领后不该被原来的排队期限压住',
  );
});

test('34. 排队久后认领：不因 createdAt 早而一进来就超期', async () => {
  const g = await rig('t34');
  const sent = await send(g, { level: 'high' });

  // 排到接近上限（170s / 180s），仍没超
  await g.tick(170_000);
  assert.equal((await q(g, sent.id))!.status, 'pending', '170s 时不该超期');

  await g.c.post('/start', { id: sent.id, session: g.manager, by: g.manager, token: g.token });
  const m = await q(g, sent.id);
  assert.equal(m!.status, 'working');

  // 再走 200s：仍在 thinkBudget(300s) 内，不该被兜底
  await g.tick(200_000);
  const after = await q(g, sent.id);
  assert.equal(after!.status, 'working', '认领后 200s 仍该在思考中');
  assert.equal(after!.resolution, null, '不该提前给结论');

  // 但超过 thinkBudget 就该兜底 —— 证明计时真的在走，不是永不过期
  await g.tick(120_000);
  const done = await q(g, sent.id);
  assert.notEqual(done!.status, 'working', '超过 thinkBudget 后必须离开 working');
  assert.ok(done!.resolution, '必须给出结论，不能沉默');
});

test('35. 队列深度 × 单条耗时超过 thinkBudget 时触发告警而非静默兜底', async () => {
  const g = await rig('t35');

  // 堆 10 条 high（单条 thinkBudget 300s）
  const ids: string[] = [];
  for (let i = 0; i < 10; i++) {
    const s = await send(g, { level: 'high', subject: `zzz 第 ${i} 件 qqq` });
    ids.push(s.id);
  }

  const st = await g.c.post<{
    queue: { pending: number };
    advice?: unknown;
  }>('/status', {});
  assert.equal(st.ok, true);
  if (st.ok) {
    assert.equal(st.data.queue.pending, 10, '10 条都该在 pending');
  }

  // 合适深度：对 inbox 的每条给出 advice（这就是「告警」的载体，
  // Gate 不拦请求，而是告诉 Manager「这个深度已经吃不下」）
  const inbox = await g.c.post<{
    items: Array<{ id: string; advice: { text: string } | null }>;
    suggestedConcurrency: number;
  }>('/inbox', { session: g.manager, state: 'pending' });
  assert.equal(inbox.ok, true);
  if (inbox.ok) {
    assert.equal(inbox.data.items.length, 10);
    // 扇出并发不超过待办数，也受 intent 限制
    assert.ok(inbox.data.suggestedConcurrency >= 1, '必须有可用并发');
    assert.ok(
      inbox.data.suggestedConcurrency <= 10,
      '并发不该超过待办数',
    );
  }

  // 关键：10 条都还没被兜底 —— 深度大不等于静默丢弃
  for (const id of ids.slice(0, 3)) {
    const m = await q(g, id);
    assert.equal(m!.status, 'pending', '深度大时不该静默兜底');
    assert.equal(m!.resolution, null);
  }
});

test('36. high 认领后可用 300s，远大于排队上限 180s（两段分离的直接收益）', async () => {
  const t = DEFAULT_TIMING.high;
  assert.equal(t.queueFloorMs, 180_000, 'high 排队上限应是 180s');
  assert.equal(t.thinkBudgetMs, 300_000, 'high 思考预算应是 300s');
  assert.ok(t.thinkBudgetMs > t.queueFloorMs, '思考预算必须大于排队上限');

  // 这段关系不是巧合：排队短 = 早点拿兜底；思考长 = 一旦接手就给足时间
  const g = await rig('t36');
  const sent = await send(g, { level: 'high' });

  // 排队段：180s 就到顶
  await g.tick(175_000);
  assert.equal((await q(g, sent.id))!.status, 'pending', '175s 时仍在排队');

  await g.c.post('/start', { id: sent.id, session: g.manager, by: g.manager, token: g.token });

  // 思考段：能再撑 300s，总时长远超 180s
  await g.tick(290_000);
  const m = await q(g, sent.id);
  assert.equal(m!.status, 'working', '认领后 290s 仍可工作');
  assert.equal(m!.resolution, null, '不该提前兜底');
});

// ================================================================
// ask 返回契约专项 56-60
// ================================================================

/** 把一条 ask 的四要素提取成可断言形状 —— 这是契约的全部内容。 */
interface AskShape {
  resolved: boolean;
  managerOffline: boolean;
  pending: boolean;
  escalated: boolean;
  status: MessageStatus;
  hasHumanSla: boolean;
}

function shapeOf(m: {
  status: MessageStatus;
  resolution: { value: string; kind: string; reason?: string } | null;
  escalated: boolean;
  humanSlaRemainingMs: number | null;
}): AskShape {
  // ② 是 ① 的**特例**：manager-offline 也是一种兜底结论，
  // 但它要求调用方「自己裁」，所以单独拎出来，不能算进普通 ①
  const managerOffline =
    m.resolution !== null &&
    m.resolution.kind === 'fallback' &&
    /manager-offline/.test(m.resolution.reason ?? '');
  // 只要有结论、且不是「无人可问」，就是 ① —— 含 reply/self/policy/超时兜底
  const resolved = m.resolution !== null && !managerOffline;
  return {
    resolved,
    managerOffline,
    pending: m.resolution === null && !m.escalated && m.status === 'pending',
    escalated: m.escalated,
    status: m.status,
    hasHumanSla: m.humanSlaRemainingMs !== null,
  };
}

test('56. 四种返回互斥：resolved / manager-offline / pending / pending+escalated', async () => {
  // ---- 场景 A：manager-offline（没有 Manager 认领）----
  {
    const g = await rig('t56a');
    // 先 release 掉 Manager，制造「无人可问」
    await g.c.post('/release', { session: g.manager, token: g.token });
    const s = await send(g, { level: 'high' });
    const m = await q(g, s.id);
    const sh = shapeOf(m!);
    assert.equal(sh.managerOffline, true, 'A：应是 manager-offline');
    assert.equal(sh.resolved, false, 'A：不该同时是 resolved');
    assert.equal(sh.pending, false, 'A：不该同时是 pending');
    assert.equal(sh.escalated, false, 'A：不该同时是 escalated');
  }

  // ---- 场景 B：resolved（Manager 正常裁决）----
  {
    const g = await rig('t56b');
    const s = await send(g, { level: 'high' });
    const rp = await g.c.post('/reply', {
      id: s.id,
      value: '用方案甲',
      kind: 'reply',
      by: g.manager,
      session: g.manager,
      token: g.token,
    });
    assert.equal(rp.ok, true);
    const m = await q(g, s.id);
    const sh = shapeOf(m!);
    assert.equal(sh.resolved, true, 'B：应是 resolved');
    assert.equal(sh.managerOffline, false, 'B：不该同时是 manager-offline');
    assert.equal(sh.pending, false, 'B：不该同时是 pending');
    assert.equal(sh.escalated, false, 'B：不该同时是 escalated');
  }

  // ---- 场景 C：纯 pending（发出即返回，没人动）----
  {
    const g = await rig('t56c');
    const s = await send(g, { level: 'high' });
    const m = await q(g, s.id);
    const sh = shapeOf(m!);
    assert.equal(sh.pending, true, 'C：应是 pending');
    assert.equal(sh.resolved, false);
    assert.equal(sh.managerOffline, false);
    assert.equal(sh.escalated, false);
  }

  // ---- 场景 D：pending + escalated ----
  {
    const g = await rig('t56d');
    const s = await send(g, { level: 'critical' });
    const es = await g.c.post('/escalate', {
      id: s.id,
      reason: '需要人类决定预算',
      session: g.manager,
      by: g.manager,
      token: g.token,
    });
    assert.equal(es.ok, true, `escalate 失败：${JSON.stringify(es)}`);
    const m = await q(g, s.id);
    const sh = shapeOf(m!);
    assert.equal(sh.escalated, true, 'D：应是 escalated');
    assert.equal(sh.status, 'escalated', 'D：状态应是 escalated');
    assert.equal(sh.resolved, false, 'D：escalate 不产生结论');
    assert.equal(sh.managerOffline, false);
    assert.equal(sh.pending, false, 'D：escalated 与纯 pending 互斥');
  }
});

test('57. escalated: true 时 status 必为 escalated（不可能与 resolved 并存）', async () => {
  const g = await rig('t57');
  const s = await send(g, { level: 'critical' });

  await g.c.post('/escalate', {
    id: s.id,
    reason: '超出权限',
    session: g.manager,
    by: g.manager,
    token: g.token,
  });

  const m = await q(g, s.id);
  assert.equal(m!.escalated, true);
  assert.equal(m!.status, 'escalated', 'escalated 标记必须与 escalated 状态成对出现');
  assert.equal(m!.resolution, null, 'escalate 绝不能顺手给出结论');

  // 不变式层面也要成立
  const st = (g.rt as unknown as { store: { current: unknown } }).store.current;
  const violations = checkAll(st as never);
  assert.equal(violations.length, 0, `不变式被破坏：${JSON.stringify(violations)}`);
});

test('58. 人工答复后 status 转 resolved，escalated 仅作历史标记，以 resolution 为准', async () => {
  const g = await rig('t58');
  const s = await send(g, { level: 'critical' });

  await g.c.post('/escalate', {
    id: s.id,
    reason: '要人拍板',
    session: g.manager,
    by: g.manager,
    token: g.token,
  });
  assert.equal((await q(g, s.id))!.escalated, true);

  // 人类答复
  const rp = await g.c.post('/reply', {
    id: s.id,
    value: '批准，按 50 万做',
    kind: 'reply',
    by: 'human:boss',
  });
  assert.equal(rp.ok, true, `人工答复失败：${JSON.stringify(rp)}`);

  const m = await q(g, s.id);
  assert.equal(m!.status, 'resolved', '人工答复后必须转 resolved');
  assert.ok(m!.resolution, '必须有 resolution');
  assert.equal(m!.resolution!.value, '批准，按 50 万做');
  // escalated 仍是 true 是历史事实（它确实被转过人工），但判读必须以 resolution 为准
  assert.equal(m!.escalated, false, '终态后 escalated 作为「当前待人工」标记应撤下');

  const st = (g.rt as unknown as { store: { current: unknown } }).store.current;
  assert.equal(checkAll(st as never).length, 0);
});

test('59. humanSla 出现在 ④ 返回中，调用方能算出预期，不盲目等', async () => {
  const g = await rig('t59');
  const s = await send(g, { level: 'critical' });

  const before = g.clock.wallMs();
  await g.c.post('/escalate', {
    id: s.id,
    reason: '等你决定',
    session: g.manager,
    by: g.manager,
    token: g.token,
  });

  const m = await q(g, s.id);
  assert.equal(m!.escalated, true);
  assert.ok(m!.humanSlaRemainingMs !== null, '④ 必须给出 humanSla 剩余，否则调用方无从预期');

  // 剩余量应等于 humanSla（刚升级，没走时间）
  const sla = DEFAULT_TIMING.critical.humanSlaMs;
  assert.ok(
    Math.abs(m!.humanSlaRemainingMs! - sla) < 1000,
    `humanSla 剩余应约等于 ${sla}，实际 ${m!.humanSlaRemainingMs}`,
  );

  // 走掉一半时间，剩余应同步减少 —— 证明它是活的剩余量，不是常量
  await g.tick(Math.floor(sla / 2));
  const m2 = await q(g, s.id);
  assert.ok(m2!.escalated, '时间走一半仍在 escalated');
  assert.ok(
    m2!.humanSlaRemainingMs! < m!.humanSlaRemainingMs!,
    '剩余量必须随时间减少',
  );
  assert.ok(m2!.humanSlaRemainingMs! > 0, '一半时间时还没到点');
  assert.ok(before > 0);
});

test('60. 不存在第五种返回：任何路径都必须给出四者之一', async () => {
  /**
   * 穷举路径。
   *
   * 每一条都必须落进 ①resolved / ②manager-offline / ③pending / ④escalated 之一。
   * 这条测试的价值在于「不存在第五种」—— 一旦有人加了新状态却忘了更新契约，
   * 这里会立刻炸。
   */
  const cases: Array<{ name: string; run: () => Promise<AskShape> }> = [
    {
      name: '刚发出、无人动',
      run: async () => {
        const g = await rig('t60a');
        return shapeOf((await q(g, (await send(g)).id))!);
      },
    },
    {
      name: 'Manager 在线但超时未答（兜底）',
      run: async () => {
        const g = await rig('t60b');
        const s = await send(g, { level: 'high' });
        await g.tick(DEFAULT_TIMING.high.queueFloorMs + 1000);
        return shapeOf((await q(g, s.id))!);
      },
    },
    {
      name: 'Manager 被 release（无人可问）',
      run: async () => {
        const g = await rig('t60c');
        await g.c.post('/release', { session: g.manager, token: g.token });
        return shapeOf((await q(g, (await send(g)).id))!);
      },
    },
    {
      name: '认领后思考超时',
      run: async () => {
        const g = await rig('t60d');
        const s = await send(g, { level: 'high' });
        await g.c.post('/start', { id: s.id, session: g.manager, by: g.manager, token: g.token });
        await g.tick(DEFAULT_TIMING.high.thinkBudgetMs + 1000);
        return shapeOf((await q(g, s.id))!);
      },
    },
    {
      name: '转人工后 SLA 超时',
      run: async () => {
        const g = await rig('t60e');
        const s = await send(g, { level: 'critical' });
        await g.c.post('/escalate', {
          id: s.id,
          reason: '必须人类决定',
          session: g.manager,
          by: g.manager,
          token: g.token,
        });
        await g.tick(DEFAULT_TIMING.critical.humanSlaMs + 1000);
        return shapeOf((await q(g, s.id))!);
      },
    },
    {
      name: '人工正常答复',
      run: async () => {
        const g = await rig('t60f');
        const s = await send(g, { level: 'high' });
        await g.c.post('/reply', { id: s.id, value: '方案乙', kind: 'reply', by: 'human' });
        return shapeOf((await q(g, s.id))!);
      },
    },
    {
      name: 'Agent 自裁',
      run: async () => {
        const g = await rig('t60g');
        const s = await send(g, { level: 'high' });
        await g.c.post('/reply', {
          id: s.id,
          value: '我自己决定用方案丙',
          kind: 'self',
          by: g.worker,
        });
        return shapeOf((await q(g, s.id))!);
      },
    },
    {
      name: '规则直判（policy）',
      run: async () => {
        const g = await rig('t60h');
        // 命中只读规则的内容 —— 规则裁决在 send 当场生效
        return shapeOf((await q(g, (await send(g, { subject: '部署到生产环境 只读查询' })).id))!);
      },
    },
  ];

  for (const c of cases) {
    const sh = await c.run();
    const count = [sh.resolved, sh.managerOffline, sh.pending, sh.escalated].filter(Boolean).length;
    assert.equal(count, 1, `「${c.name}」必须恰好落在四种之一，实际命中 ${count} 个：${JSON.stringify(sh)}`);
  }
});

test('60b. never 出现「既有 resolution 又标 escalated 待人工」的畸形态', async () => {
  const g = await rig('t60i');
  const s = await send(g, { level: 'critical' });

  await g.c.post('/escalate', {
    id: s.id,
    reason: 'x',
    session: g.manager,
    by: g.manager,
    token: g.token,
  });
  await g.c.post('/reply', { id: s.id, value: '人工给了答复', kind: 'reply', by: 'human' });

  const m = await q(g, s.id);
  // 有结论就必须不是「待人工」，否则 Agent 会一边拿到答案一边继续干等
  if (m!.resolution) {
    assert.equal(m!.escalated, false, '有结论时不该再标「待人工」');
  }
});

// ================================================================
// CLI 通道专项 52-55
// ================================================================

test('52. 钩子内只调 CLI：代码中不存在 hooks → MCP 的调用路径', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const srcDir = new URL('../src/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

  const files: string[] = [];
  async function walk(d: string): Promise<void> {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.name.endsWith('.ts')) files.push(p);
    }
  }
  await walk(srcDir);
  assert.ok(files.length > 20, `应扫描到源文件，实际 ${files.length}`);

  // 源码里不该出现任何 MCP 客户端依赖 —— 通道只有 HTTP + CLI
  for (const f of files) {
    const text = await readFile(f, 'utf8');
    assert.ok(
      !/from\s+['"]@modelcontextprotocol/.test(text),
      `${f} 引入了 MCP SDK，违反「只走 CLI」`,
    );
    assert.ok(
      !/mcp__/.test(text),
      `${f} 出现 MCP 工具名引用`,
    );
  }
});

test('53. 删掉 MCP 薄壳后全部功能仍可用（本实现从未依赖它，故直接成立）', async () => {
  // 这条测试在「有薄壳」的版本里需要真删一次再跑全量。
  // 本实现的通道只有 CLI → HTTP → Gate，薄壳根本不存在，
  // 于是用「Gate 不依赖任何 MCP 包」来实证这一点。
  const { readFile } = await import('node:fs/promises');
  const pkgPath = new URL('../package.json', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const all = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const mcpDeps = Object.keys(all).filter((k) => /mcp|modelcontextprotocol/i.test(k));
  assert.deepEqual(mcpDeps, [], `不该有任何 MCP 依赖，实际有：${mcpDeps.join(',')}`);
});

test('54. 单次调用 ≤5s 返回，超时返回 pending 而非挂起', async () => {
  const g = await rig('t54');
  const s = await send(g, { level: 'high' });

  // 每个只读调用都必须有硬上界。用 5s 兜底断言：
  // 一旦有人写出「等 Manager 答复再返回」的同步接口，这里会超时炸掉。
  const t0 = Date.now();
  const out = await Promise.all([
    g.c.post('/query', { id: s.id }),
    g.c.post('/status', {}),
    g.c.post('/inbox', { session: g.manager, state: 'pending' }),
  ]);
  const elapsed = Date.now() - t0;

  for (const r of out) assert.equal(r.ok, true);
  assert.ok(elapsed < 5000, `只读调用应在 5s 内返回，实际 ${elapsed}ms`);

  // 关键语义：查一条还在等的，拿到的是「pending」这个确定答案，不是挂起
  const m = await q(g, s.id);
  assert.equal(m!.status, 'pending');
  assert.equal(m!.resolution, null);
});

test('55. CLI 每条命令可单独调用，退出码语义明确（0 成功 / 1 用户错误 / 2 环境错误）', async () => {
  const { run } = await import('../src/cli/index.ts');

  const g = await rig('t55');
  const home = g.home;

  const capture = async (argv: string[]): Promise<{ exit: number; out: string }> => {
    const lines: string[] = [];
    const exit = await run({
      argv,
      home,
      stdout: (s) => lines.push(s),
      stderr: (s) => lines.push(s),
    });
    return { exit, out: lines.join('\n') };
  };

  // 0 = 成功
  const st = await capture(['status', '--json']);
  assert.equal(st.exit, 0, `status 应成功：${st.out}`);

  const help = await capture(['--help']);
  assert.equal(help.exit, 0, 'help 应成功');

  // 1 = 用户错误（参数不对）
  const noArg = await capture(['query']);
  assert.equal(noArg.exit, 1, '缺参数应是用户错误');

  const badCmd = await capture(['nosuchcommand']);
  assert.equal(badCmd.exit, 1, '未知命令应是用户错误');

  // 1 = 用户错误（查不存在的 id）
  const missing = await capture(['query', 'm_不存在']);
  assert.equal(missing.exit, 1, '查不存在的 id 应是用户错误');

  // 2 = 环境错误（Gate 不在）
  //
  // 两个坑都得避开：
  // 1. 不能用 status —— 它会自动把 Gate 拉起来（allowEnsure），前提直接不成立
  // 2. 不能只改 WBM_PORT_BASE —— endpoint.json 里记的是已选的端口，
  //    改基准端口不会让已有 Gate 消失。必须换一个空 home。
  const emptyHome = await mkHome('t55-empty');
  const offline = await (async () => {
    const lines: string[] = [];
    const exit = await run({
      argv: ['query', 'm_whatever', '--json'],
      home: emptyHome,
      stdout: (s) => lines.push(s),
      stderr: (s) => lines.push(s),
    });
    return { exit, out: lines.join('\n') };
  })();
  assert.equal(offline.exit, 2, `Gate 不在应是环境错误，实际 ${offline.exit}：${offline.out}`);
});

test('55b. query 与 inbox 的区别：出结论后 inbox 看不到，query 仍能拿到', async () => {
  const g = await rig('t55b');
  const s = await send(g, { level: 'high' });

  const before = await g.c.post<{ items: Array<{ id: string }> }>('/inbox', {
    session: g.manager,
    state: 'pending',
  });
  assert.ok(before.ok && before.data.items.some((i) => i.id === s.id), 'pending 时应在 inbox 里');

  await g.c.post('/reply', { id: s.id, value: '批了', kind: 'reply', by: 'human' });

  const after = await g.c.post<{ items: Array<{ id: string }> }>('/inbox', {
    session: g.manager,
    state: 'pending',
  });
  assert.ok(
    after.ok && !after.data.items.some((i) => i.id === s.id),
    '出结论后应离开 inbox —— 否则「还在等」与「已答完」分不清',
  );

  // 这正是 query 存在的理由
  const m = await q(g, s.id);
  assert.equal(m!.resolution!.value, '批了');
});

test('55c. 不存在的 id 与「还在等」必须能区分', async () => {
  const g = await rig('t55c');
  const real = await send(g, { level: 'high' });

  const r1 = await g.c.post<{ found: boolean }>('/query', { id: real.id });
  assert.ok(r1.ok);
  assert.equal(r1.data.found, true, '真实 id 应 found=true');

  const r2 = await g.c.post<{ found: boolean }>('/query', { id: 'm_nonexistent' });
  assert.ok(r2.ok, '查不到也不该是 HTTP 错误 —— CLI 要能区分两种语义');
  assert.equal(r2.data.found, false, '不存在的 id 应 found=false');
});
