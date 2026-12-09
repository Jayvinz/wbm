/**
 * 单例锁。
 *
 * v1 的雪崩重启就出在这里：每个会话各自 up，没有互斥，于是拉起了
 * 6 个 daemon、6 个端口（实测日志）。修法不是「小心点」，而是三重校验：
 *
 * 1. 原子创建（'wx'）—— 文件已存在必然失败，不会覆盖
 * 2. 活性双判 —— pid 存活 AND 端口上那个进程的 nonce 匹配
 * 3. 陈旧抢占 —— 两条都不满足才敢抢，且用 rename 保证只有一个抢到
 *
 * 只看 pid 会被 PID 复用骗；只看端口会被「别的程序占了这个端口」骗。
 * 两个都对上才算真活着。
 */
import { open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import type { LockFile } from '../core/types.ts';

export interface LockDeps {
  lockPath: string;
  /** 本进程将监听的端口，写进锁里供其他实例校验 */
  port: number;
  nonce: string;
  /** 探测端口上是否是「同一个 Gate」，默认走 /ping */
  probe?: (port: number, timeoutMs: number) => Promise<{ nonce?: string } | null>;
  /**
   * 启动宽限期，覆盖默认值（0 = 关闭）。
   *
   * 关闭后「pid 活但端口无响应」会立即判陈旧并抢占——
   * 这正是 doctor --force 与单元测试需要的语义。
   * 正常启动路径用默认值，避免并发启动互相抢锁。
   */
  bootGraceMs?: number;
}

/**
 * 启动宽限期。
 *
 * 必须有这个窗口，否则并发启动会互相抢锁：
 * A 抢到锁 → 还没开始 listen → B 探测端口无响应 → B 判定「A 已死」→
 * B 用 rename 抢走锁 → A 和 B 都以为自己赢了。
 *
 * 实测踩到：同一进程内并发启动 8 个实例，赢家刚写完锁就被别人抢走，
 * 最后 endpoint 都存在不了。
 *
 * 所以：**锁很新 + pid 活着** 一律视为「正在启动」，不抢。
 * 宽限期过后仍无响应，才允许判定陈旧——这样真崩溃的进程最多多等 10s，
 * 换来的是并发启动绝不互相破坏。
 */
export const LOCK_BOOT_GRACE_MS = 10_000;

export interface LockHandle {
  info: LockFile;
  release: () => Promise<void>;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    // 信号 0 只做存在性检查，不实际发送
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM 表示进程存在但无权限发信号——仍算活着
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readLock(path: string): Promise<LockFile | null> {
  try {
    const raw = await readFile(path, 'utf8');
    const o = JSON.parse(raw) as LockFile;
    if (typeof o?.pid === 'number' && typeof o?.nonce === 'string') return o;
    return null;
  } catch {
    return null;
  }
}

/**
 * 判断锁的持有者是否真的活着。
 *
 * 双判是必需的：
 * - pid 复用：进程死了但 pid 被新进程占用 → 单看 pid 会误判活
 * - 端口复用：Gate 死了但端口被别的程序监听 → 单看端口会误判活
 */
export async function holderAlive(
  info: LockFile,
  probe: NonNullable<LockDeps['probe']> = defaultProbe,
  timeoutMs = 800,
): Promise<boolean> {
  if (!pidAlive(info.pid)) return false;
  const r = await probe(info.port, timeoutMs);
  if (!r) return false;
  // nonce 对上才算「是我那个 Gate」
  return r.nonce === info.nonce;
}

function defaultProbe(
  port: number,
  timeoutMs: number,
): Promise<{ nonce?: string } | null> {
  return new Promise((resolve) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/ping',
        method: 'GET',
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          body += c;
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

export type AcquireResult =
  | { ok: true; handle: LockHandle }
  | { ok: false; reason: 'held'; holder: LockFile }
  | { ok: false; reason: 'race' };

/**
 * 尝试获取锁。失败返回原因，不抛错——调用方需要区分「别人在跑」和「抢占失败」。
 */
export async function acquireLock(deps: LockDeps): Promise<AcquireResult> {
  const info: LockFile = {
    pid: process.pid,
    nonce: deps.nonce,
    port: deps.port,
    startedAt: Date.now(),
  };
  const probe = deps.probe ?? defaultProbe;

  // 第一次尝试：原子创建
  const first = await tryCreate(deps.lockPath, info);
  if (first) return { ok: true, handle: makeHandle(deps.lockPath, info) };

  // 已存在：判断持有者是否真活着
  const cur = await readLock(deps.lockPath);

  if (cur) {
    const alive = await holderAlive(cur, probe);
    if (alive) return { ok: false, reason: 'held', holder: cur };

    // 关键分支：pid 活着但端口还没响应 → 极可能「正在启动」。
    // 不能抢，否则并发启动会互相破坏（实测 8 个实例同时启动时会互相抢走锁）。
    const grace = deps.bootGraceMs ?? LOCK_BOOT_GRACE_MS;
    const age = Date.now() - (cur.startedAt ?? 0);
    if (grace > 0 && pidAlive(cur.pid) && age < grace) {
      return { ok: false, reason: 'held', holder: cur };
    }
  } else if (existsSync(deps.lockPath)) {
    // 文件存在但内容坏 / 空 → 视为陈旧，继续抢占
  }

  // 陈旧锁：用 rename 抢占。
  // 为什么用 rename 而不是 unlink：两个进程同时判陈旧时，unlink 会让
  // 双方都以为删掉了对方、然后各自创建，最终留下两个。rename 是原子的，
  // 谁先把旧文件改名走谁获得抢占权，另一个 rename 会 ENOENT 而失败。
  const tomb = `${deps.lockPath}.stale-${randomUUID()}`;
  try {
    await rename(deps.lockPath, tomb);
  } catch {
    // 别人抢先改名了，让它去拿
    return { ok: false, reason: 'race' };
  }
  await unlink(tomb).catch(() => {});

  const second = await tryCreate(deps.lockPath, info);
  if (second) return { ok: true, handle: makeHandle(deps.lockPath, info) };

  return { ok: false, reason: 'race' };
}

async function tryCreate(path: string, info: LockFile): Promise<boolean> {
  try {
    // 'wx' = 只在不存在时创建，存在则 EEXIST。这是原子性的来源。
    const fh = await open(path, 'wx');
    try {
      await fh.writeFile(JSON.stringify(info), 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    // 目录不存在等异常：视为获取失败，由调用方报错
    return false;
  }
}

function makeHandle(path: string, info: LockFile): LockHandle {
  return {
    info,
    release: async () => {
      // 只删自己的锁：避免把别人的锁误删
      const cur = await readLock(path);
      if (cur && cur.nonce === info.nonce && cur.pid === info.pid) {
        await unlink(path).catch(() => {});
      }
    },
  };
}

/** 读当前锁内容，供 doctor 展示。 */
export async function peekLock(path: string): Promise<LockFile | null> {
  return readLock(path);
}

/** 强制清除锁（仅 doctor --force 用，需用户明确同意）。 */
export async function forceClearLock(path: string): Promise<void> {
  await writeFile(path, '', 'utf8').catch(() => {});
  await unlink(path).catch(() => {});
}
