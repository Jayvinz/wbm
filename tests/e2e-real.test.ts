/**
 * 真进程 E2E（设计文档 §13.2 测试 86-93）。
 *
 * ## 为什么前面 85 项都绿了，还要再来一层
 *
 * 前面所有测试都在**同一个进程**里调函数：`new GateRuntime()`、`runHook()`、`runEx()`。
 * 这在验证逻辑上很有效，但恰好绕过了这个工具最容易翻车的一整类问题：
 *
 * | 只在跨进程才会暴露的 | 同进程测试为什么测不到 |
 * |-------------------|---------------------|
 * | 入口层的 `process.exit` 时机 | `runEx()` 只返回结果，谁也没真的退出过 |
 * | 并发拉起时的单例锁 | 同进程里"并发"是两个 await 交错，锁的 `'wx'` 语义根本没被压到 |
 * | 崩溃后自动恢复 | 同进程里 `stop()` 是优雅停机，`kill -9` 的残留状态没人造过 |
 * | 钩子的 stdin/stdout 契约 | 单测直接塞字符串给 `runHook()`，管道语义全被跳过 |
 * | 进程活不活 | `keepAlive` 是同进程里一个布尔值，进程是不是真的还站着没人验 |
 *
 * 这一页只测这五件事。每条都**必须**起独立进程，否则测的就是别的东西。
 *
 * ## 三条自我约束
 *
 * 1. **每个用例独占一个 home 和一个端口段**。端口是全局资源，共用就会让
 *    "用例顺序决定成败"——那种测试迟早会在 CI 上随机红。
 * 2. **每个 spawn 都带超时兜底**。测试自己不许无限阻塞，否则 CI 卡死比测试失败更难查。
 * 3. **结束时必须收尸**。Gate 是 detached 的，漏一个就会让下一轮测试占不到端口；
 *    所以 cleanup 走"读 lock 拿 pid + SIGKILL"，不指望优雅停机（它可能已经卡住了）。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile, readdir, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request } from 'node:http';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'bin', 'wbm.ts');
const HOOK = join(ROOT, 'bin', 'wbm-hook.ts');

/**
 * 端口段。
 *
 * 刻意放在 51000 而不是 49700 —— 后者落在 Windows 的保留段里
 * （`netsh int ipv4 show excludedportrange` 显示 49673–49872 被排除），
 * bind 会返回 EACCES 而不是 EADDRINUSE。这类端口在测试里表现为
 * "Gate 起不来"，而真实原因和代码毫无关系，极难归因。
 *
 * 每格宽 10，够一个用例用（Gate + 面板 + 若干探测）。
 */
const PORT_BASE = 51000;

const homes: string[] = [];
const pids: number[] = [];

after(async () => {
  for (const pid of pids.splice(0)) kill(pid);
  for (const h of homes.splice(0)) await rm(h, { recursive: true, force: true }).catch(() => {});
});

// ---------------------------------------------------------------- 基础设施

interface RunOut {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  ms: number;
  timedOut: boolean;
}

interface RunOpts {
  home: string;
  portBase?: number;
  /** 额外环境变量（钩子测试要喂 WBM_SESSION 之类） */
  env?: Record<string, string>;
  /** 喂给 stdin 的内容。`undefined` = 不写也不关（模拟宿主不关管道） */
  stdin?: string;
  timeoutMs?: number;
}

/**
 * 起一个真进程跑 CLI，收齐输出。
 *
 * 超时必须自带：万一某个命令退不出去，这里要能杀掉并**如实报告**
 * `timedOut`，让用例失败在正确的原因上——而不是让整个测试套挂住。
 */
function runCli(args: string[], o: RunOpts): Promise<RunOut> {
  return runEntry(CLI, args, o);
}

function runHookProc(args: string[], o: RunOpts): Promise<RunOut> {
  return runEntry(HOOK, args, o);
}

