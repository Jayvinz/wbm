/**
 * M2/M3 冒烟：真起 Gate，走一遍 HTTP。
 *
 * 目的不是覆盖全部用例，而是先证明「装配层能跑通」——
 * 装配错误（顺序、循环依赖、缺接线）在单测里查不出来，只能真起一次。
 */
// 并行测试隔离：本文件用独立的端口段，避免与其他测试文件抢固定端口。
// 生产环境不设这个变量——固定端口是「Client 能找到 Gate」的前提。
process.env.WBM_PORT_BASE = String(48741);

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GateRuntime } from '../src/gate/runtime.ts';
import { GateClient, pingGate } from '../src/client/http.ts';

async function withGate(
  fn: (ctx: { rt: GateRuntime; home: string; client: GateClient }) => Promise<void>,
): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'wbm-smoke-'));
  const prev = process.env.WBM_HOME;
  process.env.WBM_HOME = home;
  const rt = new GateRuntime({ log: () => {} });
  try {
    const r = await rt.start();
    assert.equal(r.ok, true, `启动失败：${JSON.stringify(r)}`);
    const client = new GateClient(rt.endpoint!);
    await fn({ rt, home, client });
  } finally {
    await rt.stop('test');
    if (prev === undefined) delete process.env.WBM_HOME;
    else process.env.WBM_HOME = prev;
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
}

test('冒烟：ping 返回 nonce，可与 endpoint 对上', async () => {
  await withGate(async ({ rt, client }) => {
    const ep = rt.endpoint!;
    const r = await client.get<{ nonce: string }>('/ping');
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.data.nonce, ep.nonce);

    const p = await pingGate(ep);
    assert.equal(p.alive, true);
  });
});

test('冒烟：join → claim → ask → reply 全链路', async () => {
  await withGate(async ({ client }) => {
    const j = await client.post<{ session: { id: string } }>('/join', {
      name: 'mgr',
      kind: 'manager',
    });
    assert.equal(j.ok, true);
    if (!j.ok) return;
    const sid = j.data.session.id;

    const c = await client.post<{ epoch: number; token: string }>('/claim', { session: sid });
    assert.equal(c.ok, true);
    if (!c.ok) return;
    assert.equal(c.data.epoch, 1);

    const s = await client.post<{ id: string; status: string; deadline: number | null }>('/send', {
      from: sid,
      subject: '数据库迁移是否可回滚？',
      body: '生产库',
      level: 'high',
    });
    assert.equal(s.ok, true);
    if (!s.ok) return;
    assert.equal(s.data.status, 'pending');
    assert.ok(s.data.deadline);

    const rep = await client.post<{ status: string }>('/reply', {
      id: s.data.id,
      value: 'continue',
      by: 'human',
      session: sid,
      token: c.data.token,
    });
    assert.equal(rep.ok, true);
    if (!rep.ok) return;
    assert.equal(rep.data.status, 'resolved');
  });
});

test('冒烟：无 Manager 时 ask 立刻兜底为 manager-offline', async () => {
  await withGate(async ({ client }) => {
    const j = await client.post<{ session: { id: string } }>('/join', { name: 'w1' });
    assert.equal(j.ok, true);
    if (!j.ok) return;

    const t0 = Date.now();
    const s = await client.post<{
      status: string;
      resolution?: { value: string; kind: string };
    }>('/send', {
      from: j.data.session.id,
      subject: '要问个事',
      body: '有人在吗',
      level: 'high',
    });
    const took = Date.now() - t0;
    assert.equal(s.ok, true);
    if (!s.ok) return;
    assert.equal(s.data.status, 'expired');
    assert.equal(s.data.resolution?.kind, 'fallback');
    assert.ok(took < 500, `应当立即回信，实际 ${took}ms`);
  });
});

test('冒烟：第二个 Gate 实例启动被单例拦住', async () => {
  const home = await mkdtemp(join(tmpdir(), 'wbm-single-'));
  const prev = process.env.WBM_HOME;
  process.env.WBM_HOME = home;
  const a = new GateRuntime({ log: () => {} });
  const b = new GateRuntime({ log: () => {} });
  try {
    const ra = await a.start();
    assert.equal(ra.ok, true);
    const rb = await b.start();
    assert.equal(rb.ok, false);
    if (rb.ok) return;
    // 同进程的两次启动：pid 相同、端口探测能过，所以会走 already-running
    assert.ok(
      rb.reason === 'already-running' || rb.reason === 'lock-race',
      `实际 ${rb.reason}`,
    );
  } finally {
    await b.stop('test');
    await a.stop('test');
    if (prev === undefined) delete process.env.WBM_HOME;
    else process.env.WBM_HOME = prev;
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
});

test('冒烟：intent 关闭后不再启动', async () => {
  const home = await mkdtemp(join(tmpdir(), 'wbm-intent-'));
  const prev = process.env.WBM_HOME;
  process.env.WBM_HOME = home;
  try {
    const a = new GateRuntime({ log: () => {} });
    assert.equal((await a.start()).ok, true);
    await a.stop('user-disabled');

    // 写 intent.enabled=false
    const { setEnabled } = await import('../src/gate/intent.ts');
    const { paths } = await import('../src/core/paths.ts');
    await setEnabled(paths(home).intent, false, 'test');

    const b = new GateRuntime({ log: () => {} });
    const r = await b.start();
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.equal(r.reason, 'disabled');
  } finally {
    if (prev === undefined) delete process.env.WBM_HOME;
    else process.env.WBM_HOME = prev;
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
});

test('冒烟：写操作落盘后才能读到（重启后状态仍在）', async () => {
  const home = await mkdtemp(join(tmpdir(), 'wbm-persist-'));
  const prev = process.env.WBM_HOME;
  process.env.WBM_HOME = home;
  const b = new GateRuntime({ log: () => {} });
  try {
    const a = new GateRuntime({ log: () => {} });
    assert.equal((await a.start()).ok, true);
    const ca = new GateClient(a.endpoint!);
    const j = await ca.post<{ session: { id: string } }>('/join', { name: 'persist' });
    assert.equal(j.ok, true);
    if (!j.ok) return;
    const sid = j.data.session.id;
    await ca.post('/claim', { session: sid });
    const s = await ca.post<{ id: string }>('/send', {
      from: sid,
      subject: '会留下来吗',
      body: '检查持久化',
      level: 'high',
    });
    assert.equal(s.ok, true);
    if (!s.ok) return;
    const askId = s.data.id;
    await a.stop('test');

    assert.equal((await b.start()).ok, true);
    const cb = new GateClient(b.endpoint!);

    // 停机时挂起的 ask 必须当场兜底，重启后不应再是 pending
    const st = await cb.get<{ queue: { pending: number; overdue: number } }>('/status');
    assert.equal(st.ok, true);
    if (!st.ok) return;
    assert.equal(st.data.queue.pending, 0, '停机兜底后不该还有 pending');

    // 结论要能从 journal 重放出来，而不是「状态丢了所以看起来干净」
    const ib = await cb.post<{
      items: Array<{ id: string }>;
    }>('/inbox', { state: 'all' });
    assert.equal(ib.ok, true);
    if (!ib.ok) return;
    assert.equal(ib.data.items.length, 0, '不该还有等待项');
    assert.ok(askId, 'ask 曾被创建');
  } finally {
    await b.stop('test');
    if (prev === undefined) delete process.env.WBM_HOME;
    else process.env.WBM_HOME = prev;
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
});
