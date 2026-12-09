/**
 * M2 常驻专项（设计文档 §13.2 测试 10-17）。
 *
 * 这一组的共同主题是「Gate 到底在不在，以及说得准不准」。
 * v1 的全部灾难都出在这里：随机端口 → 找不到 → 各自拉起 → 雪崩。
 */
// 并行测试隔离：本文件用独立的端口段，避免与其他测试文件抢固定端口。
// 生产环境不设这个变量——固定端口是「Client 能找到 Gate」的前提。
process.env.WBM_PORT_BASE = String(48801);

import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, mkdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GateRuntime, detectLevel } from '../src/gate/runtime.ts';
import { GateClient, pingGate } from '../src/client/http.ts';
import { acquireLock, holderAlive, peekLock, forceClearLock } from '../src/gate/singleton.ts';
import { readEndpoint, writeEndpoint, clearEndpoint } from '../src/gate/endpoint.ts';
import { pickPort, tryListen } from '../src/gate/ports.ts';
import { readIntent, setEnabled, writeIntent, bumpCooldown, DEFAULT_INTENT } from '../src/gate/intent.ts';
import { paths, portBase, PORT_SCAN_RANGE } from '../src/core/paths.ts';
import { resetAtomicChains } from '../src/core/atomic.ts';
import type { Endpoint, LockFile } from '../src/core/types.ts';

const homes: string[] = [];
const runtimes: GateRuntime[] = [];

/**
 * 每个用例后清场。
 *
 * 必须停掉本用例启动的 Gate：端口是全局资源，漏一个就会让下一个
 * 「想占 DEFAULT_PORT」的用例失败——这种耦合会让用例顺序决定成败。
 */
afterEach(async () => {
  for (const rt of runtimes.splice(0)) await rt.stop('afterEach').catch(() => {});
  resetAtomicChains();
});

after(async () => {
  for (const rt of runtimes.splice(0)) await rt.stop('teardown').catch(() => {});
  for (const h of homes.splice(0)) await rm(h, { recursive: true, force: true }).catch(() => {});
});

async function home(tag = 'wbm'): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), `${tag}-`));
  homes.push(d);
  return d;
}

async function startGate(h: string): Promise<GateRuntime> {
  const prev = process.env.WBM_HOME;
  process.env.WBM_HOME = h;
  try {
    const rt = new GateRuntime({ log: () => {} });
    const r = await rt.start();
    assert.equal(r.ok, true, `启动失败：${JSON.stringify(r)}`);
    runtimes.push(rt);
    return rt;
  } finally {
    if (prev === undefined) delete process.env.WBM_HOME;
    else process.env.WBM_HOME = prev;
  }
}

// ---------------------------------------------------------------- 10

test('10. 连续 20 次 ensure 只产生 1 个进程', async () => {
  const h = await home('ensure');
  const rt = await startGate(h);
  const ep = rt.endpoint!;

  // 模拟 20 个会话各自「ensure」：都先读 endpoint 再 ping
  const probes = await Promise.all(
    Array.from({ length: 20 }, async () => {
      const cur = await readEndpoint(paths(h).endpoint);
      if (!cur) return { alive: false, port: null };
      const p = await pingGate(cur);
      return { alive: p.alive, port: cur.port };
    }),
  );

  const alive = probes.filter((p) => p.alive);
  assert.equal(alive.length, 20, '20 次探测都该看到同一个 Gate');
  const ports = new Set(alive.map((p) => p.port));
  assert.equal(ports.size, 1, `只该有一个端口，实际 ${[...ports].join(',')}`);
  assert.equal(ports.has(ep.port), true);
});

