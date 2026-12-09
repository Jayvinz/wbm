/**
 * Gate 的 HTTP 接口。CLI 与它的唯一通道。
 *
 * 三条纪律，都是踩过的坑：
 *
 * 1. **写操作必须先落盘再回 ACK**（I4）。handler 返回前 await commit()，
 *    否则客户端拿到 ok 而事件还在内存里，崩溃后出现「客户端以为成功、
 *    Gate 不知道」的分歧。这个 commit 统一在 dispatch 里做，不靠每个 handler 记得。
 * 2. **draining 期间一律 503**。停机是先关入口再兜底，不能让新请求挤进来
 *    制造新的悬挂。
 * 3. **任何 handler 抛错都不冒到进程外**。返回 500 + 短消息，日志留全栈。
 *    一个坏请求不该带走整个 Gate。
 */
import type { IncomingMessage, ServerResponse, Server } from 'node:http';
import { createServer as createHttpServer } from 'node:http';
import type { Endpoint, Intent } from '../core/types.ts';
import type { GateStore } from './store.ts';
import type { Bus } from './sse.ts';
import type { Policy } from './policy.ts';
import type { OpCtx } from './ops.ts';
import * as ops from './ops.ts';
import { levelOf } from '../core/types.ts';
import { describeLevel } from './lifecycle.ts';

/** 请求体上限。防止畸形请求把内存吃满。 */
export const MAX_BODY_BYTES = 1_024 * 1_024;

export interface ServerDeps {
  store: GateStore;
  bus: Bus;
  ctx: OpCtx;
  journal: { readSince(after: number): Promise<import('../core/types.ts').WbmEvent[]> };
  endpoint: Endpoint;
  policy: Policy;
  intent: () => Intent;
  startedAt: number;
  version: string;
  log: (msg: string) => void;
  /** 请求停机（wbm off / service uninstall 用） */
  requestShutdown: (reason: string) => void;
  /** 写意图（运行时改 enabled / concurrency） */
  writeIntent?: (next: Intent) => Promise<void>;
}

interface Ctx {
  body: Record<string, unknown>;
  query: URLSearchParams;
  res: ServerResponse;
}

interface Reply {
  code: number;
  body: unknown;
  /** 默认 true：写操作要落盘 */
  commit?: boolean;
}

const ok = (body: unknown): Reply => ({ code: 200, body });
const bad = (r: ops.OpError, code = 400): Reply => ({ code, body: r });

/** 从 body 里安全取字符串。 */
function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}
function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}
function bool(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined;
}

export function createGateServer(deps: ServerDeps): Server {
  const server = createHttpServer((req, res) => {
    void handle(deps, req, res);
  });
  // SSE 是长连接，keep-alive 超时必须够长，否则中间层会掐断
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  return server;
}

async function handle(
  deps: ServerDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const startedAt = Date.now();
  let path = '/';
  let method = 'GET';

  try {
    method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    path = url.pathname.replace(/\/+$/, '') || '/';

    // SSE 不走统一 body 解析：它要一直挂着
    if (path === '/events' && method === 'GET') {
      await handleEvents(deps, req, res, url.searchParams);
      return;
    }

    const body = method === 'POST' ? await readJson(req) : {};
    const reply = await dispatch(deps, path, method, {
      body,
      query: url.searchParams,
      res,
    });

    if (!reply) {
      sendJson(res, 404, { ok: false, code: 'not-found', error: `未知路径 ${method} ${path}` });
      return;
    }

    // 写操作一律落盘，**包括失败**。
    //
    // 早先这里是 `reply.code < 400`，于是被拒绝的尝试（错 token、心跳到顶）
    // emit 了 manager.rejected / ask.heartbeat-exhausted 却永远不落盘 ——
    // 崩溃后这些记录全丢，审计断链。而拒绝记录恰恰是最需要留痕的部分：
    // 它回答「谁在什么时候试图越权」「哪条裁决失控了」。
    //
    // 读操作仍然跳过：它们不 emit 任何事件，commit 纯属浪费。
    if (method === 'POST' && reply.commit !== false) {
      await deps.store.commit();
    }

    sendJson(res, reply.code, reply.body);
  } catch (err) {
    // 兜底：任何异常都在这里收口，绝不让它冒到 http server 的 uncaught 里
    deps.log(`[${method} ${path}] 异常：${(err as Error)?.stack ?? String(err)}`);
    if (!res.headersSent) {
      sendJson(res, 500, {
        ok: false,
        code: 'internal',
        error: (err as Error)?.message ?? '内部错误',
      });
    } else {
      res.end();
    }
  } finally {
    const took = Date.now() - startedAt;
    // 慢请求留痕：超过 2s 的通常意味着某个 await 没上限
    if (took > 2_000) deps.log(`[${method} ${path}] 慢请求 ${took}ms`);
  }
}

