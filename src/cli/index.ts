/**
 * CLI 的执行外壳。
 *
 * 三件事：
 * 1. 把 argv 路由到命令实现
 * 2. 统一输出（表格 vs --json）
 * 3. **保证退出码语义**：0 成功 / 1 用户错误 / 2 环境错误
 *
 * 这个文件是唯一允许 process.exit 的地方——
 * 命令实现只返回结果，退出码由这里按语义算，避免各处随手 exit 造成不一致。
 */
import { parseArgs, type Parsed } from './args.ts';
import { homeDir } from '../core/paths.ts';
import * as cmd from './commands.ts';
import { EXIT_ENV, type CmdResult } from './commands.ts';

/** 每个命令需要「吃值」的参数名，供解析器区分 `--flag` 和 `--key value`。 */
const VALUE_FLAGS = new Set([
  'name', 'kind', 'policy', 'to', 'level', 'subject', 'type',
  'wait', 'id', 'since', 'timeout', 'tail', 'batch', 'state', 'limit',
  'concurrency', 'kind', 'reason', 'progress', 'by', 'as', 'out',
  'keep-days', 'port', 'correl', 'correlId',
  // hook 用：--stdin 指定喂给钩子的输入文件（复现某次真实调用）
  'stdin', 'event',
]);

/** 命令表。缺省即未知命令。 */
const COMMANDS: Record<string, (p: Parsed) => Promise<CmdResult>> = {
  on: cmd.cmdOn,
  off: cmd.cmdOff,
  restart: cmd.cmdRestart,
  status: cmd.cmdStatus,
  doctor: cmd.cmdDoctor,
  logs: cmd.cmdLogs,

  join: cmd.cmdJoin,
  leave: cmd.cmdLeave,
  whoami: cmd.cmdWhoami,

  claim: cmd.cmdClaim,
  release: cmd.cmdRelease,
  handoff: cmd.cmdHandoff,

  send: cmd.cmdSend,
  ask: cmd.cmdAsk,
  reply: cmd.cmdReply,
  inbox: cmd.cmdInbox,
  adjudicate: cmd.cmdAdjudicate,
  watch: cmd.cmdWatch,
  query: cmd.cmdQuery,

  start: cmd.cmdStart,
  beat: cmd.cmdBeat,
  escalate: cmd.cmdEscalate,
  progress: cmd.cmdProgress,

  hook: cmd.cmdHook,

  gc: cmd.cmdGc,
  panel: cmd.cmdPanel,
};

/** 别名：让人少记几个词。 */
const ALIASES: Record<string, string> = {
  up: 'on',
  down: 'off',
  st: 'status',
  ls: 'inbox',
  pending: 'inbox',
  answer: 'reply',
  notify: 'send',
};

export interface RunOptions {
  argv: string[];
  home?: string;
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
}

/** 完整结果。`run()` 只返回 exit，需要 keepAlive 的入口用这个。 */
export interface RunOutcome {
  exit: number;
  /** 命令接管了进程生命周期，调用方不能立刻 process.exit */
  keepAlive: boolean;
}

/**
 * 执行一次 CLI 调用，返回退出码。
 *
 * 不在这里直接写 process.stdout——那样测试就没法断言输出。
 */
export async function run(opts: RunOptions): Promise<number> {
  return (await runEx(opts)).exit;
}

