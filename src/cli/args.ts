/**
 * 参数解析。
 *
 * 手写而不引依赖：CLI 的每一行都要能在一个没有 node_modules 的环境里跑。
 *
 * 支持形态（够用即可，不追求通用）：
 *   --key value   --key=value   --flag   -k value   --no-flag
 *   位置参数按顺序收进 positional
 */
export interface Parsed {
  positional: string[];
  flags: Map<string, string | true>;
}

export function parseArgs(argv: string[], knownFlags: Set<string>): Parsed {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;

    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }

    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 2) {
        const k = a.slice(2, eq);
        flags.set(k, a.slice(eq + 1));
        continue;
      }
      const k = a.slice(2);
      if (k.startsWith('no-')) {
        flags.set(k.slice(3), 'false');
        continue;
      }
      // 已知需要值 → 吃下一个
      if (knownFlags.has(k)) {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          flags.set(k, next);
          i += 1;
        } else {
          flags.set(k, true);
        }
      } else {
        flags.set(k, true);
      }
      continue;
    }

    if (a.startsWith('-') && a.length > 1) {
      const k = a.slice(1);
      if (knownFlags.has(k)) {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          flags.set(k, next);
          i += 1;
        } else {
          flags.set(k, true);
        }
      } else {
        flags.set(k, true);
      }
      continue;
    }

    positional.push(a);
  }

  return { positional, flags };
}

export function str(p: Parsed, ...names: string[]): string | undefined {
  for (const n of names) {
    const v = p.flags.get(n);
    if (typeof v === 'string') return v;
  }
  return undefined;
}

export function bool(p: Parsed, ...names: string[]): boolean {
  for (const n of names) {
    const v = p.flags.get(n);
    if (v === true) return true;
    if (v === 'false') return false;
    if (v === 'true') return true;
  }
  return false;
}

export function num(p: Parsed, ...names: string[]): number | undefined {
  const s = str(p, ...names);
  if (s === undefined) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * 解析时长：`30s` `5m` `2h` `500ms` `120`（纯数字按秒）。
 *
 * 必须支持这些写法——Agent 会自然地说「等 30 秒」。
 */
export function parseDuration(s: string | undefined): number | undefined {
  if (!s) return undefined;
  const t = s.trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(t);
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit = m[2] ?? 's';
  const mul = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000;
  return Math.round(n * mul);
}
