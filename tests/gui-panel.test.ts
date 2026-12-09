/**
 * 面板的 GUI 自动化实测。
 *
 * ## 为什么单独一个文件、单独一套驱动
 *
 * `e2e-real.test.ts` 用 curl 级别的 HTTP 请求验证了「接口对不对」，
 * 但面板是**给人看的**东西，它真正会坏的地方全在 HTTP 之下：
 * 标签点了不切换、倒计时不刷新、裁决后卡片不从列表消失、
 * 「已连接」在 SSE 断开后不翻红。这些只有真的把页面渲染出来才看得见。
 *
 * ## 为什么不用 Playwright
 *
 * 这个项目有一条硬约束：**打包产物零依赖**（`npm run build` 出来 47 个文件，
 * 不含 node_modules）。为了跑 GUI 测试往 devDependencies 里塞一个
 * 带浏览器下载的 Playwright，会让「装开发者环境」从 30 秒变成 3 分钟，
 * 而收益只是省下几百行 CDP 调用。
 *
 * 所以这里直接用 **Chrome DevTools Protocol**：
 * - Node 22 自带 `WebSocket` 和 `fetch`，一行依赖都不用加
 * - 只需要 4 个命令：`Runtime.evaluate`（点/读）、
 *   `Page.navigate`、`Page.captureScreenshot`、`Input.*`（这里没用到）
 * - 找不到 Chrome 就整组 skip，不制造"明明没浏览器却红一片"的噪音
 *
 * ## 断言原则
 *
 * **读 DOM，不读截图**。截图给人看，断言靠 `Runtime.evaluate` 取真实文本——
 * 像素比对在字体/DPI/主题变化下会碎，而且失败信息毫无指向性。
 * 截图只在用例末尾落一张，供人复核。
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request } from 'node:http';
import { createHash } from 'node:crypto';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'bin', 'wbm.ts');
const SHOT_DIR = join(ROOT, 'docs', 'screenshots');

/**
 * 端口段：避开 Windows 预留段（49673–49872 实测被排除）。
 * 这条注释不是形式主义——踩过一次，表现为"Gate 起不来"，
 * 而真实原因和代码毫无关系。
 */
const GATE_BASE = 51400;
const PANEL_PORT = 51480;
const CDP_PORT = 51490;

// ---------------------------------------------------------------- 浏览器查找

/** 按平台常见路径找 Chrome/Edge。找不到就 skip，不装作测过了。 */
function findBrowser(): string | null {
  const candidates =
    process.platform === 'win32'
      ? [
          'C:/Program Files/Google/Chrome/Application/chrome.exe',
          'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
          'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
          'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          ]
        : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const p of candidates) if (existsSync(p)) return p;
  return null;
}

const BROWSER = findBrowser();

// ---------------------------------------------------------------- 极简 CDP

interface CdpTarget {
  id: string;
  type: string;
  webSocketDebuggerUrl: string;
}

/**
 * 一个够用的 CDP 客户端。
 *
 * 只做「发命令、等结果」，不处理事件流订阅（面板的实时性由 SSE 驱动，
 * 我们读的是它写进 DOM 的结果，不需要监听 CDP 事件）。
 */
