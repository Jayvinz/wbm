/**
 * 钩子状态的只读视图。
 *
 * 单独一个文件而不是塞进 commands.ts：它要读的文件（hook-state.json）
 * 属于钩子模块，把「怎么读」放在钩子旁边比放在 CLI 里更不容易漂移。
 */
import { readFile } from 'node:fs/promises';
import { budgetPath, MAX_ROUNDS, MAX_IDLE_ROUNDS } from './budget.ts';

export interface HookStatusView {
  sessionId: string;
  rounds: number;
  maxRounds: number;
  idleRounds: number;
  maxIdleRounds: number;
  seenIds: string[];
  lastAt: number;
}

export async function readHookStatus(home: string): Promise<HookStatusView | null> {
  try {
    const raw = await readFile(budgetPath(home), 'utf8');
    const o = JSON.parse(raw) as {
      sessionId?: string;
      rounds?: number;
      idleRounds?: number;
      seenIds?: string[];
      lastAt?: number;
    };
    return {
      sessionId: typeof o.sessionId === 'string' ? o.sessionId : '',
      rounds: typeof o.rounds === 'number' ? o.rounds : 0,
      maxRounds: MAX_ROUNDS,
      idleRounds: typeof o.idleRounds === 'number' ? o.idleRounds : 0,
      maxIdleRounds: MAX_IDLE_ROUNDS,
      seenIds: Array.isArray(o.seenIds) ? o.seenIds : [],
      lastAt: typeof o.lastAt === 'number' ? o.lastAt : 0,
    };
  } catch {
    return null;
  }
}
