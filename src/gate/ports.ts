/**
 * 端口选择。
 *
 * 固定起始端口 + 递增探测。不用随机端口的原因见 endpoint.ts 注释：
 * 随机端口会让 Client「找不到」，进而反复拉起新实例。
 *
 * 但固定端口可能被占用，所以要能在小范围内扫。
 * 扫描范围刻意很小（20 个）——占满说明环境异常，该报错而不是继续漂。
 */
import { createServer } from 'node:net';
import { portBase, PORT_SCAN_RANGE } from '../core/paths.ts';

export function tryListen(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', () => {
      srv.close();
      resolve(false);
    });
    srv.once('listening', () => {
      srv.close(() => resolve(true));
    });
    srv.listen(port, host);
  });
}

export interface PickResult {
  port: number;
  /** 扫描过程中遇到被占用的端口，便于 doctor 展示 */
  skipped: number[];
}

/**
 * 找出第一个可用端口。
 *
 * 注意这里存在「检测到绑定之间」的窗口，理论上可能被别人抢走。
 * 处理方式是：真正的 listen 失败时再调用一次 pickPort 重试，
 * 而不是假设一次检测永远有效。
 */
export async function pickPort(
  start = portBase(),
  count = PORT_SCAN_RANGE,
  host = '127.0.0.1',
): Promise<PickResult | null> {
  const skipped: number[] = [];
  for (let i = 0; i < count; i++) {
    const p = start + i;
    if (p > 65535) break;
    if (await tryListen(p, host)) {
      return { port: p, skipped };
    }
    skipped.push(p);
  }
  return null;
}