/** 同 `run()`，但把 keepAlive 一起带出来。 */
export async function runEx(opts: RunOptions): Promise<RunOutcome> {
  const out = opts.stdout ?? ((s: string) => process.stdout.write(`${s}\n`));
  const err = opts.stderr ?? ((s: string) => process.stderr.write(`${s}\n`));

  const argv = [...opts.argv];
  const json = argv.includes('--json');
  const quiet = argv.includes('--quiet') || argv.includes('-q');

  // 去掉全局开关，避免它们霸占位置参数或混进子命令参数
  const cleaned = argv.filter((a) => a !== '--json' && a !== '--quiet' && a !== '-q');

  // --home 是**全局前置**选项：`wbm --home X status` 与 `wbm status --home X` 都得认。
  // 只放在子命令后面的话，用户按 POSIX 习惯写在前面就变成「未知命令 --home」。
  // 这里把它从任意位置摘出来，交给 Straw 那条唯一的来源链。
  let globalHome: string | undefined;
  for (let i = cleaned.length - 1; i >= 0; i--) {
    const a = cleaned[i]!;
    if (a === '--home') {
      globalHome = cleaned[i + 1];
      cleaned.splice(i, 2);
    } else if (a.startsWith('--home=')) {
      globalHome = a.slice('--home='.length);
      cleaned.splice(i, 1);
    }
  }

  if (cleaned.length === 0 || cleaned[0] === 'help' || cleaned[0] === '--help' || cleaned[0] === '-h') {
    out(helpText());
    return { exit: 0, keepAlive: false };
  }

  if (cleaned[0] === 'version' || cleaned[0] === '--version' || cleaned[0] === '-v') {
    out(await versionText());
    return { exit: 0, keepAlive: false };
  }

  const raw = cleaned[0]!;
  const name = ALIASES[raw] ?? raw;
  const fn = COMMANDS[name];
  if (!fn) {
    err(`未知命令：${raw}`);
    err(`可用命令：${Object.keys(COMMANDS).join(' ')}`);
    return { exit: 1, keepAlive: false };
  }

  const parsed = parseArgs(cleaned.slice(1), VALUE_FLAGS);

  // home 的三条来源合并成一条：全局 --home > 子命令 --home > opts.home > WBM_HOME > ~/.wbm。
  // 前两者都归一化到 WBM_HOME 环境变量，因为 Straw 只认这一条链，
  // 多开旁路就会出现「两条路读到不同目录」的老问题。
  // 执行完必须还原 —— 这是进程级副作用，不能漏。
  const effectiveHome = globalHome ?? opts.home;
  const prevHome = process.env.WBM_HOME;
  if (effectiveHome !== undefined) process.env.WBM_HOME = effectiveHome;

  let result: CmdResult;
  try {
    result = await fn(parsed);
  } catch (e) {
    // 任何未预期异常都收敛成「环境错误」，不把栈扔给用户
    const msg = (e as Error)?.message ?? String(e);
    if (json) {
      out(JSON.stringify({ ok: false, code: 'crash', error: msg }));
    } else {
      err(`执行出错：${msg}`);
      err('执行 wbm doctor 查看环境状态');
    }
    return { exit: EXIT_ENV, keepAlive: false };
  } finally {
    if (effectiveHome !== undefined) {
      if (prevHome === undefined) delete process.env.WBM_HOME;
      else process.env.WBM_HOME = prevHome;
    }
  }

  // ---- 输出 ----
  if (json) {
    out(JSON.stringify(result.data ?? { ok: result.exit === 0 }));
  } else if (!quiet) {
    if (result.text) out(result.text);
    if (result.hint) out(`\n➜ ${result.hint}`);
  } else if (result.hint && result.exit !== 0) {
    err(result.hint);
  }

  return { exit: result.exit, keepAlive: result.keepAlive === true };
}

function helpText(): string {
  return `wbm ${''}— 多会话消息闸门

进程
  wbm on | off | restart        启停（off 写意图，不是杀进程）
  wbm status [--json]           当前状态、Manager、队列、保障级别
  wbm doctor                    自检：端口/锁/journal/权限
  wbm logs [--tail N]           看 Gate 日志

会话
  wbm join --name <n> [--kind worker|manager]
  wbm leave
  wbm whoami

管理者
  wbm claim                     申请租约（成为 Manager）
  wbm release                   交还
  wbm handoff --to <session>    转交
  wbm adjudicate [--batch] [--concurrency 5]
                                取一批待办并扇出子代理

裁决进度
  wbm start <id>...             认领并开始计时
  wbm beat <id> [--progress s]  心跳顺延（默认 +60s）
  wbm escalate <id> --reason s  转人工但**不终止**
  wbm progress <id> <文本>      记录可读进展（不参与计时）

消息
  wbm ask <问题> [--level l] [--wait 30s]
  wbm send <内容> [--to <id>] [--level l]
  wbm reply <id> <结论> [--kind reply|self]
  wbm reply --batch <file|->    批量裁决
  wbm inbox [--state s]         取待处理（escalated 单列一组）
  wbm query <id>                单条状态（不阻塞，不推进）
  wbm watch [--id <id>] [--timeout 120s]

钩子
  wbm hook install              打印可粘贴的宿主钩子配置（不替你改配置）
  wbm hook run [stop|prompt]    手工跑一次，看看会注入什么
  wbm hook status               看续轮预算用了多少

全局
  --json    机器可读输出
  --quiet   只输出错误

退出码：0 成功 / 1 用户错误 / 2 环境错误
`;
}

async function versionText(): Promise<string> {
  const { VERSION } = await import('../core/paths.ts');
  const major = Number(process.versions.node.split('.')[0]);
  return [
    `wbm ${VERSION}`,
    `node ${process.version}${major >= 20 ? '' : '  ⚠ 需要 v20.11+'}`,
    `home ${homeDir()}`,
  ].join('\n');
}