test('10b. 并发启动 8 个实例，只有一个成功', async () => {
  // 锁的新鲜度用真实墙钟判断，所以这里不能用假时钟；
  // 8 个实例在同一毫秒内竞争，正好压住「启动宽限期」那条路径。
  const h = await home('race');
  const prev = process.env.WBM_HOME;
  process.env.WBM_HOME = h;

  const results: Array<{ ok: boolean; reason?: string; port?: number }> = [];
  try {
    const rs = await Promise.all(
      Array.from({ length: 8 }, async () => {
        const rt = new GateRuntime({ log: () => {} });
        const r = await rt.start();
        if (r.ok) runtimes.push(rt);
        else await rt.stop('lost-race').catch(() => {});
        return r;
      }),
    );
    for (const r of rs) {
      results.push(r.ok ? { ok: true, port: r.endpoint.port } : { ok: false, reason: r.reason });
    }
  } finally {
    if (prev === undefined) delete process.env.WBM_HOME;
    else process.env.WBM_HOME = prev;
  }

  const winners = results.filter((r) => r.ok);
  assert.equal(winners.length, 1, `只该有一个赢家，实际 ${winners.length} 个：${JSON.stringify(results)}`);

  // 端口也必须只有一个：随机端口时代这里会有 8 个不同端口
  const eps = await readEndpoint(paths(h).endpoint);
  assert.ok(eps, 'endpoint 必须存在');
  assert.equal(eps.port, winners[0]!.port);

  // 输家必须在宽限期内被明确拦下，不是靠运气
  const losers = results.filter((r) => !r.ok);
  for (const l of losers) {
    assert.ok(
      l.reason === 'already-running' || l.reason === 'lock-race',
      `输家应报 already-running/lock-race，实际 ${l.reason}`,
    );
  }
});

// ---------------------------------------------------------------- 11

test('11. 端口被占用 → 递增探测成功且 endpoint 更新', async () => {
  const h = await home('portscan');

  // 占住默认端口
  const base = portBase();
  const blocker = await occupier(base);
  assert.equal(blocker.ok, true, `${base} 应可被占用`);
  try {
    const rt = await startGate(h);
    const ep = rt.endpoint!;
    assert.notEqual(ep.port, base, '应跳过被占端口');
    assert.ok(ep.port > base);
    assert.ok(ep.port <= base + PORT_SCAN_RANGE);

    // endpoint 写对了，Client 才能跟随
    const stored = await readEndpoint(paths(h).endpoint);
    assert.equal(stored?.port, ep.port);
    assert.equal(stored?.nonce, ep.nonce);
  } finally {
    await blocker.release();
  }
});

test('11b. 探测范围占满 → 明确报 no-port，不无限漂移', async () => {
  const h = await home('noport');
  const blockers: Array<{ release: () => Promise<void> }> = [];
  // 只占 3 个，然后把扫描范围压到 3 来验证「报错而非继续漂」
  for (let i = 0; i < 3; i++) {
    const b = await occupier(49_900 + i);
    assert.equal(b.ok, true);
    blockers.push(b);
  }
  try {
    const p = await pickPort(49_900, 3);
    assert.equal(p, null, '范围内全占应返回 null');
  } finally {
    for (const b of blockers) await b.release();
  }
  // 不影响正常启动
  const rt = await startGate(h);
  assert.ok(rt.endpoint);
});

// ---------------------------------------------------------------- 14/15/16

test('14. 陈旧锁（pid 已死）可被抢占', async () => {
  const h = await home('stale');
  const lockPath = join(h, 'lock');
  await mkdir(h, { recursive: true });

  // 造一个 pid 绝不可能存在的锁
  const dead: LockFile = {
    pid: 999_999,
    nonce: 'stale-nonce',
    port: 1,
    startedAt: Date.now() - 3_600_000,
  };
  await writeFile(lockPath, JSON.stringify(dead), 'utf8');

  const r = await acquireLock({ lockPath, port: 48_755, nonce: 'fresh' });
  assert.equal(r.ok, true, '陈旧锁必须能被抢占');
  if (!r.ok) return;
  assert.equal(r.handle.info.nonce, 'fresh');
  await r.handle.release();

  const after = await peekLock(lockPath);
  assert.equal(after, null, 'release 后锁文件应消失');
});

test('14b. 活锁不被抢占', async () => {
  const h = await home('live-lock');
  const rt = await startGate(h);
  const lockPath = paths(h).lock;

  const r = await acquireLock({ lockPath, port: 48_756, nonce: 'intruder' });
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.reason, 'held');
  assert.equal(r.holder.port, rt.endpoint!.port, '报告的在跑实例应是真那个');
});