async function dispatch(
  deps: ServerDeps,
  path: string,
  method: string,
  c: Ctx,
): Promise<Reply | null> {
  const ctx = deps.ctx;

  // ---- 无副作用探测：单例校验靠它，必须最先、必须不看 draining ----
  if (path === '/ping' && method === 'GET') {
    return ok({
      ok: true,
      nonce: deps.endpoint.nonce,
      pid: process.pid,
      version: deps.version,
      level: deps.endpoint.level,
      startedAt: deps.startedAt,
    });
  }

  // draining 之后只允许读与停机，不再接受新的写入
  const draining = deps.store.current.gateState === 'draining';
  const writePaths = new Set([
    '/join', '/leave', '/claim', '/release', '/handoff',
    '/send', '/reply', '/start', '/beat', '/escalate',
    '/adjudicate', '/batch-reply', '/intent',
  ]);
  if (draining && writePaths.has(path)) {
    return {
      code: 503,
      body: {
        ok: false,
        code: 'draining',
        error: 'Gate 正在停机',
        hint: '稍后重试；若持续如此，执行 wbm doctor',
      },
      commit: false,
    };
  }

  switch (path) {
    case '/status':
      return {
        code: 200,
        // 纯读：不 emit、不改状态，commit 是白跑一次 fsync
        commit: false,
        body: ops.status(ctx, {
          port: deps.endpoint.port,
          level: deps.endpoint.level,
          levelNote: describeLevel(deps.endpoint.level),
          startedAt: deps.startedAt,
          version: deps.version,
        }),
      };

    case '/join': {
      const r = ops.join(ctx, {
        session: str(c.body.session) || undefined,
        name: str(c.body.name) || undefined,
        kind: c.body.kind === 'manager' ? 'manager' : c.body.kind === 'worker' ? 'worker' : undefined,
        pid: num(c.body.pid),
        cwd: str(c.body.cwd) || undefined,
        policy: c.body.policy === 'auto' ? 'auto' : c.body.policy === 'agent' ? 'agent' : undefined,
      });
      if (!r.ok) return bad(r);
      return ok({ ok: true, session: r.session, port: deps.endpoint.port, version: deps.version });
    }

    case '/leave': {
      const r = ops.leave(ctx, str(c.body.session));
      return r.ok ? ok(r) : bad(r);
    }

    case '/claim': {
      const r = ops.claim(ctx, str(c.body.session), str(c.body.name) || undefined);
      if (!r.ok) return bad(r);
      // token 只在这次响应里出现一次，之后只存本地
      return ok(r);
    }

    case '/release': {
      const r = ops.release(ctx, str(c.body.session), str(c.body.token));
      return r.ok ? ok(r) : bad(r, 403);
    }

    case '/handoff': {
      const r = ops.handoff(ctx, str(c.body.session), str(c.body.token), str(c.body.to));
      if (!r.ok) return bad(r, 403);
      return ok(r);
    }

    case '/send': {
      const r = ops.send(ctx, {
        from: str(c.body.from),
        to: str(c.body.to) || undefined,
        toManager: bool(c.body.toManager) ?? !str(c.body.to),
        subject: str(c.body.subject, '(无标题)'),
        body: str(c.body.body),
        level: levelOf(str(c.body.level, 'info')),
        type: c.body.type === 'notify' ? 'notify' : 'ask',
        correlId: str(c.body.correlId) || undefined,
      });
      if (!r.ok) return bad(r);
      // 无人可问时走 200 + resolution，不算 HTTP 错误——发送方要的是结论，不是状态码
      return ok(r);
    }

    case '/reply': {
      const r = ops.reply(ctx, {
        id: str(c.body.id),
        value: str(c.body.value),
        kind: c.body.kind === 'self' ? 'self' : 'reply',
        by: str(c.body.by, str(c.body.session, 'human')),
        session: str(c.body.session) || undefined,
        token: str(c.body.token) || undefined,
        reason: str(c.body.reason) || undefined,
      });
      if (!r.ok) {
        const code = r.code === 'already-resolved' ? 409 : r.code === 'not-manager' ? 403 : 400;
        return bad(r, code);
      }
      return ok(r);
    }

    case '/start': {
      const ids = Array.isArray(c.body.ids)
        ? (c.body.ids as unknown[]).filter((x): x is string => typeof x === 'string')
        : [str(c.body.id)];
      // 身份与展示名分开：sessionId 校验权限，by 只进审计
      const actor = {
        sessionId: str(c.body.session, str(c.body.by, 'manager')),
        by: str(c.body.by, str(c.body.session, 'manager')),
      };
      const token = str(c.body.token) || undefined;
      const results = ids.map((id) => ops.start(ctx, id, actor, token));
      // 必须**恒定**返回 {results}，不能「单条时摊平」。
      // 摊平会让调用方要写两套解析分支，而 CLI 只写了一套，
      // 于是 wbm start <一个id> 直接崩在 `results.filter is not a function`。
      // 形状统一比省一层字段值钱。
      return ok({ ok: results.every((r) => r.ok), results });
    }

    case '/beat': {
      const r = ops.beat(ctx, str(c.body.id), {
        actor: {
          sessionId: str(c.body.session, str(c.body.by, 'manager')),
          by: str(c.body.by, str(c.body.session, 'manager')),
        },
        token: str(c.body.token) || undefined,
        progress: str(c.body.progress) || undefined,
        asHuman: bool(c.body.asHuman) ?? false,
      });
      return r.ok
        ? ok(r)
        : bad(r, r.code === 'heartbeat-exhausted' || r.code === 'beat-too-soon' ? 409 : 400);
    }

    case '/escalate': {
      const r = ops.escalate(
        ctx,
        str(c.body.id),
        str(c.body.reason, '未说明原因'),
        {
          sessionId: str(c.body.session, str(c.body.by, 'manager')),
          by: str(c.body.by, str(c.body.session, 'manager')),
        },
        str(c.body.token) || undefined,
        { asHuman: bool(c.body.asHuman) ?? false },
      );
      return r.ok ? ok(r) : bad(r, r.code === 'token-required' ? 401 : 403);
    }

    case '/inbox': {
      const st = str(c.body.state, 'pending');
      const state =
        st === 'working' || st === 'escalated' || st === 'all' || st === 'pending'
          ? st
          : 'pending';
      return {
        code: 200,
        commit: false,
        body: ops.inbox(ctx, {
          session: str(c.body.session),
          state,
          limit: num(c.body.limit),
        }),
      };
    }

    case '/adjudicate': {
      const r = ops.adjudicate(ctx, {
        session: str(c.body.session),
        token: str(c.body.token) || undefined,
        batch: bool(c.body.batch) ?? false,
        concurrency: num(c.body.concurrency),
      });
      return r.ok ? ok(r) : bad(r, 403);
    }

    case '/batch-reply': {
      const lines = Array.isArray(c.body.lines) ? (c.body.lines as ops.BatchReplyInput['lines']) : [];
      const r = ops.batchReply(ctx, {
        lines,
        session: str(c.body.session) || undefined,
        token: str(c.body.token) || undefined,
      });
      return r.ok ? ok(r) : bad(r, 403);
    }

    case '/query': {
      const id = str(c.body.id);
      if (!id) return { code: 400, body: { ok: false, code: 'bad-args' }, commit: false };
      // 纯读：CLI 会高频轮询这个接口，每次 fsync 就为了什么都没变，纯浪费
      return { code: 200, commit: false, body: ops.query(ctx, id) };
    }

    case '/intent': {
      const cur = deps.intent();
      const next: Intent = {
        ...cur,
        enabled: bool(c.body.enabled) ?? cur.enabled,
        concurrency: num(c.body.concurrency) ?? cur.concurrency,
        updatedAt: deps.store.now,
        by: str(c.body.by, 'cli'),
      };
      if (deps.writeIntent) await deps.writeIntent(next);
      // 关闸后立刻停机：声明意图但不真停，就成了「关了还在跑」
      if (!next.enabled) deps.requestShutdown('user-disabled');
      return ok({ ok: true, intent: next });
    }

    case '/shutdown': {
      const reason = str(c.body.reason, 'cli');
      // 先回 ACK 再停：停机过程要 8s，不能让 CLI 干等
      deps.requestShutdown(reason);
      return ok({ ok: true, stopping: true, reason });
    }

    case '/events':
      // GET 已在 handle 里拦下，走到这里说明方法不对
      return { code: 405, body: { ok: false, code: 'method-not-allowed' }, commit: false };

    default:
      return null;
  }
}

