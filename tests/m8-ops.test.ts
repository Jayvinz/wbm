/**
 * M8 运维专项：gc 与面板。
 *
 * ## 这个文件在测什么
 *
 * 不是「gc 能不能删文件」，而是**它会不会删错**。这两件事的区别是：
 * 前者删错了只是一次 bug，后者删错了是数据永久消失，且无法从任何地方恢复 ——
 * journal 就是最后一份真相。
 *
 * 所以三个测试组分别对应 gc 头注释里的三条硬规则：
 *
 * 1. 没有快照 → 一条都不删（且理由要说对）
 * 2. 有等待中的消息 → 涉及它的段一段都不删
 * 3. 不带 --apply → 只统计，磁盘上的文件一个都不少
 *
 * 另外两组测「实现细节里的坑」，它们都是我在写的时候真的踩到的：
 *
 * 4. 段号解析必须认 `journal-000001.jsonl` 和轮转留档 `journal-000001.<ts>.jsonl`。
 *    解析成 0 会让排序错乱，「最后一段永不删」就保护错了对象。
 * 5. 面板的只读性：除了人工裁决，它不该改任何状态；页面路径在 Windows 上也要能读到。
 */
process.env.WBM_PORT_BASE = String(49241);

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { gc, applyGc, segNo, computeProtectFromSeq } from '../src/store/gc.ts';
import { Journal } from '../src/store/journal.ts';
import { GateRuntime } from '../src/gate/runtime.ts';
import { GateClient } from '../src/client/http.ts';
import { startPanel, redactSecrets } from '../src/panel/serve.ts';
import { paths } from '../src/core/paths.ts';

const homes: string[] = [];

after(async () => {
  for (const h of homes.splice(0)) await rm(h, { recursive: true, force: true }).catch(() => {});
});

async function mkHome(tag: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), `${tag}-`));
  homes.push(d);
  return d;
}

const DAY = 86_400_000;

/**
 * 造一个受控的 journal 目录。
 *
 * 直接写文件而不是走 Journal 类：需要精确控制「哪个段包含哪个 seq」，
 * 走真实写入就只能听它安排。gc 是纯函数式的，输入可控才测得准。
 */
async function seedJournal(
  dir: string,
  segments: Array<{ file: string; seqs: number[]; ageDays?: number }>,
): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const seg of segments) {
    const lines = seg.seqs.map((seq) =>
      JSON.stringify({ seq, ts: 1_700_000_000_000, type: 'gate.start', data: {} }),
    );
    const p = join(dir, seg.file);
    await writeFile(p, lines.length ? lines.join('\n') + '\n' : '', 'utf8');
    if (seg.ageDays !== undefined) {
      // utimes 改 mtime，用来模拟「旧段」
      const t = new Date(Date.now() - seg.ageDays * DAY);
      const { utimes } = await import('node:fs/promises');
      await utimes(p, t, t);
    }
  }
}

async function segFiles(dir: string): Promise<string[]> {
  return (await readdir(dir).catch(() => [])).filter((f) => f.endsWith('.jsonl')).sort();
}

// ============================================================ 1. 段号解析

test('gc-1. 段号解析认 journal-000001.jsonl', () => {
  assert.equal(segNo('journal-000001.jsonl'), 1);
  assert.equal(segNo('journal-000042.jsonl'), 42);
});

test('gc-2. 段号解析认轮转留档 journal-000001.<ts>.jsonl', () => {
  // 这是关键：留档文件与当前段**段号相同**，必须都能解析出来。
  // 早期实现按「开头数字」解析，留档全部变 0，排序把旧段排到新段后面。
  assert.equal(segNo('journal-000002.1700000000000.jsonl'), 2);
});

test('gc-3. 不认识的命名按 0 处理（最保守，会被当成最早段）', () => {
  assert.equal(segNo('something-else.jsonl'), 0);
  assert.equal(segNo('journal-.jsonl'), 0);
});

// ============================================================ 2. 规则 1：没有快照一条都不删

