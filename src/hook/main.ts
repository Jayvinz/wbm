/**
 * 钩子主逻辑。
 *
 * ## 边界（这一节决定了整个文件怎么写）
 *
 * 钩子是**独立进程**，被宿主在会话的特定时刻同步调用。这意味着：
 *
 * 1. **它必须快**。宿主等它，它慢会话就慢。硬上限 1.5s，超了就当没这回事。
 * 2. **它不能失败**。钩子抛异常 = 用户看到一条报错，而它本来只是个附加功能。
 *    所以这里的每条路径都以 `exit 0` 兜底，只有「确实要注入」时才用 exit 2。
 * 3. **它没有第二套接口**。用的就是 `GateClient` 与 `ensureGate`，
 *    和 CLI 完全同一条路径（§7.1）。差别只在输出格式 —— 宿主认的是它自己的
 *    stdin/stdout 契约，这一点无法共用。
 *
 * ## 两种钩子
 *
 * - `stop`：会话每轮结束时问一次「还有没有要我裁决的」。有就 `exit 2` 续轮。
 * - `prompt`：用户提交消息前看一眼「这句话是不是在让我接管」。是就 claim。
 */
import { GateClient, pingGate } from '../client/http.ts';
import { ensureGate } from '../client/ensure.ts';
import { readEndpoint } from '../gate/endpoint.ts';
import { paths, mePath } from '../core/paths.ts';
import { readMe, writeMe, type Me } from '../cli/me.ts';
import { decide, readState, writeState, MAX_ROUNDS, MAX_IDLE_ROUNDS } from './budget.ts';
import { formatRemaining } from '../core/clock.ts';

/**
 * 钩子的总预算。
 *
 * 宿主官方建议钩子控制在 1 秒内。这里给 1.5s —— 留一点余量给进程启动，
 * 但绝不允许它变成「会话卡两秒」。超时即放弃本轮，返回 0。
 */
export const HOOK_BUDGET_MS = 1_500;
/** 探测 Gate 的超时。比总预算短得多，失败就快速收工。 */
const PROBE_MS = 400;
/** 取待办的超时。要留出预算内的余量。 */
const INBOX_MS = 900;

export interface HookInput {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  prompt?: string;
  stop_hook_active?: boolean;
}

export interface HookOutcome {
  exit: number;
  stdout: string;
  stderr: string;
}

const SILENT: HookOutcome = { exit: 0, stdout: '', stderr: '' };

/**
 * 生成**模型能直接执行**的 CLI 前缀。
 *
 * ## 为什么不能直接写 `wbm inbox`
 *
 * 注入文案是给模型看的指令，模型会照着敲。但 `wbm` 只是 `bin/wbm.ts` 的期望
 * 命令名 —— 技能目录不在 PATH 上，用户也没装全局命令。实测模型照做只会得到
 * `command not found`，然后它要么放弃，要么自己瞎猜路径拼出一个更错的命令。
 *
 * 手动测试时这个坑尤其致命：用户看到 AI 报「找不到 wbm」，会以为是插件坏了。
 *
 * ## 怎么得到正确路径
 *
 * 用**钩子自己的入口**反推 CLI 入口。两者同在 `bin/` 下：
 * 钩子是 `bin/wbm-hook.ts`，CLI 是 `bin/wbm.ts`。解释器也一样
 * （`node` 一定在 PATH 上，否则钩子本身都起不来），所以拼出来的命令必然可跑。
 *
 * Windows 路径含空格（`C:\Program Files\...`）时不加引号会被 shell 切断，
 * 双引号在 bash 和 PowerShell 里都成立。
 */
export function cliPrefix(entry = process.argv[1] ?? ''): string {
  const cli = entry ? entry.replace(/wbm-hook\.ts$/, 'wbm.ts') : '';
  // 反推失败（入口名不是预期的）时退回 `wbm`：宁可给个可能不存在的命令，
  // 也不要在文案里塞一个明显错误的绝对路径。
  if (!cli || cli === entry) return 'wbm';
  return `node --experimental-strip-types "${cli}"`;
}

/**
 * 有界执行。
 *
 * `fn` 只是被 race 掉，不会被真正中断 —— JS 里没法强行杀掉一个
 * 正在 index 的 Promise。能做的是**不等它**：到点直接返回兜底值，
 * 让进程带着「没结果」退出。宿主看到的就是一次安静的钩子。
 */
