/**
 * ID 与序号的生成。
 *
 * 两条要求：
 * 1. id 在 journal 里必须唯一且可排序——排障时按 id 排就能看出先后。
 * 2. seq 必须严格单调递增——SSE 的 Last-Event-ID 断点续传靠它。
 *
 * 用「时间前缀 + 随机后缀」而不是纯 UUID：前缀让 id 自身带时间信息，
 * 不查日志也能大致判断创建顺序。随机后缀防同毫秒内碰撞。
 */
import { randomBytes, randomUUID } from 'node:crypto';

/** 36 进制时间前缀，比 10 进制短，仍可按字典序排。 */
function timePrefix(now: number): string {
  return now.toString(36);
}

function rand(n = 4): string {
  return randomBytes(n).toString('hex');
}

export function newMessageId(now: number): string {
  return `m_${timePrefix(now)}${rand(3)}`;
}

export function newAskId(now: number): string {
  return `a_${timePrefix(now)}${rand(3)}`;
}

export function newSessionId(): string {
  return randomUUID();
}

/** 租约 token：私密凭证，绝不能出现在注入给模型的上下文里。 */
export function newLeaseToken(): string {
  return randomBytes(24).toString('base64url');
}

/** Gate 实例标识：每次启动换新的，用于识别「是不是同一个进程」。 */
export function newNonce(): string {
  return randomBytes(9).toString('base64url');
}

/** 子代理标识，用于 resolution.by（如 manager:sub-7）。 */
export function subAgentTag(n: number): string {
  return `manager:sub-${n}`;
}

/**
 * 单调序号生成器。
 *
 * 只是内存计数器，持久性由 journal 保证——启动时用 journal 里最大的 seq 初始化。
 * 不在这里落盘，避免两处真相。
 */
export class SeqGen {
  private cur: number;

  constructor(start = 0) {
    this.cur = start;
  }

  next(): number {
    this.cur += 1;
    return this.cur;
  }

  peek(): number {
    return this.cur;
  }

  /** 从 journal 恢复时用：把计数器推到已知最大值之后。 */
  observe(seq: number): void {
    if (seq > this.cur) this.cur = seq;
  }
}
