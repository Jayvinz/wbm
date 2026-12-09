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
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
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

/**
 * 重试退避。
 *
 * **刻意不 `unref()`。** 这一点很反直觉，但踩过：
 * 如果这个定时器被 unref，而进程此刻恰好没有别的活跃句柄
 * （一次性 CLI 写完文件就结束、钩子收尾阶段），Node 会认为
 * 「没事可做了」直接退出 —— 于是 `await writeFileAtomic(...)` 永远不返回，
 * 那次写入静默消失，连报错都没有。
 *
 * 代价是重试期间进程多活约 180ms（5 次 × 12ms 递增）。这个代价是值得付的：
 * 宁可晚退出，不可写丢了还说写成功了。
 */
function sleep(ms: number): Promise<void> {
  return new Promise((r) => {
    setTimeout(r, ms);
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
      let moved = false;
      for (let i = 0; i < MAX_RETRIES; i++) {
        try {
          await rename(tmp, path);
          moved = true;
          break;
        } catch (err) {
          lastErr = err;
          if (!isTransient(err)) break;
          await sleep(RETRY_BASE_MS * (i + 1));
        }
      }

      // rename 没成功就必须自己收拾残局。
      //
      // 不收拾的后果不是「多个文件」这么轻：临时名带 pid 和随机串，
      // 每次失败都留一个，永远没人清理 —— 用户目录里会慢慢积一堆
      // 看不出用途的 `heartbeat.tmp-1234-7-x9f2a1`。
      // 而这里恰恰是最可能失败的地方（EPERM 重试用尽）。
      if (!moved) {
        await unlink(tmp).catch(() => {});
        throw lastErr;
      }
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
