/**
 * 客户端侧的惰性拉起。
 *
 * 设计约束（I7 + 反雪崩）：
 * 1. **读 intent 优先**。用户关了就不许拉，这是 intent 存在的唯一理由。
 * 2. **带冷却**。拉起失败后进入静默期，避免「失败—重试—再失败」把机器拖垮。
 * 3. **拉起是 detached 的**。CLI 不能等着 Gate 一直跑——否则 CLI 一退出
 *    Gate 就跟着死（这是 v1 的另一种翻车方式）。
 * 4. **拉起后必须复核 nonce**。进程起来了不等于可用。
 *
 * 注意这里**不**做「重试 N 次」：一次失败就该返回失败，让调用方决定。
 * 重试会把「起不来」这个事实藏起来，用户看到的只是「命令很慢」。
 */
import { spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Endpoint, Intent } from '../core/types.ts';
import { paths } from '../core/paths.ts';
import { readEndpoint } from '../gate/endpoint.ts';
import { readIntent, bumpCooldown } from '../gate/intent.ts';
import { pingGate } from './http.ts';

/** 拉起失败后的静默期。 */
export const ENSURE_COOLDOWN_MS = 60_000;
/** 拉起后等它真正能应答的上限。 */
export const ENSURE_READY_TIMEOUT_MS = 8_000;
/** 轮询间隔。带头指数退避，避免密集探活。 */
const READY_POLL_START_MS = 60;
const READY_POLL_MAX_MS = 500;

export type EnsureResult =
  | { ok: true; endpoint: Endpoint; spawned: boolean }
  | { ok: false; reason: 'disabled'; detail: string }
  | { ok: false; reason: 'cooldown'; detail: string }
  | { ok: false; reason: 'spawn-failed'; detail: string }
  | { ok: false; reason: 'not-ready'; detail: string }
  | { ok: false; reason: 'no-entry'; detail: string };

export interface EnsureOptions {
  home?: string;
  /** Gate 入口脚本的绝对路径。默认从当前模块位置推断 bin/wbm-gate.ts */
  gateEntry?: string;
  /** 注入用：测试里替换掉真实 spawn */
  spawnGate?: (entry: string, home: string) => { pid: number | undefined };
  readyTimeoutMs?: number;
}

/**
 * 确保 Gate 在跑。已在跑就直接返回，不重复拉起。
 *
 * 这个函数是「幂等」的：并发调用它最多产生一个进程，
 * 因为真正的互斥在 Gate 内部（singleton 锁），这里只负责少做无用功。
 */
export async function ensureGate(opts: EnsureOptions = {}): Promise<EnsureResult> {
  const home = opts.home ?? paths().home;

  // ---- 1. 意图优先（I7）----
  const intent = await readIntent(paths(home).intent);
  if (!intent.enabled) {
    return {
      ok: false,
      reason: 'disabled',
      detail: `已被 ${intent.by} 关闭（${new Date(intent.updatedAt).toISOString()}）。执行 wbm on 重新启用`,
    };
  }

  const now = Date.now();
  if (intent.cooldownUntil > now) {
    return {
      ok: false,
      reason: 'cooldown',
      detail: `冷却中，剩余 ${Math.ceil((intent.cooldownUntil - now) / 1000)}s`,
    };
  }

  // ---- 2. 已经在跑？----
  const ep = await readEndpoint(paths(home).endpoint);
  if (ep) {
    const p = await pingGate(ep);
    if (p.alive) return { ok: true, endpoint: ep, spawned: false };
  }

  // ---- 3. 拉起 ----
  const entry = opts.gateEntry ?? defaultGateEntry();
  if (!entry) {
    return {
      ok: false,
      reason: 'no-entry',
      detail: '找不到 Gate 入口，请执行 wbm doctor 检查安装',
    };
  }

  await mkdir(home, { recursive: true }).catch(() => {});

  let pid: number | undefined;
  try {
    const spawnFn = opts.spawnGate ?? spawnDetached;
    pid = spawnFn(entry, home).pid;
  } catch (err) {
    await bumpCooldown(paths(home).intent, ENSURE_COOLDOWN_MS);
    return { ok: false, reason: 'spawn-failed', detail: String(err) };
  }

  // ---- 4. 等它真的能应答 ----
  const ready = await waitReady(home, opts.readyTimeoutMs ?? ENSURE_READY_TIMEOUT_MS);
  if (!ready) {
    await bumpCooldown(paths(home).intent, ENSURE_COOLDOWN_MS);
    return {
      ok: false,
      reason: 'not-ready',
      detail: `已拉起（pid=${pid ?? '?'}）但 ${ENSURE_READY_TIMEOUT_MS}ms 内未就绪，执行 wbm doctor 查看日志`,
    };
  }

  return { ok: true, endpoint: ready, spawned: true };
}