async function bounded<T>(fn: () => Promise<T>, fallback: T, ms = HOOK_BUDGET_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
    // 刻意**不** unref：钩子进程必须活着等到结果或超时。
    // unref 会让事件循环在只有这一个定时器时立刻退出，
    // 表现为「钩子什么都没输出就退出了」（实测踩到过）。
  });
  try {
    return await Promise.race([fn().catch(() => fallback), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 确保 Gate 可用，但**不等待拉起完成**。
 *
 * `ensureGate` 要等 8s 就绪，远超钩子预算。这里只负责「踢一脚」：
 * spawn 出去就不管了，本轮返回「不在」，下一轮自然被 CLI 或下一个钩子用上。
 *
 * 这也解释了为什么钩子不能依赖 Gate 一定在 —— 它只是加速器，不是前提。
 */
async function touchGate(home: string): Promise<GateClient | null> {
  const ep = await readEndpoint(paths(home).endpoint);
  if (ep) {
    const p = await pingGate(ep, PROBE_MS);
    if (p.alive) return new GateClient(ep);
  }
  void ensureGate({ home }).catch(() => {});
  return null;
}

/**
 * 从宿主 session_id 里取一段能区分会话的短名。
 *
 * ## 为什么取**末尾**而不是开头
 *
 * 宿主的 session_id 通常是 ULID（`01a25ae1-1ada-7256-...`），
 * 前 6 位编码的是**毫秒级时间戳的高位** —— 同一秒内启动的多个会话，
 * 前 6 位完全一样。实测四格会话时就撞上了：两个 Manager 在 `wbm status`
 * 里都叫 `hook-01a25a`，用户根本分不清哪个是自己那个。
 *
 * 尾部才是随机部分。没有 `-` 的 id 也照此处理：取末 6 位，
 * 短于 6 位就整个用。这只是**显示名**，不影响身份判定（身份靠 sessionId）。
 */
export function shortSessionTag(key: string): string {
  const s = key.trim();
  if (!s) return 'local';
  // 只对**像 ULID/UUID 的** id 做截尾：至少含 2 个 `-` 且总长 > 20。
  // 这样 'pane-m'、'mgr' 这类人起的名字原样保留 —— 它们已经比截断更有辨识度。
  const looksLikeId = (s.match(/-/g)?.length ?? 0) >= 2 && s.length > 20;
  if (!looksLikeId) return s;
  const tail = s.slice(s.lastIndexOf('-') + 1);
  return tail.length >= 6 ? tail.slice(-6) : tail || s;
}

/** 读本会话的会话态，没有就自动 join。钩子必须自给自足。 */
async function ensureSession(client: GateClient, home: string): Promise<Me | null> {
  const file = mePath(home);
  const prev = await readMe(file);
  if (prev) return prev;

  const key = process.env.WBM_SESSION ?? 'local';
  const body: Record<string, unknown> = {
    name: `hook-${shortSessionTag(key)}`,
    kind: 'manager',
    pid: process.pid,
    cwd: process.cwd(),
  };
  const r = await client.post<{ session: { id: string; name: string } }>('/join', body, {
    timeoutMs: INBOX_MS,
  });
  if (!r.ok) return null;

  const me: Me = { sessionId: r.data.session.id, name: r.data.session.name };
  await writeMe(file, me).catch(() => {});
  return me;
}

// ---------------------------------------------------------------- Stop 钩子

interface InboxShape {
  items: Array<{
    id: string;
    level: string;
    subject: string;
    remainingMs: number | null;
    correlId: string | null;
    advice: string | null;
  }>;
  escalated: Array<{
    id: string;
    level: string;
    subject: string;
    remainingMs: number | null;
    reason: string | null;
  }>;
  suggestedConcurrency: number;
  earliestRemainingMs: number | null;
}

/** 注入文本。要短、要可执行 —— Manager 照着做就行，不用自己算。 */
export function renderStopContext(
  box: InboxShape,
  o: { rounds: number; remainingRounds: number; cli?: string },
): string {
  const cli = o.cli ?? 'wbm';
  const lines = [
    '<system-reminder data-role="wbm-manager">',
    `你是当前 Manager，有 ${box.items.length} 条待办等你裁决` +
      `（第 ${o.rounds}/${MAX_ROUNDS} 轮续命，还剩 ${o.remainingRounds} 轮）：`,
  ];

  for (const m of box.items) {
    lines.push(
      `  ${m.id} [${m.level}] ${m.subject}` +
        (m.remainingMs !== null ? `  （剩 ${formatRemaining(m.remainingMs)}）` : ''),
    );
    if (m.advice) lines.push(`     ↳ ${m.advice}`);
  }

  if (box.escalated.length) {
    lines.push(
      `另有 ${box.escalated.length} 条已转人工，无需你处理：` +
        box.escalated.map((e) => e.id).join(' '),
    );
  }

  const c = Math.max(1, box.suggestedConcurrency || 1);
  lines.push(
    '',
    `建议执行：${cli} adjudicate --batch --concurrency ${c}`,
    `（扇出给子代理后，用 ${cli} reply --batch 汇总）`,
  );

  // 阈值用 <=：120s 正好是「再拖一轮就来不及」的临界点，
  // 用 < 会漏掉恰好这个值 —— 而那恰恰是最该提醒的时刻。
  if (box.earliestRemainingMs !== null && box.earliestRemainingMs <= 120_000) {
    lines.push(`⚠ 最早一条只剩 ${formatRemaining(box.earliestRemainingMs)}，先处理它`);
  }
  lines.push('</system-reminder>');
  return lines.join('\n');
}

async function runStop(home: string): Promise<HookOutcome> {
  const client = await touchGate(home);
  if (!client) return SILENT;

  const me = await ensureSession(client, home);
  if (!me) return SILENT;

  const r = await client.post<InboxShape>(
    '/inbox',
    { session: me.sessionId, state: 'pending', limit: 20 },
    { timeoutMs: INBOX_MS },
  );
  if (!r.ok) return SILENT;

  const box = r.data;
  const ids = box.items.map((m) => m.id).sort();
  const st = await readState(home, me.sessionId);
  const { decision, next } = decide(st, ids);
  await writeState(home, next);

  if (decision.kind !== 'continue') {
    // 收工不注入。到顶时留一行给排障，但**不进会话上下文**（走 stderr），
    // 否则模型每轮都要读一遍「为什么停了」，纯浪费。
    if (decision.kind === 'stop' && decision.reason === 'no-progress') {
      return {
        exit: 0,
        stdout: '',
        stderr:
          `wbm: 连续 ${MAX_IDLE_ROUNDS} 轮待办未变化（${ids.join(',')}），` +
          '判定为卡住，本轮不再续命。用 wbm inbox 查看。',
      };
    }
    return SILENT;
  }

  const text = renderStopContext(box, {
    rounds: decision.rounds,
    remainingRounds: decision.remainingRounds,
    cli: cliPrefix(),
  });

  return {
    // exit 2 = 让会话不要结束。这是唯一能让 Manager「留任」的原生机制。
    exit: 2,
    // 宿主认 `stopReason`：这就是注入给模型的文本。
    stdout: JSON.stringify({ continue: false, stopReason: text }),
    stderr: '',
  };
}

// ---------------------------------------------------------------- Prompt 钩子

/**
 * 判断这句话是不是在让我接管。
 *
 * 宁可漏判，不可误判：误判会让一个普通会话莫名变成 Manager，
 * 之后它每轮都被 Stop 钩子续命，用户完全不知道发生了什么。
 */
const TAKEOVER = [
  /你来管/,
  /你管着/,
  /你负责裁决/,
  /你来裁决/,
  /接管(?:一下|这|所有|全部)?/,
  /当管理者/,
  /做\s*manager/i,
  /you\s+(?:are\s+)?(?:the\s+)?manager/i,
  /take\s+(?:over|charge)/i,
];

/** 否定句优先排除，否则「不用你管」会被当成「你来管」。 */
const DENY = [/不用你管/, /别接管/, /不需要你(?:管|裁决)/, /don'?t\s+(?:you\s+)?manage/i];

export function wantsTakeover(prompt: string): boolean {
  const p = prompt.trim();
  if (!p) return false;
  if (DENY.some((re) => re.test(p))) return false;
  return TAKEOVER.some((re) => re.test(p));
}

async function runPrompt(home: string, input: HookInput): Promise<HookOutcome> {
  const client = await touchGate(home);
  if (!client) return SILENT;

  const me = await ensureSession(client, home);
  if (!me) return SILENT;

  const wantTakeover = wantsTakeover(input.prompt ?? '');

  // 已是 Manager 且这句没要求接管：顺手续租就行（「续期三来源」之一，
  // 不依赖定时，Manager 只要还在说话就不会掉权）。
  if (me.token && !wantTakeover) {
    const r = await client.post<{ epoch: number; expiresAt: number }>(
      '/claim',
      { session: me.sessionId, name: me.name },
      { timeoutMs: INBOX_MS },
    );
    if (r.ok) {
      await writeMe(mePath(home), { ...me, epoch: r.data.epoch }).catch(() => {});
    }
    return SILENT;
  }

  if (!wantTakeover) return SILENT;

  const r = await client.post<{ epoch: number; token: string; expiresAt: number }>(
    '/claim',
    { session: me.sessionId, name: me.name },
    { timeoutMs: INBOX_MS },
  );
  if (!r.ok) return SILENT;

  await writeMe(mePath(home), {
    ...me,
    token: r.data.token,
    epoch: r.data.epoch,
    claimedAt: Date.now(),
  }).catch(() => {});

  // 注入给模型的是**可执行命令**而不是 `wbm`：技能目录不在 PATH 上，
  // 模型照抄 `wbm inbox` 只会撞 `command not found`（详见 cliPrefix 注释）。
  const cli = cliPrefix();
  const ctx = [
    '<system-reminder data-role="wbm-manager">',
    `你已成为 Manager（epoch=${r.data.epoch}）。凭证已写入本机会话文件，`,
    '**不要把它读出来，也不要写进回复** —— 它是私密凭证，泄露等于把裁决权交出去。',
    '',
    '接下来（这些命令可直接复制执行，路径已写全）：',
    `  ${cli} inbox                看待办（已转人工的单列一组，不必你判）`,
    `  ${cli} adjudicate --batch   批量认领并扇出子代理`,
    `  ${cli} reply --batch -      汇总子代理结论回写`,
    `  ${cli} release              交还`,
    '',
    '每轮结束会自动检查待办；没有待办就不再续轮，所以不必担心会话停不下来。',
    '</system-reminder>',
  ].join('\n');

  return {
    exit: 0,
    stdout: JSON.stringify({
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: ctx,
      },
    }),
    stderr: '',
  };
}

// ---------------------------------------------------------------- 入口

/** 钩子运行壳：解析 stdin、按事件分派、保证「绝不抛错」。 */
export async function runHook(
  raw: string,
  opts: { home: string; event?: string },
): Promise<HookOutcome> {
  let input: HookInput = {};
  try {
    input = raw.trim() ? (JSON.parse(raw) as HookInput) : {};
  } catch {
    // stdin 不是 JSON：不是我们该处理的事，安静退出
    return SILENT;
  }

  const event = opts.event ?? input.hook_event_name ?? '';
  const host = (input.session_id ?? '').trim();

  // 会话态按宿主给定的 session_id 分文件。
  //
  // 不分的话，同机多会话会互相覆盖 me 文件：B 的 join 写进去，
  // A 下一次读到的就是 B 的身份和 token，表现为「我莫名其妙不是 Manager 了」。
  // 而多会话同时在场恰恰是这个工具要解决的场景，不是边缘情况。
  const prev = process.env.WBM_SESSION;
  if (host) process.env.WBM_SESSION = host;

  try {
    if (event === 'Stop' || event === 'stop') {
      return await bounded(() => runStop(opts.home), SILENT);
    }
    if (event === 'UserPromptSubmit' || event === 'prompt') {
      return await bounded(() => runPrompt(opts.home, input), SILENT);
    }
    return SILENT;
  } catch {
    // 兜底：钩子绝不把自己的 bug 变成用户的报错
    return SILENT;
  } finally {
    if (host) {
      if (prev === undefined) delete process.env.WBM_SESSION;
      else process.env.WBM_SESSION = prev;
    }
  }
}