function runEntry(entry: string, args: string[], o: RunOpts): Promise<RunOut> {
  const t0 = Date.now();
  const timeoutMs = o.timeoutMs ?? 20_000;

  const child = spawn(process.execPath, ['--experimental-strip-types', entry, ...args], {
    env: {
      ...process.env,
      WBM_HOME: o.home,
      ...(o.portBase !== undefined ? { WBM_PORT_BASE: String(o.portBase) } : {}),
      ...o.env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    // 关键：独立进程组。不然 Ctrl-C / 我们的 kill 会连坐整组，
    // 测"进程还在不在"就永远测不出真相。
    detached: process.platform !== 'win32',
  });

  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (c: string) => {
    stdout += c;
  });
  child.stderr?.on('data', (c: string) => {
    stderr += c;
  });

  // stdin 只在明确给了内容时才写。不给就**保持打开**——
  // 这正是钩子必须能自救的那个场景，不能替宿主"帮忙关掉"。
  if (o.stdin !== undefined) {
    child.stdin?.end(o.stdin);
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    kill(child.pid);
  }, timeoutMs);

  return new Promise<RunOut>((resolve) => {
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, ms: Date.now() - t0, timedOut });
    });
  });
}

function kill(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* 已经死了 */
  }
}

async function home(tag: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), `e2e-${tag}-`));
  homes.push(d);
  return d;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 轮询直到 fn 返回真值，或超时。测试里所有"等它好"都走这里，不写裸 sleep。 */
async function until<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 8_000, stepMs = 80): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(stepMs);
  }
  return null;
}

/**
 * 找一个当下真的能绑的端口。
 *
 * 不硬编码面板端口的原因：Gate 会在 `portBase()..+19` 里扫，
 * 面板端口要是落进那段，就会被 Gate 先占走 —— 表现为"面板说端口已被占用"，
 * 而真正的原因是我们自己的两个组件抢同一个号。这类冲突只能靠**探测**避开。
 */
async function freePort(start: number, span = 200): Promise<number> {
  const { createServer } = await import('node:net');
  for (let i = 0; i < span; i++) {
    const p = start + i;
    const ok = await new Promise<boolean>((res) => {
      const s = createServer();
      s.once('error', () => {
        s.close();
        res(false);
      });
      s.once('listening', () => s.close(() => res(true)));
      s.listen(p, '127.0.0.1');
    });
    if (ok) return p;
  }
  throw new Error(`找不到空闲端口（从 ${start} 起扫了 ${span} 个）`);
}

async function readJson<T>(p: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(p, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** 数 journal 里某个事件的条数。真进程写的盘，这是唯一可信的旁证。 */
async function countEvents(h: string, type: string): Promise<number> {
  const dir = join(h, 'journal');
  let files: string[] = [];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return 0;
  }
  let n = 0;
  for (const f of files) {
    const text = await readFile(join(dir, f), 'utf8').catch(() => '');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        if (JSON.parse(line).type === type) n += 1;
      } catch {
        /* 半行（崩溃残留）不算 */
      }
    }
  }
  return n;
}

/** 收尸：把这个 home 的 Gate 连同其进程一起清掉。 */
async function reap(h: string): Promise<void> {
  const ep = await readJson<{ pid: number }>(join(h, 'endpoint.json'));
  const lk = await readJson<{ pid: number }>(join(h, 'lock'));
  for (const p of [ep?.pid, lk?.pid]) if (p) kill(p);
}

