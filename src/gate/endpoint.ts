/**
 * endpoint.json：Client 找到 Gate 的唯一途径。
 *
 * v1 用随机端口（--port 0），结果是「进程还活着但端口变了」，
 * 下一个会话连旧端口失败就判定「没起」，再拉一个——雪崩重启。
 *
 * 修法：
 * 1. 端口固定（默认 48731），被占则递增探测
 * 2. 实际端口写 endpoint.json
 * 3. Client 必须校验 nonce —— 端口固定后，「旧 endpoint + 端口被别人占用」
 *    会成为新的误判源，必须确认对面是自己那个 Gate
 */
import { readFile, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import type { Endpoint } from '../core/types.ts';
import { writeFileAtomic } from '../core/atomic.ts';

export async function readEndpoint(path: string): Promise<Endpoint | null> {
  try {
    const raw = await readFile(path, 'utf8');
    const o = JSON.parse(raw) as Endpoint;
    if (typeof o?.port === 'number' && typeof o?.nonce === 'string') return o;
    return null;
  } catch {
    return null;
  }
}

export async function writeEndpoint(path: string, ep: Endpoint): Promise<void> {
  // 原子写：Client 随时在读，半个文件会让它判定「没运行」。
  // 并发重名的坑由 writeFileAtomic 处理（按路径串行 + 有限重试）。
  await writeFileAtomic(path, JSON.stringify(ep, null, 1));
}

/**
 * 删除 endpoint，但**只在它属于自己时**。
 *
 * 无脑删是错的：一个竞争失败的实例调 stop()，会把赢家的 endpoint 抹掉，
 * 于是所有 Client 都以为「没在跑」，又各自去拉——正是要根除的雪崩。
 * nonce 是「我是哪个实例」的唯一凭据，用它判断归属。
 */
export async function clearEndpoint(path: string, nonce?: string): Promise<void> {
  if (!existsSync(path)) return;
  if (nonce !== undefined) {
    const cur = await readEndpoint(path);
    if (cur && cur.nonce !== nonce) return; // 不是自己的，留着
  }
  await unlink(path).catch(() => {});
}
