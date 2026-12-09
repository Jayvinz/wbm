/**
 * 唯一的 deadline 调度器。
 *
 * 为什么只允许一个 timer 来源：
 * 每条等待消息各自 setTimeout 是 v1 的做法，代价是「重启后全丢」——
 * timer 不活在磁盘上。而 deadline 活在消息里，重启后重算一次就能全部恢复。
 * 所以这里只维护一个 timer，指向「最早要处理的那个 deadline」。
 *
 * 三条硬约束：
 * 1. **单次睡眠不超 30s**。系统时间被改、休眠唤醒都会让长睡眠算错；
 *    短睡 + 每次醒来重算，永远对得上。
 * 2. **不并发执行**。定时器回调可能重入（onDue 里 emit 会触发 reschedule），
 *    用 busy/dirty 标记把重入压成一次补跑。
 * 3. **无人等待时不空转**。没有等待项就只保留维护 tick，不每 25ms 醒一次。
 */
import type { GateStore } from './store.ts';
import { effectiveDeadline } from '../core/timing.ts';

/** 单次睡眠上限。超过就分段睡，醒来重新对齐。 */
export const MAX_SLEEP_MS = 30_000;
/** 下限：避免 0ms 死循环把 CPU 打满。 */
export const MIN_SLEEP_MS = 25;
/** 维护周期：租约过期检查、会话掉线、快照落盘。 */
export const MAINTENANCE_INTERVAL_MS = 15_000;

export interface SchedulerDeps {
  store: GateStore;
  /** 处理所有已超期项。必须幂等——这里可能在边界上重复调用。 */
  onDue: () => Promise<string[]>;
  /** 周期维护，可不提供 */
  onTick?: () => Promise<void>;
  log: (msg: string) => void;
}

export interface SchedulerStats {
  /** 当前 timer 的睡眠时长，诊断用 */
  sleepMs: number | null;
  /** 还没到期的等待项条数 */
  awaiting: number;
  /** 下一次唤醒的墙钟时刻 */
  wakeAt: number | null;
  fires: number;
}

export class DeadlineScheduler {
  private readonly deps: SchedulerDeps;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** 正在执行 onDue/onTick，期间的重排请求先记下 */
  private busy = false;
  private dirty = false;
  private lastTickAt = 0;
  private stats: SchedulerStats = {
    sleepMs: null,
    awaiting: 0,
    wakeAt: null,
    fires: 0,
  };

  constructor(deps: SchedulerDeps) {
    this.deps = deps;
  }

  /** 启动。会立即做一次重排。 */
  start(): void {
    this.stopped = false;
    this.lastTickAt = this.deps.store.now;
    this.reschedule();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.stats.sleepMs = null;
    this.stats.wakeAt = null;
  }

  snapshot(): SchedulerStats {
    return { ...this.stats };
  }

  /**
   * 重算下一次唤醒。
   *
   * 可以在任何地方调（emit 之后、显式操作之后），代价只有一次遍历。
   * 相比「让每个 handler 自己算该不该调」，统一入口更不容易漏。
   */
  reschedule(): void {
    if (this.stopped) return;

    // 正在跑回调：记脏，等这轮结束后补一次
    if (this.busy) {
      this.dirty = true;
      return;
    }

    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    const now = this.deps.store.now;
    const awaiting = this.deps.store.awaiting();
    this.stats.awaiting = awaiting.length;

    let earliest: number | null = null;
    for (const m of awaiting) {
      const d = effectiveDeadline(m);
      if (d === null) continue;
      if (earliest === null || d < earliest) earliest = d;
    }

    // 没有等待项：只在维护周期上醒，不空转
    let sleepMs: number;
    if (earliest === null) {
      if (!this.deps.onTick) {
        this.stats.sleepMs = null;
        this.stats.wakeAt = null;
        return;
      }
      const sinceTick = now - this.lastTickAt;
      sleepMs = Math.max(MIN_SLEEP_MS, MAINTENANCE_INTERVAL_MS - sinceTick);
    } else {
      sleepMs = Math.max(MIN_SLEEP_MS, Math.min(MAX_SLEEP_MS, earliest - now));
    }

    this.stats.sleepMs = sleepMs;
    this.stats.wakeAt = now + sleepMs;

    this.timer = setTimeout(() => {
      this.timer = null;
      void this.fire();
    }, sleepMs);
    // 不阻止进程退出：退出由 lifecycle 显式控制，不该被 timer 拖着
    this.timer.unref?.();
  }

  private async fire(): Promise<void> {
    if (this.stopped) return;
    if (this.busy) {
      // 理论上不该发生（reschedule 已挡住），防御性保留
      this.dirty = true;
      return;
    }

    this.busy = true;
    this.stats.fires += 1;
    this.dirty = false;

    try {
      const now = this.deps.store.now;

      // 1. 到期兜底。即便看着没到，也调一次——边界上慢了 1ms 就漏了，
      //    onDue 幂等，多调无副作用。
      const done = await this.deps.onDue();
      if (done.length > 0) {
        this.deps.log(`到期兜底 ${done.length} 条：${done.join(',')}`);
      }

      // 2. 周期维护
      if (this.deps.onTick && now - this.lastTickAt >= MAINTENANCE_INTERVAL_MS) {
        this.lastTickAt = now;
        await this.deps.onTick();
      }
    } catch (err) {
      // 定时器里的异常绝不能冒泡——冒出去就是整个 Gate 挂掉，
      // 而「定时器偶发失败」不该让服务停摆。
      this.deps.log(`定时器回调异常：${String(err)}`);
    } finally {
      this.busy = false;
    }

    if (this.stopped) return;
    if (this.dirty) {
      this.dirty = false;
      // 本轮里状态又变了，重新算一次
    }
    this.reschedule();
  }

  /** 供测试：直接触发一次（不等真实时间）。 */
  async fireNow(): Promise<void> {
    await this.fire();
  }
}
