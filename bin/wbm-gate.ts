#!/usr/bin/env node
/**
 * Gate 进程入口。
 *
 * 由 `ensureGate()` 惰性拉起（`wbm on` / 任意 CLI 调用 / 钩子都会触发），
 * 不由人直接调。
 * 但保留 `--foreground` 便于排障：日志直接打屏幕上，看得见重启循环。
 */
import { GateRuntime } from '../src/gate/runtime.ts';
import { peekLock } from '../src/gate/singleton.ts';
import { appendFileSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** 读一个 JSON 文件，没有或坏掉都返回 null——不猜。 */
function readJson<T>(p: string | null): T | null {
  if (!p) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as T;
  } catch {
    return null;
  }
}

const foreground =
  process.argv.includes('--foreground') || process.argv.includes('-f') || !process.env.WBM_GATE_DAEMON;

/**
 * 日志往哪写。
 *
 * ## 为什么 daemon 模式也必须写
 *
 * 这里原来只有 `if (foreground)` 一个分支 —— 意思是 detached 启动时什么都
 * 不写，理由是「stdout 已被 `ensure.ts` 重定向到 gate.log」。但那个重定向
 * 只在真的写了 stdout 时才产生内容，于是 daemon 模式下 `gate.log` **永远是
 * 0 字节**。
 *
 * 后果是排障失明：Gate 因为未捕获异常死掉时，日志里一个字都没有，只能看到
 * 「进程没了」。实测就是这样 —— 三次 Gate 退出，`gate.log` 全是空的，
 * 连它自己是被杀的还是崩的都分不出来。
 *
 * 现在的规则：
 * - `--foreground`：写 stdout（人在看）
 * - daemon → stdout 已被重定向到日志文件，**也照写**
 * - stdout 写不动（管道断了）→ 退回直接 append 日志文件
 *
 * 任何一条路径都不许抛：日志失败绝不能带走 Gate。
 */
const logFile = process.env.WBM_HOME ? join(process.env.WBM_HOME, 'gate.log') : null;

