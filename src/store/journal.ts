/**
 * append-only 事件日志。
 *
 * 为什么不用 SQLite：
 * node:sqlite 在 Node 22 上仍标 experimental（会打警告，行为可能变），
 * better-sqlite3 需原生编译，与「零依赖单文件分发」冲突。
 * 而 JSONL 在这个量级（万级事件/天）完全够用，且人类可读、可直接 grep——
 * 排障价值远高于查询性能。
 *
 * 可靠性约定：
 * - 先落盘再回 ACK。已 ACK 的消息不能因崩溃丢失。
 * - 批量 fsync：累积 N 条或每 T 毫秒一次，最多丢一个窗口内的事件。
 * - fsync 失败不崩服务，转 degraded 并记录（劣化可用，不是停服）。
 */
import { appendFile, mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { WbmEvent, EventType } from '../core/types.ts';

export interface JournalOptions {
  dir: string;
  /** 单文件大小上限，超过则轮转 */
  maxBytes?: number;
  /** 批量 fsync 的最大待刷数 */
  flushEvery?: number;
  /** 批量 fsync 的最大等待毫秒 */
  flushIntervalMs?: number;
  /** 出问题时通知（用于转 degraded） */
  onDegrade?: (err: Error) => void;
}

interface Pending {
  line: string;
}

const FILE_PREFIX = 'journal-';
const FILE_EXT = '.jsonl';

function fileName(n: number): string {
  return `${FILE_PREFIX}${String(n).padStart(6, '0')}${FILE_EXT}`;
}

export class Journal {
  private readonly dir: string;
  private readonly maxBytes: number;
  private readonly flushEvery: number;
  private readonly flushIntervalMs: number;
  private readonly onDegrade?: (err: Error) => void;

  private pending: Pending[] = [];
  private timer: NodeJS.Timeout | null = null;
  private chain: Promise<void> = Promise.resolve();
  private seg = 1;
  private segBytes = 0;
  private lastSeq = 0;
  private degraded = false;
  private closed = false;

  constructor(opts: JournalOptions) {
    this.dir = opts.dir;
    this.maxBytes = opts.maxBytes ?? 8 * 1024 * 1024;
    this.flushEvery = opts.flushEvery ?? 200;
    this.flushIntervalMs = opts.flushIntervalMs ?? 200;
    if (opts.onDegrade) this.onDegrade = opts.onDegrade;
  }

  async open(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const segs = await this.listSegments();
    if (segs.length === 0) {
      this.seg = 1;
      this.segBytes = 0;
      await appendFile(join(this.dir, fileName(this.seg)), '', 'utf8');
    } else {
      const last = segs[segs.length - 1]!;
      this.seg = last;
      const s = await stat(join(this.dir, fileName(last)));
      this.segBytes = s.size;
      // 恢复 lastSeq，保证重启后序号继续单调
      this.lastSeq = await this.scanLastSeq();
    }
  }

  private async listSegments(): Promise<number[]> {
    const files = await readdir(this.dir);
    return files
      .filter((f) => f.startsWith(FILE_PREFIX) && f.endsWith(FILE_EXT))
      .map((f) => Number(f.slice(FILE_PREFIX.length, -FILE_EXT.length)))
      .filter((n) => Number.isInteger(n) && n > 0)
      .sort((a, b) => a - b);
  }

  /** 只读最后一段的尾部即可拿到最大 seq；避免全量扫描。 */
  private async scanLastSeq(): Promise<number> {
    const segs = await this.listSegments();
    for (let i = segs.length - 1; i >= 0; i--) {
      const p = join(this.dir, fileName(segs[i]!));
      const text = await readFile(p, 'utf8');
      const lines = text.split('\n').filter(Boolean);
      for (let j = lines.length - 1; j >= 0; j--) {
        const ev = safeParse(lines[j]!);
        if (ev && typeof ev.seq === 'number') return ev.seq;
      }
    }
    return 0;
  }

  /** 已落盘的最大 seq。调用方用它初始化 SeqGen。 */
  lastObservedSeq(): number {
    return Math.max(this.lastSeq, 0);
  }

  /**
   * 追加一条事件。立即写入待刷缓冲，不等待 fsync。
   *
   * 调用方拿到返回即认为「已接受」。真正的持久化在 flush()。
   * 但顺序上：Gate 必须先 flush 再对外回 ACK，见 FlushGate。
   */
  append(type: EventType, data: Record<string, unknown>, seq: number, now: number): WbmEvent {
    const ev: WbmEvent = { seq, ts: now, type, data };
    const line = JSON.stringify(ev);
    this.pending.push({ line });
    this.lastSeq = Math.max(this.lastSeq, seq);

    if (this.pending.length >= this.flushEvery) {
      this.schedule(0);
    } else {
      this.schedule(this.flushIntervalMs);
    }
    return ev;
  }

  private schedule(delay: number): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, delay);
    // 不阻止进程退出：Gate 退出前会显式 await flush()
    this.timer.unref?.();
  }

  /** 把待刷内容落盘并 fsync。串行化，避免并发写乱序。 */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.pending.length === 0) {
      await this.chain;
      return;
    }

    const batch = this.pending;
    this.pending = [];

    this.chain = this.chain.then(async () => {
      const text = batch.map((p) => p.line + '\n').join('');
      const bytes = Buffer.byteLength(text, 'utf8');

      if (this.segBytes + bytes > this.maxBytes) {
        await this.rotate();
      }

      const p = join(this.dir, fileName(this.seg));
      try {
        await appendFile(p, text, 'utf8');
        this.segBytes += bytes;
        // fsync：确保真的落到磁盘，不只是进 page cache
        const fh = await open(p, 'a');
        try {
          await fh.sync();
        } finally {
          await fh.close();
        }
        this.degraded = false;
      } catch (err) {
        // 写失败不崩服务：数据留在内存等下次重试，同时通知上层转 degraded
        this.degraded = true;
        this.pending.unshift(...batch);
        this.onDegrade?.(err as Error);
      }
    });

    await this.chain;
  }

  private async rotate(): Promise<void> {
    const from = join(this.dir, fileName(this.seg));
    this.seg += 1;
    const to = join(this.dir, fileName(this.seg));
    // 先把当前段改名留档（不删！），再建新段
    if (existsSync(from)) {
      await rename(from, to.replace(FILE_EXT, `.${Date.now()}${FILE_EXT}`)).catch(() => {});
    }
    await appendFile(to, '', 'utf8');
    this.segBytes = 0;
  }

  isDegraded(): boolean {
    return this.degraded;
  }

  /** 读全部事件（按 seq 升序）。用于恢复与 replay。 */
  async readAll(): Promise<WbmEvent[]> {
    const segs = await this.listSegments();
    const out: WbmEvent[] = [];
    for (const n of segs) {
      const p = join(this.dir, fileName(n));
      if (!existsSync(p)) continue;
      const text = await readFile(p, 'utf8');
      for (const line of text.split('\n')) {
        if (!line) continue;
        const ev = safeParse(line);
        if (ev) out.push(ev);
      }
    }
    // 轮转时旧文件被改名，可能残留；按 seq 去重排序最稳
    const seen = new Set<number>();
    return out
      .filter((e) => {
        if (seen.has(e.seq)) return false;
        seen.add(e.seq);
        return true;
      })
      .sort((a, b) => a.seq - b.seq);
  }

  /** 读 seq > after 的事件，用于 SSE 断点续传。 */
  async readSince(after: number): Promise<WbmEvent[]> {
    const all = await this.readAll();
    return all.filter((e) => e.seq > after);
  }

  async close(): Promise<void> {
    await this.flush();
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** 压缩：删除 seq 小于 keepAfter 的段。仅当有快照覆盖时调用。 */
  async dropSegmentsBelow(keepAfter: number): Promise<number> {
    const segs = await this.listSegments();
    let dropped = 0;
    for (const n of segs.slice(0, -1)) {
      const p = join(this.dir, fileName(n));
      if (!existsSync(p)) continue;
      const text = await readFile(p, 'utf8');
      const lines = text.split('\n').filter(Boolean);
      const last = lines.length ? safeParse(lines[lines.length - 1]!) : null;
      if (last && last.seq < keepAfter) {
        await unlink(p).catch(() => {});
        dropped += 1;
      }
    }
    return dropped;
  }
}

function safeParse(line: string): WbmEvent | null {
  try {
    const o = JSON.parse(line) as WbmEvent;
    if (typeof o?.seq === 'number' && typeof o?.type === 'string') return o;
    return null;
  } catch {
    return null;
  }
}
