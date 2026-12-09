/**
 * 单调时钟与墙钟的分离。
 *
 * 为什么必须分开：
 * 本机时间会被 NTP 校正、手动改、休眠唤醒后跳变。用墙钟算 deadline，
 * 时钟回跳会让「还剩多久」变成负数或巨大值，超时逻辑直接失效。
 *
 * 规则：
 * - 事件时间、日志、展示 → 墙钟（wallMs）。人类要看的是真实时间。
 * - deadline 计算、超时判断 → 单调时钟（monoMs）。只关心流逝了多少。
 *
 * 两者在 Gate 启动时记录一次偏移，用于把单调值还原成墙钟展示。
 */

export interface Clock {
  /** 墙钟：epoch 毫秒，会跳变 */
  wallMs(): number;
  /** 单调时钟：只增不减，不受系统时间调整影响 */
  monoMs(): number;
  /** 当前单调时刻对应的墙钟（用于把 deadline 展示给人看） */
  toWall(mono: number): number;
}

export function systemClock(): Clock {
  const baseMono = performance.now();
  const baseWall = Date.now();
  return {
    wallMs: () => Date.now(),
    monoMs: () => performance.now(),
    toWall: (mono: number) => baseWall + (mono - baseMono),
  };
}

/**
 * 可手动推进的假时钟，只用于测试。
 *
 * 不依赖真实时间流逝，所以「等 180 秒」这样的用例能在毫秒内跑完。
 * 这是把时限逻辑做成纯函数之后的直接收益。
 */
export class FakeClock implements Clock {
  private wall: number;
  private mono: number;

  constructor(wall = 1_700_000_000_000) {
    this.wall = wall;
    this.mono = 0;
  }

  wallMs(): number {
    return this.wall;
  }

  monoMs(): number {
    return this.mono;
  }

  toWall(mono: number): number {
    return this.wall + (mono - this.mono);
  }

  /** 推进时间（同时走两个钟）。 */
  advance(ms: number): void {
    if (ms < 0) throw new Error(`时钟不能倒退：${ms}`);
    this.wall += ms;
    this.mono += ms;
  }

  /**
   * 只让墙钟跳变，单调时钟不动。
   *
   * 用来复现「系统时间被改了」而「真实流逝为零」的场景，
   * 验证 deadline 不因此失效。
   */
  jumpWallOnly(ms: number): void {
    this.wall += ms;
  }
}

const pad = (n: number): string => (n < 10 ? `0${n}` : String(n));

/** 墙钟 → 本地可读时间。只用于展示。 */
export function formatTs(ts: number): string {
  const d = new Date(ts);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

/** 毫秒 → 人类可读的剩余时间，用于提示语。 */
export function formatRemaining(ms: number): string {
  if (ms <= 0) return '已超期';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rest = s % 60;
  return rest ? `${m}m${rest}s` : `${m}m`;
}
