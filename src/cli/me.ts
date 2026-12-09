/**
 * 本机会话态：我是谁、我的 token 是什么。
 *
 * 存在 `~/.wbm/me`（或 WBM_HOME 下），权限尽力收紧。
 *
 * 为什么要落本地：
 * - sessionId 要在多次 CLI 调用之间保持一致，否则每次 join 都是新会话
 * - token 是私密凭证，**绝不能**出现在注入给模型的上下文里。
 *   只放本机文件，模型看不到它，也就抄不走。
 *
 * 为什么用文件而不是环境变量：钩子与 CLI 是不同的进程，
 * 环境变量传不过去，而会话身份必须跨进程稳定。
 */
import { chmod, readFile, unlink, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { writeFileAtomic } from '../core/atomic.ts';

export interface Me {
  sessionId: string;
  name: string;
  /** 私密。只有持有者进程读得到。 */
  token?: string;
  epoch?: number;
  claimedAt?: number;
  port?: number;
}

export async function readMe(path: string): Promise<Me | null> {
  try {
    const raw = await readFile(path, 'utf8');
    const o = JSON.parse(raw) as Me;
    if (typeof o?.sessionId !== 'string' || !o.sessionId) return null;
    return o;
  } catch {
    return null;
  }
}

export async function writeMe(path: string, me: Me): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, JSON.stringify(me, null, 1));
  // 尽力收紧权限。Windows 上 chmod 基本无效，但也不报错——
  // 那里靠用户目录本身的 ACL，不靠这个。
  await chmod(path, 0o600).catch(() => {});
}

export async function clearMe(path: string): Promise<void> {
  await unlink(path).catch(() => {});
}

/** 清掉 token（release 之后），保留 sessionId 以便继续收消息。 */
export async function dropToken(path: string, me: Me): Promise<void> {
  const next: Me = { sessionId: me.sessionId, name: me.name };
  if (me.port !== undefined) next.port = me.port;
  await writeMe(path, next);
}
