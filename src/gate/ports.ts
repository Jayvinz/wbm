/**
 * 端口选择。
 *
 * 固定起始端口 + 递增探测。不用随机端口的原因见 endpoint.ts 注释：
 * 随机端口会让 Client「找不到」，进而反复拉起新实例。
 *
 * 但固定端口可能被占用，所以要能在小范围内扫。
 * 扫描范围刻意很小（20 个）——占满说明环境异常，该报错而不是继续漂。
 *
 * ## 为什么不只是「能绑 / 不能绑」两态
 *
 * 原来这里只返回布尔值，于是绑定失败的一切原因都被报成「端口全部被占用」。
 * 实测踩到：Windows 会预留整段端口（`netsh int ipv4 show excludedportrange`），
 * 落在预留段里的端口 bind 返回 **EACCES**，不是 EADDRINUSE ——
 * 端口明明空着，用户却被告知「被占用了」，于是去查哪个程序占了它，永远查不到。
 * 诊断的方向从一开始就是错的。
 *
 * 所以这里保留失败原因，让上层能说出「这段端口被系统预留」这种**可行动**的话。
 */
import { createServer } from 'node:net';
import { portBase, PORT_SCAN_RANGE } from '../core/paths.ts';

/** 绑定失败的原因。分得比「成功/失败」细，因为处置方式完全不同。 */
export type BindFailure =
  /** 有人正在监听 —— 等它释放，或换下一个 */
  | 'in-use'
  /** 系统不让我们绑 —— 换段，等多久都没用（预留段、特权端口、容器受限） */
  | 'denied'
  /** 地址不可用等其它问题 —— 环境配置错 */
  | 'other';

/**
 * 把 Node 的错误码翻译成处置方式。
 *
 * 单独抽出来是为了能直测：真造一个 EACCES 需要平台特权，
 * 而这个映射本身跨平台确定，不该被"跑不了的环境"卡住。
 */
export function classifyBindError(code: string | undefined): BindFailure {
  switch (code) {
    case 'EADDRINUSE':
      return 'in-use';
    // EACCES：无权限。Linux 上 <1024 的端口、Windows 上的预留段、容器里的受限网段都走这里。
    case 'EACCES':
    case 'EPERM':
      return 'denied';
    // EADDRNOTAVAIL 等：bind 的地址不属于本机 —— 配置问题，不是端口问题
    default:
      return 'other';
  }
}

export interface ProbeResult {
  ok: boolean;
  /** 仅在 ok=false 时有意义 */
  failure?: BindFailure;
  code?: string;
}

/** 试绑一个端口，连失败原因一起带回来。 */
export function probePort(port: number, host = '127.0.0.1'): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', (err: NodeJS.ErrnoException) => {
      srv.close();
      resolve({ ok: false, failure: classifyBindError(err.code), code: err.code });
    });
    srv.once('listening', () => {
      srv.close(() => resolve({ ok: true }));
    });
    srv.listen(port, host);
  });
}

/** 只要「能不能绑」。给不需要原因的调用方用。 */
export async function tryListen(port: number, host = '127.0.0.1'): Promise<boolean> {
  return (await probePort(port, host)).ok;
}

export interface PickResult {
  port: number;
  /** 扫描过程中被别人占用的端口，便于 doctor 展示 */
  skipped: number[];
  /** 扫描过程中被系统拒绝的端口（预留段/特权端口）—— 和「被占用」是两回事 */
  denied: number[];
}

/** 扫描结果。`port` 为 null 表示整段不可用，此时 `denied` 才是诊断依据。 */
export interface ScanResult {
  port: number | null;
  skipped: number[];
  denied: number[];
}

/**
 * 扫一段端口，**无论成败**都带出完整的诊断信息。
 *
 * 有这个函数是因为「扫不到」这件事本身需要解释：是全被占了，还是这段
 * 被系统预留了？两者的建议完全不同。`pickPort` 只关心"拿到哪个"，
 * 需要解释的调用方（启动失败、doctor）用这个。
 */
export async function scanPorts(
  start = portBase(),
  count = PORT_SCAN_RANGE,
  host = '127.0.0.1',
): Promise<ScanResult> {
  const skipped: number[] = [];
  const denied: number[] = [];
  for (let i = 0; i < count; i++) {
    const p = start + i;
    if (p > 65535) break;
    const r = await probePort(p, host);
    if (r.ok) return { port: p, skipped, denied };
    if (r.failure === 'denied') denied.push(p);
    else skipped.push(p);
  }
  return { port: null, skipped, denied };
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
  const r = await scanPorts(start, count, host);
  return r.port === null ? null : { port: r.port, skipped: r.skipped, denied: r.denied };
}

/**
 * 把「扫不到端口」翻译成用户能照着做的一句话。
 *
 * 这行字的存在理由：原来的文案一律是「端口全部被占用」，
 * 而在预留端口段上那句话是**错的**，会把人引向「去查谁占了我的端口」这条死路。
 */
export function describeNoPort(start: number, count: number, denied: readonly number[]): string {
  const range = `${start}..${start + count - 1}`;
  const next = start + count;

  if (denied.length / Math.max(1, count) >= 0.8) {
    return (
      `端口 ${range} 被系统预留，不是被别的程序占用。` +
      `Windows 上可查 netsh int ipv4 show excludedportrange protocol=tcp；` +
      `换个段：WBM_PORT_BASE=${next}`
    );
  }
  if (denied.length) {
    return (
      `端口 ${range} 内 ${denied.length} 个被系统拒绝（预留段/特权端口），` +
      `其余被占用；换个段：WBM_PORT_BASE=${next}`
    );
  }
  return `端口 ${range} 全部被占用；换个段：WBM_PORT_BASE=${next}`;
}
