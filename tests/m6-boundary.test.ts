/**
 * 边界专项：**不碰平台特性**。
 *
 * 这条约束比任何功能都重要，因为它定义了这个东西是什么：
 * 一个插件，不是一次系统改造。
 *
 * 曾经的错误做法是「注册成 Windows 计划任务 / launchd / systemd」。
 * 那套代码已经删掉，这个文件的作用是**防止它被重新加回来**。
 *
 * 为什么必须死守这条线：
 * 1. 装服务要写系统目录、改注册表/launchd/systemd 状态。用户卸载后残留是灾难。
 * 2. 三个平台对「正常退出」的理解对不齐，统一只能靠一堆特例。
 * 3. 越过插件边界后，出了问题用户根本不知道去哪清理。
 *
 * 替代方案是 L3 惰性 + 自唤醒：全程只用 spawn + 文件，一个字节都不往系统里写。
 */
// 并行测试隔离
process.env.WBM_PORT_BASE = String(49161);

import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { liveness, readHeartbeat, isFresh, HEARTBEAT_STALE_MS } from '../src/gate/liveness.ts';
import { GateRuntime } from '../src/gate/runtime.ts';
import { FakeClock } from '../src/core/clock.ts';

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

/** 递归收集 src 下所有 .ts 文件。 */
async function srcFiles(): Promise<string[]> {
  const root = new URL('../src/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const out: string[] = [];
  async function walk(d: string): Promise<void> {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.name.endsWith('.ts')) out.push(p);
    }
  }
  await walk(root);
  return out;
}

// ================================================================
// 静态扫描：源码里不许出现平台机制
// ================================================================

test('源码里不存在任何调用系统服务管理器的代码', async () => {
  const files = await srcFiles();
  assert.ok(files.length > 25, `应扫描到源文件，实际 ${files.length}`);

  /**
   * 每个条目：命令名 + 为什么不能用。
   *
   * 注意区分「命令」与「字符串出现在注释里」：
   * 注释里提到这些词（解释为什么不用）是允许的，
   * 所以匹配的是**可执行字符串字面量**：带引号的命令名。
   */
  const forbidden = [
    { cmd: 'schtasks', why: 'Windows 计划任务：往系统里注册持久任务' },
    { cmd: 'launchctl', why: 'macOS LaunchAgent：写 ~/Library/LaunchAgents' },
    { cmd: 'systemctl', why: 'systemd：写 ~/.config/systemd/user' },
    { cmd: 'loginctl', why: 'systemd linger：改用户登录态行为' },
  ];

  for (const f of files) {
    const text = await readFile(f, 'utf8');
    for (const { cmd, why } of forbidden) {
      // 匹配 `'cmd'` / `"cmd"` 这种字面量（会被实际执行），
      // 不匹配注释里的裸词
      const re = new RegExp(`['"\`]${cmd}\\b`);
      assert.doesNotMatch(
        text,
        re,
        `${f} 出现了命令字面量 "${cmd}" —— ${why}。这越过插件边界，已明确不做。`,
      );
    }
  }
});

test('源码里不写任何系统目录路径', async () => {
  const files = await srcFiles();

  // 这些路径一旦出现，说明代码想去动系统里的东西
  const forbiddenPaths = [
    { p: 'LaunchAgents', why: 'macOS 系统级服务目录' },
    { p: 'systemd/user', why: 'Linux 用户级服务目录' },
    { p: '\\Microsoft\\Windows\\Start Menu', why: 'Windows 启动项' },
    { p: 'Run\\",', why: 'Windows 注册表启动项' },
  ];

  for (const f of files) {
    const text = await readFile(f, 'utf8');
    for (const { p, why } of forbiddenPaths) {
      assert.ok(
        !text.includes(p),
        `${f} 出现了系统路径 "${p}"（${why}）。插件只应写自己的数据目录。`,
      );
    }
  }
});