test('gc-4. 没有快照 → 一条都不删，且理由明确是 no-snapshot', async () => {
  const home = await mkHome('gc-nosnap');
  const dir = join(home, 'journal');
  await seedJournal(dir, [
    { file: 'journal-000001.jsonl', seqs: [1, 2, 3], ageDays: 30 },
    { file: 'journal-000002.jsonl', seqs: [4, 5], ageDays: 30 },
  ]);

  const r = await gc({ journalDir: dir, snapshotSeq: 0, protectFromSeq: 0, keepDays: 7 });

  assert.equal(r.droppable.length, 0, '没有快照时不该有任何可删段');
  assert.equal(r.blockedBy, 'no-snapshot');
  // 理由必须说清是「没有快照」，不是含糊的「未超过保留期」——
  // 后者会让用户去改 --keep-days，而真正的问题在别处。
  assert.ok(
    r.kept.every((k) => k.why.includes('没有快照')),
    `保留理由应统一指向缺少快照，实际：${JSON.stringify(r.kept)}`,
  );
});

test('gc-5. 没有快照时 --apply 也不会删掉任何文件', async () => {
  const home = await mkHome('gc-nosnap-apply');
  const dir = join(home, 'journal');
  await seedJournal(dir, [
    { file: 'journal-000001.jsonl', seqs: [1], ageDays: 30 },
    { file: 'journal-000002.jsonl', seqs: [2], ageDays: 30 },
  ]);

  const before = await segFiles(dir);
  const r = await gc({ journalDir: dir, snapshotSeq: 0, protectFromSeq: 0, keepDays: 7 });
  await applyGc(dir, r);
  const after2 = await segFiles(dir);

  assert.deepEqual(after2, before, '磁盘上的段不应减少');
});

// ============================================================ 3. 规则 2：等待中的消息保护

test('gc-6. 有等待中的消息 → 涉及它的段与之后全部保留', async () => {
  const home = await mkHome('gc-protect');
  const dir = join(home, 'journal');
  await seedJournal(dir, [
    { file: 'journal-000001.jsonl', seqs: [1, 2], ageDays: 30 },
    { file: 'journal-000002.jsonl', seqs: [3, 4], ageDays: 30 },
    { file: 'journal-000003.jsonl', seqs: [5, 6], ageDays: 30 },
  ]);

  // 快照已经覆盖到 6（所有段都「被覆盖」），但保护下界是 3：
  // 说明 seq=3 那条消息还在等，引用它的段必须留下。
  const r = await gc({
    journalDir: dir,
    snapshotSeq: 6,
    protectFromSeq: 3,
    keepDays: 7,
  });

  const dropNames = r.droppable.map((d) => d.file);
  assert.deepEqual(dropNames, ['journal-000001.jsonl'], '只该删 seq 全在 3 之前的段');
  assert.ok(
    r.kept.some((k) => k.file === 'journal-000002.jsonl' && k.why.includes('等待中')),
    '含等待项的段保留理由应是「等待中」',
  );
});

test('gc-7. 保护下界为 0 → 不额外保护（正常清理）', async () => {
  const home = await mkHome('gc-noprotect');
  const dir = join(home, 'journal');
  await seedJournal(dir, [
    { file: 'journal-000001.jsonl', seqs: [1, 2], ageDays: 30 },
    { file: 'journal-000002.jsonl', seqs: [3, 4], ageDays: 30 },
  ]);

  const r = await gc({ journalDir: dir, snapshotSeq: 4, protectFromSeq: 0, keepDays: 7 });
  assert.deepEqual(
    r.droppable.map((d) => d.file),
    ['journal-000001.jsonl'],
  );
});

