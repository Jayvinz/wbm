/**
 * 唯一契约来源。
 *
 * 所有跨模块传递的数据形状都在这里定义，其他文件只能引用、不得自行扩展。
 * 这样做的好处：改动一个字段名，tsc 会把全部受影响的地方点出来。
 */

// ---------------------------------------------------------------- 时间

/**
 * 时间戳统一用 epoch 毫秒（数字）。
 *
 * 不用 Date 对象：Date 不可 JSON 序列化、比较要靠 getTime()，
 * 且容易在类型上混进字符串。数字最不容易出错。
 * 展示才转成本地时间，转换集中在 formatTs()。
 */
export type Ts = number;

// ---------------------------------------------------------------- 主题

export type ActorRef =
  | { kind: 'session'; id: string }
  | { kind: 'manager' }
  | { kind: 'gate' };

export type MessageType = 'notify' | 'ask' | 'reply';

export type Level = 'info' | 'low' | 'high' | 'critical';

/**
 * 消息状态。
 *
 * pending / working / escalated 是「等待中的三个不同状态」，各有独立 deadline。
 * 合并它们会退化成一个时限，等于放弃区分「没人管」「正在管」「等人答」。
 */
export type MessageStatus =
  | 'queued' // 已落盘，未投递
  | 'delivered' // 已推给接收方（SSE 或游标可取）
  | 'acked' // 接收方确认收到
  | 'pending' // 等待认领，走 queueDeadline
  | 'working' // 已被认领（start），走 thinkDeadline
  | 'escalated' // 已转人工但不终止（escalate），走 escalationDeadline
  | 'resolved' // 有结论
  | 'expired' // 过 deadline，且兜底已完成
  | 'revoked'; // 发送方撤回

/** 有 resolution 的状态。判断「是否已终结」的可靠依据。 */
export const TERMINAL_STATUSES = ['resolved', 'expired', 'revoked'] as const;
export const AWAITING_STATUSES = ['pending', 'working', 'escalated'] as const;

/**
 * 结论的来源。
 *
 * 没有这个字段，事后无法回答「这条到底是人判的还是机器判的」。
 * 四类的可信度不同，审计和调规则时用途完全不同。
 */
export type ResolutionKind =
  | 'reply' // 管理者想清楚了（Manager 或人工，或授权过的子代理）
  | 'self' // 发送方自裁（Gate 告知「没人在」）
  | 'fallback' // Gate 替它兜底（超时/停机/无人）
  | 'policy'; // 规则引擎裁决

export interface Resolution {
  /** actor id，或 'gate'（兜底时） */
  by: string;
  at: Ts;
  value: string;
  reason?: string;
  kind: ResolutionKind;
  /** 由 Manager 裁决时，必须带当时的租约 epoch */
  epoch?: number;
}

export interface Heartbeat {
  at: Ts;
  /** 一句进展，纯给人看，不参与任何计算 */
  progress?: string;
  /** 第几次心跳，从 1 开始 */
  round: number;
}

/**
 * 消息。
 *
 * ask 不是特殊物种，只是 requiresReply: true 的 notify。
 * 统一原语的好处：路由、持久化、兜底、审计全部只写一份。
 */
export interface Message {
  id: string;
  /** journal 全局单调序号，用于 cursor */
  seq: number;
  createdAt: Ts;
  from: ActorRef;
  to: ActorRef;
  type: MessageType;
  requiresReply: boolean;
  subject: string;
  body: string;
  level: Level;
  /** requiresReply 时绝不为 null（不变式 I3） */
  deadline: Ts | null;
  /** 本条的时限配置，创建时快照，事后可复现判决依据 */
  timing: Timing;
  correlId: string | null;
  status: MessageStatus;
  resolution: Resolution | null;

  // ---- 状态推进相关，仅 requiresReply 时使用 ----
  /** pending 状态的上限：createdAt + queueFloor */
  queueDeadline: Ts | null;
  /** 认领时刻（start）。working 计时的起点 */
  startedAt: Ts | null;
  /** 认领者，用于核对心跳与裁决权限 */
  startedBy: string | null;
  /** working 状态的上限，可被心跳顺延 */
  thinkDeadline: Ts | null;
  /** 转人工时刻（escalate） */
  escalatedAt: Ts | null;
  /** escalated 状态的上限：escalatedAt + humanSla */
  escalationDeadline: Ts | null;
  /** 转人工的理由 */
  escalateReason: string | null;
  /** 最近一次心跳 */
  heartbeat: Heartbeat | null;

  /** 投递尝试次数，用于审计 */
  attempts: number;
}

// ---------------------------------------------------------------- 时限