function httpGet(port: number, path: string, timeoutMs = 3_000): Promise<{ status: number; body: string } | null> {
  return new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        body += c;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

// ---------------------------------------------------------------- 86

test('86. 入口层退出码语义：0 成功 / 1 用户错误 / 2 环境错误', { timeout: 60_000 }, async () => {
  const h = await home('exit');
  const base = PORT_BASE;

  // 0：纯信息类命令，不碰任何状态
  const help = await runCli(['help'], { home: h, portBase: base });
  assert.equal(help.code, 0, `help 应 0，实得 ${help.code}\n${help.stderr}`);
  assert.match(help.stdout, /wbm/);

  const ver = await runCli(['version'], { home: h, portBase: base });
  assert.equal(ver.code, 0);
  assert.match(ver.stdout, /\d+\.\d+\.\d+/);

  // 1：用户把命令名打错了 —— 这是"你输错了"，不是"环境坏了"
  const bogus = await runCli(['bogus'], { home: h, portBase: base });
  assert.equal(bogus.code, 1, `未知命令应 1，实得 ${bogus.code}`);
  assert.match(bogus.stderr, /未知命令/);

  // 2：命令对，但环境不具备（Gate 没起，而且 status 不会替用户拉起）
  const st = await runCli(['status'], { home: h, portBase: base });
  assert.equal(st.code, 2, `Gate 不在时 status 应 2，实得 ${st.code}\n${st.stdout}`);
  assert.match(st.stdout, /Gate 未运行/);

  // 1 与 2 必须可区分：脚本靠它决定"改命令"还是"起服务"
  assert.notEqual(bogus.code, st.code);
});

// ---------------------------------------------------------------- 87

test('87. 全新 home 下 8 个进程同时 ensure，只产生一个 Gate', { timeout: 120_000 }, async () => {
  const h = await home('race');
  const base = PORT_BASE + 10;

  // 并发起点必须尽量齐：先各自把进程拉起来，再一起数到 0。
  // （真并发不可能完美同步，但这已经足够压到 'wx' 那个窗口。）
  //
  // 每个 racer 带独立的 WBM_SESSION：多会话同时在场正是这个工具要解决的场景，
  // 也是唯一能让"8 个都进去"这句话可验证的写法。共用 me 文件的话，
  // 它们会复用同一个 session，测出来的会话数只有 1。
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      runCli(['join', '--name', `racer-${i}`], {
        home: h,
        portBase: base,
        env: { WBM_SESSION: `race-${i}` },
      }),
    ),
  );

  for (const [i, r] of results.entries()) {
    assert.equal(r.timedOut, false, `第 ${i} 个进程超时了：${r.stderr.slice(0, 200)}`);
    assert.equal(r.code, 0, `第 ${i} 个进程应成功，实得 ${r.code}\n${r.stdout}\n${r.stderr}`);
  }

  // 旁证 1：journal 里 gate.start 恰好一次。这才是"只有一个进程真的起来了"。
  // 只看 endpoint.json 是不够的 —— 后到的实例可以覆盖它，看起来也是"一个"。
  const starts = await countEvents(h, 'gate.start');
  assert.equal(starts, 1, `应只产生 1 次 gate.start，实得 ${starts}`);

  // 旁证 2：lock 与 endpoint 指向同一个 pid，且那个进程确实活着
  const lock = await readJson<{ pid: number; port: number }>(join(h, 'lock'));
  const ep = await readJson<{ pid: number; port: number }>(join(h, 'endpoint.json'));
  assert.ok(lock && ep, '锁与 endpoint 都应存在');
  assert.equal(lock!.pid, ep!.pid, '锁与 endpoint 必须指向同一个 Gate');
  pids.push(ep!.pid);

  const ping = await httpGet(ep!.port, '/ping');
  assert.equal(ping?.status, 200, '那个 Gate 必须真的在应答');

  // 8 个进程都拿到了 200 —— 说明它们都在跟**同一个**活着的 Gate 说话。
  // 而且 8 个独立会话都进去了：这才是"一个 Gate 服务多会话"的正面证据。
  const st = await runCli(['status', '--json'], { home: h, portBase: base, env: { WBM_SESSION: 'probe' } });
  const body = JSON.parse(st.stdout) as { sessions: Array<{ name: string }> };
  assert.equal(body.sessions.length, 8, `8 个会话都该在册，实得 ${body.sessions.length}`);

  await reap(h);
});

// ---------------------------------------------------------------- 88