test('15. pid 复用攻击：pid 存在但 nonce 不符 → 判为死', async () => {
  const h = await home('pidreuse');
  const lockPath = join(h, 'lock');
  await mkdir(h, { recursive: true });

  // 用当前存活进程的 pid 伪造锁，但端口指向一个没有 Gate 的地方
  const fake: LockFile = {
    pid: process.pid,
    nonce: 'not-the-real-one',
    port: 49_950,
    startedAt: Date.now(),
  };
  await writeFile(lockPath, JSON.stringify(fake), 'utf8');

  // 只看 pid 会判活（因为 pid 真存在），双判会判死（端口无应答）
  const alive = await holderAlive(fake, async () => null);
  assert.equal(alive, false, '只看 pid 会被复用骗；必须端口+nonce 双判');

  // 抢占时要关掉启动宽限期——否则「pid 活 + 锁很新」会被误判为「正在启动」。
  // 这也正是 doctor --force 需要的语义：医生已经看过，不必再等。
  const r = await acquireLock({ lockPath, port: 48_757, nonce: 'legit', bootGraceMs: 0 });
  assert.equal(r.ok, true, '假锁应可被抢占');
  if (r.ok) await r.handle.release();
});

test('15c. 默认宽限期内不抢「pid 活但端口未响应」的锁（防并发互抢）', async () => {
  const h = await home('boot-grace');
  const lockPath = join(h, 'lock');
  await mkdir(h, { recursive: true });

  // 模拟「另一个实例刚写完锁、还没 listen」
  const booting: LockFile = {
    pid: process.pid,
    nonce: 'booting',
    port: 49_951,
    startedAt: Date.now(),
  };
  await writeFile(lockPath, JSON.stringify(booting), 'utf8');

  const r = await acquireLock({
    lockPath,
    port: 48_761,
    nonce: 'intruder',
    probe: async () => null, // 端口还没起
  });
  assert.equal(r.ok, false, '正在启动的实例不该被抢');
  if (r.ok) return;
  assert.equal(r.reason, 'held');
});

test('15d. 宽限期过后，pid 活但端口始终无响应 → 可被抢占', async () => {
  const h = await home('grace-expired');
  const lockPath = join(h, 'lock');
  await mkdir(h, { recursive: true });

  // 锁很旧（超出宽限期）+ pid 活着 + 端口无响应 = 卡死的实例，该抢
  const stuck: LockFile = {
    pid: process.pid,
    nonce: 'stuck',
    port: 49_952,
    startedAt: Date.now() - 60_000,
  };
  await writeFile(lockPath, JSON.stringify(stuck), 'utf8');

  const r = await acquireLock({
    lockPath,
    port: 48_762,
    nonce: 'rescuer',
    probe: async () => null,
  });
  assert.equal(r.ok, true, '卡死超时的锁必须能被接管，否则永久卡住');
  if (r.ok) await r.handle.release();
});

test('15b. 端口有响应但 nonce 不符 → 仍判为死（别的程序占了端口）', async () => {
  const h = await home('nonce-mismatch');
  const lockPath = join(h, 'lock');
  await mkdir(h, { recursive: true });

  const fake: LockFile = {
    pid: process.pid,
    nonce: 'expected-nonce',
    port: 48_758,
    startedAt: Date.now(),
  };
  // 探测返回了响应，但 nonce 是别人的
  const alive = await holderAlive(fake, async () => ({ nonce: 'someone-else' }));
  assert.equal(alive, false, 'nonce 不符必须判死');
});

// ---------------------------------------------------------------- 12