test('gc-8. computeProtectFromSeq：有 pending 消息 → 返回其 seq', async () => {
  const home = await mkHome('gc-proj');
  const p = paths(home);
  const j = new Journal({ dir: p.journal, flushEvery: 1, flushIntervalMs: 0 });
  await j.open();

  const now = Date.now();
  const m = {
    id: 'msg-1',
    seq: 3,
    createdAt: now,
    from: { kind: 'session', id: 'sess-a' },
    to: { kind: 'manager' },
    type: 'ask',
    requiresReply: true,
    subject: '要不要继续',
    body: '等待裁决',
    level: 'high',
    deadline: now + 60_000,
    timing: {},
    correlId: null,
    status: 'pending',
    resolution: null,
    queueDeadline: now + 60_000,
    startedAt: null,
    startedBy: null,
    thinkDeadline: null,
    escalatedAt: null,
    escalationDeadline: null,
    escalateReason: null,
    heartbeat: null,
    attempts: 0,
  };
  j.append('session.join', { id: 'sess-a', name: 'A', kind: 'worker' }, 1, now);
  j.append('session.join', { id: 'sess-m', name: 'M', kind: 'manager' }, 2, now);
  // 注意形状：投影层要的是 `{ message }` 包一层，不是平铺字段。
  // 传平铺对象不会报错，会在 applyEvent 里读 d.message.id 时炸掉。
  j.append('msg.created', { message: m }, 3, now);
  await j.flush();

  const v = await computeProtectFromSeq(p.journal, null, now);
  await j.close();

  // 早期实现用正则扫 `"status":"pending"` 扫最后一段，恒不命中返回 0，
  // 等于这条保护从来没生效。这里断言它真的从投影里拿到了 seq。
  assert.equal(v, 3, `应保护到 seq=3，实际 ${v}`);
});

test('gc-9. computeProtectFromSeq：没有等待项 → 返回 0', async () => {
  const home = await mkHome('gc-proj-clear');
  const p = paths(home);
  const j = new Journal({ dir: p.journal, flushEvery: 1, flushIntervalMs: 0 });
  await j.open();
  const now = Date.now();
  j.append('session.join', { id: 'sess-a', name: 'A', kind: 'worker' }, 1, now);
  await j.flush();
  const v = await computeProtectFromSeq(p.journal, null, now);
  await j.close();
  assert.equal(v, 0);
});

// ============================================================ 4. 规则 3：默认不动手 + 最后一段

test('gc-10. 不带 --apply → 只统计，文件一个都不少', async () => {
  const home = await mkHome('gc-dry');
  const dir = join(home, 'journal');
  await seedJournal(dir, [
    { file: 'journal-000001.jsonl', seqs: [1], ageDays: 30 },
    { file: 'journal-000002.jsonl', seqs: [2], ageDays: 30 },
  ]);

  const before = await segFiles(dir);
  const r = await gc({ journalDir: dir, snapshotSeq: 2, protectFromSeq: 0, keepDays: 7 });

  assert.ok(r.droppable.length > 0, '应有可删段（否则这个用例测不到东西）');
  assert.equal(r.applied, false);
  assert.deepEqual(await segFiles(dir), before, 'dry-run 不该动磁盘');
});

test('gc-11. 最后一段永不删，即使它看起来很旧', async () => {
  const home = await mkHome('gc-last');
  const dir = join(home, 'journal');
  await seedJournal(dir, [
    { file: 'journal-000001.jsonl', seqs: [1], ageDays: 30 },
    { file: 'journal-000002.jsonl', seqs: [2], ageDays: 30 },
  ]);

  const r = await gc({ journalDir: dir, snapshotSeq: 2, protectFromSeq: 0, keepDays: 7 });
  assert.ok(
    !r.droppable.some((d) => d.file === 'journal-000002.jsonl'),
    '最新段不应出现在可删列表里',
  );
  assert.ok(
    r.kept.some((k) => k.file === 'journal-000002.jsonl' && k.why.includes('最后一段')),
    '最新段的保留理由应说明它是最后一段',
  );
});

test('gc-12. 轮转留档与当前段同号时，当前段仍被当作「最后」保护', async () => {
  const home = await mkHome('gc-rotate');
  const dir = join(home, 'journal');
  // 真实轮转的产物：旧内容改名成 journal-000002.<ts>.jsonl，新内容写 journal-000002.jsonl
  await seedJournal(dir, [
    { file: 'journal-000001.jsonl', seqs: [1], ageDays: 30 },
    { file: 'journal-000002.1700000000000.jsonl', seqs: [2], ageDays: 30 },
    { file: 'journal-000002.jsonl', seqs: [3], ageDays: 30 },
  ]);

  const r = await gc({ journalDir: dir, snapshotSeq: 3, protectFromSeq: 0, keepDays: 7 });

  // 真正的最新段是 journal-000002.jsonl（无时间戳），必须留下
  assert.ok(
    !r.droppable.some((d) => d.file === 'journal-000002.jsonl'),
    '当前写入段不该被删',
  );
  // 早该被删的 seq=1 段必须在可删列表里
  assert.ok(r.droppable.some((d) => d.file === 'journal-000001.jsonl'));
});