const log = (msg: string): void => {
  // runtime 自己的消息已带 `[ISO]` 前缀，别叠第二层时间戳。
  // 入口层自己发的几条（就绪/退出原因）没有前缀，补一个。
  const hasTs = /^\[\d{4}-\d{2}-\d{2}T/.test(msg);
  const line = foreground ? `${msg}\n` : hasTs ? `${msg}\n` : `${new Date().toISOString()} [gate] ${msg}\n`;
  try {
    // daemon 模式下 stdout 就是日志文件（ensure.ts 用 openSync 打开的 fd），
    // 照写即可；foreground 时写终端。
    process.stdout.write(line);
    return;
  } catch {
    /* 管道断了，落到下面直接写文件 */
  }
  if (logFile) {
    try {
      appendFileSync(logFile, line);
    } catch {
      /* 写不了日志也不能崩 */
    }
  }
};

// ---------------------------------------------------------------- 退出留痕

/**
 * 记下「我是怎么没的」，供下次启动与 doctor 判读。
 *
 * ## 为什么光有日志不够
 *
 * 被 `taskkill /F`、被任务管理器结束、被父进程连带清理 —— 这些情况下
 * 进程拿不到任何回调，日志里一个字都留不下。事后只看到「进程没了、日志是空的」。
 *
 * 所以换个角度：**能干活的进程写不了死因，那就让下一个进程来写**。
 * 这里留一份 `exit.json` 记录「上一次是怎么结束的」，下次启动时读出来：
 * 如果上一次既没有 exit 标记、pid 也不在了，那就是被外部强杀（或用完即弃
 * 的宿主连带回收），而不是自己崩的 —— 这两种的处置完全不同。
 */
const exitFile = process.env.WBM_HOME ? join(process.env.WBM_HOME, 'exit.json') : null;

function writeExit(reason: string, code: number): void {
  if (!exitFile) return;
  try {
    // 同步写：退出路径上异步写可能来不及刷盘
    writeFileSync(exitFile, JSON.stringify({ pid: process.pid, reason, code, at: Date.now() }));
  } catch {
    /* 写不了就算了，不能因为记录死因把死因搞复杂 */
  }
}

/**
 * 读上一次的退出记录，判断「上次是正常结束还是被强杀」。
 *
 * ## 判据怎么来的
 *
 * 不能靠锁：**优雅停机时锁会被自己清掉**，于是下次启动看到的 `prevLock`
 * 是 null，什么也判不出来（实测就是这样漏的）。
 *
 * 真正的判据是「上一次有没有留下遗言」，也就是 `exit.json`：
 *
 * - 有、且 pid 与上次锁里的 pid 一致 → 上次是**自己走的**（off / 信号 / 崩溃）
 * - 有、但上次跑起来之后又换过实例 → 文件描述的是更早那次，忽略
 * - 没有，但 `starts.json` 里记着启动过 → 上次**没来得及说话就没了**
 *   （强杀 / 宿主连带回收 / 机器重启）
 *
 * 三种情况下「没有遗言」是最要紧的那种：它意味着进程被外力带走，
 * 日志里不会留任何东西，而这恰恰是最难查的一类。
 */
const prevExit = readJson<{ pid: number; reason: string; code: number; at: number }>(exitFile);
const starts = readJson<{ at: number[] }>(process.env.WBM_HOME ? join(process.env.WBM_HOME, 'starts.json') : null);

if (prevExit) {
  log(`上次实例 pid=${prevExit.pid} 正常结束（${prevExit.reason}, code=${prevExit.code}）`);
} else if (starts && starts.at.length > 0) {
  // 启动过但没留遗言 —— 被外力带走的
  const last = starts.at[starts.at.length - 1]!;
  const ago = Math.round((Date.now() - last) / 1000);
  log(`上次实例未留遗言即消失（强杀 / 宿主连带回收 / 机器重启），距今约 ${ago}s`);
}

// 读完了就删掉：这份文件描述的是「上一次」，留着会污染下一次判读。
// （下面 `process.on('exit')` 靠「文件不存在」判断要不要写。）
try {
  if (exitFile) rmSync(exitFile, { force: true });
} catch {
  /* 删不掉不影响启动 */
}

const rt = new GateRuntime({
  log,
  // 停机收拾完就退出进程。`off` 走 HTTP /shutdown 时，runtime 内部自己
  // 调 stop()，不经过下面那个 stop() 包装 —— 没有这个回调，进程会停在那儿
  // 既不退出也不留遗言（实测踩到）。
  onStopped: (reason) => {
    writeExit(reason, 0);
    process.exit(0);
  },
});

/**
 * 单例已经在 Gate 内部保证（锁 + 端口 + endpoint），
 * 所以这里不需要「先检测再启动」——那反而会引入 TOCTOU。
 */
/**
 * 启动超时。
 *
 * ## 为什么必须有
 *
 * `rt.start()` 内部要拿锁、绑端口、恢复 journal。任何一步的 promise 卡住
 * （比如锁竞争后的等待、端口 bind 在某些 Windows 状态下的挂起），
 * `await` 就永远不返回，进程既不 listening 也不退出 —— 变成一个**僵尸**。
 *
 * 实测抓到过：一个 Gate 进程活着、没有监听任何端口、日志里也没有「就绪」，
 * 它就是卡在这儿。危害不只是浪费内存 —— 它会占着锁，让后续启动被判定
 * 「已有实例在运行」（`already-running`），于是 `wbm on` 反复失败，
 * 用户只看到「起不来」而不知道为什么。
 *
 * 15s 的依据：正常启动实测 < 10ms，给 1500 倍余量足够覆盖冷启动 + 大 journal
 * 重放；再久就不是慢，是死住了。
 */
const START_TIMEOUT_MS = 15_000;

const started = await Promise.race([
  rt.start(),
  new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error(`启动超过 ${START_TIMEOUT_MS}ms 未完成`)), START_TIMEOUT_MS).unref?.(),
  ),
]).catch((err: unknown) => {
  // 卡住也要留痕：这是「僵尸进程」的唯一线索
  log(`启动超时或被拒：${err instanceof Error ? err.message : String(err)}`);
  writeExit('start-timeout', 1);
  process.exit(1);
});