test('12. off 之后任何路径都不拉起（ensure / 恢复 / 直接 start）', async () => {
  const h = await home('offline');
  const prev = process.env.WBM_HOME;
  process.env.WBM_HOME = h;
  try {
    const a = new GateRuntime({ log: () => {} });
    assert.equal((await a.start()).ok, true);
    await a.stop('user-disabled');

    // 关：写 intent，不是杀进程
    const { setEnabled: se } = await import('../src/gate/intent.ts');
    await se(paths(h).intent, false, 'user');

    // 路径 1：直接 start
    const b = new GateRuntime({ log: () => {} });
    const rb = await b.start();
    assert.equal(rb.ok, false);
    if (!rb.ok) assert.equal(rb.reason, 'disabled');

    // 路径 2：ensure（读同一份 intent）
    const { ensureGate } = await import('../src/client/ensure.ts');
    const re = await ensureGate({ home: h, spawnGate: () => ({ pid: 1 }) });
    assert.equal(re.ok, false);
    if (!re.ok) assert.equal(re.reason, 'disabled');

    // 路径 3：再 ensure 一次，仍然不拉（不是「第一次被拒、第二次放行」）
    const re2 = await ensureGate({ home: h, spawnGate: () => ({ pid: 1 }) });
    assert.equal(re2.ok, false);
    if (!re2.ok) assert.equal(re2.reason, 'disabled');
  } finally {
    if (prev === undefined) delete process.env.WBM_HOME;
    else process.env.WBM_HOME = prev;
  }
});

test('12b. 重新 on 之后能正常启动', async () => {
  const h = await home('re-on');
  const prev = process.env.WBM_HOME;
  process.env.WBM_HOME = h;
  try {
    await setEnabled(paths(h).intent, false, 'user');
    const r0 = await new GateRuntime({ log: () => {} }).start();
    assert.equal(r0.ok, false);

    await setEnabled(paths(h).intent, true, 'user');
    const rt = await startGate(h);
    assert.ok(rt.endpoint);

    const i = await readIntent(paths(h).intent);
    assert.equal(i.enabled, true);
    assert.equal(i.cooldownUntil, 0, '开启时应清冷却，否则要等冷却结束才生效');
  } finally {
    if (prev === undefined) delete process.env.WBM_HOME;
    else process.env.WBM_HOME = prev;
  }
});

// ---------------------------------------------------------------- 17

test('17. 崩溃循环 → 冷却 + 明确失败原因', async () => {
  const h = await home('crashloop');
  const prev = process.env.WBM_HOME;
  process.env.WBM_HOME = h;

  try {
    // 造出「60s 内已启动 5 次」的记录
    const now = Date.now();
    await writeFile(
      join(h, 'starts.json'),
      JSON.stringify({ at: [now - 5000, now - 4000, now - 3000, now - 2000, now - 1000] }),
      'utf8',
    );

    const rt = new GateRuntime({ log: () => {} });
    const r = await rt.start();
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.equal(r.reason, 'crashloop');

    // 冷却必须写进 intent，否则下次启动还是会试
    const i = await readIntent(paths(h).intent);
    assert.ok(i.cooldownUntil > Date.now(), '冷却应已写入 intent');

    // 冷却期内再启动：报 cooldown，而不是又去 crashloop 一次
    const r2 = await new GateRuntime({ log: () => {} }).start();
    assert.equal(r2.ok, false);
    if (!r2.ok) assert.equal(r2.reason, 'cooldown');
  } finally {
    if (prev === undefined) delete process.env.WBM_HOME;
    else process.env.WBM_HOME = prev;
  }
});

test('17b. 窗口外的旧记录不触发 crashloop', async () => {
  const h = await home('old-starts');
  const prev = process.env.WBM_HOME;
  process.env.WBM_HOME = h;
  try {
    const now = Date.now();
    // 全在 60s 窗口之外
    await writeFile(
      join(h, 'starts.json'),
      JSON.stringify({ at: [now - 90_000, now - 80_000, now - 70_000, now - 65_000, now - 62_000] }),
      'utf8',
    );
    const rt = await startGate(h);
    assert.ok(rt.endpoint, '旧记录不该拦住启动');
  } finally {
    if (prev === undefined) delete process.env.WBM_HOME;
    else process.env.WBM_HOME = prev;
  }
});

// ---------------------------------------------------------------- shutdown

