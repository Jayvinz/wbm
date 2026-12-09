/**
 * 内存状态投影。
 *
 * journal 是真相，这里是它的确定性投影：同一条事件序列必然产出同一个状态。
 * 这条性质让「重放恢复」可信——不依赖快照是否恰好及时。
 *
 * 所有变更都走 apply()，不对外暴露可变引用。返回新对象而不是原地改，
 * 是为了让「状态何时变了」可被观察（SSE 推送与测试断言都依赖这一点）。
 */
import type {
  Intent,
  Lease,
  Message,
  Session,
  WbmEvent,
  GateState,
  EventType,
} from '../core/types.ts';
import type { Resolution } from '../core/types.ts';

export interface ProjectedState {
  sessions: Map<string, Session>;
  messages: Map<string, Message>;
  lease: Lease | null;
  intent: Intent;
  gateState: GateState;
  /** 已裁决的历史（用于「兜底结论可被覆盖」的追溯） */
  overrides: Map<string, Resolution[]>;
  lastSeq: number;
}

export function emptyState(now: number): ProjectedState {
  return {
    sessions: new Map(),
    messages: new Map(),
    lease: null,
    intent: {
      enabled: true,
      cooldownUntil: 0,
      updatedAt: now,
      by: 'init',
      concurrency: 5,
    },
    gateState: 'normal',
    overrides: new Map(),
    lastSeq: 0,
  };
}

/**
 * 把一条事件应用到状态上。
 *
 * 注意：这里只处理「事件 → 状态」的映射，不做业务判断。
 * 判断在 Gate 的 handler 里，投影只负责忠实反映已发生的事实。
 */
