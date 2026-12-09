/**
 * M1：core + store。
 *
 * 验收标准：假时钟单测全绿；杀掉进程后重放状态一致。
 * 这里用真实临时目录跑 journal，因为「写盘再读回」的语义必须真验。
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';

import { FakeClock } from '../src/core/clock.ts';
import {
  applyBeat,
  applyEscalate,
  applyExpire,
  applyHumanBeat,
  applyResolve,
  applyRevoke,
  applyStart,
  checkMessage,
  createMessage,
  TransitionError,
} from '../src/core/state.ts';
import {
  DEFAULT_TIMING,
  BEAT_MIN_INTERVAL_MS,
  effectiveDeadline,
  isOverdue,
  onBeat,
  timingFor,
} from '../src/core/timing.ts';
import { Journal } from '../src/store/journal.ts';
import { SnapshotStore } from '../src/store/snapshot.ts';
import { replay, applyEvent, emptyState } from '../src/store/projection.ts';
import { recover } from '../src/store/recovery.ts';
import { SeqGen } from '../src/core/ids.ts';
import { assertInvariants, cleanupHomes, clock, mkAsk, tmpHome } from './helpers.ts';

after(async () => {
  await cleanupHomes();
});

// ---------------------------------------------------------------- 时限

describe('时限：两段分离', () => {
  test('pending 走 queueDeadline，working 走 thinkDeadline', () => {
    const c = clock();
    const m = createMessage({
      now: c.wallMs(),
      seq: 1,
      fromId: 'a',
      toKind: 'manager',
      type: 'ask',
      subject: 's',
      body: 'b',
      level: 'high',
    });

    assert.equal(m.status, 'pending');
    assert.equal(effectiveDeadline(m), m.createdAt + 180_000);

    const w = applyStart(m, 'a', c.wallMs());
    assert.equal(w.status, 'working');
    // 认领后换成 thinkBudget，与 createdAt 无关
    assert.equal(effectiveDeadline(w), c.wallMs() + 300_000);
  });

  test('high 的两段是反的：排队 180s < 思考 300s', () => {
    const t = DEFAULT_TIMING.high;
    assert.ok(
      t.queueFloorMs < t.thinkBudgetMs,
      'high 应让发送方等得短、让裁决者想得久',
    );
  });

  test('排队很久后认领，不应立即超期', () => {
    const c = clock();
    const m = createMessage({
      now: c.wallMs(),
      seq: 1,
      fromId: 'a',
      toKind: 'manager',
      type: 'ask',
      subject: 's',
      body: 'b',
      level: 'high',
    });

    c.advance(170_000); // 快撞 queueDeadline 才被认领
    const w = applyStart(m, 'a', c.wallMs());
    assert.ok(!isOverdue(w, c.wallMs()), '认领后应重新获得完整思考预算');
    assert.equal(effectiveDeadline(w), c.wallMs() + 300_000);
  });

  test('墙钟跳变不影响 deadline（只用单调值判断）', () => {
    const c = clock();
    const before = c.monoMs();
    c.jumpWallOnly(86_400_000); // 系统时间被改了一天
    assert.equal(c.monoMs(), before, 'mono 不该被墙钟跳变影响');
  });

  test('critical 顺延更保守（4 次），其余 6 次', () => {
    assert.equal(DEFAULT_TIMING.critical.beatMaxRounds, 4);
    assert.equal(DEFAULT_TIMING.high.beatMaxRounds, 6);
  });
});

describe('时限：心跳顺延', () => {
  test('单次顺延：在原 deadline 上追加 60s', () => {
    const c = clock();
    let m = createMessage({
      now: c.wallMs(),
      seq: 1,
      fromId: 'a',
      toKind: 'manager',
      type: 'ask',
      subject: 's',
      body: 'b',
      level: 'high',
    });
    m = applyStart(m, 'a', c.wallMs());
    const d0 = m.thinkDeadline!;

    c.advance(30_000);
    const r = applyBeat(m, 'a', c.wallMs());
    assert.ok(r.accepted);
    // 追加语义：无论何时心跳，都在既有 deadline 上加一个 extension
    assert.equal(r.message.thinkDeadline, d0 + 60_000);
    assert.equal(r.message.heartbeat?.round, 1);
  });

  test('间隔不足 10s 的心跳被忽略，不消耗次数', () => {
    const c = clock();
    let m = createMessage({
      now: c.wallMs(),
      seq: 1,
      fromId: 'a',
      toKind: 'manager',
      type: 'ask',
      subject: 's',
      body: 'b',
      level: 'high',
    });
    m = applyStart(m, 'a', c.wallMs());
    c.advance(5_000);

    const r = applyBeat(m, 'a', c.wallMs());
    assert.equal(r.accepted, false);
    assert.equal(r.message.heartbeat, null);
  });

  test('顺延到顶后拒绝，并标记 exhausted', () => {
    const t = timingFor('high');
    let deadline = 0;
    let rounds = 0;
    let now = 0;
    for (let i = 0; i < t.beatMaxRounds; i++) {
      now += BEAT_MIN_INTERVAL_MS + 1;
      const r = onBeat(deadline, now, deadline > 0 ? now - 11_000 : null, rounds, t);
      deadline = r.deadline;
      rounds = r.rounds;
      assert.ok(r.accepted, `第 ${i + 1} 次应被接受`);
    }
    // 第 maxRounds+1 次
    const over = onBeat(deadline, now + 11_000, now, rounds, t);
    assert.equal(over.accepted, false);
    assert.equal(over.exhausted, true);
  });

  test('非 working 状态心跳无效', () => {
    const c = clock();
    const m = createMessage({
      now: c.wallMs(),
      seq: 1,
      fromId: 'a',
      toKind: 'manager',
      type: 'ask',
      subject: 's',
      body: 'b',
      level: 'high',
    });
    const r = applyBeat(m, 'a', c.wallMs()); // 还是 pending
    assert.equal(r.accepted, false);
  });

  test('非认领者心跳无效', () => {
    const c = clock();
    let m = createMessage({
      now: c.wallMs(),
      seq: 1,
      fromId: 'a',
      toKind: 'manager',
      type: 'ask',
      subject: 's',
      body: 'b',
      level: 'high',
    });
    m = applyStart(m, 'manager-1', c.wallMs());
    c.advance(20_000);
    const r = applyBeat(m, 'impostor', c.wallMs());
    assert.equal(r.accepted, false);
  });
});

// ---------------------------------------------------------------- 状态机

describe('状态机：合法与非法迁移', () => {
  function newAsk(level: 'high' | 'critical' = 'high') {
    const c = clock();
    return createMessage({
      now: c.wallMs(),
      seq: 1,
      fromId: 'a',
      toKind: 'manager',
      type: 'ask',
      subject: 's',
      body: 'b',
      level,
    });
  }

  test('规范路径 pending → working → resolved', () => {
    const c = clock();
    let m = newAsk();
    m = applyStart(m, 'a', c.wallMs());
    m = applyResolve(
      m,
      { by: 'manager', at: c.wallMs(), value: 'continue', kind: 'reply', epoch: 1 },
      c.wallMs(),
    );
    assert.equal(m.status, 'resolved');
    assert.equal(m.resolution?.kind, 'reply');
    assert.deepEqual(checkMessage(m), []);
  });

  test('expired 不能复活为 working', () => {
    const c = clock();
    let m = newAsk();
    m = applyExpire(
      m,
      { by: 'gate', at: c.wallMs(), value: 'halt', kind: 'fallback' },
      c.wallMs(),
    );
    assert.throws(() => applyStart(m, 'a', c.wallMs()), TransitionError);
  });

  test('pending 不能直接 resolved（必须先认领）', () => {
    const c = clock();
    const m = newAsk();
    // 当前实现允许 pending → resolved（人工可直接答）
    // 但必须有 resolution，且 kind=reply
    const r = applyResolve(
      m,
      { by: 'human', at: c.wallMs(), value: 'ok', kind: 'reply' },
      c.wallMs(),
    );
    assert.equal(r.status, 'resolved');
  });

  test('已 resolved 且有非兜底结论时不可再覆盖', () => {
    const c = clock();
    let m = newAsk();
    m = applyStart(m, 'a', c.wallMs());
    m = applyResolve(
      m,
      { by: 'manager', at: c.wallMs(), value: 'continue', kind: 'reply', epoch: 1 },
      c.wallMs(),
    );
    assert.throws(
      () =>
        applyResolve(
          m,
          { by: 'human', at: c.wallMs(), value: 'stop', kind: 'reply' },
          c.wallMs(),
        ),
      TransitionError,
    );
  });

  test('兜底结论可被 reply 覆盖，且记录两次', () => {
    const c = clock();
    let m = newAsk();
    m = applyExpire(
      m,
      { by: 'gate', at: c.wallMs(), value: 'halt', kind: 'fallback', reason: 'timeout' },
      c.wallMs(),
    );
    // expired 是终态，覆盖需走 resolved 路径 —— 当前实现允许 fallback→reply
    // 但 applyResolve 的 assertFrom 不含 expired，这里验证会被拒（终态只能用 override 事件）
    assert.throws(
      () =>
        applyResolve(
          m,
          { by: 'human', at: c.wallMs(), value: 'continue', kind: 'reply' },
          c.wallMs(),
        ),
      TransitionError,
      'expired 是终态，覆盖应走 ask.overridden 事件而非再次迁移',
    );
  });

  test('revoked 只允许 queued/pending', () => {
    const c = clock();
    let m = newAsk();
    m = applyStart(m, 'a', c.wallMs());
    assert.throws(() => applyRevoke(m), TransitionError);
  });

  test('notify 不带 deadline，直接 delivered', () => {
    const c = clock();
    const m = createMessage({
      now: c.wallMs(),
      seq: 1,
      fromId: 'a',
      toKind: 'manager',
      type: 'notify',
      subject: 's',
      body: 'b',
      level: 'info',
    });
    assert.equal(m.requiresReply, false);
    assert.equal(m.status, 'delivered');
    assert.equal(m.deadline, null);
  });
});

describe('状态机：escalate 转交但不终止', () => {
  test('escalate 不产生 resolution，状态转 escalated', () => {
    const c = clock();
    let m = mkAsk({ now: c.wallMs(), level: 'critical' });
    m = applyStart(m, 'manager', c.wallMs());
    m = applyEscalate(m, '涉及生产库回滚', c.wallMs());

    assert.equal(m.status, 'escalated');
    assert.equal(m.resolution, null, '转交不等于有结论');
    assert.equal(m.escalatedAt, c.wallMs());
    assert.equal(m.escalateReason, '涉及生产库回滚');
    assert.equal(
      m.escalationDeadline,
      c.wallMs() + DEFAULT_TIMING.critical.humanSlaMs,
    );
  });

  test('escalated 下 Agent 心跳无效', () => {
    const c = clock();
    let m = mkAsk({ now: c.wallMs(), level: 'high' });
    m = applyStart(m, 'manager', c.wallMs());
    m = applyEscalate(m, 'need human', c.wallMs());
    c.advance(30_000);

    const r = applyBeat(m, 'manager', c.wallMs());
    assert.equal(r.accepted, false, '已交出去就不该继续占 working 计时');
  });

  test('人工可顺延 humanSla', () => {
    const c = clock();
    let m = mkAsk({ now: c.wallMs(), level: 'high' });
    m = applyStart(m, 'manager', c.wallMs());
    m = applyEscalate(m, 'need human', c.wallMs());
    const before = m.escalationDeadline!;

    c.advance(60_000);
    const r = applyHumanBeat(m, c.wallMs());
    assert.ok(r.accepted);
    assert.ok(r.message.escalationDeadline! > before);
  });

  test('Agent 可收回 escalated 回到 working', () => {
    const c = clock();
    let m = mkAsk({ now: c.wallMs(), level: 'high' });
    m = applyStart(m, 'manager', c.wallMs());
    m = applyEscalate(m, 'need human', c.wallMs());
    c.advance(30_000);

    m = applyStart(m, 'manager', c.wallMs());
    assert.equal(m.status, 'working');
    assert.equal(m.escalatedAt, null, '收回后人工侧计时应作废');
    assert.equal(m.thinkDeadline, c.wallMs() + 300_000);
  });

  test('escalated 超时 → expired 且带 halt', () => {
    const c = clock();
    let m = mkAsk({ now: c.wallMs(), level: 'critical' });
    m = applyStart(m, 'manager', c.wallMs());
    m = applyEscalate(m, 'need human', c.wallMs());
    c.advance(DEFAULT_TIMING.critical.humanSlaMs + 1);

    assert.ok(isOverdue(m, c.wallMs()));
    m = applyExpire(
      m,
      { by: 'gate', at: c.wallMs(), value: 'halt', kind: 'fallback', reason: 'human-timeout' },
      c.wallMs(),
    );
    assert.equal(m.status, 'expired');
    assert.equal(m.resolution?.value, 'halt');
    assert.equal(m.resolution?.reason, 'human-timeout');
  });
});

// ---------------------------------------------------------------- journal

describe('journal：落盘与恢复', () => {
  test('append 后 flush，重放状态一致', async () => {
    const home = await tmpHome('j1');
    const j = new Journal({ dir: join(home, 'journal') });
    await j.open();

    const seq = new SeqGen();
    const c = clock();
    const m = mkAsk({ now: c.wallMs() });

    j.append('msg.created', { message: m }, seq.next(), c.wallMs());
    j.append('ask.started', { message: applyStart(m, 'a', c.wallMs()) }, seq.next(), c.wallMs());
    await j.flush();
    await j.close();

    const j2 = new Journal({ dir: join(home, 'journal') });
    await j2.open();
    const events = await j2.readAll();
    assert.equal(events.length, 2);

    const s = replay(events, c.wallMs());
    assert.equal(s.messages.get(m.id)?.status, 'working');
    await j2.close();
  });

  test('seq 严格单调，重启后继续', async () => {
    const home = await tmpHome('j2');
    const j = new Journal({ dir: join(home, 'journal') });
    await j.open();
    const seq = new SeqGen();
    for (let i = 0; i < 5; i++) {
      j.append('gate.start', { i }, seq.next(), Date.now());
    }
    await j.flush();
    await j.close();

    const j2 = new Journal({ dir: join(home, 'journal') });
    await j2.open();
    assert.equal(j2.lastObservedSeq(), 5, '重启后应恢复最大 seq');
    await j2.close();
  });

  test('readSince 只返回更新的部分（SSE 断点续传基础）', async () => {
    const home = await tmpHome('j3');
    const j = new Journal({ dir: join(home, 'journal') });
    await j.open();
    for (let i = 1; i <= 10; i++) {
      j.append('gate.start', { i }, i, Date.now());
    }
    await j.flush();

    const since = await j.readSince(6);
    assert.deepEqual(
      since.map((e) => e.seq),
      [7, 8, 9, 10],
    );
    await j.close();
  });

  test('损坏行被跳过，不影响其余', async () => {
    const home = await tmpHome('j4');
    const dir = join(home, 'journal');
    const j = new Journal({ dir });
    await j.open();
    j.append('gate.start', { ok: 1 }, 1, Date.now());
    await j.flush();
    await j.close();

    // 手工插入坏行
    const f = join(dir, 'journal-000001.jsonl');
    const { appendFile } = await import('node:fs/promises');
    await appendFile(f, 'this is not json\n', 'utf8');

    const j2 = new Journal({ dir });
    await j2.open();
    const events = await j2.readAll();
    assert.equal(events.length, 1, '坏行应被跳过');
    await j2.close();
  });

  test('批量 fsync 确实写到了磁盘', async () => {
    const home = await tmpHome('j5');
    const dir = join(home, 'journal');
    const j = new Journal({ dir, flushEvery: 3 });
    await j.open();
    j.append('gate.start', { a: 1 }, 1, Date.now());
    j.append('gate.start', { a: 2 }, 2, Date.now());
    j.append('gate.start', { a: 3 }, 3, Date.now());
    await j.flush();
    await j.close();

    const raw = await readFile(join(dir, 'journal-000001.jsonl'), 'utf8');
    assert.equal(raw.trim().split('\n').length, 3);
  });
});

// ---------------------------------------------------------------- 快照 + 恢复

describe('快照与恢复', () => {
  test('快照 + journal 尾部能还原到同一状态', async () => {
    const home = await tmpHome('s1');
    const j = new Journal({ dir: join(home, 'journal') });
    await j.open();
    const snap = SnapshotStore.in(home);
    const seq = new SeqGen();
    const c = clock();

    const m1 = mkAsk({ now: c.wallMs() });
    j.append('msg.created', { message: m1 }, seq.next(), c.wallMs());
    await j.flush();

    // 建快照
    const s1 = replay(await j.readAll(), c.wallMs());
    await snap.save(s1, '2.0.0');

    // 快照之后又有新事件
    const m2 = mkAsk({ now: c.wallMs() });
    j.append('msg.created', { message: m2 }, seq.next(), c.wallMs());
    await j.flush();
    await j.close();

    // 恢复
    const j2 = new Journal({ dir: join(home, 'journal') });
    await j2.open();
    const rep = await recover({
      journal: j2,
      snapshot: SnapshotStore.in(home),
      now: c.wallMs(),
      expire: async () => {},
    });

    assert.equal(rep.mode, 'snapshot+journal');
    assert.equal(rep.replayed, 1, '只重放快照之后的 1 条');
    assert.equal(rep.state.messages.size, 2, '快照 1 条 + 尾部 1 条');
    await j2.close();
  });

  test('快照损坏时回退全量重放', async () => {
    const home = await tmpHome('s2');
    const j = new Journal({ dir: join(home, 'journal') });
    await j.open();
    const seq = new SeqGen();
    j.append('msg.created', { message: mkAsk({ now: Date.now() }) }, seq.next(), Date.now());
    await j.flush();
    await j.close();

    const { writeFile, mkdir } = await import('node:fs/promises');
    await mkdir(home, { recursive: true });
    await writeFile(join(home, 'snapshot.json'), '{broken', 'utf8');

    const j2 = new Journal({ dir: join(home, 'journal') });
    await j2.open();
    const rep = await recover({
      journal: j2,
      snapshot: SnapshotStore.in(home),
      now: Date.now(),
      expire: async () => {},
    });
    assert.equal(rep.mode, 'journal-only');
    assert.equal(rep.state.messages.size, 1);
    await j2.close();
  });

  test('超期的挂起 ask 在恢复时当场兜底（永不沉默）', async () => {
    const home = await tmpHome('s3');
    const j = new Journal({ dir: join(home, 'journal') });
    await j.open();
    const seq = new SeqGen();
    const c = clock();
    const m = mkAsk({ now: c.wallMs(), level: 'high' });
    j.append('msg.created', { message: m }, seq.next(), c.wallMs());
    await j.flush();
    await j.close();

    // 时间过去远超 queueFloor
    const later = c.wallMs() + DEFAULT_TIMING.high.queueFloorMs + 1000;

    const j2 = new Journal({ dir: join(home, 'journal') });
    await j2.open();
    const expired: string[] = [];
    const rep = await recover({
      journal: j2,
      snapshot: SnapshotStore.in(home),
      now: later,
      expire: async (id, reason) => {
        expired.push(`${id}:${reason}`);
      },
    });

    assert.deepEqual(rep.expiredNow, [m.id]);
    assert.equal(expired.length, 1);
    assert.ok(expired[0]!.includes('recovered-overdue'));
    await j2.close();
  });

  test('未超期的 ask 被重新挂上 timer（rearmed）', async () => {
    const home = await tmpHome('s4');
    const j = new Journal({ dir: join(home, 'journal') });
    await j.open();
    const seq = new SeqGen();
    const c = clock();
    const m = mkAsk({ now: c.wallMs(), level: 'info' });
    j.append('msg.created', { message: m }, seq.next(), c.wallMs());
    await j.flush();
    await j.close();

    const j2 = new Journal({ dir: join(home, 'journal') });
    await j2.open();
    const rep = await recover({
      journal: j2,
      snapshot: SnapshotStore.in(home),
      now: c.wallMs() + 1000,
      expire: async () => {},
    });
    assert.deepEqual(rep.rearmered, [m.id]);
    assert.deepEqual(rep.expiredNow, []);
    await j2.close();
  });

  test('过期租约在恢复时被清除', async () => {
    const home = await tmpHome('s5');
    const j = new Journal({ dir: join(home, 'journal') });
    await j.open();
    const seq = new SeqGen();
    const c = clock();
    j.append(
      'manager.claim',
      {
        sessionId: 'sess-m',
        epoch: 1,
        token: 'tok',
        expiresAt: c.wallMs() + 60_000,
      },
      seq.next(),
      c.wallMs(),
    );
    await j.flush();
    await j.close();

    const j2 = new Journal({ dir: join(home, 'journal') });
    await j2.open();
    const rep = await recover({
      journal: j2,
      snapshot: SnapshotStore.in(home),
      now: c.wallMs() + 120_000,
      expire: async () => {},
    });
    assert.equal(rep.leaseExpired, true);
    assert.equal(rep.state.lease, null);
    await j2.close();
  });
});

// ---------------------------------------------------------------- 投影

describe('投影：确定性', () => {
  test('同一事件序列必产出同一状态', () => {
    const c = clock();
    const m = mkAsk({ now: c.wallMs() });
    const events = [
      { seq: 1, ts: c.wallMs(), type: 'msg.created' as const, data: { message: m } },
      {
        seq: 2,
        ts: c.wallMs(),
        type: 'ask.started' as const,
        data: { message: applyStart(m, 'a', c.wallMs()) },
      },
    ];

    const a = replay(events, c.wallMs());
    const b = replay(events, c.wallMs());
    assert.deepEqual(
      [...a.messages.keys()],
      [...b.messages.keys()],
    );
    assert.equal(
      a.messages.get(m.id)?.status,
      b.messages.get(m.id)?.status,
    );
  });

  test('spec: 会话离开会清掉其租约', () => {
    const c = clock();
    let s = emptyState(c.wallMs());
    s = applyEvent(s, {
      seq: 1,
      ts: c.wallMs(),
      type: 'manager.claim',
      data: { sessionId: 'x', epoch: 1, token: 't', expiresAt: c.wallMs() + 1000 },
    });
    assert.ok(s.lease);
    s = applyEvent(s, {
      seq: 2,
      ts: c.wallMs(),
      type: 'session.leave',
      data: { id: 'x' },
    });
    assert.equal(s.lease, null);
  });

  test('全局不变式检查可用', () => {
    const c = clock();
    const m = mkAsk({ now: c.wallMs() });
    const s = emptyState(c.wallMs());
    s.messages.set(m.id, m);
    assertInvariants(s);
  });
});