if (!started.ok) {
  if (started.reason === 'already-running') {
    // 不是错误：另一个实例在跑，本进程安静退出
    log(`已有实例在运行（port=${started.endpoint?.port ?? '?'}），本进程退出`);
    process.exit(0);
  }
  log(`启动失败：${started.reason} ${started.detail ?? ''}`);
  process.exit(1);
}

log(`Gate 就绪 pid=${process.pid} port=${started.endpoint.port}`);

// ---------------------------------------------------------------- 信号

let shuttingDown = false;

async function stop(reason: string, code = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  writeExit(reason, code);
  await rt.stop(reason).catch((err) => log(`停机异常：${String(err)}`));
  process.exit(code);
}

/**
 * 兜底：不管从哪条路退出，都尽力留一句遗言。
 *
 * `off` 走的是 HTTP `/shutdown`，由 runtime 内部直接停机，**不经过**上面的
 * `stop()` 包装。实测就是这样漏掉的：优雅停机之后 `exit.json` 一直是空的，
 * 于是下次启动把「正常结束」也误报成「未留遗言」。
 *
 * `exit` 事件在进程真正退出前同步触发，是唯一能覆盖全部退出路径的地方。
 * 已经写过的不覆盖 —— `stop()` 里有更具体的原因（sigint / watchdog 等），
 * 那比这里的通用 `process-exit` 有用。
 */
process.on('exit', (code) => {
  if (!existsSync(exitFile ?? '')) writeExit('process-exit', code);
});

// SIGINT / SIGTERM：正常停机路径
process.on('SIGINT', () => void stop('sigint'));
process.on('SIGTERM', () => void stop('sigterm'));

// Windows 上关闭控制台/父进程时会发 SIGBREAK，也要走优雅停机
process.on('SIGBREAK', () => void stop('sigbreak'));

/**
 * 未捕获异常：不静默退出。
 *
 * 直接退出会让「崩溃循环」看起来像「随机消失」，排障时无从下手。
 * 先落盘状态与日志，再退。退出码 1 被 `crashloop` 检测用来区分
 * 「正常停机」与「异常死亡」——前者不该计入崩溃次数。
 */
process.on('uncaughtException', (err) => {
  log(`未捕获异常：${err.stack ?? String(err)}`);
  void stop('uncaught-exception', 1);
});

process.on('unhandledRejection', (reason) => {
  log(`未处理的 rejection：${String(reason)}`);
  // 不退出：单个 promise 失败不该带走整个 Gate。
  // 但必须留痕，否则就是「偶发故障查不到原因」。
});

/**
 * watchdog：守护事件循环。
 *
 * 目的不是「重启自己」，而是**发现卡死**。
 * 如果定时器连 30s 都不醒，说明事件循环被同步代码堵住了，
 * 此时唯一正确的做法是记日志并退出，等下一次 ensure 拉起——
 * 继续「假装在跑」比退出更糟：所有 Client 都会以为有人管。
 */
const WATCHDOG_MS = 30_000;
let lastBeat = Date.now();

setInterval(() => {
  lastBeat = Date.now();
}, 5_000).unref?.();

setInterval(() => {
  const stuck = Date.now() - lastBeat;
  if (stuck > WATCHDOG_MS) {
    log(`事件循环卡住 ${stuck}ms，主动退出以便重启`);
    void stop('watchdog', 1);
  }
}, 10_000).unref?.();
