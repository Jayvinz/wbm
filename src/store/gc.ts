/**
 * 垃圾回收。
 *
 * ## 为什么这件事必须保守
 *
 * journal 是**唯一的审计真相**。删多了，就再也回答不了
 * 「这个决定是谁做的、什么时候做的」——而这正是这套系统存在的理由之一。
 *
 * 所以三条硬规则：
 *
 * 1. **绝不删还没被快照覆盖的事件。** 没有快照，journal 就是全量真相，
 *    删掉等于丢失状态，下次启动恢复出来的东西是错的。
 * 2. **绝不删还在等待的消息涉及的事件。** 一条 pending 的 ask 引用的
 *    `msg.created` 可能落在很早的段里，删了它恢复时就找不到这条消息了。
 * 3. **默认不动手。** `gc` 不带 `--apply` 只做统计。真要删必须显式要求。
 *
 * ## 为什么按「段」删而不是按「行」删
 *
 * 按行删要重写文件，中途崩了就得到半个 journal —— 那是数据损坏，
 * 比磁盘占用严重得多。按段删只是 unlink 整个文件，原子且可重试。
 *
 * ## 两个容易写错的地方（都踩过）
 *
 * **段号必须按 journal 的真实命名解析。** 文件是 `journal-000001.jsonl`，
 * 而轮转留档的是 `journal-000002.<ts>.jsonl`。如果只按「开头的数字」去解析
 * 留档文件名，它们全部解析成 0，排序就乱了 —— 而「最后一段永不删」这条
 * 保护依赖排序正确。排错了，删掉的可能正是最新数据。
 *
 * **保护下界不能靠扫最后一段猜。** 早期实现用正则扫最后一段找
 * `"status":"pending"`，但事件里根本没有这个字段：状态是
 * `msg.created` / `ask.answered` 这些事件**投影**出来的。
 * 猜的结果是恒判为「无等待项」，于是规则 2 完全失效。
 * 现在改为：读快照 + 重放尾部，得到真实投影状态，从里面取等待中的消息。
 */
import { readdir, stat, unlink, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WbmEvent } from '../core/types.ts';
import { replay } from './projection.ts';
import type { ProjectedState } from './projection.ts';

export interface GcOptions {
  journalDir: string;
  /** 快照覆盖到的 seq。0 表示没有快照 */
  snapshotSeq: number;
  /** 保护下界：seq >= 这个值的事件一律保留。0 表示不需要额外保护 */
  protectFromSeq: number;
  /** 保留天数。段的 mtime 晚于 now - keepDays 就保留 */
  keepDays: number;
  /** 用于算 ageDays，也用于重放。默认 Date.now() */
  now?: number;
}

export interface GcReport {
  segments: Array<{ file: string; bytes: number; ageDays: number; maxSeq: number }>;
  totalBytes: number;
  droppable: Array<{ file: string; bytes: number; why: string }>;
  droppableBytes: number;
  kept: Array<{ file: string; why: string }>;
  applied: boolean;
  /** 没有快照时，一条也不删。这个字段让调用方能明确告知用户原因 */
  blockedBy: 'no-snapshot' | null;
}

const FILE_PREFIX = 'journal-';
const FILE_EXT = '.jsonl';

/**
 * 从段文件名解析段号。
 *
 * `journal-000001.jsonl`          → 1
 * `journal-000001.1700000000.jsonl` → 1（轮转留档，段号相同）
 * 其他命名                          → 0（不认识，按最保守处理）
 */
export function segNo(file: string): number {
  if (!file.startsWith(FILE_PREFIX)) return 0;
  const rest = file.slice(FILE_PREFIX.length);
  const m = /^(\d+)\./.exec(rest);
  return m ? Number(m[1]) : 0;
}

/**
 * 段号相同（轮转留档）时，带时间戳的那个是**旧**的，无时间戳的是当前写入段。
 * 排序要让「当前段」排在最后，否则「最后一段永不删」会保护错对象。
 */
