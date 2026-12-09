/**
 * Gate 的 HTTP 客户端。
 *
 * 每个请求都带硬超时——这是 I3 的落实点之一：
 * 客户端等一个不响应的服务，和业务逻辑卡住是同一回事。
 *
 * 另外两条：
 * - 连接失败不直接报死，而是返回可判别的结果，让上层决定要不要 ensure 拉起
 * - nonce 校验：端口固定之后，「端口上那个进程」可能不是我们的 Gate
 */
import { request } from 'node:http';
import type { Endpoint } from '../core/types.ts';

/** 普通请求超时。够短，避免 CLI 卡住。 */
export const REQUEST_TIMEOUT_MS = 5_000;
/** 探测超时。比普通请求更短——探测失败要快速回退。 */
export const PROBE_TIMEOUT_MS = 800;
/** 长等待（ask --wait / watch）的额外上限，由调用方覆盖。 */
export const MAX_WAIT_MS = 120_000;

export type ClientResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; kind: 'offline'; error: string }
  | { ok: false; kind: 'timeout'; error: string }
  | { ok: false; kind: 'bad-endpoint'; error: string }
  | { ok: false; kind: 'http'; status: number; error: string; data: unknown };

/**
 * 从失败结果里读 Gate 给的错误体。
 *
 * 只有 `kind: 'http'` 那一支带 `data`（Gate 返回的错误体），
 * offline/timeout/bad-endpoint 压根没有响应体。调用方直接 `r.data`
 * 会撞类型错误 —— 这不是类型系统太严，是它正确指出
 * 「这三种情况下根本没有 data」。
 *
 * 返回 `null` 表示没有可用的错误体，调用方落到自己的默认码。
 */
export function httpErrorBody<T extends { code?: string; hint?: string } = { code?: string; hint?: string }>(
  r: { ok: false; kind: string } & Record<string, unknown>,
): T | null {
  if (r.kind !== 'http') return null;
  const body = r.data;
  if (!body || typeof body !== 'object') return null;
  return body as T;
}

/** 只取错误码，最常见的情形。 */
export function errorCodeOf(r: { ok: false; kind: string } & Record<string, unknown>): string | undefined {
  return httpErrorBody(r)?.code;
}

export interface CallOptions {
  timeoutMs?: number;
  method?: 'GET' | 'POST';
  query?: Record<string, string | number | undefined>;
}

export class GateClient {
  private readonly ep: Endpoint;

  constructor(ep: Endpoint) {
    this.ep = ep;
  }

  get endpoint(): Endpoint {
    return this.ep;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.ep.port}`;
  }

  async get<T = unknown>(path: string, opts: CallOptions = {}): Promise<ClientResult<T>> {
    return this.call<T>(path, { ...opts, method: 'GET' });
  }

  async post<T = unknown>(
    path: string,
    body: unknown,
    opts: CallOptions = {},
  ): Promise<ClientResult<T>> {
    return this.call<T>(path, { ...opts, method: 'POST', body });
  }

  private async call<T>(
    path: string,
    opts: CallOptions & { body?: unknown },
  ): Promise<ClientResult<T>> {
    const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const method = opts.method ?? 'GET';
    const payload = opts.body === undefined ? null : JSON.stringify(opts.body);

    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) qs.set(k, String(v));
    }
    const search = qs.toString();
    const fullPath = search ? `${path}?${search}` : path;

    return new Promise<ClientResult<T>>((resolve) => {
      let settled = false;
      const done = (r: ClientResult<T>): void => {
        if (settled) return;
        settled = true;
        resolve(r);
      };

      const req = request(
        {
          host: '127.0.0.1',
          port: this.ep.port,
          path: fullPath,
          method,
          timeout: timeoutMs,
          headers: payload
            ? {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': Buffer.byteLength(payload, 'utf8'),
              }
            : undefined,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode ?? 0;
            let parsed: unknown = null;
            try {
              parsed = text ? JSON.parse(text) : null;
            } catch {
              parsed = { raw: text };
            }
            if (status >= 200 && status < 300) {
              done({ ok: true, status, data: parsed as T });
              return;
            }
            const msg =
              parsed && typeof parsed === 'object' && 'error' in parsed
                ? String((parsed as { error: unknown }).error)
                : `HTTP ${status}`;
            done({ ok: false, kind: 'http', status, error: msg, data: parsed });
          });
        },
      );

      req.on('timeout', () => {
        req.destroy();
        done({ ok: false, kind: 'timeout', error: `请求超时（${timeoutMs}ms）` });
      });

      req.on('error', (err) => {
        const code = (err as NodeJS.ErrnoException).code;
        // ECONNREFUSED / ENOTFOUND / ECONNRESET 都归为「没在跑」
        done({
          ok: false,
          kind: code === 'EPIPE' || code === 'ECONNRESET' ? 'timeout' : 'offline',
          error: err.message,
        });
      });

      if (payload) req.write(payload);
      req.end();
    });
  }
}

/**
 * 探测端口上的是不是「我们的」Gate。
 *
 * 只连上不算——端口可能被别的程序占了。必须 nonce 对上。
 * 这就是 endpoint.ts 里说的「固定端口带来的新误判源」的解法。
 */
export async function pingGate(
  ep: Endpoint,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<{ alive: boolean; nonce: string | null; version: string | null }> {
  const c = new GateClient(ep);
  const r = await c.get<{ nonce?: string; version?: string }>('/ping', { timeoutMs });
  if (!r.ok) return { alive: false, nonce: null, version: null };
  const nonce = typeof r.data?.nonce === 'string' ? r.data.nonce : null;
  const version = typeof r.data?.version === 'string' ? r.data.version : null;
  return { alive: nonce === ep.nonce, nonce, version };
}

/** 只看端口是否响应（不校验 nonce），用于 doctor 区分「占用」和「我们的」。 */
export async function portResponds(
  port: number,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<{ responds: boolean; nonce: string | null }> {
  const fake: Endpoint = {
    port,
    pid: 0,
    nonce: '',
    version: '',
    level: 'L3',
    startedAt: 0,
  };
  const c = new GateClient(fake);
  const r = await c.get<{ nonce?: string }>('/ping', { timeoutMs });
  if (!r.ok) return { responds: false, nonce: null };
  return {
    responds: true,
    nonce: typeof r.data?.nonce === 'string' ? r.data.nonce : null,
  };
}
