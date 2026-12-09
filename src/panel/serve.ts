/**
 * Web 面板的服务端。
 *
 * ## 三条设计约束
 *
 * 1. **只读。** 除了「人工裁决」这一个动作，面板不改任何状态。
 *    这是刻意的：面板是观察窗口，不是第二个控制面。
 *    两个控制面必然产生「我到底在哪个界面点的」这类排查成本。
 *
 * 2. **不是依赖。** 面板进程挂了，CLI 的一切照旧。所以这里没有保活、
 *    没有崩溃重启、没有「面板不在就降级」的逻辑 —— 它本来就不在关键路径上。
 *
 * 3. **不引入构建。** 单页原生 HTML + fetch + SSE。没有 bundler，
 *    没有 npm 依赖 —— 与「零依赖分发」保持一致。
 *
 * ## 为什么面板要和 Gate 分开一个端口
 *
 * 面板是给人用的、可能长期开着的；Gate 是给机器用的、生命周期由 ensure 管。
 * 混在一个端口会让「关掉面板」变成「关掉 Gate」，那是灾难。
 */
import { createServer, request, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { GateClient } from '../client/http.ts';

export interface PanelOptions {
  port: number;
  gatePort: number;
  gateNonce: string;
  home: string;
}

export interface PanelStarted {
  ok: true;
  port: number;
  server: Server;
}

export interface PanelFailed {
  ok: false;
  error: string;
}

/** 页面文件与 serve.ts 同目录，打包时一起带走。 */
function htmlPath(): string {
  // 不用 `new URL(...).pathname`：它在 Windows 上给出 `/C:/...`，
  // 而且会把空格和中文百分号编码 —— 用户目录叫「我的文档」时直接读不到。
  // fileURLToPath 就是为这件事存在的。
  return fileURLToPath(new URL('./index.html', import.meta.url));
}

export async function startPanel(opts: PanelOptions): Promise<PanelStarted | PanelFailed> {
  const client = new GateClient({
    port: opts.gatePort,
    pid: 0,
    nonce: opts.gateNonce,
    version: '',
    level: 'L3',
    startedAt: 0,
  });

  let html: string;
  try {
    html = await readFile(htmlPath(), 'utf8');
  } catch (e) {
    return { ok: false, error: `页面文件缺失：${String(e)}` };
  }

  const server = createServer((req, res) => {
    void handle(req, res, html, client, opts).catch(() => {
      // 面板自己的异常绝不能外泄成 500 页面 —— 用户看不出发生了什么
      try {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
      } catch {
        /* 已经发过头了 */
      }
    });
  });

  const listening = await new Promise<PanelFailed | null>((resolve) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      resolve({
        ok: false,
        error:
          err.code === 'EADDRINUSE'
            ? `端口 ${opts.port} 已被占用`
            : `监听失败：${err.message}`,
      });
    });
    server.listen(opts.port, '127.0.0.1', () => resolve(null));
  });

  if (listening) {
    server.close();
    return listening;
  }

  return { ok: true, port: opts.port, server };
}

async function handle(
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse,
  html: string,
  client: GateClient,
  opts: PanelOptions,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');

  // ---- 页面 ----
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }

  // ---- 只读代理 ----
  //
  // 面板不直接读 journal 文件，而是转发给 Gate：
  // 两处都解析一遍 journal，迟早会出现「面板显示的和 CLI 显示的不一样」。
  // 状态只有一个来源，这个来源是 Gate。
  if (url.pathname === '/api/status') {
    const r = await client.post('/status', {}, { timeoutMs: 3000 });
    if (!r.ok) {
      json(res, { ok: false, error: 'gate-timeout' });
      return;
    }
    // `home` 由面板补上：这是面板进程自己知道、而 Gate 不关心的信息。
    // 显式拼在最外层，因为排障第一件事就是确认「这个面板看的是哪个数据目录」——
    // 多开一个 home 的时候，光看端口分不出谁是谁。
    json(res, { ...(r.data as object), home: opts.home });
    return;
  }

  if (url.pathname === '/api/inbox') {
    const state = url.searchParams.get('state') ?? 'all';
    // 面板看队列不需要会话身份；用一个固定标签，Gate 侧只做只读查询
    const r = await client.post(
      '/inbox',
      { session: 'panel', state, limit: 100 },
      { timeoutMs: 3000 },
    );
    json(res, r.ok ? r.data : { ok: false, error: 'gate-timeout' });
    return;
  }

  // ---- SSE 代理 ----
  //
  // 直接把 Gate 的 `/events` 流搬过来，不重建。
  //
  // 为什么是转发而不是自己攒：自己攒一份事件列表要处理断线重连、
  // 快照追赶、seq 空洞、背压 —— 而 Gate 已经把这些做对了。
  // 面板只负责"搬"，出问题时也就只有一个地方可能错。
  if (url.pathname === '/api/events') {
    proxyEvents(req, res, opts);
    return;
  }

  // ---- 人工裁决（唯一的写动作）----
  if (url.pathname === '/api/answer' && req.method === 'POST') {
    const body = await readBody(req);
    const r = await client.post(
      '/reply',
      { id: body.id, value: body.value, kind: 'reply', by: 'human', reason: '通过面板裁决' },
      { timeoutMs: 5000 },
    );
    json(res, r.ok ? { ok: true, ...(r.data as object) } : { ok: false, error: r.error });
    return;
  }

  // ---- 静态：只放行面板自己的东西 ----
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('404');
}