function segSortKey(file: string): [number, number] {
  const n = segNo(file);
  const archived = file.slice(FILE_PREFIX.length + String(n).length + 1) !== FILE_EXT;
  return [n, archived ? 0 : 1];
}

export async function gc(opts: GcOptions): Promise<GcReport> {
  const now = opts.now ?? Date.now();
  const files = (await readdir(opts.journalDir).catch(() => []))
    .filter((f) => f.startsWith(FILE_PREFIX) && f.endsWith(FILE_EXT))
    .sort((a, b) => {
      const [na, ca] = segSortKey(a);
      const [nb, cb] = segSortKey(b);
      return na - nb || ca - cb;
    });

  const segments: GcReport['segments'] = [];
  const droppable: GcReport['droppable'] = [];
  const kept: GcReport['kept'] = [];
  let totalBytes = 0;

  for (const file of files) {
    const p = join(opts.journalDir, file);
    const st = await stat(p).catch(() => null);
    if (!st) continue;
    const ageDays = (now - st.mtimeMs) / 86_400_000;
    const maxSeq = await maxSeqOf(p);
    segments.push({ file, bytes: st.size, ageDays, maxSeq });
    totalBytes += st.size;
  }

  if (files.length === 0) {
    return {
      segments,
      totalBytes,
      droppable,
      droppableBytes: 0,
      kept,
      applied: false,
      blockedBy: null,
    };
  }

  // ---- 规则 1：没有快照就一条都不删 ----
  //
  // 这个判断必须在循环外。早先的实现放进循环里比较 maxSeq > snapshotSeq，
  // 快照为 0 时确实全部被拦下了，但用户看到的是「未超过保留期」这种
  // 误导性理由，排查时根本想不到真实原因是「压根没有快照」。
  if (opts.snapshotSeq <= 0) {
    for (const s of segments) {
      kept.push({ file: s.file, why: '没有快照，journal 是唯一真相' });
    }
    return {
      segments,
      totalBytes,
      droppable,
      droppableBytes: 0,
      kept,
      applied: false,
      blockedBy: 'no-snapshot',
    };
  }

  for (let i = 0; i < files.length; i++) {
    const file = files[i]!;
    const s = segments.find((x) => x.file === file);
    if (!s) continue;

    // ---- 规则 2：含等待中消息涉及的事件，一律保留 ----
    if (opts.protectFromSeq > 0 && s.maxSeq >= opts.protectFromSeq) {
      kept.push({ file, why: `含 seq>=${opts.protectFromSeq} 的事件（有等待中的消息）` });
      continue;
    }
    if (s.maxSeq > opts.snapshotSeq) {
      kept.push({ file, why: `未被快照覆盖（snapshotSeq=${opts.snapshotSeq}）` });
      continue;
    }
    if (s.ageDays < opts.keepDays) {
      kept.push({ file, why: `未超过保留期 ${opts.keepDays} 天（${s.ageDays.toFixed(1)} 天）` });
      continue;
    }
    // ---- 规则 3：最后一段永不删（一定含最新事件，可能还在写） ----
    if (i === files.length - 1) {
      kept.push({ file, why: '最后一段（必含最新事件，可能仍在写入）' });
      continue;
    }

    droppable.push({
      file,
      bytes: s.bytes,
      why: `maxSeq=${s.maxSeq} 已被快照覆盖、超过保留期、无等待项引用`,
    });
  }

  return {
    segments,
    totalBytes,
    droppable,
    droppableBytes: droppable.reduce((a, b) => a + b.bytes, 0),
    kept,
    applied: false,
    blockedBy: null,
  };
}

/** 执行删除。只删 `gc()` 判定可删的那些，**不重新判断**——判断只做一次。 */
export async function applyGc(journalDir: string, report: GcReport): Promise<number> {
  let n = 0;
  for (const d of report.droppable) {
    try {
      await unlink(join(journalDir, d.file));
      n += 1;
    } catch {
      /* 已经没了或没权限：计入失败但不中断其余删除 */
    }
  }
  report.applied = true;
  return n;
}

