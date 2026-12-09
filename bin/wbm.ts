#!/usr/bin/env node
/**
 * CLI 入口。
 *
 * 这一层只做一件事：把 argv 交给 runEx()，用它的结果决定怎么退出。
 * 所有逻辑在 src/cli/，这样测试可以直接调 run() 而不必起子进程。
 *
 * ## 为什么不能无条件 `process.exit(code)`
 *
 * `wbm panel` 起了一个监听端口的 server，它靠事件循环活着。
 * 无条件 exit 会把 server 连同端口一起带走 —— 用户看到「面板已启动」，
 * 打开地址却连不上，而且没有任何报错。
 *
 * 所以常驻型命令返回 `keepAlive: true` 时，这里只设退出码、不调用 exit，
 * 让进程自然存活，直到 Ctrl-C / SIGTERM。
 */
import { runEx } from '../src/cli/index.ts';

const outcome = await runEx({ argv: process.argv.slice(2) });

if (outcome.keepAlive) {
  // 只设码不退出。注意别设置 `process.exitCode` 为非 0 ——
  // 那会让用户 Ctrl-C 之后看到一个"失败"的退出码，而它其实是正常结束。
  process.exitCode = 0;
} else {
  process.exit(outcome.exit);
}