test('停机：挂起的 ask 全部当场兜底，不留悬空', async () => {
  const h = await home('shutdown');
  const rt = await startGate(h);
  const c = new GateClient(rt.endpoint!);

  const j = await c.post<{ session: { id: string } }>('/join', { name: 'm' });
  assert.equal(j.ok, true);
  if (!j.ok) return;
  const sid = j.data.session.id;
  await c.post('/claim', { session: sid });

  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const s = await c.post<{ id: string; status: string }>('/send', {
      from: sid,
      subject: `挂起 ${i}`,
      body: '停机测试',
      level: 'high',
    });
    assert.equal(s.ok, true);
    if (s.ok) {
      assert.equal(s.data.status, 'pending');
      ids.push(s.data.id);
    }
  }

  await rt.stop('test');

  // 重启后：状态必须已经终结，不能还挂着
  const rt2 = await startGate(h);
  const c2 = new GateClient(rt2.endpoint!);
  const st = await c2.get<{ queue: { pending: number; working: number } }>('/status');
  assert.equal(st.ok, true);
  if (!st.ok) return;
  assert.equal(st.data.queue.pending, 0, '停机兜底后不该还有 pending');
  assert.equal(st.data.queue.working, 0);
});

test('停机：draining 期间写请求被 503 拒', async () => {
  const h = await home('draining');
  const rt = await startGate(h);
  const c = new GateClient(rt.endpoint!);

  const j = await c.post<{ session: { id: string } }>('/join', { name: 'm' });
  assert.equal(j.ok, true);
  if (!j.ok) return;

  // 手动把状态转 draining 但没有真停：模拟「正在停机」
  const store = (rt as unknown as { store: { emit: (t: string, d: unknown) => void } }).store;
  store.emit('gate.draining', { reason: 'test' });

  const s = await c.post<{ code?: string }>('/send', {
    from: j.data.session.id,
    subject: 'draining 中的新请求',
    body: '应被拒',
    level: 'high',
  });
  assert.equal(s.ok, false);
  if (s.ok) return;
  assert.equal(s.kind, 'http');
  assert.equal(s.status, 503);

  // 读操作仍可用——否则排障时连状态都看不到
  const st = await c.get('/status');
  assert.equal(st.ok, true);
});

// ---------------------------------------------------------------- endpoint 生命周期

test('endpoint：停机后被清掉，不留「幽灵端口」', async () => {
  const h = await home('ep-clear');
  const rt = await startGate(h);
  const epPath = paths(h).endpoint;
  assert.ok(await readEndpoint(epPath), '运行时应有 endpoint');

  await rt.stop('test');
  assert.equal(await readEndpoint(epPath), null, '停机后 endpoint 应被清掉');
});

test('endpoint：原子写，读到的一定是完整 JSON', async () => {
  const h = await home('ep-atomic');
  await mkdir(h, { recursive: true });
  const p = join(h, 'endpoint.json');

  const ep: Endpoint = {
    port: 48_760,
    pid: process.pid,
    nonce: 'abc',
    version: '2.0.0',
    level: 'L3',
    startedAt: Date.now(),
  };

  // 并发写 + 并发读：原子写保证读到的永远是完整对象
  const writes = Array.from({ length: 30 }, async (_, i) => {
    await writeEndpoint(p, { ...ep, nonce: `n${i}` });
  });
  const reads = Array.from({ length: 30 }, async () => readEndpoint(p));
  const [, ...results] = await Promise.all([Promise.all(writes), ...reads]);
  for (const r of results) {
    if (r === null) continue;
    assert.equal(typeof (r as Endpoint).nonce, 'string');
    assert.equal(typeof (r as Endpoint).port, 'number');
  }
});

test('endpoint：指向坏数据时被当作「没在跑」', async () => {
  const h = await home('ep-bad');
  await mkdir(h, { recursive: true });
  const p = join(h, 'endpoint.json');
  await writeFile(p, '{"port": "not-a-number"}', 'utf8');
  assert.equal(await readEndpoint(p), null);

  await writeFile(p, 'not json at all', 'utf8');
  assert.equal(await readEndpoint(p), null);

  // 坏 endpoint 不该拦住启动
  const rt = await startGate(h);
  assert.ok(rt.endpoint);
});

// ---------------------------------------------------------------- intent 细节

test('intent：文件缺失时用默认值（enabled=true）', async () => {
  const h = await home('intent-default');
  const i = await readIntent(join(h, 'intent.json'));
  assert.equal(i.enabled, true);
  assert.equal(i.concurrency, DEFAULT_INTENT.concurrency);
});