export function applyEvent(s: ProjectedState, ev: WbmEvent): ProjectedState {
  const next: ProjectedState = {
    sessions: new Map(s.sessions),
    messages: new Map(s.messages),
    lease: s.lease,
    intent: s.intent,
    gateState: s.gateState,
    overrides: new Map(s.overrides),
    lastSeq: Math.max(s.lastSeq, ev.seq),
  };

  const d = ev.data as Record<string, any>;

  switch (ev.type) {
    case 'session.join': {
      const prev = next.sessions.get(d.id);
      next.sessions.set(d.id, {
        id: d.id,
        name: d.name ?? (prev?.name ?? d.id.slice(0, 8)),
        kind: d.kind ?? prev?.kind ?? 'worker',
        state: d.state ?? 'idle',
        joinedAt: prev?.joinedAt ?? ev.ts,
        lastSeenAt: ev.ts,
        policy: d.policy ?? prev?.policy ?? 'agent',
        pid: d.pid ?? prev?.pid ?? null,
        cwd: d.cwd ?? prev?.cwd ?? null,
      });
      break;
    }

    case 'session.leave':
    case 'session.gone': {
      const cur = next.sessions.get(d.id);
      if (cur) {
        next.sessions.set(d.id, { ...cur, state: 'gone', lastSeenAt: ev.ts });
      }
      // 会话离开，其租约立即失效
      if (next.lease && next.lease.sessionId === d.id) {
        next.lease = null;
      }
      break;
    }

    case 'session.heartbeat': {
      const cur = next.sessions.get(d.id);
      if (cur) next.sessions.set(d.id, { ...cur, lastSeenAt: ev.ts });
      break;
    }

    case 'session.renamed': {
      const cur = next.sessions.get(d.id);
      if (cur) next.sessions.set(d.id, { ...cur, name: d.name });
      break;
    }

    case 'manager.claim': {
      next.lease = {
        sessionId: d.sessionId,
        epoch: d.epoch,
        token: d.token,
        issuedAt: ev.ts,
        expiresAt: d.expiresAt,
        renewedAt: ev.ts,
      };
      const cur = next.sessions.get(d.sessionId);
      if (cur) {
        next.sessions.set(d.sessionId, { ...cur, kind: 'manager', lastSeenAt: ev.ts });
      }
      break;
    }

    case 'manager.release':
    case 'manager.expired': {
      if (!next.lease || next.lease.sessionId === d.sessionId || d.sessionId === undefined) {
        next.lease = null;
      }
      const cur = d.sessionId ? next.sessions.get(d.sessionId) : undefined;
      if (cur) next.sessions.set(cur.id, { ...cur, kind: 'worker' });
      break;
    }

    case 'manager.handoff': {
      next.lease = {
        sessionId: d.to,
        epoch: d.epoch,
        token: d.token,
        issuedAt: ev.ts,
        expiresAt: d.expiresAt,
        renewedAt: ev.ts,
      };
      const prev = d.from ? next.sessions.get(d.from) : undefined;
      if (prev) next.sessions.set(prev.id, { ...prev, kind: 'worker' });
      const cur = next.sessions.get(d.to);
      if (cur) next.sessions.set(cur.id, { ...cur, kind: 'manager' });
      break;
    }

    case 'manager.lease-renewed': {
      if (next.lease && next.lease.epoch === d.epoch) {
        next.lease = { ...next.lease, renewedAt: ev.ts, expiresAt: d.expiresAt };
      }
      break;
    }

    case 'msg.created': {
      next.messages.set(d.message.id, d.message as Message);
      break;
    }

    // 消息状态变更统一走「携带完整快照」的事件，重放简单可靠。
    // 注意必须把 ask.* 全部列全——它们的 data 里同样带 message，
    // 漏一个就会让「兜底过的 ask 重启后变回 pending」。这是实测踩到的。
    case 'msg.resolved':
    case 'msg.expired':
    case 'msg.delivered':
    case 'msg.acked':
    case 'msg.revoked':
    case 'ask.started':
    case 'ask.beat':
    case 'ask.escalated':
    case 'ask.fallback':
    case 'ask.auto': {
      const m = d.message as Message | undefined;
      if (m) next.messages.set(m.id, m);
      break;
    }

    // 覆盖兜底结论：除了落快照，还要记历史。
    // 历史的第一条必须是那次被覆盖的 fallback —— I5 靠这个判断
    // 「覆盖」是否成立；只记后一条会让第 2 次覆盖直接违规。
    case 'ask.overridden': {
      const m = d.message as Message | undefined;
      if (m) {
        next.messages.set(m.id, m);
        const list = next.overrides.get(m.id) ?? [];
        const prev = d.previous as Resolution | null | undefined;
        const nextList = list.length === 0 && prev ? [prev] : list.slice();
        nextList.push(d.resolution as Resolution);
        next.overrides.set(m.id, nextList);
      }
      break;
    }

    case 'gate.degraded':
      next.gateState = 'degraded';
      break;

    case 'gate.recovered':
    case 'gate.ready':
      next.gateState = 'normal';
      break;

    case 'gate.draining':
      next.gateState = 'draining';
      break;

    default:
      // 其他事件不影响状态，只留痕
      break;
  }

  return next;
}

/** 从事件序列重建完整状态。 */
export function replay(events: WbmEvent[], now: number): ProjectedState {
  let s = emptyState(now);
  for (const ev of events) s = applyEvent(s, ev);
  return s;
}

/** 交替应用一条事件并返回新快照（Gate 内部用）。 */
export function step(s: ProjectedState, ev: WbmEvent): ProjectedState {
  return applyEvent(s, ev);
}

// ---------------------------------------------------------------- 查询辅助

export function awaitingMessages(s: ProjectedState): Message[] {
  return [...s.messages.values()].filter(
    (m) => m.status === 'pending' || m.status === 'working' || m.status === 'escalated',
  );
}

export function managerOnline(s: ProjectedState, now: number): boolean {
  return !!s.lease && s.lease.expiresAt > now;
}

export function sessionOnline(s: ProjectedState, id: string): boolean {
  const t = s.sessions.get(id);
  return !!t && t.state !== 'gone';
}

/** 类型收窄辅助：把事件 data 当某个形状用。 */
export function dataOf<T>(ev: WbmEvent): T {
  return ev.data as T;
}

export const EVENT_STATUS_MAP: Partial<Record<EventType, string>> = {
  'ask.started': 'working',
  'ask.escalated': 'escalated',
};