function json(res: import('node:http').ServerResponse, data: unknown): void {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

/**
 * 把 Gate 的 SSE 流原样转给浏览器。
 *
 * 用 `http.request` 而不是 `fetch`：要拿到原始字节流直接 pipe，
 * 不让任何一层尝试解析或重组 SSE 帧 —— 那正是最容易出错的地方。
 *
 * ## 为什么不能给上游设 `timeout`
 *
 * 踩过：这里原本写了 `timeout: 5_000`，本意是「Gate 没响应就别挂着」。
 * 但 SSE 是**长连接**——正常状态下它可以几分钟没有任何事件
 * （空闲时 Gate 只发 `: ping` 保活）。`timeout` 计的是 socket 静默时间，
 * 于是空闲 5 秒就判定超时、销毁连接，面板右上角一直显示「正在重连」。
 *
 * 实测对比：经面板的连接 5.09s 被切断，直连 Gate 能撑满 7s。
 *
 * 正确做法：`socket.setTimeout` 只在**等响应头**这一段窗口里生效，
 * 拿到响应头立刻 `setTimeout(0)` 撤掉。注意 `http.request` 没有
 * `headersTimeout` 选项（那是 Server 的选项），只能是这个写法。
 *
 * ## 唯一的例外：租约 token 不外泄
 *
 * `manager.claim` 事件里带明文 token，它足以冒充 Manager 作出裁决。
 * journal 是本机文件，写进去可以接受；但面板是给人看的、
 * 还可能被投屏或截图，把 token 摆在事件流里是不必要的暴露。
 *
 * 所以这里对 `data:` 行做一次**逐行**脱敏，不重组 SSE 帧结构 ——
 * 只把 `"token":"..."` 换成占位符。逐行替换比解析再序列化安全得多：
 * 帧边界、多行 data、事件 id 全都不受影响。
 *
 * 三个必须处理的边界：
 * - **Gate 连不上**：立刻结束响应，不要让浏览器挂着一个死连接
 * - **浏览器先断**：必须销毁上游请求，否则 Gate 侧会留一堆僵尸订阅
 * - **上游中途断**：结束响应，让浏览器的 EventSource 自己重连
 */
function proxyEvents(
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse,
  opts: PanelOptions,
): void {
  const upstream = request(
    {
      host: '127.0.0.1',
      port: opts.gatePort,
      path: '/events',
      method: 'GET',
    },
    (up) => {
      // 关键：拿到响应头之后立刻解除 socket 超时。
      //
      // `http.request` 没有 `headersTimeout` 选项（那是 Server 的选项）；
      // 客户端侧能用的只有 `socket.setTimeout`，而它计的是**静默时间**。
      // 对 SSE 来说静默是常态，所以只能在「等响应头」这段窗口里用它，
      // 一旦建连成功就必须 `setTimeout(0)` 关掉，否则空闲 5 秒就断。
      up.socket.setTimeout(0);
      res.writeHead(up.statusCode ?? 200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        // 关掉中间层缓冲：否则事件会攒着不发，面板看起来"卡住"
        'X-Accel-Buffering': 'no',
      });
      // 逐块脱敏后转发。不 pipe：需要在中间看一眼。
      up.setEncoding('utf8');
      let carry = '';
      up.on('data', (chunk: string) => {
        const text = carry + chunk;
        const cut = text.lastIndexOf('\n');
        if (cut < 0) {
          // 还没有完整行，先攒着。加个上限防止异常情况下无限增长。
          carry = text.length > 1_000_000 ? '' : text;
          return;
        }
        carry = text.slice(cut + 1);
        res.write(redactSecrets(text.slice(0, cut + 1)));
      });
      up.on('end', () => {
        if (carry) res.write(redactSecrets(carry));
        res.end();
      });
      up.on('error', () => res.end());
    },
  );

  // 建连阶段才限时：Gate 若在 5s 内连响应头都不给，就别让浏览器干挂着。
  // 一旦收到响应头，上面那个 `setTimeout(0)` 会把计时器撤掉。
  upstream.setTimeout(5_000, () => upstream.destroy());

  // headersTimeout 到点会以 error 形式冒出来（ETIMEDOUT），由下面那个 error
  // 处理统一兜成 504/502。这里不再单独监听 'timeout' —— 那个事件只在
  // 设了 `timeout` 选项时才会触发，而我们刻意没设（见上面注释）。

  upstream.on('error', (err: NodeJS.ErrnoException) => {
    if (!res.headersSent) {
      const timedOut = err.code === 'ETIMEDOUT';
      res.writeHead(timedOut ? 504 : 502, { 'Content-Type': 'text/plain' });
      res.end(timedOut ? 'gate-timeout' : 'gate-offline');
    } else res.end();
  });

  // 浏览器断开 → 必须收掉上游，否则 Gate 的订阅者列表只增不减
  req.on('close', () => upstream.destroy());
  upstream.end();
}

/** 把 `"token":"..."` 换成占位符。只动这一种字段，不碰其余内容。 */
export function redactSecrets(s: string): string {
  return s.replace(/("token"\s*:\s*")[^"]*(")/g, '$1***$2');
}

async function readBody(
  req: import('node:http').IncomingMessage,
): Promise<Record<string, string>> {
  const chunks: Buffer[] = [];
  return new Promise((resolve) => {
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}
