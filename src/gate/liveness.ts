/**
 * 常驻保障 —— 纯 Node 实现，不碰任何平台特性。
 *
 * ## 为什么不用系统服务
 *
 * 早先这里实现的是「注册成 Windows 计划任务 / macOS LaunchAgent / systemd unit」。
 * 那是错的，理由不只是「多平台麻烦」：
 *
 * 1. **会往用户系统里留东西**。装服务要写系统目录、改注册表/launchd/systemd 状态。
 *    一个聊天插件不该有这种权限，用户卸载后残留更是灾难。
 * 2. **三个平台的语义根本对不齐**。launchd 的 `SuccessfulExit=false`、
 *    systemd 的 `Restart=always`、计划任务的 `RestartOnFailure` 三者对
 *    「正常退出」的理解都不一样，想统一只能靠一堆特例。
 * 3. **它不是插件该干的事**。插件的边界是自己的工作目录和数据目录，
 *    越过这条线就变成了「在做操作系统的事」。
 *
 * ## 那怎么保证「一直在」
 *
 * 用**自唤醒**（self-wake）：Gate 内部定时检查自己的存活前提，
 * 前提下成立就干净退出，前提成立但自己不在就由 Client 侧拉起（L3 惰性）。
 * 全程只用 Node 的 `spawn` + 文件，不涉及任何系统机制。
 *
 * 这样一来：
 * - 崩溃自愈 → Client 下次调用时 `ensureGate()` 拉起（钩子天然会调）
 * - 登录后自动起 → 由 Agent 会话的钩子首次调用触发，不需要系统替我们记住
 * - 用户关掉不被拉回 → `intent.enabled=false` 是唯一权威，所有路径都先读它
 *
 * 代价是「机器刚启动、还没有任何会话碰过它」这段时间 Gate 不在。
 * 这是**有意的取舍**：宁可诚实地少一段，也不去改用户的系统。
 * 因此级别报 L3，并明说「不保证常在」——诚实报级比虚假承诺重要。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * 常驻级别。
 *
 * L3 是这个实现的诚实答案：能力足够（随用随起 + 崩溃后首次调用即恢复），
 * 但不自称「一直在」。未来若引入「Agent 会话侧的守护钩子」，
 * 可以升到 L2（互保），但**不会**走 L1（系统服务）。
 */
export type GateLevel = 'L1' | 'L2' | 'L3';

export interface LivenessStatus {
  level: GateLevel;
  /** 一句话说明当前保障强度，直接展示给用户 */
  note: string;
  /** 下一步能做什么（没有可做的就是 undefined，别给假建议） */
  hint?: string;
}

/**
 * 存活保障的自我描述。
 *
 * 这个函数刻意不做任何 IO：级别由**实现方式**决定，不由探测决定。
 * 早先的实现去读 `service.json` 判断「装没装服务」，
 * 那是把「配置」当成了「能力」——装了服务但没起来时它照样报 L1。
 */
export function liveness(): LivenessStatus {
  return {
    level: 'L3',
    note: '随用随起：钩子/CLI 发现不在就拉起；崩溃后下次调用即恢复。不保证机器刚启动时就在。',
    hint: '需要更强保障时，可由 Agent 会话侧挂守护钩子（不写入系统服务）',
  };
}

/**
 * 心跳文件：让「Gate 是不是刚还在」可判定。
 *
 * 纯文件，不占端口、不需要握手。判活仍然以 `ping` 的 nonce 为准，
 * 心跳只是给「端口探测失败时」留一条旁证，避免把忙着的 Gate 误判成死的。
 */
export const HEARTBEAT_INTERVAL_MS = 5_000;
/** 超过这个时长没更新，才算可疑。留 3 倍余量，防止 GC 抖动误判。 */
export const HEARTBEAT_STALE_MS = 15_000;

export interface Heartbeat {
  ts: number;
  pid: number;
}

/** 读心跳。读不到或坏掉都返回 null——不猜。 */
export async function readHeartbeat(home: string): Promise<Heartbeat | null> {
  try {
    const raw = await readFile(join(home, 'heartbeat'), 'utf8');
    const o = JSON.parse(raw) as Heartbeat;
    if (typeof o?.ts !== 'number' || typeof o?.pid !== 'number') return null;
    return o;
  } catch {
    return null;
  }
}

/** 心跳是否新鲜（配合 ping 双条件判活）。 */
export function isFresh(hb: Heartbeat | null, now: number): boolean {
  if (!hb) return false;
  return now - hb.ts < HEARTBEAT_STALE_MS;
}