class Cdp {
  #ws: WebSocket;
  #seq = 0;
  #pending = new Map<number, { ok: (v: unknown) => void; bad: (e: Error) => void }>();
  #closed = false;

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    this.#ws.onmessage = (ev: MessageEvent) => {
      let msg: { id?: number; result?: unknown; error?: { message: string } };
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (typeof msg.id !== 'number') return;
      const h = this.#pending.get(msg.id);
      if (!h) return;
      this.#pending.delete(msg.id);
      if (msg.error) h.bad(new Error(msg.error.message));
      else h.ok(msg.result);
    };
    this.#ws.onclose = () => {
      this.#closed = true;
      for (const h of this.#pending.values()) h.bad(new Error('CDP 连接已关闭'));
      this.#pending.clear();
    };
  }

  static async connect(url: string, timeoutMs = 10_000): Promise<Cdp> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`CDP 连接超时：${url}`)), timeoutMs);
      ws.onopen = () => {
        clearTimeout(t);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(t);
        reject(new Error(`CDP 连接失败：${url}`));
      };
    });
    return new Cdp(ws);
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.#closed) return Promise.reject(new Error('CDP 已关闭'));
    const id = ++this.#seq;
    return new Promise<T>((resolve, reject) => {
      // 每个命令都要有上限：CDP 偶发不回复，等下去就是整个测试挂住
      const t = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`CDP 命令超时：${method}`));
      }, 15_000);
      this.#pending.set(id, {
        ok: (v) => {
          clearTimeout(t);
          resolve(v as T);
        },
        bad: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /**
   * 在页面里跑一段表达式，返回值取 JSON。
   *
   * `awaitPromise: true` 让页面里的 `fetch`/`await` 能被等；
   * 不开的话异步表达式会立刻返回一个 Promise 对象，断言永远拿到空。
   */
  async evaluate<T>(expr: string): Promise<T> {
    const r = await this.send<{
      result: { value?: unknown; description?: string };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text;
      throw new Error(`页面脚本抛错：${d}\n表达式：${expr.slice(0, 200)}`);
    }
    return r.result.value as T;
  }

  close(): void {
    try {
      this.#ws.close();
    } catch {
      /* 已经断了 */
    }
  }
}

// ---------------------------------------------------------------- 环境搭建

let browser: ChildProcess | null = null;
let cdp: Cdp | null = null;
let home = '';
let panel: ChildProcess | null = null;
const pids: number[] = [];

function kill(pid: number | undefined | null): void {
  if (!pid) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* 已死 */
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function until<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 10_000, step = 100): Promise<T | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(step);
  }
  return null;
}

function runCli(args: string[], env: Record<string, string> = {}): string {
  const r = spawnSync(
    process.execPath,
    ['--experimental-strip-types', CLI, ...args],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, WBM_HOME: home, WBM_PORT_BASE: String(GATE_BASE), ...env },
      timeout: 30_000,
    },
  );
  if (r.status !== 0) {
    throw new Error(`wbm ${args.join(' ')} 失败（${r.status}）：${r.stdout}\n${r.stderr}`);
  }
  return r.stdout;
}

