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
    me: join(home, 'me'),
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