/** 读一段文件的最后一个 seq。倒着找，正常情况第一行就命中。 */
async function maxSeqOf(path: string): Promise<number> {
  const text = await readFile(path, 'utf8').catch(() => '');
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line) continue;
    try {
      const o = JSON.parse(line) as { seq?: number };
      if (typeof o.seq === 'number') return o.seq;
    } catch {
      /* 半行，跳过 */
    }
  }
  return 0;
}

/**
 * 算出「保护下界」：等待中消息里最小的 seq。
 *
 * ## 为什么不能靠猜
 *
 * 早期实现扫最后一段找 `"status":"pending"`。但 journal 里存的是事件，
 * 事件里没有 status 字段 —— 状态是从 `msg.created`、`ask.answered`
 * 等事件**投影**出来的。正则恒不命中，于是恒返回 0，
 * 等于规则 2 从来没生效过。这类 bug 不会报错，只会某天悄悄丢数据。
 *
 * ## 为什么总是全量重放，不用快照省时间
 *
 * 试过「快照 + 重放尾部」，看起来更快，但有一个致命漏洞：
 * **快照可能落后。** 如果快照里还没包含某条 pending 消息，
 * 拿快照算出的保护下界就是 0 —— 而 0 的含义是「不用保护」，
 * 于是那条消息引用的段就被删了。快照损坏时同理，且更糟：
 * 损坏的快照会给出一个「看起来很正常」的空消息表。
 *
 * gc 是低频的手动操作，全量重放多花的那点时间完全不值得拿数据去换。
 * 所以这里**始终从完整 journal 重放**，`snapshot` 参数只用来做一件事：
 * 确认「确实有快照」—— 没有快照时调用方压根不该调到这里。
 *
 * 返回 0 表示「没有等待中的消息，不需要额外保护」。
 */
export async function computeProtectFromSeq(
  journalDir: string,
  snapshot: { state: ProjectedState; seq: number } | null,
  now = Date.now(),
): Promise<number> {
  const events = await readEvents(journalDir);
  if (events.length === 0 && !snapshot) return 0;

  // 注意：不 filter 到 snapshot.seq 之后再合并。见上面「为什么总是全量重放」。
  const state = replay(events, now);

  let min = Number.POSITIVE_INFINITY;
  for (const m of state.messages.values()) {
    if (m.status !== 'pending' && m.status !== 'working' && m.status !== 'escalated') continue;
    // 一条消息可能引用比它自身 seq 更早的事件（比如它回复的那条），
    // 保守起见连 correlId 目标一起保护。
    min = Math.min(min, m.seq);
    if (m.correlId) {
      const parent = state.messages.get(m.correlId);
      if (parent) min = Math.min(min, parent.seq);
    }
  }
  return Number.isFinite(min) ? min : 0;
}

/** 按段顺序读全部事件，不解析成状态，只为重放提供输入。 */
async function readEvents(journalDir: string): Promise<WbmEvent[]> {
  const files = (await readdir(journalDir).catch(() => []))
    .filter((f) => f.startsWith(FILE_PREFIX) && f.endsWith(FILE_EXT))
    .sort((a, b) => {
      const [na, ca] = segSortKey(a);
      const [nb, cb] = segSortKey(b);
      return na - nb || ca - cb;
    });

  const out: WbmEvent[] = [];
  for (const f of files) {
    const text = await readFile(join(journalDir, f), 'utf8').catch(() => '');
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const o = JSON.parse(line) as WbmEvent;
        if (typeof o?.seq === 'number' && typeof o?.type === 'string') out.push(o);
      } catch {
        /* 半行，跳过 */
      }
    }
  }
  // 轮转留档可能与当前段重复，按 seq 去重后再排序
  const seen = new Set<number>();
  return out
    .filter((e) => (seen.has(e.seq) ? false : (seen.add(e.seq), true)))
    .sort((a, b) => a.seq - b.seq);
}