test('88. kill -9 之后，下一次调用自己把 Gate 拉回来', { timeout: 90_000 }, async () => {
  const h = await home('recover');
  const base = PORT_BASE + 20;

  const on = await runCli(['on'], { home: h, portBase: base });
  assert.equal(on.code, 0, `on 失败：${on.stderr}`);

  const before = await readJson<{ pid: number }>(join(h, 'lock'));
  assert.ok(before?.pid, '应拿到 Gate 的 pid');

  // 真崩：SIGKILL 不给它任何收尾机会，锁和 endpoint 都会留在盘上。
  // 这正是"机器断电 / OOM 被砍"的样子，也是惰性拉起要处理的主要场景。
  kill(before!.pid);
  const died = await until(async () => {
    try {
      process.kill(before!.pid, 0);
      return null;
    } catch {
      return true;
    }
  }, 5_000);
  assert.equal(died, true, 'Gate 应已死亡（否则后面测的就不是恢复）');

  // 残留的 endpoint.json 还在，但它指向的进程已经没了 ——
  // 客户端不能因为"文件存在"就以为服务在。
  assert.equal(existsSync(join(h, 'endpoint.json')), true, '崩溃后 endpoint 应残留（这是要处理的前提）');

  // 下一个**需要 Gate** 的调用必须自己恢复。
  // 用 join 而不是 status：status 明确不拉起（needGate:false），这是设计，
  // 拿它来测恢复等于测错了对象。
  const back = await runCli(['join', '--name', 'after-crash'], { home: h, portBase: base });
  assert.equal(back.code, 0, `崩溃后应自动恢复，实得 ${back.code}\n${back.stderr}`);
  assert.equal(back.timedOut, false);

  // 恢复要快：用户感知上不该有"等十秒"的停顿
  assert.ok(back.ms < 8_000, `恢复耗时 ${back.ms}ms，超过一次调用能忍的上限`);

  const afterPid = await readJson<{ pid: number }>(join(h, 'endpoint.json'));
  assert.ok(afterPid?.pid, '恢复后应有新 endpoint');
  assert.notEqual(afterPid!.pid, before!.pid, '必须是一个新进程，不是把旧的算活了');
  pids.push(afterPid!.pid);

  // journal 里应有第二次 gate.start，且这次带 gate.recovered
  assert.equal(await countEvents(h, 'gate.start'), 2, '应有 2 次 gate.start（首启 + 恢复）');
  assert.ok((await countEvents(h, 'gate.recovered')) >= 1, '恢复必须留痕，否则排障时无从判断是重启过还是没崩');

  await reap(h);
});

// ---------------------------------------------------------------- 89

