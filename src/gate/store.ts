/**
 * Gate 的状态容器与事件写入。
 *
 * 单一原则：所有状态变更都必须「先落盘再回 ACK」。
 * 这样客户端拿到的每个成功响应都对应一条已持久化的事件，
 * 崩溃重启后不会出现「客户端以为成功、Gate 却不知道」的分歧。
 */
import type {
  EventType,
  Message,
  ProjectedState,
  WbmEvent,
} from '../core/types.ts';
import type { ProjectedState as PS } from '../store/projection.ts';
import { applyEvent, emptyState } from '../store/projection.ts';
import type { Journal } from '../store/journal.ts';
import { SeqGen } from '../core/ids.ts';
import type { Clock } from '../core/clock.ts';
import type { Bus } from './sse.ts';

export interface StoreDeps {
  journal: Journal;
  clock: Clock;
  bus: Bus;
  onEvent?: (ev: WbmEvent) => void;
}

/**
 * 把「状态 + 事件」包在一起管理。
 *
 * 调用方只调 emit()，不直接改 state——避免绕过 journal 的隐式变更。
 */
export class GateStore {
  private state: PS;
  private readonly seq: SeqGen;
  private readonly deps: StoreDeps;
  private flushLock: Promise<void> = Promise.resolve();

  constructor(deps: StoreDeps, initial?: PS) {
    this.deps = deps;
    this.state = initial ?? emptyState(deps.clock.wallMs());
    this.seq = new SeqGen(this.state.lastSeq);
  }

  get current(): PS {
    return this.state;
  }

  get now(): number {
    return this.deps.clock.wallMs();
  }

  /**
   * 写一条事件并应用到状态。
   *
   * 顺序：append → 应用 → publish。
   * append 先进内存缓冲（不 await），publish 用返回的 seq。
   * 真正的持久化由 commit() 保证——调用方在回 HTTP 响应前必须 await commit()。
   */
  emit(type: EventType, data: Record<string, unknown>): WbmEvent {
    const seq = this.seq.next();
    const ev = this.deps.journal.append(type, data, seq, this.now);
    this.state = applyEvent(this.state, ev);
    this.deps.bus.publish(ev);
    this.deps.onEvent?.(ev);
    return ev;
  }

  /** 落盘。HTTP handler 在返回 ok 之前必须调用它（I4：先落盘再 ACK）。 */
  async commit(): Promise<void> {
    this.flushLock = this.flushLock.then(() => this.deps.journal.flush());
    await this.flushLock;
  }

  /** 恢复时用：直接把状态与序号接上（不再重放）。 */
  adopt(state: PS): void {
    this.state = state;
    this.seq.observe(state.lastSeq);
  }

  /** 供只读查询：拿到消息快照。 */
  message(id: string): Message | undefined {
    return this.state.messages.get(id);
  }

  messages(): Message[] {
    return [...this.state.messages.values()];
  }

  awaiting(): Message[] {
    return this.messages().filter(
      (m) =>
        m.requiresReply &&
        (m.status === 'pending' || m.status === 'working' || m.status === 'escalated'),
    );
  }
}