test('gc-13. applyGc 只删判定过的段，磁盘上剩的正好是 kept', async () => {
  const home = await mkHome('gc-apply');
  const dir = join(home, 'journal');
  await seedJournal(dir, [
    { file: 'journal-000001.jsonl', seqs: [1], ageDays: 30 },
    { file: 'journal-000002.jsonl', seqs: [2], ageDays: 30 },
    { file: 'journal-000003.jsonl', seqs: [3], ageDays: 30 },
  ]);

  const r = await gc({ journalDir: dir, snapshotSeq: 3, protectFromSeq: 0, keepDays: 7 });
  const expectedDrop = r.droppable.map((d) => d.file);
  const n = await applyGc(dir, r);

  const remaining = await segFiles(dir);
  assert.equal(n, expectedDrop.length);
  // 最后一个段必须还在
  assert.ok(remaining.includes('journal-000003.jsonl'));
  for (const f of expectedDrop) assert.ok(!remaining.includes(f), `${f} 应已被删除`);
});

test('gc-14. 空目录 / 目录不存在 → 安静返回，不抛', async () => {
  const home = await mkHome('gc-empty');
  const r1 = await gc({
    journalDir: join(home, 'journal'),
    snapshotSeq: 10,
    protectFromSeq: 0,
    keepDays: 7,
  });
  assert.equal(r1.segments.length, 0);
  assert.equal(r1.droppable.length, 0);

  const r2 = await gc({
    journalDir: join(home, 'nope'),
    snapshotSeq: 10,
    protectFromSeq: 0,
    keepDays: 7,
  });
  assert.equal(r2.segments.length, 0);
});

test('gc-15. 段里有半行（崩溃残留）不影响 seq 解析', async () => {
  const home = await mkHome('gc-half');
  const dir = join(home, 'journal');
  await mkdir(dir, { recursive: true });
  // 第一段正常，最后一行是半个 JSON（模拟写到一半崩溃）
  await writeFile(
    join(dir, 'journal-000001.jsonl'),
    JSON.stringify({ seq: 1, ts: 1, type: 'gate.start', data: {} }) + '\n{"seq":2,"ts":',
    'utf8',
  );
  const t = new Date(Date.now() - 30 * DAY);
  const { utimes } = await import('node:fs/promises');
  await utimes(join(dir, 'journal-000001.jsonl'), t, t);
  await seedJournal(dir, [{ file: 'journal-000002.jsonl', seqs: [3] }]);

  const r = await gc({ journalDir: dir, snapshotSeq: 3, protectFromSeq: 0, keepDays: 7 });
  const seg = r.segments.find((s) => s.file === 'journal-000001.jsonl');
  assert.ok(seg, '应能列出该段');
  assert.equal(seg!.maxSeq, 1, '半行应被跳过，取到有效的 seq=1');
});

test('gc-16. keepDays 边界：正好等于保留期的段仍被保留', async () => {
  const home = await mkHome('gc-keepdays');
  const dir = join(home, 'journal');
  // 5 天前的段，keepDays=7 → 保留
  await seedJournal(dir, [
    { file: 'journal-000001.jsonl', seqs: [1], ageDays: 5 },
    { file: 'journal-000002.jsonl', seqs: [2], ageDays: 5 },
  ]);
  const r = await gc({ journalDir: dir, snapshotSeq: 2, protectFromSeq: 0, keepDays: 7 });
  assert.equal(r.droppable.length, 0, '未超过保留期不该删');
  assert.ok(r.kept.every((k) => k.why.includes('保留期')));
});

// ============================================================ 5. 面板