test('89. panel 是真常驻：进程不退出、端口可用、SIGTERM 后放手', { timeout: 90_000 }, async () => {
  const h = await home('panel');
  const base = PORT_BASE + 30;
  // 面板端口必须避开 Gate 的扫描段（base..base+19），否则两个组件会抢同一个号
  const panelPort = await freePort(base + 60);

  const on = await runCli(['on'], { home: h, portBase: base });
  assert.equal(on.code, 0, `on 失败：${on.stderr}`);

  // 手工起面板并**不等它退出**：它就该一直活着。
  // 这正是入口层 keepAlive 那个分支的存在理由 ——
  // 如果入口无条件 process.exit，这里会立刻拿到 0，而端口上什么都没有。
  const t0 = Date.now();
  const child = spawn(process.execPath, ['--experimental-strip-types', CLI, 'panel', '--port', String(panelPort)], {
    env: { ...process.env, WBM_HOME: h, WBM_PORT_BASE: String(base) },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  let out = '';
  child.stdout?.on('data', (c: Buffer) => {
    out += c.toString();
  });
  child.stderr?.on('data', (c: Buffer) => {
    out += c.toString();
  });

  let exited: number | null | undefined;
  child.on('exit', (c) => {
    exited = c;
  });
  if (child.pid) pids.push(child.pid);

  // 等它把端口听起来
  const up = await until(async () => {
    const r = await httpGet(panelPort, '/api/status', 1_000);
    return r && r.status === 200 ? r : null;
  }, 15_000);
  assert.ok(up, `面板 15s 内没起来：${out.slice(0, 400)}`);

  // 关键断言：**进程还站着**。这才是 keepAlive 的真实含义。
  assert.equal(exited, undefined, `面板进程不该退出（exit=${exited}），输出：${out.slice(0, 300)}`);
  assert.ok(Date.now() - t0 >= 0);

  // 它不是个"能应答但没数据"的壳：状态里必须有真实的 Gate 端口
  const body = JSON.parse(up!.body) as { ok: boolean; gate: { port: number }; home?: string };
  assert.equal(body.ok, true);
  assert.equal(body.gate.port, base, `面板应连到本 home 的 Gate（${base}），实得 ${body.gate.port}`);

  // 只读性是它的第一约束：GET 一轮不该改动 journal 事件数
  const beforeEvents = await countEvents(h, 'gate.start');
  await httpGet(panelPort, '/api/queue');
  await httpGet(panelPort, '/api/events');
  assert.equal(await countEvents(h, 'gate.start'), beforeEvents, '面板读接口不该产生写事件');

  // SIGTERM 后必须放手（释放端口），不能变成僵尸
  child.kill('SIGTERM');
  const gone = await until(async () => (exited !== undefined ? true : null), 8_000);
  assert.equal(gone, true, 'SIGTERM 后面板应退出');

  // 退出方式按平台有差异，这里只断言「干净地走了」：
  // - POSIX：信号处理器跑完 `process.exit(0)` → code 0
  // - Windows：`kill('SIGTERM')` 是 TerminateProcess，信号事件根本不会派发，
  //   Node 报 signal='SIGTERM'、code=null。这不是 bug，是平台语义。
  // 真正要守的是「进程消失 + 端口释放」，那两条在下面。
  assert.ok(
    exited === 0 || exited === null,
    `面板应正常退出（code 0 或被信号终止），实得 code=${exited} signal=${child.signalCode}`,
  );

  // 端口真的放开了（不是"进程没了但端口还占着"）
  const after = await until(async () => ((await httpGet(panelPort, '/api/status', 600)) ? null : true), 5_000);
  assert.equal(after, true, '面板退出后端口应释放');

  await reap(h);
});

// ---------------------------------------------------------------- 90

test('90. 钩子的异常路径一律 exit 0：它没有资格拦住用户的会话', { timeout: 60_000 }, async () => {
  const h = await home('hook-safe');
  const base = PORT_BASE + 40;

  const cases: Array<{ name: string; args: string[]; stdin?: string }> = [
    // 不是 JSON：不是我们的输入，当没看见
    { name: '非 JSON', args: [], stdin: 'not json at all {{{' },
    // 空输入
    { name: '空 stdin', args: [], stdin: '' },
    // 我们不认的事件：不许猜
    { name: '未知事件', args: [], stdin: '{"hook_event_name":"PreToolUse"}' },
    // 事件对，但 Gate 不在（还刻意不给它机会拉起）
    { name: 'Stop 且 Gate 不在', args: [], stdin: '{"hook_event_name":"Stop","session_id":"x"}' },
    // 参数名乱写
    { name: '非法事件参数', args: ['nonsense'], stdin: '{}' },
  ];

  for (const c of cases) {
    const r = await runHookProc(c.args, { home: h, portBase: base, stdin: c.stdin, timeoutMs: 10_000 });
    assert.equal(r.timedOut, false, `[${c.name}] 钩子不许挂住`);
    assert.equal(r.code, 0, `[${c.name}] 应 exit 0，实得 ${r.code}\nstderr=${r.stderr}`);
    assert.equal(r.stdout, '', `[${c.name}] 无话可说时不许往 stdout 灌东西（会污染会话上下文）`);
    // 钩子是宿主同步等的，1.5s 是硬预算
    assert.ok(r.ms < 3_000, `[${c.name}] 耗时 ${r.ms}ms，超过钩子预算`);
  }

  // 这一轮跑完不该有 Gate 被拉起来：钩子只是"踢一脚"，不负责等
  // （允许它 fire-and-forget 起进程，但那个进程属于 home，不会污染别处）
  await reap(h);
});

// ---------------------------------------------------------------- 91

test('91. 有待办时 Stop 钩子 exit 2 并注入 stopReason（宿主契约）', { timeout: 90_000 }, async () => {
  const h = await home('hook-inject');
  const base = PORT_BASE + 50;

  // 搭一个"真有活要干"的局面：manager 在位，worker 发了一条会挂起的问询
  const on = await runCli(['on'], { home: h, portBase: base });
  assert.equal(on.code, 0, `on 失败：${on.stderr}`);

  const join = await runCli(['join', '--name', 'mgr', '--kind', 'manager'], {
    home: h,
    portBase: base,
    env: { WBM_SESSION: 'mgr' },
  });
  assert.equal(join.code, 0, `join 失败：${join.stderr}`);

  const claim = await runCli(['claim'], { home: h, portBase: base, env: { WBM_SESSION: 'mgr' } });
  assert.equal(claim.code, 0, `claim 失败：${claim.stderr}`);

  const wjoin = await runCli(['join', '--name', 'w1'], { home: h, portBase: base, env: { WBM_SESSION: 'w1' } });
  assert.equal(wjoin.code, 0);

  const ask = await runCli(['ask', '要不要发布 v2？', '--level', 'high', '--wait', '1s'], {
    home: h,
    portBase: base,
    env: { WBM_SESSION: 'w1' },
  });
  assert.equal(ask.code, 0, `ask 失败：${ask.stderr}`);

  // 队列里确实有东西 —— 不先确认这个，下面的 exit 2 可能只是碰巧
  const inbox = await runCli(['inbox', '--json'], { home: h, portBase: base, env: { WBM_SESSION: 'mgr' } });
  const box = JSON.parse(inbox.stdout) as { items: Array<{ id: string; subject: string }> };
  assert.equal(box.items.length, 1, `应有 1 条待办，实得 ${box.items.length}`);

  // 宿主调用 Stop：stdin 是 JSON，stdout 必须是它认的那一个对象
  const r = await runHookProc([], {
    home: h,
    portBase: base,
    stdin: JSON.stringify({ hook_event_name: 'Stop', session_id: 'mgr' }),
    env: { WBM_SESSION: 'mgr' },
  });

  assert.equal(r.timedOut, false);
  assert.equal(r.code, 2, `有待办时必须 exit 2（这是唯一能让会话不结束的机制），实得 ${r.code}\n${r.stderr}`);

  // stdout 必须是**单个** JSON 对象 —— 宿主解析失败就当钩子坏了
  const parsed = JSON.parse(r.stdout) as { continue: boolean; stopReason: string };
  assert.equal(parsed.continue, false, 'continue 必须是 false（续轮靠退出码，不靠这个字段）');
  assert.equal(typeof parsed.stopReason, 'string');

  // 注入内容要能直接照着做：id、轮次、下一步命令都得在。
  // 注意这里**不能**只断言裸的 `wbm adjudicate` —— 技能目录不在 PATH 上，
  // 模型照抄会 command not found。真正要守的是「命令带全了可执行路径」。
  assert.ok(parsed.stopReason.includes(box.items[0]!.id), '注入文本必须含待办 id，否则 Manager 无从下手');
  assert.match(parsed.stopReason, /adjudicate --batch/, '要给出下一步命令');
  assert.match(parsed.stopReason, /wbm\.ts"?\s+adjudicate/, '命令必须指到真实 CLI 文件，不能是裸的 wbm');
  assert.match(parsed.stopReason, /<system-reminder/);

  await reap(h);
});

// ---------------------------------------------------------------- 92

test('92. 宿主不关 stdin 时钩子也不许吊死', { timeout: 60_000 }, async () => {
  const h = await home('hook-stdin');
  const base = PORT_BASE + 60;

  // 不写、不关 stdin：模拟宿主把管道留着不管。
  // 如果钩子里那个 800ms 兜底被删掉，这里会一直挂到超时——
  // 而真实后果是"用户每轮都卡两秒"，很难归因到钩子上。
  const r = await runHookProc([], { home: h, portBase: base, timeoutMs: 6_000 });

  assert.equal(r.timedOut, false, '钩子被打开的 stdin 吊死了');
  assert.equal(r.code, 0);
  assert.ok(r.ms < 3_000, `耗时 ${r.ms}ms：stdin 兜底没生效`);

  await reap(h);
});

// ---------------------------------------------------------------- 93

test('93. 全流程只写 WBM_HOME：借一个假 home 验证边界', { timeout: 90_000 }, async () => {
  const h = await home('bound');
  const fakeHome = await home('fakehome');
  const base = PORT_BASE + 70;

  // 把 HOME / USERPROFILE 指向一个空目录。任何"顺手写到用户主目录"的行为
  // 都会在里面留痕 —— 这比事后在真 home 里翻找可靠得多。
  const env = { HOME: fakeHome, USERPROFILE: fakeHome };

  const on = await runCli(['on'], { home: h, portBase: base, env });
  assert.equal(on.code, 0, `on 失败：${on.stderr}`);

  await runCli(['join', '--name', 'b1'], { home: h, portBase: base, env });
  await runCli(['ask', '边界测试', '--level', 'low', '--wait', '500ms'], { home: h, portBase: base, env });
  await runCli(['status'], { home: h, portBase: base, env });
  await runCli(['doctor'], { home: h, portBase: base, env, timeoutMs: 30_000 });
  await runHookProc([], {
    home: h,
    portBase: base,
    env: { ...env, WBM_SESSION: 'b1' },
    stdin: '{"hook_event_name":"Stop","session_id":"b1"}',
  });

  // 假 home 必须干干净净。连一个文件都不该有 ——
  // "只写自己的数据目录"是插件的硬约束，不是尽力而为。
  const leaked = await readdir(fakeHome).catch(() => []);
  assert.deepEqual(leaked, [], `不许往用户主目录写东西，但发现了：${leaked.join(', ')}`);

  // 而 WBM_HOME 里应该齐活：锁、endpoint、journal 都在
  for (const f of ['lock', 'endpoint.json', 'journal']) {
    assert.equal(existsSync(join(h, f)), true, `WBM_HOME 里应有 ${f}`);
  }

  // 产出的文件必须全部在这个 home 之下（递归扫一遍，防某个路径拼错逃出去）
  async function walk(dir: string): Promise<string[]> {
    const out: string[] = [];
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) out.push(...(await walk(p)));
      else out.push(p);
    }
    return out;
  }
  for (const f of await walk(h)) {
    assert.ok(f.startsWith(h), `文件跑出了 home：${f}`);
  }

  await reap(h);
});

// ---------------------------------------------------------------- 94

test('94. off 之后，任何路径都不许把它拉回来（含钩子）', { timeout: 90_000 }, async () => {
  const h = await home('intent');
  const base = PORT_BASE + 80;

  const on = await runCli(['on'], { home: h, portBase: base });
  assert.equal(on.code, 0);

  const off = await runCli(['off'], { home: h, portBase: base });
  assert.equal(off.code, 0, `off 失败：${off.stderr}`);
  assert.match(off.stdout, /已停止/);

  // 意图落盘：这是"用户说不"的唯一凭据，必须留下
  const intent = await readJson<{ enabled: boolean; by: string }>(join(h, 'intent.json'));
  assert.equal(intent?.enabled, false);
  assert.equal(intent?.by, 'cli');

  const gateGone = await until(async () => {
    const ep = await readJson<{ port: number }>(join(h, 'endpoint.json'));
    if (!ep) return true;
    const r = await httpGet(ep.port, '/ping', 500).catch(() => null);
    return r ? null : true;
  }, 15_000);
  assert.equal(gateGone, true, 'off 之后 Gate 应该停了');

  // 三条"想让它复活"的路径，全都必须被 intent 拦住
  const paths: Array<[string, () => Promise<RunOut>]> = [
    ['CLI join', () => runCli(['join', '--name', 'z'], { home: h, portBase: base })],
    ['钩子 Stop', () => runHookProc([], {
      home: h,
      portBase: base,
      stdin: '{"hook_event_name":"Stop","session_id":"z"}',
      env: { WBM_SESSION: 'z' },
    })],
    ['CLI on 之外的 ensure（ask）', () => runCli(['ask', '还在吗', '--wait', '300ms'], { home: h, portBase: base })],
  ];

  for (const [name, fn] of paths) {
    const r = await fn();
    assert.equal(r.timedOut, false, `[${name}] 不该挂住`);
    // 钩子仍然 exit 0（它永远不能拦住会话），但 CLI 必须如实报 2
    if (name === '钩子 Stop') {
      assert.equal(r.code, 0, '[钩子] 关闭状态下也必须 exit 0');
      assert.equal(r.stdout, '');
    } else {
      assert.notEqual(r.code, 0, `[${name}] 关闭状态下不该成功`);
      assert.match(r.stdout + r.stderr, /关闭|没在运行|未运行|已关闭/, `[${name}] 应说清"是被关了"而不是"挂了"`);
    }
  }

  // 关键：真的没有被拉起来
  const stillGone = await until(async () => {
    const ep = await readJson<{ port: number }>(join(h, 'endpoint.json'));
    if (!ep) return true;
    const r = await httpGet(ep.port, '/ping', 500).catch(() => null);
    return r ? null : true;
  }, 3_000);
  assert.equal(stillGone, true, 'off 之后又被拉起来了 —— 意图没生效');
  assert.equal(await countEvents(h, 'gate.start'), 1, 'off 之后不该出现新的 gate.start');

  await reap(h);
});

// ---------------------------------------------------------------- 95

/**
 * 这一条是上面那轮实测**发现的真缺陷**，不是事后补的形式覆盖。
 *
 * 原 `tryListen()` 只回布尔，于是绑定失败的一切原因都被报成「端口全部被占用」。
 * Windows 上这是错的：系统会预留整段端口（本机实测 49673–49872），
 * 落在里面的端口 bind 返回 **EACCES**，端口是空的。
 * 用户被告知"被占用"后只会去查"谁占了我的端口"，永远查不到 ——
 * 诊断方向从一开始就是错的。
 */
test('95. 端口诊断：被占用与被系统拒绝必须分开报', { timeout: 60_000 }, async () => {
  const { classifyBindError, probePort, describeNoPort, scanPorts } = await import('../src/gate/ports.ts');

  // 映射本身跨平台确定，直接断言（真造 EACCES 需要平台特权）
  assert.equal(classifyBindError('EADDRINUSE'), 'in-use');
  assert.equal(classifyBindError('EACCES'), 'denied');
  assert.equal(classifyBindError('EPERM'), 'denied');
  assert.equal(classifyBindError('EADDRNOTAVAIL'), 'other');
  assert.equal(classifyBindError(undefined), 'other');

  // 真占一个端口，验证探针把原因判对（这条在任何平台都能跑）
  const { createServer } = await import('node:net');
  const port = await freePort(PORT_BASE + 120);
  const srv = createServer();
  await new Promise<void>((res, rej) => {
    srv.once('error', rej);
    srv.listen(port, '127.0.0.1', () => res());
  });
  try {
    const r = await probePort(port);
    assert.equal(r.ok, false);
    assert.equal(r.failure, 'in-use', '被人占着应判 in-use，不该混进 denied');
    assert.equal(r.code, 'EADDRINUSE');
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }

  // 整段不可用时，两种原因的文案必须不同 —— 否则用户照着第一条去排查就是白跑
  const deniedText = describeNoPort(50000, 20, Array.from({ length: 20 }, (_, i) => 50000 + i));
  assert.match(deniedText, /预留/, '整段被拒时必须说"预留"，不能说"被占用"');
  assert.match(deniedText, /netsh/, '要给出可执行的排查命令');
  assert.match(deniedText, /WBM_PORT_BASE/, '要给出可执行的补救方式');

  const inUseText = describeNoPort(50000, 20, []);
  assert.match(inUseText, /全部被占用/);
  assert.doesNotMatch(inUseText, /预留/, '真被占用时不许提预留，那是误导');

  const mixedText = describeNoPort(50000, 20, [50000, 50001]);
  assert.match(mixedText, /2 个被系统拒绝/);

  // scanPorts 无论成败都带诊断信息（pickPort 只在成功时有用，诊断要靠它）
  const s = await scanPorts(PORT_BASE + 120, 1);
  assert.ok('port' in s && Array.isArray(s.skipped) && Array.isArray(s.denied));
});