/**
 * 时限配置。
 *
 * 两段分离：pending 在等一个可能不存在的人，working 在等一个已经开始的工作。
 * 语义完全不同，所以取值差 3 倍以上是有意的。
 */
export interface Timing {
  /** pending 段：等人认领的上限 */
  queueFloorMs: number;
  /** working 段：认领后的思考预算 */
  thinkBudgetMs: number;
  /** escalated 段：人工响应 SLA */
  humanSlaMs: number;
  /** 心跳单次顺延量 */
  beatExtensionMs: number;
  /** 心跳最多顺延几次 */
  beatMaxRounds: number;
}

// ---------------------------------------------------------------- 会话

export type SessionKind = 'worker' | 'manager';
export type SessionState = 'idle' | 'working' | 'blocked' | 'gone';
export type PolicyMode = 'auto' | 'agent';

export interface Session {
  id: string;
  name: string;
  kind: SessionKind;
  state: SessionState;
  joinedAt: Ts;
  lastSeenAt: Ts;
  policy: PolicyMode;
  /** 会话进程 pid，用于「会话是否还活着」的弱判断（仅辅助，不作依据） */
  pid: number | null;
  cwd: string | null;
}

/**
 * Manager 租约。
 *
 * epoch 公开（注入上下文里就有），token 私密（只在持有者进程里）。
 * 只有 epoch 时任何会话抄一个数字就能冒充 Manager——v1 就栽在这。
 */
export interface Lease {
  sessionId: string;
  epoch: number;
  token: string;
  issuedAt: Ts;
  /** 数字，可测量。不靠 last_seen 推断 */
  expiresAt: Ts;
  renewedAt: Ts;
}

// ---------------------------------------------------------------- 运行态

export type GateLevel = 'L1' | 'L2' | 'L3';
export type GateState = 'normal' | 'degraded' | 'readonly' | 'draining';

export interface Endpoint {
  port: number;
  pid: number;
  /** 每次 Gate 启动随机生成，用于识别「是不是同一个实例」 */
  nonce: string;
  version: string;
  level: GateLevel;
  startedAt: Ts;
}

/**
 * 用户意图。
 *
 * 关 = 声明意图，不是杀进程。任何自动拉起路径（ensure / 钩子 /
 * 崩溃重启）都不得违背 enabled=false —— 只有 `wbm on` 能改它。
 */
export interface Intent {
  enabled: boolean;
  /** 拉起失败后的静默期 */
  cooldownUntil: Ts;
  updatedAt: Ts;
  by: string;
  /** 裁决扇出并发上限 */
  concurrency: number;
}

export interface LockFile {
  pid: number;
  nonce: string;
  port: number;
  startedAt: Ts;
}

// ---------------------------------------------------------------- 事件

export type EventType =
  // Gate 生命周期
  | 'gate.start'
  | 'gate.ready'
  | 'gate.draining'
  | 'gate.stop'
  | 'gate.degraded'
  | 'gate.recovered'
  | 'gate.crashloop'
  | 'gate.level-changed'
  // 会话
  | 'session.join'
  | 'session.leave'
  | 'session.heartbeat'
  | 'session.stale'
  | 'session.gone'
  | 'session.renamed'
  // Manager
  | 'manager.claim'
  | 'manager.release'
  | 'manager.handoff'
  | 'manager.expired'
  | 'manager.lease-renewed'
  | 'manager.rejected'
  // 消息
  | 'msg.created'
  | 'msg.delivered'
  | 'msg.acked'
  | 'msg.resolved'
  | 'msg.expired'
  | 'msg.revoked'
  | 'msg.invalid-transition'
  // 裁决
  | 'ask.pending'
  | 'ask.started'
  | 'ask.beat'
  | 'ask.escalated'
  | 'ask.auto'
  | 'ask.answered'
  | 'ask.fallback'
  | 'ask.halt'
  | 'ask.overridden'
  | 'ask.heartbeat-exhausted'
  // 存储与运维
  | 'store.compacted'
  | 'store.degraded'
  | 'store.corrupt-recovered'
  | 'doctor.report'
  | 'gc.applied';

export interface WbmEvent {
  seq: number;
  ts: Ts;
  type: EventType;
  data: Record<string, unknown>;
}

// ---------------------------------------------------------------- 帮助

export function isTerminal(s: MessageStatus): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(s);
}

export function isAwaiting(s: MessageStatus): boolean {
  return (AWAITING_STATUSES as readonly string[]).includes(s);
}

export function levelOf(x: string): Level {
  return x === 'critical' || x === 'high' || x === 'low' || x === 'info'
    ? x
    : 'info';
}
