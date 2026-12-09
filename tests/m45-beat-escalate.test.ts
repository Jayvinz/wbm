/**
 * M4.5 专项：心跳（37-43）与 critical 出口 /escalate（44-51）。
 *
 * 这一组测的是「认领之后的时序」。M3 管的是「没人管时怎么办」，
 * 这里管的是「有人在管时，时间怎么算、什么时候交出去、交出去后还能不能收回」。
 *
 * 核心张力：Manager 需要时间思考，但不能无限占用。
 * 心跳是「再给我一点」的机制，escalate 是「我答不了，交出去」的机制。
 * 两者都必须有硬上界（beatMaxRounds / humanSla），否则就是无限阻塞。
 */
// 并行测试隔离：本文件专属端口段。
process.env.WBM_PORT_BASE = String(48981);

import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GateRuntime } from '../src/gate/runtime.ts';
import { GateClient, errorCodeOf, httpErrorBody } from '../src/client/http.ts';
import { FakeClock } from '../src/core/clock.ts';
import { BEAT_MIN_INTERVAL_MS, DEFAULT_TIMING } from '../src/core/timing.ts';
import { applyBeat } from '../src/core/state.ts';
import { checkAll } from '../src/core/invariants.ts';
import { createMessage } from '../src/core/state.ts';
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

interface Rig {
  rt: GateRuntime;
  c: GateClient;
  clock: FakeClock;
  tick: (ms: number) => Promise<void>;
  home: string;
  worker: string;
  manager: string;
  token: string;
  /** 另一个 Manager 候选，用于冒充测试 */
  other: string;
  otherToken: string;
}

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

  const cl = await c.post<{ token: string }>('/claim', { session: manager });
  assert.equal(cl.ok, true);
  const token = cl.ok ? cl.data.token : '';

  const jo = await c.post<{ session: { id: string } }>('/join', { name: `${tag}-o`, kind: 'manager' });
  const other = jo.ok ? jo.data.session.id : '';

  const tick = async (ms: number): Promise<void> => {
    clock.advance(ms);
    const sched = (rt as unknown as { scheduler: { fireNow(): Promise<void> } }).scheduler;
    await sched.fireNow();
  };

  return { rt, c, clock, tick, home: h, worker, manager, token, other, otherToken: '' };
}

async function send(g: Rig, level: Level = 'high', subject = 'zzz 需要裁决 qqq') {
  const r = await g.c.post<{ id: string; deadline: number | null }>('/send', {
    from: g.worker,
    subject,
    body: subject,
    level,
    toManager: true,
    type: 'ask',
  });
  assert.equal(r.ok, true, `send 失败：${JSON.stringify(r)}`);
  return r.ok ? r.data : { id: '', deadline: null };
}

async function startId(g: Rig, id: string, actor = { sid: g.manager, token: g.token }) {
  return g.c.post<{ ok: true; deadline: number | null; remainingMs: number | null }>('/start', {
    ids: [id],
    session: actor.sid,
    by: actor.sid,
    token: actor.token,
  });
}

async function beat(
  g: Rig,
  id: string,
  o: { sid?: string; token?: string; asHuman?: boolean; progress?: string } = {},
) {
  return g.c.post<{
    ok: true;
    status: string;
    deadline: number | null;
    remainingMs: number | null;
  }>('/beat', {
    id,
    session: o.sid ?? g.manager,
    by: o.sid ?? g.manager,
    token: o.token ?? g.token,
    asHuman: o.asHuman ?? false,
    progress: o.progress,
  });
}

async function q(g: Rig, id: string) {
  const r = await g.c.post<{
    message: {
      status: string;
      resolution: { kind: string; value: string } | null;
      escalated: boolean;
      deadline: number | null;
      humanSlaRemainingMs: number | null;
      beatRounds: number;
    } | null;
  }>('/query', { id });
  assert.equal(r.ok, true);
  return r.ok ? r.data.message : null;
}