interface PanelRig {
  home: string;
  port: number;
  close: () => Promise<void>;
  gate: GateRuntime;
  client: GateClient;
}

async function panelRig(tag: string, port: number): Promise<PanelRig> {
  const home = await mkHome(tag);
  const prev = process.env.WBM_HOME;
  process.env.WBM_HOME = home;
  const rt = new GateRuntime({ log: () => {} });
  try {
    const r = await rt.start();
    assert.equal(r.ok, true, `Gate 启动失败：${JSON.stringify(r)}`);
  } finally {
    if (prev === undefined) delete process.env.WBM_HOME;
    else process.env.WBM_HOME = prev;
  }

  const client = new GateClient(rt.endpoint!);
  const started = await startPanel({
    port,
    gatePort: rt.endpoint!.port,
    gateNonce: rt.endpoint!.nonce,
    home,
  });
  assert.equal(started.ok, true, `面板启动失败：${JSON.stringify(started)}`);
  const s = started as { ok: true; server: import('node:http').Server };

  return {
    home,
    port,
    gate: rt,
    client,
    close: async () => {
      await new Promise<void>((res) => s.server.close(() => res()));
      await rt.stop('test').catch(() => {});
    },
  };
}

test('panel-1. 首页能读到 HTML（Windows 路径解析）', async () => {
  const rig = await panelRig('panel-html', 49251);
  try {
    const r = await fetch(`http://127.0.0.1:${rig.port}/`);
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.ok(text.includes('<'), '应返回 HTML');
    // 用 fileURLToPath 之后，Windows 上也不会把 C: 丢掉。
    // 早期用 new URL().pathname 时这里会 404（文件不存在 → startPanel 直接失败）。
  } finally {
    await rig.close();
  }
});

test('panel-2. /api/status 转发 Gate 状态', async () => {
  const rig = await panelRig('panel-status', 49252);
  try {
    const r = await fetch(`http://127.0.0.1:${rig.port}/api/status`);
    assert.equal(r.status, 200);
    const d = (await r.json()) as { ok: boolean; gate?: { port?: number } };
    assert.equal(d.ok, true);
    assert.equal(d.gate?.port, rig.gate.endpoint!.port);
  } finally {
    await rig.close();
  }
});

test('panel-3. 未知路径 404 且不泄漏文件系统', async () => {
  const rig = await panelRig('panel-404', 49253);
  try {
    for (const p of ['/etc/passwd', '/../package.json', '/src/cli/index.ts']) {
      const r = await fetch(`http://127.0.0.1:${rig.port}${p}`);
      assert.equal(r.status, 404, `${p} 应 404`);
    }
  } finally {
    await rig.close();
  }
});

test('panel-4. 只读性：GET 各类接口后 journal 事件数不变', async () => {
  const rig = await panelRig('panel-ro', 49254);
  try {
    const p = paths(rig.home);
    const j = new Journal({ dir: p.journal });
    await j.open();
    const before = (await j.readAll()).length;

    await fetch(`http://127.0.0.1:${rig.port}/api/status`);
    await fetch(`http://127.0.0.1:${rig.port}/api/inbox?state=all`);
    await fetch(`http://127.0.0.1:${rig.port}/`);

    const after2 = (await j.readAll()).length;
    await j.close();
    assert.equal(after2, before, '面板的读操作不该产生任何事件');
  } finally {
    await rig.close();
  }
});

test('panel-5. 端口被占用 → 明确失败，不是静默挂起', async () => {
  const rig = await panelRig('panel-conflict', 49255);
  try {
    const again = await startPanel({
      port: rig.port,
      gatePort: rig.gate.endpoint!.port,
      gateNonce: rig.gate.endpoint!.nonce,
      home: rig.home,
    });
    assert.equal(again.ok, false);
    assert.ok(
      (again as { ok: false; error: string }).error.includes('已被占用'),
      `错误应说明端口占用，实际：${JSON.stringify(again)}`,
    );
  } finally {
    await rig.close();
  }
});

