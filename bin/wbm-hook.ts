#!/usr/bin/env node
/**
 * 钩子入口。
 *
 * 这个文件只有一件事要做：把 stdin 读进来、调 runHook、按结果的退出码退出。
 * 所有逻辑都在 src/hook/main.ts —— 这里越薄越好，因为它无法被单测覆盖
 * （单测直接测 runHook）。
 *
 * ## 为什么退出码这么重要
 *
 * 宿主用退出码决定「要不要让会话继续」：
 *   0 = 放过
 *   2 = 拦住 / 续轮
 *   其它 = 当 1 处理（非阻塞错误，显示 stderr 但不拦）
 *
 * 所以这里**只能**在 runHook 明确要求时才 exit 2。任何异常路径都必须 exit 0，
 * 否则一次偶发的文件读失败就会让会话莫名卡住。
 *
 * ## 用法
 *
 *   node --experimental-strip-types bin/wbm-hook.ts            # 事件从 stdin JSON 读
 *   node --experimental-strip-types bin/wbm-hook.ts stop       # 手工验证 stop 钩子
 *   echo '{}' | node ... bin/wbm-hook.ts prompt
 */
import { runHook } from '../src/hook/main.ts';
import { homeDir } from '../src/core/paths.ts';

/** 读全部 stdin。带兜底：管道没数据时不能挂住。 */
async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  return new Promise<string>((resolve) => {
    // 上限保护：钩子输入是几百字节的 JSON，读到 1MB 还没完说明对面不是宿主
    let total = 0;
    const done = (): void => resolve(Buffer.concat(chunks).toString('utf8'));

    process.stdin.on('data', (c: Buffer) => {
      total += c.length;
      if (total > 1_048_576) {
        done();
        process.stdin.destroy();
        return;
      }
      chunks.push(c);
    });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
    // 兜底：宿主可能不关 stdin。钩子不能等它。
    const t = setTimeout(() => {
      done();
      process.stdin.destroy();
    }, 800);
    t.unref();
  });
}

async function main(): Promise<number> {
  const event = process.argv[2];
  const raw = await readStdin();
  const out = await runHook(raw, { home: homeDir(), ...(event ? { event } : {}) });

  if (out.stdout) process.stdout.write(out.stdout);
  if (out.stderr) process.stderr.write(`${out.stderr}\n`);
  return out.exit;
}

main()
  .then((code) => process.exit(code))
  .catch(() => {
    // 钩子永不因自身异常影响会话
    process.exit(0);
  });