/** 造一条纯内存消息，用于直接测 applyBeat 的分支（不需要 Gate）。 */
function memMsg(o: { status?: string; startedBy?: string; level?: Level } = {}): Message {
  const sess: Session = {
    id: 's1',
    name: 's1',
    kind: 'manager',
    state: 'idle',
    policy: 'agent',
    joinedAt: 1000,
    lastSeenAt: 1000,
    pid: null,
    cwd: null,
  };
  // CreateInput 的形状是 { fromId, toKind }，不是嵌套的 { from, to }。
  // 传错不会在运行时炸（多余字段被忽略），只是 fromId 变 undefined。
  const m = createMessage({
    id: 'm_test',
    fromId: 's1',
    toKind: 'manager',
    type: 'ask',
    subject: 'parked',
    body: 'parked',
    level: o.level ?? 'high',
    now: 1000,
    seq: 1,
  });
  return {
    ...m,
    status: (o.status ?? 'working') as Message['status'],
    startedAt: 1000,
    startedBy: o.startedBy ?? sess.id,
    thinkDeadline: 1000 + DEFAULT_TIMING.high.thinkBudgetMs,
  };
}

// ================================================================
// 心跳专项 37-43
// ================================================================

test('37. beat 只在 working 有效；对 pending 发心跳被明确拒绝', async () => {
  const g = await rig('t37');
  const s = await send(g, 'high');

  // pending 状态直接心跳
  const r = await beat(g, s.id);
  assert.equal(r.ok, false, 'pending 下心跳必须被拒');
  if (!r.ok) {
    const code = errorCodeOf(r);
    assert.equal(code, 'beat-rejected', `应报 beat-rejected，实际 ${code}`);
    // 关键：hint 必须指向「先 start」，而不是含糊的「无效」
    const hint = httpErrorBody(r)?.hint ?? '';
    assert.ok(/start/.test(hint), `hint 应引导去 start，实际：${hint}`);
  }

  // 认领后就能心跳（先等过最小间隔）
  await startId(g, s.id);
  await g.tick(BEAT_MIN_INTERVAL_MS + 100);
  const r2 = await beat(g, s.id);
  assert.equal(r2.ok, true, `working 下心跳应成功：${JSON.stringify(r2)}`);
});

test('38. beat 需当前租约 token，冒充者被拒并记 manager.rejected', async () => {
  const g = await rig('t38');
  const s = await send(g, 'high');
  await startId(g, s.id);
  await g.tick(BEAT_MIN_INTERVAL_MS + 100);

  // 错误 token
  const r = await beat(g, s.id, { sid: g.other, token: 'bogus-token-xxx' });
  assert.equal(r.ok, false, '错 token 必须被拒');

  // 无 token 的冒充者
  const r2 = await beat(g, s.id, { sid: g.other, token: '' });
  // 无 token 时是「非 Manager 路径」，但 startedBy 是 manager，所以会被 onBeat 的归属检查拦住
  assert.equal(r2.ok, false, '不是认领者不能心跳');

  // 有拒绝事件留痕
  const { Journal } = await import('../src/store/journal.ts');
  const { paths } = await import('../src/core/paths.ts');
  const j = new Journal({ dir: paths(g.home).journal });
  await j.open();
  const evs = await j.readAll();
  await j.close();
  assert.ok(
    evs.some((e) => e.type === 'manager.rejected'),
    `应记录 manager.rejected，实际事件：${evs.map((e) => e.type).join(',')}`,
  );

  // 状态没被改动
  assert.equal((await q(g, s.id))!.status, 'working');
});

test('39. 心跳间隔 < minInterval(10s) 被忽略，不刷计时、不计次', async () => {
  const g = await rig('t39');
  const s = await send(g, 'high');
  await startId(g, s.id);
  const d0 = (await q(g, s.id))!.deadline;

  // 立刻心跳：太频繁
  const r = await beat(g, s.id);
  assert.equal(r.ok, false, '10s 内的心跳应被忽略');
  if (!r.ok) {
    const code = errorCodeOf(r);
    // 必须是 too-soon 而不是含糊的 beat-rejected，
    // 否则用户会误以为自己没认领，去重复 start
    assert.equal(code, 'beat-too-soon', `应报 beat-too-soon，实际 ${code}`);
  }

  const after = await q(g, s.id);
  assert.equal(after!.deadline, d0, '被忽略的心跳不该推进 deadline');
  assert.equal(after!.beatRounds, 0, '被忽略的心跳不该计次');

  // 走过最小间隔后可以成功
  await g.tick(BEAT_MIN_INTERVAL_MS + 100);
  const r2 = await beat(g, s.id);
  assert.equal(r2.ok, true);
  const ok2 = await q(g, s.id);
  assert.equal(ok2!.beatRounds, 1)!;
  assert.ok(ok2!.deadline! > d0!, '成功的心跳必须真的顺延');
});