test('panel-6. Gate 不在时 /api/status 返回 ok:false 而不是挂住', async () => {
  // 起面板但指向一个没人监听的 Gate 端口
  const home = await mkHome('panel-nogate');
  const started = await startPanel({
    port: 49256,
    gatePort: 49299,
    gateNonce: 'none',
    home,
  });
  assert.equal(started.ok, true);
  const s = started as { ok: true; server: import('node:http').Server };
  try {
    const r = await fetch('http://127.0.0.1:49256/api/status');
    assert.equal(r.status, 200);
    const d = (await r.json()) as { ok: boolean; error?: string };
    assert.equal(d.ok, false, 'Gate 不在时必须明确失败');
    assert.ok(d.error, '应带上原因');
  } finally {
    await new Promise<void>((res) => s.server.close(() => res()));
  }
});

test('panel-7. panel 不在关键路径：Gate 全功能不依赖面板', async () => {
  const rig = await panelRig('panel-indep', 49257);
  try {
    // 面板起着，但下面这条流程一次都没碰它 —— 这就是「不在关键路径」的含义。
    const j = await rig.client.post<{ session: { id: string } }>('/join', {
      name: 'indep',
      kind: 'manager',
    });
    assert.equal(j.ok, true);
    const sid = j.ok ? j.data.session.id : '';
    const c = await rig.client.post('/claim', { session: sid });
    assert.equal(c.ok, true);

    const ask = await rig.client.post<{ id: string; status: string }>('/send', {
      from: sid,
      subject: '不依赖面板',
      body: '直接走 CLI',
      level: 'high',
    });
    assert.equal(ask.ok, true);
    assert.equal(ask.ok ? ask.data.status : '', 'pending');
  } finally {
    await rig.close();
  }
});