/**
 * SSE 端点。
 *
 * 顺序是「先订阅、再回放」：
 * 反过来的话，在「读 journal」与「注册订阅」之间产生的事件会两边都漏。
 * 代价是客户端可能先收到新事件再收到旧事件，所以客户端要按 seq 排序重放——
 * 这个代价比「偶发丢事件」小得多。
 */
async function handleEvents(
  deps: ServerDeps,
  req: IncomingMessage,
  res: ServerResponse,
  query: URLSearchParams,
): Promise<void> {
  res.socket?.setNoDelay(true);

  const rawHeader = req.headers['last-event-id'];
  const headerSince = typeof rawHeader === 'string' ? Number(rawHeader) : NaN;
  const querySince = Number(query.get('since') ?? '');
  const since = Number.isFinite(headerSince)
    ? headerSince
    : Number.isFinite(querySince)
      ? querySince
      : 0;

  const sub = deps.bus.subscribe(res, since);

  try {
    const backlog = await deps.journal.readSince(since);
    deps.bus.replayTo(sub, backlog);
  } catch (err) {
    deps.log(`SSE 回放失败：${String(err)}`);
    // 回放失败不影响实时推送：后面的事件照样能收到，只是历史缺一段
  }

  req.on('close', () => {
    try {
      res.end();
    } catch {
      /* 已断 */
    }
  });
}

function sendJson(res: ServerResponse, code: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text, 'utf8'),
    // 本机服务，不需要缓存
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const b = chunk as Buffer;
    total += b.length;
    if (total > MAX_BODY_BYTES) {
      // 主动断连，避免继续吃内存
      req.destroy();
      throw new Error(`请求体超过 ${MAX_BODY_BYTES} 字节`);
    }
    chunks.push(b);
  }

  if (total === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};

  try {
    const o = JSON.parse(text) as unknown;
    return o && typeof o === 'object' ? (o as Record<string, unknown>) : {};
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
}
