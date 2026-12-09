/**
 * `install-cli.mjs` 的回归。
 *
 * 这个脚本存在的理由很具体：`SKILL.md` 通篇写 `wbm inbox`，模型照着敲。
 * 如果命令装不上，文档里的每一条都是假的。所以这里要守的不是「文件写出来了」，
 * 而是「写出来的东西真能跑」。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
const SCRIPT = join(REPO, 'scripts', 'install-cli.mjs');
const CLI = join(REPO, 'bin', 'wbm.ts');

const dirs: string[] = [];
after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true }).catch(() => {});
});

async function tmpDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'wbm-cli-'));
  dirs.push(d);
  return d;
}

function run(args: string[], opts: { cwd?: string } = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: opts.cwd ?? REPO,
    encoding: 'utf8',
    timeout: 20_000,
  });
}

test('cli-1. 装进指定目录，生成的启动器指向真实 CLI', async () => {
  const d = await tmpDir();
  const r = run(['--dir', d]);
  assert.equal(r.status, 0, `安装失败：${r.stderr}`);

  const sh = await readFile(join(d, 'wbm'), 'utf8');
  assert.match(sh, /^#!\/bin\/sh/, '必须是 sh 脚本，才能被 exec 直接跑');
  assert.ok(sh.includes(CLI), '路径要写全，技能目录不在 PATH 上');
  assert.match(sh, /exec node /, '不 exec 的话 Ctrl-C 信号传不到 CLI');
  assert.match(sh, /"\$@"/, '参数必须透传');

  // Windows 上必须有 .cmd：cmd 和 PowerShell 都不认无扩展名的 sh 脚本
  if (process.platform === 'win32') {
    const cmd = await readFile(join(d, 'wbm.cmd'), 'utf8');
    assert.ok(cmd.includes(CLI));
    assert.match(cmd, /%\*/, 'cmd 里透传参数只能用 %*');
  }
});

test('cli-2. 生成的文件可执行（不只是写出来）', async (t) => {
  if (process.platform === 'win32') {
    // Windows 上执行权限位没有意义，靠 .cmd 关联。这里验证的是
    // 「用 sh 起这个脚本能不能通」—— 那正是 Git Bash 里的实际路径。
    const d = await tmpDir();
    assert.equal(run(['--dir', d]).status, 0);
    const r = spawnSync('sh', [join(d, 'wbm'), '--help'], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    if (r.error) return t.skip('本机没有 sh，跳过');
    assert.equal(r.status, 0, `启动器跑不起来：${r.stderr}`);
    assert.match(r.stdout, /多会话消息闸门/, '--help 要能出帮助');
    return;
  }

  const d = await tmpDir();
  assert.equal(run(['--dir', d]).status, 0);
  const s = await stat(join(d, 'wbm'));
  assert.ok(s.mode & 0o100, '必须有执行位');
});

test('cli-3. --print 只打印不落盘', async () => {
  const d = await tmpDir();
  const r = run(['--dir', d, '--print']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /exec node/);
  await assert.rejects(stat(join(d, 'wbm')), '不该往磁盘写东西');
});

test('cli-4. 卸载只删自己生成的，不碰同名的用户文件', async () => {
  const d = await tmpDir();
  assert.equal(run(['--dir', d]).status, 0);

  // 用户自己的同名脚本：不能被误删
  const foreign = join(d, 'wbm.cmd');
  await writeFile(foreign, '@echo off\r\necho 我自己写的\r\n');

  const r = run(['--dir', d, '--remove']);
  assert.equal(r.status, 0, `卸载失败：${r.stderr}`);

  // sh 那份是本插件的，应该没了
  await assert.rejects(stat(join(d, 'wbm')));
  // cmd 那份已被用户覆盖，必须留着
  const still = await readFile(foreign, 'utf8');
  assert.match(still, /我自己写的/, '不能删掉用户的东西');
});

test('cli-5. 目录不存在时自建，不报错', async () => {
  const d = await tmpDir();
  const nested = join(d, 'a', 'b', 'bin');
  const r = run(['--dir', nested]);
  assert.equal(r.status, 0, `该自动建目录：${r.stderr}`);
  const sh = await readFile(join(nested, 'wbm'), 'utf8');
  assert.ok(sh.includes(CLI));
});