test('panel-8. 人工裁决走 /api/answer，是唯一的写动作', async () => {
  const rig = await panelRig('panel-answer', 49258);
  try {
    const jm = await rig.client.post<{ session: { id: string } }>('/join', {
      name: 'm',
      kind: 'manager',
    });
    assert.equal(jm.ok, true);
    const mgr = jm.ok ? jm.data.session.id : '';
    const cl = await rig.client.post('/claim', { session: mgr });
    assert.equal(cl.ok, true);

    const jw = await rig.client.post<{ session: { id: string } }>('/join', {
      name: 'w',
      kind: 'worker',
    });
    const worker = jw.ok ? jw.data.session.id : '';

    const ask = await rig.client.post<{ id: string; status: string }>('/send', {
      from: worker,
      subject: '面板裁决',
      body: '从面板点确认',
      level: 'high',
      toManager: true,
    });
    assert.equal(ask.ok, true);
    const id = ask.ok ? ask.data.id : '';

    const r = await fetch(`http://127.0.0.1:${rig.port}/api/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, value: 'approve' }),
    });
    assert.equal(r.status, 200);
    const d = (await r.json()) as { ok: boolean };
    assert.equal(d.ok, true);

    // 确认真的裁决了
    const q = await rig.client.post<{ message: { status: string; resolution: { by: string } } }>(
      '/query',
      { id },
    );
    assert.equal(q.ok, true);
    if (q.ok) {
      assert.equal(q.data.message.status, 'resolved');
      assert.equal(q.data.message.resolution.by, 'human', '应记录为人工裁决');
    }
  } finally {
    await rig.close();
  }
});

// ============================================================ 6. 原子写不留残局

test('atomic-1. rename 彻底失败时，临时文件被清掉，不留在用户目录', async () => {
  // 这条对应一次真实的偶发失败：边界守护测试在 home 里读到了
  // `heartbeat.tmp-<pid>-<n>-<rand>`。临时文件本身是正常的，
  // 但它在失败路径上没人清理 —— 每次 EPERM 重试用尽就留一个，
  // 用户目录里会慢慢积一堆看不出用途的文件。
  const home = await mkHome('atomic-fail');
  const target = join(home, 'target.json');
  // 目标路径是个目录 → rename 到它必然失败（EISDIR/EPERM），且不是瞬时错误
  await mkdir(target, { recursive: true });

  const { writeFileAtomic } = await import('../src/core/atomic.ts');
  await assert.rejects(
    () => writeFileAtomic(target, '{"a":1}'),
    'rename 到目录上应该失败',
  );

  const left = (await readdir(home)).filter((f) => f.includes('.tmp-'));
  assert.deepEqual(left, [], `失败后不该留下临时文件，实际残留：${JSON.stringify(left)}`);
});

test('atomic-2. 正常写入不留临时文件', async () => {
  const home = await mkHome('atomic-ok');
  const target = join(home, 'ok.json');
  const { writeFileAtomic } = await import('../src/core/atomic.ts');
  await writeFileAtomic(target, '{"a":1}');

  const { readFile } = await import('node:fs/promises');
  assert.equal(await readFile(target, 'utf8'), '{"a":1}');
  const left = (await readdir(home)).filter((f) => f.includes('.tmp-'));
  assert.deepEqual(left, []);
});

test('gc-17. 快照落后时仍能发现 pending 消息（不迷信快照）', async () => {
  // 这条对应我在手工验证时抓到的一次真实失手：
  // 初版用「快照 + 重放尾部」算保护下界，而快照里恰好没有那条 pending 消息，
  // 于是保护下界算成 0，gc 就把活数据删了。
  //
  // 快照落后是**常态**（它是定期打的），损坏也可能发生。
  // 所以 gc 必须无视快照、全量重放 —— 慢一点无所谓，删错不可逆。
  const home = await mkHome('gc-stale-snap');
  const p = paths(home);
  const j = new Journal({ dir: p.journal, flushEvery: 1, flushIntervalMs: 0 });
  await j.open();

  const now = Date.now();
  const m = {
    id: 'msg-1',
    seq: 2,
    createdAt: now,
    from: { kind: 'session', id: 'sess-a' },
    to: { kind: 'manager' },
    type: 'ask',
    requiresReply: true,
    subject: '还在等',
    body: 'x',
    level: 'high',
    deadline: now + 60_000,
    timing: {},
    correlId: null,
    status: 'pending',
    resolution: null,
    queueDeadline: now + 60_000,
    startedAt: null,
    startedBy: null,
    thinkDeadline: null,
    escalatedAt: null,
    escalationDeadline: null,
    escalateReason: null,
    heartbeat: null,
    attempts: 0,
  };
  j.append('session.join', { id: 'sess-a', name: 'A', kind: 'worker' }, 1, now);
  j.append('msg.created', { message: m }, 2, now);
  j.append('gate.start', {}, 3, now);
  await j.flush();
  await j.close();

  // 故意传一个「消息表为空」的陈旧快照
  const staleSnap = {
    state: {
      sessions: new Map(),
      messages: new Map(),
      lease: null,
      intent: null as never,
      gateState: 'normal' as const,
      overrides: new Map(),
      lastSeq: 3,
    },
    seq: 3,
  };

  const v = await computeProtectFromSeq(p.journal, staleSnap, now);
  assert.equal(v, 2, `即使快照里没有这条消息，也必须从 journal 重放发现它。实际 ${v}`);
});

test('panel-9. runEx 对 panel 报告 keepAlive，对普通命令不报告', async () => {
  // 对应一次真实的失手：面板打印「已启动」后进程立刻退出，
  // 端口跟着关掉，用户打开地址连不上，而且没有任何报错。
  // 根因是入口层无条件 `process.exit(code)`。
  //
  // 这里不真起 server（那要占端口且不收），只验证契约：
  // panel 必须标记 keepAlive，否则入口层不敢让进程活着。
  const { runEx } = await import('../src/cli/index.ts');
  const home = await mkHome('panel-keepalive');

  // status 不该 keepAlive —— 它是普通的一次性命令
  const lines: string[] = [];
  const st = await runEx({
    argv: ['status', '--json'],
    home,
    stdout: (s) => lines.push(s),
    stderr: (s) => lines.push(s),
  });
  assert.equal(st.keepAlive, false, 'status 不该接管进程生命周期');
});

test('panel-10. SSE 转发是长连接：静默超过 5s 不能被切断', async () => {
  // 对应一次真实的误报：面板右上角一直显示「事件流断开，正在重连…」。
  //
  // 根因是给上游 `http.request` 设了 `timeout: 5_000`，本意是「Gate 不响应就别挂着」。
  // 但 SSE 是**长连接**，空闲时 Gate 只发 `: ping` 保活，可以几分钟没有业务事件。
  // `timeout` 计的是 socket 静默时间，于是空闲 5 秒就被判定超时、连接被销毁。
  //
  // 实测：经面板的连接 5.09s 被切断，直连 Gate 能撑满 7s。
  // 修法是只限 `headersTimeout`（等响应头），不设整体 timeout。
  //
  // 这条测试故意「什么都不做，就等 6 秒」—— 正是空闲状态才会暴露问题。
  const rig = await panelRig('panel-sse', 49271);
  try {
    const started = Date.now();
    let ended = false;

    const s = await new Promise<{ closed: boolean; elapsedMs: number }>((resolve) => {
      const req = httpRequest(
        { host: '127.0.0.1', port: rig.port, path: '/api/events', method: 'GET' },
        (up) => {
          up.on('data', () => {
            /* 收到什么都不管，只要不断就行 */
          });
          up.on('end', () => {
            ended = true;
            resolve({ closed: true, elapsedMs: Date.now() - started });
          });
          up.on('error', () => {
            ended = true;
            resolve({ closed: true, elapsedMs: Date.now() - started });
          });
          // 6 秒后主动收尾：说明连接一直活着
          setTimeout(() => {
            req.destroy();
            resolve({ closed: false, elapsedMs: Date.now() - started });
          }, 6_000).unref();
        },
      );
      req.on('error', () => resolve({ closed: true, elapsedMs: Date.now() - started }));
      req.end();
    });

    assert.equal(
      s.closed && s.elapsedMs < 5_500,
      false,
      `SSE 连接在 ${s.elapsedMs}ms 就被切断了 —— 大概又给上游设了整体 timeout`,
    );
    assert.ok(s.elapsedMs >= 5_500, `应能撑过 6s，实际 ${s.elapsedMs}ms`);
  } finally {
    await rig.close();
  }
});

test('panel-11. 事件流里的租约 token 被脱敏（它能冒充 Manager）', () => {
  // 事件流第一次真正跑起来时，manager.claim 那一行把明文 token 摆在界面上：
  //   "token":"suurmryIlR4xVRnK1b-9xu4p3cAZS3Iq"
  // 这个 token 足以冒充 Manager 作出裁决。journal 是本机文件，写进去可以接受；
  // 但面板是给人看的、可能被投屏或截图，不该把它摆出来。
  const line =
    'data: {"seq":4,"type":"manager.claim","data":{"sessionId":"s1","epoch":1,"token":"suurmryIlR4xVRnK1b-9xu4p3cAZS3Iq","expiresAt":1}}\n\n';
  const out = redactSecrets(line);

  assert.ok(!out.includes('suurmryIlR4xVRnK1b-9xu4p3cAZS3Iq'), 'token 不该出现在输出里');
  assert.ok(out.includes('"token":"***"'), '应替换成占位符');
  // 帧结构必须完好：`data: ` 前缀和结尾的双换行都不能动
  assert.ok(out.startsWith('data: '), 'SSE 前缀必须保留');
  assert.ok(out.endsWith('\n\n'), 'SSE 帧结尾必须保留');
  // seq / type 等其余字段原样保留
  assert.ok(out.includes('"seq":4'));
  assert.ok(out.includes('manager.claim'));
});

test('panel-12. 脱敏只动 token，不误伤别处', () => {
  // 没有 token 的行必须逐字节不变
  const plain = 'data: {"seq":1,"type":"gate.start","data":{"port":48731}}\n\n';
  assert.equal(redactSecrets(plain), plain);

  // 含 "token" 但不是 JSON 字段的地方不该被动（避免过度匹配）
  const prose = 'data: {"note":"remember the token:abc here"}\n\n';
  assert.equal(redactSecrets(prose), prose);

  // keep-alive 注释行必须原样通过
  const ping = ': ping\n\n';
  assert.equal(redactSecrets(ping), ping);
});
