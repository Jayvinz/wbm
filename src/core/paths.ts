/**
 * 路径解析。
 *
 * 数据目录优先取 WBM_HOME（测试与多实例用），否则 ~/.wbm。
 * 插件形态下由调用方通过环境变量指向 ${PLUGIN_DATA}，
 * 本模块不假设自己在哪里，只认环境变量。
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

export function homeDir(): string {
  const env = process.env.WBM_HOME;
  if (env && env.trim()) return env.trim();
  return join(homedir(), '.wbm');
}

/**
 * 会话标识：宿主的 session_id，由钩子从 stdin 拿到并注入环境变量。
 *
 * 为什么需要它：同一台机器上可能同时有多个 Agent 会话（这正是要解决的问题）。
 * 如果所有会话共用一份 `me` 文件，B 的 join 会把 A 的 token 覆盖掉，
 * A 下一次写操作就会莫名其妙地「不是 Manager」。
 *
 * 没设时返回 undefined，退回单会话模式（`me`）—— 命令行手工使用就是这个场景，
 * 那时确实只有一个人。
 */
export function sessionKey(): string | undefined {
  const s = process.env.WBM_SESSION;
  if (!s) return undefined;
  const t = s.trim();
  return t || undefined;
}

/**
 * 把会话标识收敛成安全的文件名。
 *
 * session_id 来自外部输入，可能含 `/`、`..`、空格，直接拼进路径就是路径穿越。
 * 这里只保留 `[A-Za-z0-9_-]`，其余一律替换，并截断到 64 字符。
 * 不需要可逆 —— 它只用来分文件，真实 id 在文件内容里。
 */
function safeKey(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  return cleaned || '_';
}

/**
 * 会话态文件的位置。
 *
 * 有 session key 时放 `home/sessions/<key>`，没有时用 `home/me`。
 *
 * **为什么不是 `home/me/<key>`**：那会让 `home/me` 变成一个目录，
 * 而单会话模式（命令行手工用）需要它是文件。两种形态争同一个路径，
 * 结果就是「先跑过钩子，之后 wbm whoami 报 EISDIR」。
 * 分到 `sessions/` 子目录下，两个形态互不干扰。
 */
export function mePath(home: string, key = sessionKey()): string {
  return key ? join(home, 'sessions', safeKey(key)) : join(home, 'me');
}

export function paths(home = homeDir()) {
  return {
    home,
    journal: join(home, 'journal'),
    snapshot: join(home, 'snapshot.json'),
    endpoint: join(home, 'endpoint.json'),
    intent: join(home, 'intent.json'),
    lock: join(home, 'lock'),
    heartbeat: join(home, 'heartbeat'),
    policy: join(home, 'policy.json'),
    log: join(home, 'gate.log'),
    me: mePath(home),
  };
}

export const DEFAULT_PORT = 48731;
export const PORT_SCAN_RANGE = 20;
export const VERSION = '2.0.0';
/** 与 package.json 的 engines 对齐：以下特性都依赖 Node 20+ */
export const MIN_NODE_MAJOR = 20;

/**
 * 本次进程的端口扫描起点。
 *
 * 默认就是 DEFAULT_PORT（固定端口，这是设计要点：Client 才找得到）。
 * 但允许 WBM_PORT_BASE 覆盖——用途只有一个：并行测试时各进程
 * 分到不同的段，否则多个测试文件会互相抢 48731。
 *
 * 生产环境不要设它：固定端口是「Client 能找到 Gate」的前提。
 */
export function portBase(): number {
  const env = Number(process.env.WBM_PORT_BASE ?? '');
  if (Number.isInteger(env) && env > 1024 && env < 65000) return env;
  return DEFAULT_PORT;
}