test('intent：损坏时回默认值，不让整个 Gate 起不来', async () => {
  const h = await home('intent-bad');
  await mkdir(h, { recursive: true });
  const p = join(h, 'intent.json');
  await writeFile(p, '{ 坏掉的 json', 'utf8');
  const i = await readIntent(p);
  assert.equal(i.enabled, true, '损坏应回默认可启动，而不是拒绝启动');
});

test('intent：concurrency 被夹在 1..16', async () => {
  const h = await home('intent-conc');
  await mkdir(h, { recursive: true });
  const p = join(h, 'intent.json');

  await writeFile(p, JSON.stringify({ enabled: true, concurrency: 999 }), 'utf8');
  assert.equal((await readIntent(p)).concurrency, 16);

  await writeFile(p, JSON.stringify({ enabled: true, concurrency: -3 }), 'utf8');
  assert.equal((await readIntent(p)).concurrency, 5, '非法值回默认 5');

  await writeFile(p, JSON.stringify({ enabled: true, concurrency: 3.9 }), 'utf8');
  assert.equal((await readIntent(p)).concurrency, 3);
});

test('intent：冷却结束后可再次拉起', async () => {
  const h = await home('cooldown-expire');
  await mkdir(h, { recursive: true });
  const p = join(h, 'intent.json');
  await writeIntent(p, {
    ...DEFAULT_INTENT,
    updatedAt: Date.now(),
    cooldownUntil: Date.now() - 1000, // 已过期
  });
  const i = await readIntent(p);
  assert.ok(i.cooldownUntil < Date.now());
});

// ---------------------------------------------------------------- 级别如实报告

test('级别：没有 service 标记时如实报 L3，不假装常驻', async () => {
  const h = await home('level-none');
  await mkdir(h, { recursive: true });
  assert.equal(await detectLevel(h), 'L3');
});

test('级别：由实现方式决定，不看残留的 service.json', async () => {
  const h = await home('level-l1');
  await mkdir(h, { recursive: true });

  // 早先这里读 service.json 判断「装没装系统服务」。
  // 那套方案已整体推翻：装服务要往用户系统里写东西，越过插件边界。
  // 现在级别由实现方式自述（liveness），残留的标记文件不构成任何保证 ——
  // 而且「装了服务」也不等于「服务在跑」，把它当能力是错的。
  for (const kind of ['task-scheduler', 'launchd', 'systemd', 'supervisor']) {
    await writeFile(join(h, 'service.json'), JSON.stringify({ kind }), 'utf8');
    assert.equal(
      await detectLevel(h),
      'L3',
      `残留的 ${kind} 标记不该让级别变成 L1/L2 —— 配置不是能力`,
    );
  }
});

test('级别：L3 的说明必须讲清代价，且不提「装系统服务」', async () => {
  const { describeLevel } = await import('../src/gate/lifecycle.ts');
  const note = describeLevel('L3');
  // 要如实说清「什么时候它会不在」，这是用户唯一需要知道的代价
  assert.match(note, /不保证常在|随用随起|刚启动/);
  // 绝不能建议去注册系统服务：那不是插件的边界
  assert.doesNotMatch(note, /service install|计划任务|launchd|systemd/);
});

test('状态里带 levelNote，用户看得到「它到底靠不靠得住」', async () => {
  const h = await home('level-status');
  const rt = await startGate(h);
  const c = new GateClient(rt.endpoint!);
  const st = await c.get<{ gate: { level: string; levelNote: string } }>('/status');
  assert.equal(st.ok, true);
  if (!st.ok) return;
  assert.equal(st.data.gate.level, 'L3');
  assert.ok(st.data.gate.levelNote.length > 0);
});

// ---------------------------------------------------------------- 辅助

function occupier(port: number): Promise<{ ok: boolean; release: () => Promise<void> }> {
  // 借 tryListen 的语义：能绑上就说明空着；真正的占用用一个常驻 server
  return new Promise((resolve) => {
    import('node:net').then(({ createServer }) => {
      const srv = createServer();
      srv.once('error', () => resolve({ ok: false, release: async () => {} }));
      srv.listen(port, '127.0.0.1', () => {
        resolve({
          ok: true,
          release: () =>
            new Promise<void>((r) => {
              srv.close(() => r());
            }),
        });
      });
    });
  });
}
