/**
 * 快照：压缩 journal 的锚点。
 *
 * 策略：每 1000 事件或每 5 分钟存一次。快照记录 snapshotSeq，
 * 之后 seq 更小的 journal 段可以被安全删除。
 *
 * 快照不是真相，只是加速。读失败一律回退到全量重放——
 * 宁可慢，不可错。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProjectedState } from './projection.ts';
import { emptyState } from './projection.ts';
import type { Lease, Message, Session, Intent, GateState } from '../core/types.ts';
import { writeFileAtomic } from '../core/atomic.ts';

export interface SnapshotFile {
  /** 本快照覆盖到的 seq */
  snapshotSeq: number;
  at: number;
  version: string;
  sessions: Session[];
  messages: Message[];
  lease: Lease | null;
  intent: Intent;
  gateState: GateState;
  overrides: [string, unknown][];
}

export class SnapshotStore {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  static in(dir: string): SnapshotStore {
    return new SnapshotStore(join(dir, 'snapshot.json'));
  }

  async save(s: ProjectedState, version: string): Promise<void> {
    const payload: SnapshotFile = {
      snapshotSeq: s.lastSeq,
      at: Date.now(),
      version,
      sessions: [...s.sessions.values()],
      messages: [...s.messages.values()],
      lease: s.lease,
      intent: s.intent,
      gateState: s.gateState,
      overrides: [...s.overrides.entries()],
    };

    // 原子写：读者要么看到旧快照，要么看到新快照，不会看到半个。
    // 临时名唯一 + 同路径串行，由 writeFileAtomic 保证。
    await writeFileAtomic(this.path, JSON.stringify(payload));
  }

  /**
   * 读取快照。损坏或不存在都返回 null，由调用方回退到全量重放。
   * 不在这里抛错——恢复流程不该因为快照坏了就起不来。
   */
  async load(): Promise<{ state: ProjectedState; seq: number } | null> {
    try {
      const text = await readFile(this.path, 'utf8');
      const raw = JSON.parse(text) as SnapshotFile;
      if (typeof raw.snapshotSeq !== 'number') return null;

      const s = emptyState(raw.at ?? Date.now());
      for (const x of raw.sessions ?? []) s.sessions.set(x.id, x);
      for (const x of raw.messages ?? []) s.messages.set(x.id, x);
      s.lease = raw.lease ?? null;
      if (raw.intent) s.intent = raw.intent;
      if (raw.gateState) s.gateState = raw.gateState;
      for (const [k, v] of raw.overrides ?? []) {
        s.overrides.set(k, v as never);
      }
      s.lastSeq = raw.snapshotSeq;
      return { state: s, seq: raw.snapshotSeq };
    } catch {
      return null;
    }
  }
}
