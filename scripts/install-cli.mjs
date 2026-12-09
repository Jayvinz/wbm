#!/usr/bin/env node
/**
 * 把 `wbm` 装成一个能直接敲的命令。
 *
 * ## 为什么要单独做这一步
 *
 * 技能目录（`~/.workbuddy/skills/wbm/`）不在 PATH 上。所以：
 * - `SKILL.md` 里通篇写的 `wbm inbox`、`wbm ask`，模型照着敲就是 command not found
 * - 手动测试时每敲一条命令都得带一长串 `node --experimental-strip-types "C:\..."`
 *
 * 注入文案那条已经改成写全路径了（见 `cliPrefix`），但 SKILL.md 是模型**先读**
 * 的文档，改不动 —— 那些命令必须在提示词里成立。所以真正的解法是让命令存在。
 *
 * ## 装到哪里
 *
 * `~/bin`。理由：
 * - 它在用户自己的目录下（`%USERPROFILE%\bin`），不是系统目录，不需要管理员权限
 * - Windows 上 Git Bash 默认把 `~/bin` 放进 PATH，装了立刻可用
 * - 卸载就是删一个文件，不留痕迹
 *
 * 不去动 `npm config set prefix`、不去改 PATH —— 那是对用户环境的长期侵入，
 * 而这个插件的第一红线就是「只写自己的目录」。
 *
 * ## Windows 上的两个坑
 *
 * 1. **`.cmd` 是必需的**：cmd/PowerShell 不认无扩展名的 shell 脚本。
 * 2. **`.cmd` 里不能用 `%~dp0`**：那会解析到 `~/bin`，而我们要的是技能目录。
 *    所以路径在安装时**写死**进文件。代价是技能目录一移动就得重装 ——
 *    但技能目录本来就很少动，而且重装只是一条命令。
 */
import { mkdir, writeFile, rm, access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { platform } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = resolve(HERE, '..');
const CLI = join(SKILL_ROOT, 'bin', 'wbm.ts');

function parseArgs(argv) {
  const o = { dir: join(homedir(), 'bin'), remove: false, print: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--remove') o.remove = true;
    else if (a === '--print') o.print = true;
    else if (a === '--dir') o.dir = resolve(argv[++i] ?? '');
  }
  return o;
}

/**
 * POSIX 形态的启动脚本。
 *
 * `exec` 而不只是调用：把进程换掉，Ctrl-C 的信号才能直达 CLI。
 * 不 `exec` 的话中间多一个 sh 进程，中断处理会变得诡异。
 */
function shimSh() {
  return `#!/bin/sh
# wbm 启动器（由 install-cli.mjs 生成）
# 技能目录移动后需重新安装：node scripts/install-cli.mjs
exec node --experimental-strip-types "${CLI}" "$@"
`;
}

/**
 * cmd / PowerShell 形态。`.cmd` 后缀是 Windows 的硬要求。
 *
 * `%*` 透传所有参数（含带空格的引号），这是 cmd 里唯一正确的写法。
 */
function shimCmd() {
  return `@echo off\r
rem wbm 启动器（由 install-cli.mjs 生成）\r
rem 技能目录移动后需重新安装：node scripts/install-cli.mjs\r
node --experimental-strip-types "${CLI}" %*\r
`;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const isWin = platform() === 'win32';

  // 目标文件：Windows 上要 sh + cmd 两份（Git Bash 与 cmd 各认各的），
  // 其他平台只需 sh 一份。
  const targets = [
    { path: join(o.dir, 'wbm'), body: shimSh(), mode: 0o755 },
    ...(isWin ? [{ path: join(o.dir, 'wbm.cmd'), body: shimCmd(), mode: 0o644 }] : []),
  ];

  if (o.print) {
    for (const t of targets) {
      console.log(`--- ${t.path} ---`);
      console.log(t.body);
    }
    return 0;
  }

  if (o.remove) {
    let n = 0;
    for (const t of targets) {
      // 先确认它确实是我们的产物再删 —— 用户可能自己有个同名的 wbm。
      try {
        const body = await (await import('node:fs/promises')).readFile(t.path, 'utf8');
        if (!body.includes('install-cli.mjs')) {
          console.error(`跳过 ${t.path}：不是本插件生成的，不删。`);
          continue;
        }
      } catch {
        continue; // 不存在，本来就不用删
      }
      await rm(t.path, { force: true });
      n++;
    }
    console.log(n ? `已移除 ${n} 个启动器` : '没有找到可移除的启动器');
    return 0;
  }

  await mkdir(o.dir, { recursive: true });
  for (const t of targets) {
    await writeFile(t.path, t.body, { mode: t.mode });
  }

  console.log(`已安装 wbm 命令 → ${o.dir}`);
  for (const t of targets) console.log(`  ${t.path}`);
  console.log(`\nCLI 实际路径：${CLI}`);

  // 装了不等于能用。PATH 里没有这个目录时，用户会以为装失败，
  // 所以这里主动检查并给出可粘贴的补救命令，而不是让人自己猜。
  const PATH_DIRS = (process.env.PATH ?? '').split(isWin ? ';' : ':');
  const listed = PATH_DIRS.some((p) => {
    const norm = (s) => s.replace(/[\\/]+$/, '').toLowerCase();
    return norm(p) === norm(o.dir) || norm(p) === norm(join(o.dir, '..')) + '\\bin';
  });

  if (!listed) {
    console.log('\n⚠ 这个目录不在 PATH 里，现在敲 wbm 还找不到。任选一种：');
    console.log(`  bash:       export PATH="${o.dir}:$PATH"   # 写进 ~/.bashrc 才会持久`);
    console.log(`  PowerShell: $env:Path = "${o.dir};$env:Path"`);
  } else {
    console.log('\nPATH 已包含该目录，新开一个终端即可使用。');
  }
  return 0;
}

main().then(
  (c) => process.exit(c),
  (e) => {
    console.error('安装失败：', e?.message ?? e);
    process.exit(1);
  },
);
