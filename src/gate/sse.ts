/**
 * SSE 推送。
 *
 * 关键设计：内存广播只是加速器，断线重连靠 Last-Event-ID 从 journal 补。
 * 所以即使广播丢事件，也不丢消息——这条性质让「实时」变成可选，
 * 而不是正确性的前提。
 *
 * 心跳 comment 每 20s 一次：防止中间代理把空闲连接掐掉，也让客户端
 * 能区分「没新事件」和「连接已死」。
 */
import type { ServerResponse } from 'node:http';
import type { WbmEvent } from '../core/types.ts';

export interface Subscriber {
  id: number;
  res: ServerResponse;
  /** 已发到的 seq，断线重连时用来判断要不要补发 */
  sentSeq: number;
}

export class Bus {
  private subs = new Map<number, Subscriber>();
  private nextId = 1;
  private heartbeat: NodeJS.Timeout | null = null;
  private readonly heartbeatMs: number;

  constructor(heartbeatMs = 20_000) {
    // 显式赋值而非参数属性：Node 的 --experimental-strip-types 不支持参数属性
    this.heartbeatMs = heartbeatMs;
  }

  size(): number {
    return this.subs.size;
  }

  /**
   * 注册一个 SSE 连接。
   *
   * 必须先回放 fromSeq 之后的历史，再进入实时推送：
   * 顺序反了会漏掉「订阅瞬间正在产生」的事件。
   */
  subscribe(res: ServerResponse, fromSeq: number): Subscriber {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    // 立刻发一次注释，让客户端知道连接已建立
    res.write(': connected\n\n');

    const sub: Subscriber = { id: this.nextId++, res, sentSeq: fromSeq };
    this.subs.set(sub.id, sub);

    res.on('close', () => {
      this.subs.delete(sub.id);
    });

    this.ensureHeartbeat();
    return sub;
  }

  /** 补发历史事件（在 subscribe 之后立即调用）。 */
  replayTo(sub: Subscriber, events: WbmEvent[]): void {
    for (const ev of events) {
      if (ev.seq <= sub.sentSeq) continue;
      this.writeEvent(sub, ev);
    }
  }

  publish(ev: WbmEvent): void {
    for (const sub of this.subs.values()) {
      if (ev.seq <= sub.sentSeq) continue;
      this.writeEvent(sub, ev);
    }
  }

  private writeEvent(sub: Subscriber, ev: WbmEvent): void {
    try {
      const data = JSON.stringify(ev);
      sub.res.write(`id: ${ev.seq}\ndata: ${data}\n\n`);
      sub.sentSeq = ev.seq;
    } catch {
      // 写失败说明连接已断，close 事件会清掉
      this.subs.delete(sub.id);
    }
  }

  private ensureHeartbeat(): void {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
      for (const sub of this.subs.values()) {
        try {
          sub.res.write(': ping\n\n');
        } catch {
          this.subs.delete(sub.id);
        }
      }
    }, this.heartbeatMs);
    this.heartbeat.unref?.();
  }

  closeAll(): void {
    for (const sub of this.subs.values()) {
      try {
        sub.res.end();
      } catch {
        /* 已断 */
      }
    }
    this.subs.clear();
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }
}