test('40. 单次顺延 60s；顺延 6 次后到顶，第 7 次无效且记 ask.heartbeat-exhausted', async () => {
  const g = await rig('t40');
  const s = await send(g, 'high');
  await startId(g, s.id);

  const t = DEFAULT_TIMING.high;
  let prev = (await q(g, s.id))!.deadline!;

  for (let i = 0; i < t.beatMaxRounds; i++) {
    await g.tick(BEAT_MIN_INTERVAL_MS + 100);
    const r = await beat(g, s.id);
    assert.equal(r.ok, true, `第 ${i + 1} 次心跳应成功：${JSON.stringify(r)}`);
    const cur = (await q(g, s.id))!.deadline!;
    assert.equal(
      cur - prev,
      t.beatExtensionMs,
      `第 ${i + 1} 次应顺延 ${t.beatExtensionMs}ms，实际 ${cur - prev}`,
    );
    prev = cur;
  }

  assert.equal((await q(g, s.id))!.beatRounds, t.beatMaxRounds);

  // 第 7 次
  await g.tick(BEAT_MIN_INTERVAL_MS + 100);
  const r = await beat(g, s.id);
  assert.equal(r.ok, false, '到顶后心跳必须无效');
  if (!r.ok) {
    assert.equal(errorCodeOf(r), 'heartbeat-exhausted');
  }

  const { Journal } = await import('../src/store/journal.ts');
  const { paths } = await import('../src/core/paths.ts');
  const j = new Journal({ dir: paths(g.home).journal });
  await j.open();
  const evs = await j.readAll();
  await j.close();
  assert.ok(
    evs.some((e) => e.type === 'ask.heartbeat-exhausted'),
    '到顶必须记 ask.heartbeat-exhausted —— 这是「某条裁决失控」的信号',
  );
});

test('41. 心跳顺延有绝对天花板，不会无限续命', async () => {
  const g = await rig('t41');
  const s = await send(g, 'high');
  await startId(g, s.id);
  const started = (await q(g, s.id))!.deadline!;

  const t = DEFAULT_TIMING.high;
  // 疯狂心跳 20 次（远超 maxRounds）
  for (let i = 0; i < 20; i++) {
    await g.tick(BEAT_MIN_INTERVAL_MS + 50);
    await beat(g, s.id);
  }

  const d = (await q(g, s.id))!.deadline!;
  const ceiling = started + t.beatMaxRounds * t.beatExtensionMs;
  assert.equal(d, ceiling, `deadline 必须停在绝对天花板上（${ceiling}），实际 ${d}`);

  // 天花板仍有限：到点必须兜底
  await g.tick(t.beatMaxRounds * t.beatExtensionMs + t.thinkBudgetMs + 5000);
  const after = await q(g, s.id);
  assert.ok(after!.resolution, '天花板之后必须给出结论，不能永远续命');
  assert.notEqual(after!.status, 'working');
});

test('42. 心跳中断（thinkDeadline 到且无新心跳）→ 兜底，kind=fallback', async () => {
  const g = await rig('t42');
  const s = await send(g, 'high');
  await startId(g, s.id);

  // 只心跳一次，然后停手
  await g.tick(BEAT_MIN_INTERVAL_MS + 100);
  await beat(g, s.id);

  // 走到 thinkDeadline 之后
  await g.tick(DEFAULT_TIMING.high.thinkBudgetMs + 100_000);
  const m = await q(g, s.id);
  assert.ok(m!.resolution, '超时必须兜底');
  assert.equal(m!.resolution!.kind, 'fallback', '心跳中断走的是兜底，不是 reply');
});

