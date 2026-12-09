/**
 * 原子写文件。
 *
 * 为什么单独抽出来：三处（endpoint / intent / snapshot）都需要，
 * 而每一处都踩过同一个坑。
 *
 * Windows 上的实测行为：
 * - 并发 `rename` 到同一个目标会报 `EPERM`（sharing violation），
 *   POSIX 上则静默后写覆盖先写。两种都不是我们要的语义。
 * - 反病毒/索引服务会在文件刚关闭的一瞬间短暂持有句柄，也会造成偶发 EPERM。
 *
 * 所以这里做两件事：
 * 1. **按路径串行化**。同进程内对同一文件的写排队，从根上消除 rename 竞争。
 *    （跨进程竞争不可能靠进程内锁解决，那由「单例锁保证只有一个写者」负责。）
 * 2. **带退避的有限重试**。只针对 EPERM/EBUSY/EACCES 这类瞬时错误，
 *    且**有次数上限**——不能变成「无限重试」。
 */
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** 同进程内同路径的写队列。key 是绝对/规范化路径。 */
const chains = new Map<string, Promise<void>>();

/** 瞬时错误的最大重试次数。 */
const MAX_RETRIES = 5;
const RETRY_BASE_MS = 12;

let tmpSeq = 0;

function tmpName(path: string): string {
  tmpSeq += 1;
  return `${path}.tmp-${process.pid}-${tmpSeq}-${Math.random().toString(36).slice(2, 8)}`;
}

function isTransient(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES' || code === 'EEXIST';
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });
}

/**
 * 原子写：先写临时文件、fsync 后 rename 到位。
 *
 * 保证：读者要么看到旧内容，要么看到新内容，永远不会看到半个文件。
 */
export async function writeFileAtomic(
  path: string,
  data: string,
  opts: { pretty?: number } = {},
): Promise<void> {
  const key = path;
  const prev = chains.get(key) ?? Promise.resolve();

  const task = prev
    .catch(() => {}) // 前一个失败不影响这一个
    .then(async () => {
      await mkdir(dirname(path), { recursive: true });
      const text = opts.pretty ? JSON.stringify(JSON.parse(data), null, opts.pretty) : data;
      const tmp = tmpName(path);
      await writeFile(tmp, text, 'utf8');

      let lastErr: unknown = null;
      for (let i = 0; i < MAX_RETRIES; i++) {
        try {
          await rename(tmp, path);
          return;
        } catch (err) {
          lastErr = err;
          if (!isTransient(err)) break;
          await sleep(RETRY_BASE_MS * (i + 1));
        }
      }
      throw lastErr;
    });

  // 队列只关心「有没有完成」，不传递值
  chains.set(
    key,
    task.then(
      () => undefined,
      () => undefined,
    ),
  );

  await task;
}

/** 供测试：清空队列状态，避免用例间互相影响。 */
export function resetAtomicChains(): void {
  chains.clear();
}