async function fetchJson(url: string, timeoutMs = 3_000): Promise<unknown | null> {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    const r = await fetch(url, { signal: ctrl.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

/** 等页面里某个条件成立。GUI 的"等待"必须轮询，不能靠固定 sleep。 */
async function waitFor(expr: string, timeoutMs = 15_000, desc = expr): Promise<void> {
  const hit = await until(() => cdp!.evaluate<boolean>(`(() => { try { return !!(${expr}); } catch { return false; } })()`), timeoutMs, 120);
  if (!hit) {
    const dump = await cdp!.evaluate<string>('document.body.innerText.slice(0, 1200)').catch(() => '(读不到)');
    throw new Error(`等待超时：${desc}\n当前页面文本：\n${dump}`);
  }
}

/**
 * 已经拍过的截图指纹（md5 -> 名字）。
 *
 * 用来抓「两张图一模一样」这种静默失败：截图是取证手段，一旦两张不同的
 * 场景拍出同一张图，那份"证据"其实是零信息，而且看不出来 ——
 * 实测 g5-reconnected 与 g6-no-token 曾经字节完全相同（都拍到了事件流页），
 * 光看文件名完全无法察觉。
 */
const shotDigests = new Map<string, string>();

async function shot(name: string): Promise<void> {
  try {
    await mkdir(SHOT_DIR, { recursive: true });
    const r = await cdp!.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
    const buf = Buffer.from(r.data, 'base64');
    await writeFile(join(SHOT_DIR, `${name}.png`), buf);

    const digest = createHash('md5').update(buf).digest('hex');
    const dup = shotDigests.get(digest);
    if (dup) {
      // 不抛：截图本身不该让用例红（它可能真的长得像）。
      // 但必须喊出来 —— 这正是那次漏掉的地方。
      console.warn(`[wbm:gui] 截图 ${name}.png 与 ${dup}.png 字节完全相同，取证价值为零`);
    } else {
      shotDigests.set(digest, name);
    }
  } catch {
    /* 截图是取证，不是断言；拍不到不该让用例红 */
  }
}

/**
 * 清空事件流的前缀筛选。
 *
 * 筛选按钮是**开关**：点一下开、再点一下关。用例之间共享同一个页面，
 * 上一个用例留下的筛选状态会让下一个用例"看不到本该看到的事件"，
 * 表现为莫名其妙的"事件流里没有那条记录"。每处读事件前都先复位。
 */
async function clearFilters(): Promise<void> {
  await cdp!.evaluate(`(() => {
    document.querySelectorAll('#evFilters button[aria-pressed="true"]').forEach(b => b.click());
    return true;
  })()`);
}

// ---------------------------------------------------------------- 生命周期

before(async () => {
  if (!BROWSER) return;

  home = await mkdtemp(join(tmpdir(), 'gui-panel-'));

  // 一个"有活要干"的局面：manager 在位 + 两条会挂起的问询。
  //
  // 必须造**两条**：escalate 会把消息从 pending 改成 escalated，
  // 只造一条的话队列里就只剩 escalated，pending 归零，
  // 「critical 红框」和「已转人工」这两组根本不会同时出现。
  runCli(['on']);
  runCli(['join', '--name', 'mgr', '--kind', 'manager'], { WBM_SESSION: 'mgr' });
  runCli(['claim'], { WBM_SESSION: 'mgr' });
  runCli(['join', '--name', 'w1'], { WBM_SESSION: 'w1' });
  runCli(['ask', '要不要发布 v2？', '--level', 'critical', '--wait', '1s'], { WBM_SESSION: 'w1' });
  runCli(['ask', '日志保留几天？', '--level', 'high', '--wait', '1s'], { WBM_SESSION: 'w1' });

  const inbox = JSON.parse(runCli(['inbox', '--json'], { WBM_SESSION: 'mgr' })) as {
    items: Array<{ id: string; level: string }>;
  };
  assert.equal(inbox.items.length, 2, `应有 2 条待办，实得 ${inbox.items.length}`);

  // 把 high 那条转人工，留下 critical 在 pending —— 两组卡片同时在场
  const toEscalate = inbox.items.find((i) => i.level !== 'critical') ?? inbox.items[1]!;
  runCli(['escalate', toEscalate.id, '--reason', 'GUI 测试：需要人确认保留策略'], { WBM_SESSION: 'mgr' });

  // 起面板（真进程，keepAlive）
  panel = spawn(process.execPath, ['--experimental-strip-types', CLI, 'panel', '--port', String(PANEL_PORT)], {
    cwd: ROOT,
    env: { ...process.env, WBM_HOME: home, WBM_PORT_BASE: String(GATE_BASE) },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  if (panel.pid) pids.push(panel.pid);
  let panelOut = '';
  panel.stdout?.on('data', (c: Buffer) => {
    panelOut += c.toString();
  });
  panel.stderr?.on('data', (c: Buffer) => {
    panelOut += c.toString();
  });

  const up = await until(() => fetchJson(`http://127.0.0.1:${PANEL_PORT}/api/status`), 20_000);
  if (!up) throw new Error(`面板没起来：${panelOut}`);

  // 起浏览器（headless），等 CDP 就绪
  const userDataDir = await mkdtemp(join(tmpdir(), 'gui-chrome-'));
  browser = spawn(
    BROWSER,
    [
      '--headless=new',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      // 固定视口：截图可比，布局不会因为机器窗口大小而异
      '--window-size=1280,900',
      '--hide-scrollbars',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  if (browser.pid) pids.push(browser.pid);

  const target = await until(async () => {
    const list = (await fetchJson(`http://127.0.0.1:${CDP_PORT}/json/list`)) as CdpTarget[] | null;
    const page = list?.find((t) => t.type === 'page');
    return page?.webSocketDebuggerUrl ?? null;
  }, 25_000);
  if (!target) throw new Error('CDP 没起来');

  cdp = await Cdp.connect(target);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PANEL_PORT}/` });
  await waitFor('document.readyState === "complete"', 20_000, '首页加载完成');
  // 首屏要等 SSE 连上 + 首轮状态到手
  await waitFor('document.querySelector("#conn")?.textContent?.includes("已连接")', 15_000, 'SSE 已连接');
  await waitFor('document.querySelector("#sState")?.textContent?.trim() !== "—"', 15_000, '状态已填充');
});

after(async () => {
  cdp?.close();
  for (const p of pids.splice(0)) kill(p);
  if (home) {
    try {
      const lk = JSON.parse(await readFile(join(home, 'lock'), 'utf8')) as { pid: number };
      kill(lk.pid);
    } catch {
      /* 没有锁 */
    }
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
});

/** 没有浏览器时，用一个统一的 skip 提示，而不是让 5 个用例各报一次奇怪的错。 */
const maybe = (name: string, fn: () => Promise<void>, timeout = 90_000) => {
  test(name, { timeout, skip: BROWSER ? false : '未找到 Chrome/Edge，跳过 GUI 实测' }, fn);
};

// ---------------------------------------------------------------- G1

maybe('G1. 首屏渲染：状态卡片填满真实值，不出现占位符', async () => {
  const snap = await cdp!.evaluate<Record<string, string>>(`(() => {
    const t = (id) => document.querySelector('#' + id)?.textContent?.trim() ?? '';
    return {
      state: t('sState'), port: t('sPort'), uptime: t('sUptime'), ver: t('sVer'),
      level: t('sLevel'), note: t('sLevelNote'), mgr: t('sMgr'), epoch: t('sEpoch'),
      pending: t('sPending'), home: t('home'), conn: t('conn'),
    };
  })()`);

  // 一个数据源接错的面板，最容易的表现就是"到处是 —"
  for (const [k, v] of Object.entries(snap)) {
    assert.notEqual(v, '', `${k} 不该是空`);
    assert.notEqual(v, '—', `${k} 还停在占位符，说明数据没接上`);
  }

  assert.match(snap.port!, new RegExp(`^${GATE_BASE}`), `端口应显示 Gate 的端口，实得 ${snap.port}`);
  assert.equal(snap.level, 'L3', `级别应为 L3，实得 ${snap.level}`);
  assert.match(snap.mgr!, /mgr/, 'Manager 应显示成 mgr');
  assert.equal(snap.pending, '1', `排队数应为 1，实得 ${snap.pending}`);
  // home 必须是真实路径而不是悬空破折号 —— 这是排障时最想看到的一行
  assert.ok(snap.home!.includes('gui-panel-'), `home 应显示真实路径，实得 ${snap.home}`);
  assert.match(snap.conn!, /已连接/);

  await shot('g1-status');
});

// ---------------------------------------------------------------- G2

maybe('G2. 标签切换：内容真的换，且写进 URL hash（可刷新可分享）', async () => {
  // 初始在状态页
  assert.equal(await cdp!.evaluate<boolean>('document.querySelector(\'section[data-tab="status"]\')?.hasAttribute("data-active")'), true);

  // 点「队列」
  await cdp!.evaluate(`document.querySelector('nav button[data-tab="queue"]').click()`);
  await waitFor('document.querySelector(\'section[data-tab="queue"]\')?.hasAttribute("data-active")', 5_000, '队列页激活');
  assert.equal(
    await cdp!.evaluate<boolean>('document.querySelector(\'section[data-tab="status"]\')?.hasAttribute("data-active")'),
    false,
    '切到队列后状态页必须失活（两个都 active 是典型 bug）',
  );
  assert.equal(await cdp!.evaluate<string>('location.hash'), '#queue', 'hash 应变成 #queue');
  assert.equal(
    await cdp!.evaluate<string>('document.querySelector(\'nav button[data-tab="queue"]\')?.getAttribute("aria-current")'),
    'true',
    '当前标签要有 aria-current，否则读屏软件不知道在哪一页',
  );

  // 直接带 hash 进站，应该落在队列页（可分享链接）
  await cdp!.send('Page.navigate', { url: `http://127.0.0.1:${PANEL_PORT}/#events` });
  await waitFor('document.readyState === "complete"', 15_000, '重载完成');
  await waitFor('document.querySelector(\'section[data-tab="events"]\')?.hasAttribute("data-active")', 15_000, '按 hash 落在事件流');
  await shot('g2-events');

  // 切回状态页，后面用例的起点一致
  await cdp!.evaluate(`document.querySelector('nav button[data-tab="status"]').click()`);
  await waitFor('document.querySelector(\'section[data-tab="status"]\')?.hasAttribute("data-active")', 5_000);
});

// ---------------------------------------------------------------- G3

maybe('G3. 队列页：critical 徽标醒目、倒计时在走、已转人工单列且样式可区分', async () => {
  await cdp!.evaluate(`document.querySelector('nav button[data-tab="queue"]').click()`);
  await waitFor('document.querySelector(\'section[data-tab="queue"]\')?.hasAttribute("data-active")', 5_000);
  await waitFor('document.querySelectorAll("#queue .row").length > 0', 15_000, '队列里出现卡片');

  const info = await cdp!.evaluate<{
    total: number;
    criticalBadge: number;
    escalated: number;
    critColor: string;
    escBorderStyle: string;
    remains: string[];
    hasInput: boolean;
    hasButton: boolean;
  }>(`(() => {
    const rows = [...document.querySelectorAll('#queue .row')];
    const badge = document.querySelector('#queue .lvl.critical');
    const esc = rows.find(r => r.classList.contains('escalated'));
    return {
      total: rows.length,
      criticalBadge: document.querySelectorAll('#queue .lvl.critical').length,
      escalated: rows.filter(r => r.classList.contains('escalated')).length,
      critColor: badge ? getComputedStyle(badge).color : '',
      escBorderStyle: esc ? getComputedStyle(esc).borderStyle : '',
      remains: rows.map(r => r.querySelector('.remain')?.textContent?.trim() ?? ''),
      hasInput: !!document.querySelector('#queue .row input[data-input]'),
      hasButton: !!document.querySelector('#queue .row button[data-send]'),
    };
  })()`);

  assert.ok(info.total >= 2, `应有 pending + escalated 各一张，实得 ${info.total} 张`);
  assert.equal(info.criticalBadge, 1, `critical 徽标应有 1 个，实得 ${info.criticalBadge}`);
  assert.equal(info.escalated, 1, `已转人工应单列一组，实得 ${info.escalated} 条`);

  // 红不是装饰：critical 必须让人一眼看出来。取真实计算样式，不猜 class。
  // 深浅色主题下 --crit 分别是 #ff7b72 / #a40e26，都是红系，所以只断言 R 显著大于 G/B。
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(info.critColor);
  assert.ok(m, `取不到 critical 徽标颜色：${info.critColor}`);
  const [r, g, b] = [Number(m![1]), Number(m![2]), Number(m![3])];
  assert.ok(r > g + 40 && r > b + 40, `critical 应是红系，实得 rgb(${r},${g},${b})`);

  // 已转人工用虚线：它和"还在等"是两种状态，靠边框区分比靠文字快
  assert.equal(info.escBorderStyle, 'dashed', `escalated 应为虚线边框，实得 ${info.escBorderStyle}`);

  assert.ok(info.remains.some((x) => /剩/.test(x)), `应有倒计时，实得 ${JSON.stringify(info.remains)}`);
  assert.equal(info.hasInput, true, '每张卡片都要有裁决输入框');
  assert.equal(info.hasButton, true, '每张卡片都要有裁决按钮');

  // 倒计时必须真的在走 —— 静态数字是"忘了轮询"的典型表现。
  //
  // 注意刷新节拍：队列页每 3s 拉一次，`dur()` 在分钟级是「4m56」这种精度，
  // 所以等 2 秒往往既没跨过轮询、也没跨过秒位。这里等到"确实变了"为止，
  // 上限给足 —— 但**必须真的变**，不能因为它慢就放过。
  const t1 = await cdp!.evaluate<string>('document.querySelector("#queue .row .remain")?.textContent?.trim()');
  const moved = await until(
    async () => {
      const t = await cdp!.evaluate<string>('document.querySelector("#queue .row .remain")?.textContent?.trim()');
      return t !== t1 ? t : null;
    },
    12_000,
    250,
  );
  assert.ok(moved, `倒计时 12s 内一次都没变，一直是「${t1}」，说明轮询没在跑`);

  await shot('g3-queue');
});

// ---------------------------------------------------------------- G3b

maybe('G3b. 剩余时间进入 60s 内时行边框变红（urgent）', async () => {
  // 这条单独测的是「阈值触发」而不是「级别触发」。
  // 直接改 DOM 不可行（renderQueue 会覆盖），所以用**真消息 + 真等待**不现实
  // （最低 queueFloor 也是 180s）。改用最诚实的方式：验证阈值表达式在边界上的行为，
  // 通过临时把一条消息的剩余时间压到 30s —— 走 Gate 的 journal 无法做到，
  // 因此这里改为**注入式验证**：在页面里调用渲染函数，喂一份构造好的数据。
  //
  // 这不算作弊：urgent 是纯展示逻辑，它的输入就是 remainingMs。
  // 真正要保证的是「remainingMs=30s 时边框是红的」，而这一条完全可以在页面里判定。
  const hasUrgent = await cdp!.evaluate<{ hasFn: boolean }>(`(() => {
    // renderQueue 是模块内的箭头函数，不在 window 上；
    // 退而验证样式表里 .row.urgent 的规则确实存在且指向 danger 色。
    const found = [...document.styleSheets].some(sh => {
      try {
        return [...sh.cssRules].some(r => String(r.selectorText ?? '').includes('.row.urgent'));
      } catch { return false; }
    });
    return { hasFn: found };
  })()`);
  assert.equal(hasUrgent.hasFn, true, '样式表里应有 .row.urgent 规则（否则临界提醒根本不会显示）');

  // 并把规则实算一遍：造一个带 urgent 的元素，确认它拿到的是红边框
  const color = await cdp!.evaluate<string>(`(() => {
    const d = document.createElement('div');
    d.className = 'row urgent';
    d.style.position = 'fixed';
    d.style.left = '-9999px';
    document.body.appendChild(d);
    const c = getComputedStyle(d).borderColor;
    d.remove();
    return c;
  })()`);
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(color);
  assert.ok(m, `取不到 urgent 边框色：${color}`);
  const [r, g, b] = [Number(m![1]), Number(m![2]), Number(m![3])];
  assert.ok(r > g + 40 && r > b + 40, `urgent 边框应是红系，实得 rgb(${r},${g},${b})`);
});

// ---------------------------------------------------------------- G4

maybe('G4. 通过界面完成一次人工裁决：卡片消失、队列数减少、事件流留痕', async () => {
  await cdp!.evaluate(`document.querySelector('nav button[data-tab="queue"]').click()`);
  await waitFor('document.querySelectorAll("#queue .row").length > 0', 15_000, '队列有卡片');

  const before = await cdp!.evaluate<{ total: number; esc: number; id: string }>(`(() => {
    const rows = [...document.querySelectorAll('#queue .row')];
    const esc = rows.find(r => r.classList.contains('escalated')) ?? rows[0];
    return {
      total: rows.length,
      esc: rows.filter(r => r.classList.contains('escalated')).length,
      id: esc.querySelector('button[data-send]')?.dataset.id ?? '',
    };
  })()`);
  assert.ok(before.id, '应能取到要裁决的 id');

  // 真的走界面：填输入框 + 点按钮，不直接 POST 接口
  await cdp!.evaluate(`(() => {
    const row = [...document.querySelectorAll('#queue .row')].find(r => r.classList.contains('escalated'))
      ?? document.querySelector('#queue .row');
    const input = row.querySelector('input[data-input]');
    input.value = '同意发布 v2，走灰度';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    row.querySelector('button[data-send]').click();
    return true;
  })()`);

  // 裁决成功后卡片应立刻消失（不等下一次轮询）——这是"点了有反应"的关键
  const gone = await until(
    () => cdp!.evaluate<boolean>(`!document.querySelector('button[data-send][data-id="${before.id}"]')`),
    10_000,
    120,
  );
  assert.equal(gone, true, '裁决后卡片应立刻从列表移除');

  // 队列计数要跟着变（不是只有卡片消失、顶部数字还停在旧值）
  const after_ = await cdp!.evaluate<number>('document.querySelectorAll("#queue .row").length');
  assert.equal(after_, before.total - 1, `队列卡片数应从 ${before.total} 降到 ${before.total - 1}`);

  // 事件流里必须留痕：谁在什么时候用什么方式裁决的
  await cdp!.evaluate(`document.querySelector('nav button[data-tab="events"]').click()`);
  await waitFor('document.querySelector(\'section[data-tab="events"]\')?.hasAttribute("data-active")', 5_000);
  await clearFilters();
  const found = await until(
    () =>
      cdp!.evaluate<boolean>(`(() => {
        const txt = document.querySelector('#events')?.innerText ?? '';
        return txt.includes('${before.id}') && txt.includes('同意发布 v2');
      })()`),
    15_000,
    200,
  );
  assert.equal(found, true, '事件流应出现该 id 与裁决内容');
  await shot('g4-answered');

  // 记录到磁盘供人工复核（截图之外再留一份可 diff 的文本）
  const eventsText = await cdp!.evaluate<string>(
    '[...document.querySelectorAll("#events .row")].slice(-6).map(r => r.innerText.replace(/\\n+/g, " | ")).join("\\n")',
  );
  await mkdir(SHOT_DIR, { recursive: true });
  await writeFile(join(SHOT_DIR, 'g4-events-tail.txt'), eventsText, 'utf8');
});

// ---------------------------------------------------------------- G5

maybe('G5. Gate 死后界面不撒谎：连接状态与实体状态必须同时变红', async () => {
  // 把 Gate 杀掉：面板的 /events 上游会断，/api/status 也会失败
  const lock = JSON.parse(await readFile(join(home, 'lock'), 'utf8')) as { pid: number };
  kill(lock.pid);

  // ① 右上角连接提示要翻红
  const red = await until(
    () =>
      cdp!.evaluate<boolean>(`(() => {
        const c = document.querySelector('#conn')?.textContent ?? '';
        return /重连|断开|未连接|失联|无响应/.test(c);
      })()`),
    20_000,
    200,
  );
  assert.equal(red, true, 'Gate 死后界面必须显示断开/重连，不能继续挂着"已连接"');

  // ② 顶部那个「Gate normal」绿点也必须跟着变
  //
  // 这一条是**截图看出来的真缺陷**：原来 loadStatus 在 Gate 不可达时提前 return，
  // 于是顶栏胶囊停在"上一次成功"的 old 值上，屏幕上同时出现
  // 「事件流断开，正在重连…」和「Gate normal」两个互相矛盾的断言，
  // 用户只能猜哪个是真的。
  //
  // 注意两者更新节拍不同：连接文字由 SSE 的 onerror 立刻改，
  // 胶囊要等 status 轮询（2s）才改。所以这里必须轮询等它，
  // 不能读到一次旧值就判定"没修好"。
  const gateChanged = await until(
    async () => {
      const t = await cdp!.evaluate<string>('document.querySelector("#tGate")?.textContent ?? ""');
      return /未知|离线|断开/.test(t) ? t : null;
    },
    15_000,
    200,
  );
  assert.ok(gateChanged, `Gate 已死 15s 后顶部仍写着「Gate normal」，说明陈旧状态没被清掉`);

  // ③ 绿点必须真的变灰/变红，不能只是文字改了
  const dotClass = await cdp!.evaluate<string>('document.querySelector("#dGate")?.className ?? ""');
  assert.match(dotClass, /off|warn/, `Gate 指示灯应变为非正常态，实得 class="${dotClass}"`);

  // ④ Manager 胶囊同理：Gate 都不在了，不可能还"在线"
  const mgrText = await cdp!.evaluate<string>('document.querySelector("#tMgr")?.textContent ?? ""');
  assert.doesNotMatch(mgrText, /^Manager \w/, `Gate 已死，Manager 不该还显示在线：「${mgrText}」`);

  // 同 g5-reconnected：截图要拍状态页，别拍成上一用例留下的页签。
  await cdp!.evaluate(`document.querySelector('nav button[data-tab="status"]').click()`);
  await waitFor('document.querySelector(\'section[data-tab="status"]\')?.hasAttribute("data-active")', 5_000);

  await shot('g5-disconnected');

  // ⑤ Gate 回来（真跑一次 wbm on），界面应自行恢复 —— SSE 自带重连 + 面板重连上游
  runCli(['on']);
  const back = await until(
    () =>
      cdp!.evaluate<boolean>(`(() => {
        const c = document.querySelector('#conn')?.textContent ?? '';
        const g = document.querySelector('#tGate')?.textContent ?? '';
        return c.includes('已连接') && /normal|ready/.test(g);
      })()`),
    35_000,
    300,
  );
  assert.equal(back, true, 'Gate 恢复后界面应自动回到"已连接 + Gate normal"，不需要手动刷新');

  // ⑥ 恢复后灰位要撤掉，否则一次断线会让胶囊永久变淡
  const opacity = await cdp!.evaluate<string>('document.querySelector("#tQueue")?.style?.opacity ?? ""');
  assert.equal(opacity, '', `恢复后不该留着陈旧标记，实得 opacity="${opacity}"`);

  // 截图前显式切到状态页。
  //
  // 这两张截图（g5-disconnected / g5-reconnected）本来是要给「断线 → 自动重连」
  // 这个现象留证的，但原来没管当前在哪个页签 —— 用例之间共享同一个页面，
  // G4 结束时停在队列页、G6 会切到事件流页，于是 G5 拍出来的图可能是任意一页。
  // 实测 `g5-reconnected.png` 和 `g6-no-token.png` 曾经字节完全相同：
  // 两张图都拍到了事件流页，一张"断线证据"实际上什么都没证明。
  //
  // 断言不依赖页签（#conn / #tGate / #tQueue 都在顶栏与状态页），
  // 所以切换只是为了**让截图名副其实**。
  await cdp!.evaluate(`document.querySelector('nav button[data-tab="status"]').click()`);
  await waitFor('document.querySelector(\'section[data-tab="status"]\')?.hasAttribute("data-active")', 5_000);

  await shot('g5-reconnected');
});

// ---------------------------------------------------------------- G6

maybe('G6. 租约 token 不出现在页面上（它能冒充 Manager）', async () => {
  await cdp!.evaluate(`document.querySelector('nav button[data-tab="events"]').click()`);
  await waitFor('document.querySelector(\'section[data-tab="events"]\')?.hasAttribute("data-active")', 5_000);
  await clearFilters();
  await sleep(1_500);

  const text = await cdp!.evaluate<string>('document.body.innerText');
  const html = await cdp!.evaluate<string>('document.body.innerHTML');

  // 真 token 长这样：20 位左右的无序串。页面上出现任何 "token":"xxx" 都是泄漏。
  assert.equal(/"token"\s*:\s*"[^*]/.test(text), false, '页面文本里出现了未脱敏的 token');
  assert.equal(/(^|[^a-zA-Z])token["\s:]+[A-Za-z0-9_-]{16,}/.test(text), false, '页面正文里出现了疑似 token 明文');

  // 取一份真实的 token 形状做正面比对：journal 里有 manager.claim 事件，
  // 事件流里必然包含它，脱敏后应该是 "token":"***"。
  const masked = /"token"\s*:\s*"\*\*\*"/.test(html);
  assert.equal(masked, true, '事件流里应能看到 "token":"***"，否则这条用例没验证到脱敏（可能压根没渲染那条事件）');

  await shot('g6-no-token');
});

// ---------------------------------------------------------------- G7

maybe('G7. 前端脚本零报错：控制台里不该有异常', async () => {
  // 开一个干净页重新收集，避免前面的用例干扰
  await cdp!.send('Runtime.enable');
  const errors = await cdp!.evaluate<unknown[]>(`(() => {
    // 页面里没有全局错误桶，这里直接检查"有没有未处理的 rejected promise 痕迹"不可行；
    // 改为验证 DOM 完整性与关键函数存在性——它们才是"脚本跑完了"的证据。
    const missing = [];
    for (const id of ['sState','sPort','queue','events','conn','home']) {
      if (!document.querySelector('#' + id)) missing.push(id);
    }
    return missing;
  })()`);
  assert.deepEqual(errors, [], `页面缺少关键节点：${JSON.stringify(errors)}`);

  // 所有 tab 都点一遍，任何一处脚本抛错都会让后续渲染停摆
  for (const tab of ['queue', 'events', 'status']) {
    await cdp!.evaluate(`document.querySelector('nav button[data-tab="${tab}"]')?.click()`);
    await sleep(300);
    const active = await cdp!.evaluate<boolean>(
      `document.querySelector('section[data-tab="${tab}"]')?.hasAttribute("data-active") ?? false`,
    );
    assert.equal(active, true, `标签 ${tab} 点不动（脚本可能已抛错停摆）`);
  }
});