test('43. 崩溃恢复：working 状态按 startedAt + thinkBudget 与最后一次心跳取大', async () => {
  const g = await rig('t43');
  const s = await send(g, 'high');
  await startId(g, s.id);
  await g.tick(BEAT_MIN_INTERVAL_MS + 100);
  await beat(g, s.id);

  const before = await q(g, s.id);
  assert.equal(before!.status, 'working');
  const beforeDeadline = before!.deadline;

  // 直接测 recover()，不走 rt.stop()。
  //
  // 这两者语义完全不同，早先在这里踩过：
  // - rt.stop() 是**优雅停机**，§3.7 要求「挂起的 ask 全部兜底」，
  //   于是 working 被终结成 expired —— 它证明不了恢复能力
  // - recover() 才是**崩溃后**的路径：进程没了、journal 还在
  // 要验恢复，必须模拟后者。前者另有专门的用例（见 43c）。
  const { recover } = await import('../src/store/recovery.ts');
  const { Journal } = await import('../src/store/journal.ts');
  const { SnapshotStore } = await import('../src/store/snapshot.ts');
  const { paths } = await import('../src/core/paths.ts');

  const p = paths(g.home);
  const journal = new Journal({ dir: p.journal });
  await journal.open();
  // 构造参数是**快照文件的路径**，不是目录对象。
  // 传对象不会抛错，只是路径变成 '[object Object]'，读出来永远是空快照 ——
  // 那会让这个用例看似通过，却什么都没验证到。
  const snap = SnapshotStore.in(g.home);
  const expired: string[] = [];
  const rep = await recover({
    journal,
    snapshot: snap,
    now: g.clock.wallMs(),
    expire: async (id: string) => {
      expired.push(id);
    },
  });
  await journal.close();

  const m = rep.state.messages.get(s.id);
  assert.ok(m, '恢复后消息必须还在');
  assert.equal(m!.status, 'working', 'working 状态必须被恢复（未超期）');
  // Message 上没有 beatRounds 字段，心跳次数只记在 heartbeat.round。
  assert.equal(m!.heartbeat?.round, 1, '心跳次数必须被恢复');
  // deadline 与崩溃前一致：心跳已落盘，「取大」的结果就是它
  const d =
    m!.status === 'working' ? m!.thinkDeadline : null;
  assert.equal(d, beforeDeadline, `恢复后 deadline 应等于心跳后的值，实际 ${d} vs ${beforeDeadline}`);
  assert.deepEqual(expired, [], '未超期的条不该被兜底');
});

test('43c. 优雅停机是「交还结论」，与崩溃恢复是两条路', async () => {
  const g = await rig('t43c');
  const s = await send(g, 'high');
  await startId(g, s.id);

  // 优雅停机：§3.7 要求所有挂起项立刻兜底，绝不留悬空
  await g.rt.stop('test-graceful');

  const { Journal } = await import('../src/store/journal.ts');
  const { paths } = await import('../src/core/paths.ts');
  const { replay } = await import('../src/store/projection.ts');

  const j = new Journal({ dir: paths(g.home).journal });
  await j.open();
  const evs = await j.readAll();
  await j.close();

  const st = replay(evs, g.clock.wallMs());
  const m = st.messages.get(s.id);
  assert.ok(m, '消息应还在 journal 里');
  assert.notEqual(m!.status, 'working', '优雅停机后不该有 working 悬空');
  assert.ok(m!.resolution, '停机必须给出结论 —— 这是「永不沉默」的最后一道');

  // 这个结论必须是「停机」语义，不能伪装成正常裁决
  const res = m!.resolution as { kind: string; reason?: string; value: string };
  assert.equal(res.kind, 'fallback');
  assert.ok(
    /停机|shutdown|test-graceful/.test(res.reason ?? ''),
    `reason 应体现停机，实际：${res.reason}`,
  );
});

test('43b. applyBeat 纯函数分支：三种拒绝原因不混淆', () => {
  const t = DEFAULT_TIMING.high;

  // not-working
  const a = applyBeat(memMsg({ status: 'pending' }), 's1', 2000);
  assert.equal(a.accepted, false);
  assert.equal(a.reason, 'not-working');

  // not-mine
  const b = applyBeat(memMsg({ status: 'working', startedBy: 'someone-else' }), 's1', 2000);
  assert.equal(b.accepted, false);
  assert.equal(b.reason, 'not-mine');

  // too-soon：刚 start 就心跳（参照点是 startedAt）
  const fresh = memMsg({ status: 'working', startedBy: 's1' });
  const c = applyBeat(fresh, 's1', 1000 + 1000); // 只过了 1s
  assert.equal(c.accepted, false);
  assert.equal(c.reason, 'too-soon');
  assert.ok((c.retryInMs ?? 0) > 0, 'too-soon 必须给出还要等多久');

  // 过了最小间隔就接受
  const d = applyBeat(fresh, 's1', 1000 + BEAT_MIN_INTERVAL_MS + 1);
  assert.equal(d.accepted, true, `过了间隔应接受，实际 ${JSON.stringify(d.reason)}`);
  assert.equal(d.message.heartbeat!.round, 1);
  assert.equal(
    d.message.thinkDeadline,
    1000 + t.thinkBudgetMs + t.beatExtensionMs,
    '顺延是追加，不是从现在起算',
  );
});

