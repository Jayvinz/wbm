#!/usr/bin/env node
/**
 * Gate 进程入口。
 *
 * 由 `ensureGate()` 惰性拉起（`wbm on` / 任意 CLI 调用 / 钩子都会触发），
 * 不由人直接调。
 * 但保留 `--foreground` 便于排障：日志直接打屏幕上，看得见重启循环。
 */
import { GateRuntime } from '../src/gate/runtime.ts';

const foreground =
  process.argv.includes('--foreground') || process.argv.includes('-f') || !process.env.WBM_GATE_DAEMON;

const log = (msg: string): void => {
  // detached 启动时 stdout 已重定向到日志文件，这里只需保证不抛
  try {
    if (foreground) process.stdout.write(`${msg}\n`);
  } catch {
    /* 管道已断：不能因为写不了日志就崩 */
  }
};

const rt = new GateRuntime({ log });

/**
 * 单例已经在 Gate 内部保证（锁 + 端口 + endpoint），
 * 所以这里不需要「先检测再启动」——那反而会引入 TOCTOU。
 */
const started = await rt.start();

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
  await rt.stop(reason).catch((err) => log(`停机异常：${String(err)}`));
  process.exit(code);
}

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
