#!/usr/bin/env node
/**
 * 把 wbm 的两个钩子装进宿主设置。
 *
 * ## 为什么改成通用脚本
 *
 * 原来写死了 `~/.workbuddy/settings.json`，但实测要在另一台宿主上跑
 * （codebuddy CLI 读 `~/.codebuddy/settings.json`），而且用户自己的机器
 * 也可能同时有两个宿主。硬编码路径会让这个脚本变成一次性的。
 *
 * ## 为什么默认拒绝覆盖
 *
 * 钩子会**改变会话行为**（Stop 钩子能给会话续轮）。如果用户那里已经有钩子
 * （比如别的插件装的），静默合并会让两边互相打架，而且没人知道是谁改的。
 * 所以默认遇到已有 hooks 就退出 2，要 `--force` 才覆盖。
 *
 * 用法：
 *   node scripts/install-hooks.mjs                 # 自动探测宿主
 *   node scripts/install-hooks.mjs --host codebuddy
 *   node scripts/install-hooks.mjs --host workbuddy --force
 *   node scripts/install-hooks.mjs --print         # 只打印，不写盘
 *   node scripts/install-hooks.mjs --remove        # 卸掉
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
/** 插件根 = scripts/ 的上一级。钩子入口在 bin/ 下。 */
const PLUGIN_ROOT = join(HERE, '..');
const HOOK_ENTRY = join(PLUGIN_ROOT, 'bin', 'wbm-hook.ts');

/** 宿主 → 设置文件。顺序即自动探测优先序。 */
const HOSTS = {
  codebuddy: join(homedir(), '.codebuddy', 'settings.json'),
  workbuddy: join(homedir(), '.workbuddy', 'settings.json'),
  claude: join(homedir(), '.claude', 'settings.json'),
};

function parseArgs(argv) {
  const o = { host: '', force: false, print: false, remove: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--host') o.host = argv[++i] ?? '';
    else if (a === '--force') o.force = true;
    else if (a === '--print') o.print = true;
    else if (a === '--remove') o.remove = true;
  }
  return o;
}

/** 自动探测：选第一个设置文件已存在的宿主。都没有就报错，让用户显式指定。 */
function detectHost() {
  for (const [name, file] of Object.entries(HOSTS)) {
    if (existsSync(file)) return name;
  }
  return '';
}

function buildHooks() {
  // --experimental-strip-types 是必需的：源码是 .ts，Node 靠它直接跑。
  // 路径可能含空格（Windows 用户名），双引号必须；反斜杠原样保留给宿主。
  const command = `node --experimental-strip-types "${HOOK_ENTRY}"`;
  const entry = () => [{ hooks: [{ type: 'command', command, timeout: 5 }] }];
  return { Stop: entry(), UserPromptSubmit: entry() };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));

  const hostName = opts.host || detectHost();
  if (!hostName || !HOSTS[hostName]) {
    console.error(`无法确定宿主。已知：${Object.keys(HOSTS).join(' / ')}`);
    console.error('请用 --host <name> 显式指定。');
    process.exit(1);
  }
  const file = HOSTS[hostName];

  if (!existsSync(file)) {
    console.error(`设置文件不存在：${file}`);
    console.error('请先在对应宿主里跑一次，让它生成默认配置。');
    process.exit(1);
  }

  const raw = readFileSync(file, 'utf8');
  let p;
  try {
    p = JSON.parse(raw);
  } catch {
    console.error(`设置文件不是合法 JSON，拒绝改动：${file}`);
    process.exit(1);
  }

  // ------------------------------------------------------------ remove
  if (opts.remove) {
    if (!p.hooks) {
      console.log(`没有 hooks，无需移除（${file}）`);
      return;
    }
    delete p.hooks;
    writeFileSync(file, `${JSON.stringify(p, null, 2)}\n`, 'utf8');
    console.log(`OK 已移除 hooks：${file}`);
    return;
  }

  // ------------------------------------------------------------ install
  const hooks = buildHooks();

  if (opts.print) {
    console.log(`宿主=${hostName}  文件=${file}`);
    console.log(JSON.stringify({ hooks }, null, 2));
    return;
  }

  if (p.hooks && !opts.force) {
    // 已有钩子：默认不覆盖。这是刻意的 —— 见文件头「为什么默认拒绝覆盖」。
    console.error(`ABORT: ${file} 里已有 hooks，需人工确认后再合并。`);
    console.error('确认要用 wbm 覆盖（会丢掉原有钩子）就加 --force。');
    console.error('原有内容：');
    console.error(JSON.stringify(p.hooks, null, 2));
    process.exit(2);
  }

  // 覆盖前留档。时间戳用本地时间，便于和用户操作对上。
  const stamp = new Date()
    .toISOString()
    .replace(/[-:T]/g, '')
    .slice(0, 14);
  const backup = `${file}.bak-wbm-${stamp}`;
  copyFileSync(file, backup);

  p.hooks = hooks;
  writeFileSync(file, `${JSON.stringify(p, null, 2)}\n`, 'utf8');

  console.log(`OK 已写入 ${file}`);
  console.log(`备份：${backup}`);
  console.log(`钩子入口：${HOOK_ENTRY}`);
  console.log(JSON.stringify(hooks, null, 2));
}

main();