// ================================================================
// critical 出口专项 44-51
// ================================================================

test('44. escalate 不产生 resolution，只把状态转 escalated 并记事件', async () => {
  const g = await rig('t44');
  const s = await send(g, 'critical');

  const r = await g.c.post<{ ok: true; status: string }>('/escalate', {
    id: s.id,
    reason: '需要人类拍板预算',
    session: g.manager,
    by: g.manager,
    token: g.token,
  });
  assert.equal(r.ok, true, `escalate 失败：${JSON.stringify(r)}`);

  const m = await q(g, s.id);
  assert.equal(m!.status, 'escalated');
  assert.equal(m!.resolution, null, 'escalate 绝不能顺手给结论');
  assert.equal(m!.escalated, true);

  const { Journal } = await import('../src/store/journal.ts');
  const { paths } = await import('../src/core/paths.ts');
  const j = new Journal({ dir: paths(g.home).journal });
  await j.open();
  const evs = await j.readAll();
  await j.close();
  assert.ok(evs.some((e) => e.type === 'ask.escalated'), '必须记 ask.escalated 事件');
});

test('45. 发送方收到的回信是 status: escalated + humanSla，不是 resolved', async () => {
  const g = await rig('t45');
  const s = await send(g, 'critical');
  await g.c.post('/escalate', {
    id: s.id,
    reason: '要人决定',
    session: g.manager,
    by: g.manager,
    token: g.token,
  });

  const m = await q(g, s.id);
  assert.equal(m!.status, 'escalated', '不能报 resolved');
  assert.equal(m!.resolution, null, '不能给结论');
  assert.ok(m!.humanSlaRemainingMs !== null, '必须给出 humanSla，让发送方算得出预期');
  assert.ok(m!.humanSlaRemainingMs! > 0);
});

test('46. escalated 状态下 Agent 心跳无效（已交出去，不该继续占）', async () => {
  const g = await rig('t46');
  const s = await send(g, 'critical');
  await startId(g, s.id);
  await g.tick(BEAT_MIN_INTERVAL_MS + 100);

  await g.c.post('/escalate', {
    id: s.id,
    reason: '答不了',
    session: g.manager,
    by: g.manager,
    token: g.token,
  });

  await g.tick(BEAT_MIN_INTERVAL_MS + 100);
  const r = await beat(g, s.id);
  assert.equal(r.ok, false, 'escalated 下 Agent 心跳必须无效');

  const m = await q(g, s.id);
  assert.equal(m!.status, 'escalated', '状态不该因为无效心跳而变');
});

test('47. 人工 reply 是 escalated 的正常出口，kind=reply', async () => {
  const g = await rig('t47');
  const s = await send(g, 'critical');
  await g.c.post('/escalate', {
    id: s.id,
    reason: '要人决定',
    session: g.manager,
    by: g.manager,
    token: g.token,
  });

  const r = await g.c.post('/reply', {
    id: s.id,
    value: '批准',
    kind: 'reply',
    by: 'human:boss',
  });
  assert.equal(r.ok, true, `人工答复失败：${JSON.stringify(r)}`);

  const m = await q(g, s.id);
  assert.equal(m!.status, 'resolved');
  assert.equal(m!.resolution!.kind, 'reply');
  assert.equal(m!.resolution!.value, '批准');
});