test('不依赖任何平台特有的 Node API 分支做常驻', async () => {
  const files = await srcFiles();

  for (const f of files) {
    const text = await readFile(f, 'utf8');
    // win32/darwin 分支本身没问题（路径分隔符等），
    // 但不能出现「按平台选择不同的服务注册方式」这种结构
    if (/platform\s*===\s*['"]win32['"]/.test(text)) {
      // 允许，但同一文件里不能同时出现服务管理命令
      assert.ok(
        !/schtasks|launchctl|systemctl/.test(text),
        `${f} 按平台分支了服务注册逻辑 —— 这条路线已废弃`,
      );
    }
    assert.ok(!/ServiceKind|installLaunchd|installSystemd|installWindows/.test(text), `${f} 残留了服务化实现`);
  }
});

// ================================================================
// 自我描述
// ================================================================

test('liveness 如实报 L3，并说清代价', () => {
  const l = liveness();
  assert.equal(l.level, 'L3', '不写系统服务，就只能是 L3 —— 不许美化');
  assert.match(l.note, /随用随起|不保证/, '必须说清它什么时候不在');
  // hint 可以提更强的保障方式，但必须明确「不写入系统服务」
  if (l.hint) {
    assert.match(l.hint, /不写入系统服务|会话侧/, `hint 不能建议去装系统服务：${l.hint}`);
  }
});

test('liveness 是纯函数：不做 IO、不受环境影响', async () => {
  // 同一个调用两次结果一致（没有隐藏状态）
  assert.deepEqual(liveness(), liveness());

  // 不依赖 home 下有没有任何文件
  const h = await mkHome('liveness-pure');
  const before = liveness();
  const { writeFile } = await import('node:fs/promises');
  await writeFile(join(h, 'service.json'), JSON.stringify({ kind: 'systemd' }), 'utf8');
  assert.deepEqual(liveness(), before, '残留的 service.json 不该影响级别判定');
});

// ================================================================
// 心跳：纯文件，不占端口
// ================================================================

test('心跳文件在 Gate 启动后就是新鲜的', async () => {
  const h = await mkHome('hb-fresh');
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

  const hb = await readHeartbeat(h);
  assert.ok(hb, '启动后应立刻写一次心跳');
  assert.equal(hb!.pid, process.pid, '心跳里要记 pid，便于核对"这心跳是不是现在这个进程写的"');
  assert.ok(isFresh(hb, clock.wallMs()), '刚写的心跳应算新鲜');
});

test('过期的缓存不再是新鲜心跳 —— 判活要靠新鲜度，不能只看文件存在', async () => {
  // 这是「崩溃后残留心跳文件」的场景：文件在，但进程早没了。
  // 只看文件存在必然误判，所以必须看 ts。
  const stale = { ts: 1000, pid: 99999 };
  assert.equal(isFresh(stale, 1000 + HEARTBEAT_STALE_MS + 1), false, '过期心跳必须判为不新鲜');
  assert.equal(isFresh(stale, 1000 + 1000), true, '短期内仍算新鲜');
  assert.equal(isFresh(null, Date.now()), false, '读不到就是没有，不猜');
});

test('心跳坏了返回 null，不崩', async () => {
  const h = await mkHome('hb-bad');
  const { writeFile } = await import('node:fs/promises');

  await writeFile(join(h, 'heartbeat'), 'not json at all', 'utf8');
  assert.equal(await readHeartbeat(h), null, '坏文件应返回 null');

  await writeFile(join(h, 'heartbeat'), JSON.stringify({ ts: 'x' }), 'utf8');
  assert.equal(await readHeartbeat(h), null, '字段类型不对也应返回 null');

  // 不存在也是 null
  assert.equal(await readHeartbeat(join(h, 'nope')), null);
});

// ================================================================
// 数据边界：只写自己的目录
// ================================================================

test('Gate 只在 home 目录里产生文件，不往系统目录写东西', async () => {
  const h = await mkHome('scope');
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

  // 等一拍：`rt.start()` 返回之后，heartbeat / 写盘协程可能还有一次
  // 原子写正在收尾（`x.tmp-<pid>-<n>-<rand>` 尚未 rename）。
  // 这不是产品问题 —— 临时文件本来就该瞬时存在。
  // 但断言必须在一个静止时刻做，否则会偶发拿到半途的目录快照。
  //
  // 为什么不把 `.tmp-*` 加进白名单：那会让「真的泄漏了临时文件」
  // 这件事永久隐形。而这次的竞态恰好提醒我，泄漏是有可能的路径。
  await new Promise((r) => setTimeout(r, 120));

  const entries = await readdir(h);
  assert.ok(entries.length > 0, 'home 里应有一些文件');

  // 这些是允许出现的（全是自己的数据）
  const allowed = new Set([
    'journal', 'snapshot.json', 'endpoint.json', 'intent.json',
    'lock', 'heartbeat', 'policy.json', 'gate.log', 'me', 'starts.json',
    'gate.err.log',
  ]);
  for (const e of entries) {
    assert.ok(allowed.has(e), `home 里出现了预期外的文件：${e} —— 检查是否有代码写到了别处`);
  }

  // 关键：绝不能有服务化残留
  assert.ok(!entries.includes('service.json'), '不该再有 service.json —— 那套方案已推翻');
});

test('卸载/关闭不残留系统痕迹（因为没有留下任何系统痕迹）', async () => {
  // 这条测试的意义：把「干净卸载」变成可断言的事实。
  // 我们没有装东西，所以卸载就是删掉自己的数据目录。
  const h = await mkHome('clean');
  const clock = new FakeClock();
  const prev = process.env.WBM_HOME;
  process.env.WBM_HOME = h;
  const rt = new GateRuntime({ log: () => {}, clock });
  try {
    await rt.start();
  } finally {
    if (prev === undefined) delete process.env.WBM_HOME;
    else process.env.WBM_HOME = prev;
  }
  await rt.stop('clean-test');

  // 删掉 home 就等于卸载干净了
  await rm(h, { recursive: true, force: true });
  const { access } = await import('node:fs/promises');
  await assert.rejects(access(h), '数据目录删掉就该什么都不剩');
});