/**
 * 轮询 endpoint + ping 直到就绪。
 *
 * 不看 pid 存活来判断成功——进程活着但 HTTP 没起（还在恢复 journal）
 * 和没起是同一种「不可用」。只认 ping 的 nonce。
 */
export async function waitReady(
  home: string,
  timeoutMs: number,
): Promise<Endpoint | null> {
  const deadline = Date.now() + timeoutMs;
  let delay = READY_POLL_START_MS;

  while (Date.now() < deadline) {
    const ep = await readEndpoint(paths(home).endpoint);
    if (ep) {
      const p = await pingGate(ep, 400);
      if (p.alive) return ep;
    }
    await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
    delay = Math.min(Math.round(delay * 1.6), READY_POLL_MAX_MS);
  }
  return null;
}

/**
 * 真的 spawn 一个脱离当前会话的 Gate 进程。
 *
 * 三个细节都不能省：
 * - `detached: true` + `unref()`：CLI 退出后 Gate 继续活
 * - stdio 指向日志文件而不是 inherit：否则 CLI 结束后写管道会 EPIPE，Gate 直接崩
 * - `windowsHide`：Windows 上不弹黑窗
 */
function spawnDetached(entry: string, home: string): { pid: number | undefined } {
  const logPath = paths(home).log;
  let fd: number | undefined;
  try {
    fd = openSync(logPath, 'a');
  } catch {
    // 日志打不开就退化为忽略输出，不能让「写不了日志」变成「起不来」
    fd = undefined;
  }

  // 必须带 --experimental-strip-types：入口是 .ts，Node 默认不剥离类型。
  // （Node 22 上是这个 flag 名；23+ 默认开启，加了也无害。）
  const child = spawn(process.execPath, ['--experimental-strip-types', entry, 'serve'], {
    detached: true,
    stdio: ['ignore', fd ?? 'ignore', fd ?? 'ignore'],
    env: { ...process.env, WBM_HOME: home, WBM_GATE_DAEMON: '1' },
    windowsHide: true,
  });

  child.unref();
  return { pid: child.pid };
}

export function defaultGateEntry(): string | null {
  // 入口与当前模块同包：<pkg>/bin/wbm-gate.ts
  try {
    const here = new URL('../../bin/wbm-gate.ts', import.meta.url);
    if (here.protocol === 'file:') return join(decodeURIComponent(here.pathname.replace(/^\/([A-Za-z]:)/, '$1')));
  } catch {
    /* 落空 */
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => {
    // 刻意**不** unref：这是「主动等待就绪」，进程必须活着等。
    // unref 会让事件循环在没有其他句柄时直接退出，
    // 表现为 CLI 报 "unsettled top-level await" 然后以 13 退出——
    // 实测踩到过，很容易被误诊成「Gate 起不来」。
    setTimeout(r, ms);
  });
}

/** 供 CLI 展示：把 ensure 失败原因翻译成人能读的一句话。 */
export function describeEnsureFailure(r: EnsureResult): string {
  if (r.ok) return 'Gate 已就绪';
  switch (r.reason) {
    case 'disabled':
      return `Gate 已关闭：${r.detail}`;
    case 'cooldown':
      return `Gate 启动失败后进入冷却：${r.detail}`;
    case 'spawn-failed':
      return `拉起 Gate 失败：${r.detail}`;
    case 'not-ready':
      return `Gate 未就绪：${r.detail}`;
    case 'no-entry':
      return r.detail;
  }
}

export type { Intent };