test('48. humanSla 到点 → 兜底，reason 区分 human-timeout', async () => {
  const g = await rig('t48');
  const s = await send(g, 'critical');
  await g.c.post('/escalate', {
    id: s.id,
    reason: '没人理',
    session: g.manager,
    by: g.manager,
    token: g.token,
  });

  await g.tick(DEFAULT_TIMING.critical.humanSlaMs + 5000);

  const m = await q(g, s.id);
  assert.ok(m!.resolution, 'humanSla 到点必须兜底，不能永远等人');
  assert.notEqual(m!.status, 'escalated', '不能停在 escalated');

  // 兜底理由要与「心跳中断」区分 —— 否则排查时根本看不出是哪种失效
  const res = m!.resolution as { kind: string; reason?: string };
  assert.equal(res.kind, 'fallback');
  assert.ok(
    /human/i.test(res.reason ?? ''),
    `reason 应体现是人工超时，实际：${res.reason}`,
  );
});

test('49. Agent 可从 escalated 收回（start 再次认领）回到 working', async () => {
  const g = await rig('t49');
  const s = await send(g, 'critical');
  await g.c.post('/escalate', {
    id: s.id,
    reason: '先交出去',
    session: g.manager,
    by: g.manager,
    token: g.token,
  });
  assert.equal((await q(g, s.id))!.status, 'escalated');

  // 重新认领
  const r = await startId(g, s.id);
  assert.equal(r.ok, true, `从 escalated 重新认领应成功：${JSON.stringify(r)}`);

  const m = await q(g, s.id);
  assert.equal(m!.status, 'working', '应回到 working');
  assert.equal(m!.escalated, false, '重新认领后不该再标「待人工」');
  assert.ok(m!.resolution === null, '收回不等于有结论');
});

test('50. beat --as human 可顺延 humanSla', async () => {
  const g = await rig('t50');
  const s = await send(g, 'critical');
  await g.c.post('/escalate', {
    id: s.id,
    reason: '等人类',
    session: g.manager,
    by: g.manager,
    token: g.token,
  });

  const before = (await q(g, s.id))!.humanSlaRemainingMs!;

  const r = await beat(g, s.id, { asHuman: true });
  assert.equal(r.ok, true, `人工顺延应成功：${JSON.stringify(r)}`);

  const after = (await q(g, s.id))!.humanSlaRemainingMs!;
  assert.ok(after > before, `人工顺延必须延长 humanSla：${before} → ${after}`);
});

test('50b. beat --as human 对非 escalated 消息被拒', async () => {
  const g = await rig('t50b');
  const s = await send(g, 'high');
  await startId(g, s.id);

  const r = await beat(g, s.id, { asHuman: true });
  assert.equal(r.ok, false, '非 escalated 不该接受人工顺延');
  if (!r.ok) {
    assert.equal(errorCodeOf(r), 'not-escalated');
  }
});

test('51. 非 Manager（无有效租约）调用 escalate 被拒', async () => {
  const g = await rig('t51');
  const s = await send(g, 'critical');

  // 无 token
  const r1 = await g.c.post('/escalate', {
    id: s.id,
    reason: '冒充',
    session: g.other,
    by: g.other,
  });
  assert.equal(r1.ok, false, '无 token 不能 escalate');

  // 错 token
  const r2 = await g.c.post('/escalate', {
    id: s.id,
    reason: '冒充',
    session: g.other,
    by: g.other,
    token: 'wrong-token',
  });
  assert.equal(r2.ok, false, '错 token 不能 escalate');

  // 状态没被动过
  assert.equal((await q(g, s.id))!.status, 'pending', '拒绝的操作不该改状态');

  // 留痕
  const { Journal } = await import('../src/store/journal.ts');
  const { paths } = await import('../src/core/paths.ts');
  const j = new Journal({ dir: paths(g.home).journal });
  await j.open();
  const evs = await j.readAll();
  await j.close();
  assert.ok(evs.some((e) => e.type === 'manager.rejected'), '应记 manager.rejected');
});

test('51b. 全程结束后不变式仍成立', async () => {
  const g = await rig('t51b');
  const a = await send(g, 'high');
  const b = await send(g, 'critical');
  const c = await send(g, 'info');

  await startId(g, a.id);
  await g.c.post('/escalate', {
    id: b.id,
    reason: 'x',
    session: g.manager,
    by: g.manager,
    token: g.token,
  });
  await g.c.post('/reply', { id: c.id, value: 'y', kind: 'reply', by: 'human' });

  const st = (g.rt as unknown as { store: { current: unknown } }).store.current;
  const violations = checkAll(st as never);
  assert.equal(violations.length, 0, `不变式被破坏：${JSON.stringify(violations)}`);
});
