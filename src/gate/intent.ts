/**
 * 用户意图。关 = 声明意图，不是杀进程。
 *
 * v1 的 down 只是 taskkill：任何自愈逻辑都会把它拉回来，
 * 于是「关不掉」变成玄学问题。这里把意图持久化，所有拉起路径都先读它。
 *
 * I7 意图优先于自愈：enabled=false 时，钩子、ensure、`wbm on` 以为是
 * 例外其实不是 —— 除 `wbm on` 显式改意图外，其余路径都不得拉起。
 */
import { readFile } from 'node:fs/promises';
import type { Intent } from '../core/types.ts';
import { writeFileAtomic } from '../core/atomic.ts';

export const DEFAULT_INTENT: Omit<Intent, 'updatedAt'> = {
  enabled: true,
  cooldownUntil: 0,
  by: 'default',
  concurrency: 5,
};

export async function readIntent(path: string): Promise<Intent> {
  try {
    const raw = await readFile(path, 'utf8');
    const o = JSON.parse(raw) as Partial<Intent>;
    return {
      enabled: typeof o.enabled === 'boolean' ? o.enabled : true,
      cooldownUntil: typeof o.cooldownUntil === 'number' ? o.cooldownUntil : 0,
      updatedAt: typeof o.updatedAt === 'number' ? o.updatedAt : Date.now(),
      by: typeof o.by === 'string' ? o.by : 'unknown',
      concurrency:
        typeof o.concurrency === 'number' && o.concurrency > 0
          ? Math.min(16, Math.floor(o.concurrency))
          : 5,
    };
  } catch {
    return { ...DEFAULT_INTENT, updatedAt: Date.now() };
  }
}

export async function writeIntent(path: string, intent: Intent): Promise<void> {
  // 原子写 + 同路径串行：CLI 改 concurrency 与 ensure 写 cooldown 可能并发
  await writeFileAtomic(path, JSON.stringify(intent, null, 1));
}

export async function setEnabled(
  path: string,
  enabled: boolean,
  by: string,
  now = Date.now(),
): Promise<Intent> {
  const cur = await readIntent(path);
  const next: Intent = {
    ...cur,
    enabled,
    updatedAt: now,
    by,
    // 关闭时顺便清掉冷却，否则再开启要等冷却结束，很反直觉
    cooldownUntil: enabled ? cur.cooldownUntil : 0,
  };
  await writeIntent(path, next);
  return next;
}

/** 拉起失败后进入静默期，避免「失败—重试—再失败」打转。 */
export async function bumpCooldown(
  path: string,
  ms: number,
  now = Date.now(),
): Promise<Intent> {
  const cur = await readIntent(path);
  const next: Intent = {
    ...cur,
    cooldownUntil: now + ms,
    updatedAt: now,
    by: 'gate:cooldown',
  };
  await writeIntent(path, next);
  return next;
}
