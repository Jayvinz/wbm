/**
 * doctor 的判读逻辑 —— 守的是「别把正常当故障」。
 *
 * 这条来自一次真实的用户反馈：装完当天敲 `wbm doctor`，看到
 * 「发现 2 项异常」，于是以为装坏了。实际上什么都没坏 ——
 * L3 惰性设计下「Gate 没在跑」是**正常状态**，机器刚启动、还没被任何
 * 会话碰过时就是这样。把正常状态报成异常，比真的报错更糟：
 * 它会训练用户忽略 doctor 的输出。
 *
 * 所以这里要同时守住两个方向：
 * - 全新安装（从没启动过）→ 自检通过，退出码 0
 * - 真的有残留（endpoint 指向死端口 + 陈旧心跳）→ 必须报异常，且给处置办法
 *
 * 只守前者会把真故障也一起放过，那是更危险的错。
 */
process.env.WBM_PORT_BASE = String(49341);

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdDoctor } from '../src/cli/commands.ts';

const homes: string[] = [];
after(async () => {
  for (const h of homes.splice(0)) await rm(h, { recursive: true, force: true }).catch(() => {});
});

async function tmpHome(): Promise<string> {
  const h = await mkdtemp(join(tmpdir(), 'wbm-doctor-'));
  homes.push(h);
  return h;
}

/**
 * 直接调 cmdDoctor，避开子进程启动开销。
 *
 * 注意 home 的来源：`Straw` 只认 `--home` 参数和 `WBM_HOME` 环境变量，
 * 不认调用方透传的字段。所以这里必须走环境变量 —— 早先想当然写成
 * `{ home }` 传进 Parsed，结果 doctor 一直在读真实的 ~/.wbm，
 * 断言对着不相干的目录跑，三条全红。
 */
async function doctor(home: string) {
  const prev = process.env.WBM_HOME;
  process.env.WBM_HOME = home;
  try {
    const r = await cmdDoctor({ flags: new Map(), positional: [] });
    const line = (name: string) =>
      r.text.split('\n').find((l) => l.includes(` ${name} `) || l.includes(` ${name}  `)) ?? '';
    return { r, line };
  } finally {
    if (prev === undefined) delete process.env.WBM_HOME;
    else process.env.WBM_HOME = prev;
  }
}

test('doctor-1. 全新安装：Gate 从没启动过，必须报「通过」而不是异常', async () => {
  const h = await tmpHome();
  const { r, line } = await doctor(h);

  assert.equal(r.exit, 0, `全新安装不该返回非零：\n${r.text}`);
  assert.match(r.text, /自检通过/, `全新安装应通过：\n${r.text}`);

  // 这两条是最容易误报的：没启动过 ≠ 坏了
  assert.match(line('endpoint'), /✓/, '没启动过是正常状态，不该打 ✗');
  assert.match(line('heartbeat'), /✓/, '没启动过就没有心跳，不该打 ✗');
  assert.match(line('endpoint'), /惰性|正常/, '要说清为什么这不算异常');
});

test('doctor-2. 真残留（endpoint 指向死端口 + 陈旧心跳）必须报异常', async () => {
  const h = await tmpHome();
  // 造一个指向没人监听端口的 endpoint
  await writeFile(
    join(h, 'endpoint.json'),
    JSON.stringify({
      port: 49399,
      pid: 999_999,
      nonce: 'fake',
      version: '2.0.0',
      level: 'L3',
      startedAt: Date.now(),
    }),
  );
  // 心跳停在 10 分钟前
  await writeFile(join(h, 'heartbeat'), JSON.stringify({ ts: Date.now() - 600_000, pid: 999_999 }));

  const { r, line } = await doctor(h);

  assert.notEqual(r.exit, 0, `残留必须返回非零：\n${r.text}`);
  assert.match(r.text, /发现 \d+ 项异常/);
  assert.match(line('endpoint'), /✗/, '指向死端口却没报错，等于放过真故障');
  assert.match(line('heartbeat'), /✗/);
  // 报错要给出**能照做**的下一步，不能只说"坏了"
  assert.match(line('endpoint'), /restart/, '要指一条能用的路');
});

test('doctor-3. 残留但心跳还新鲜 → 判为「可能正在启动」，不给假警报的措辞', async () => {
  const h = await tmpHome();
  await writeFile(
    join(h, 'endpoint.json'),
    JSON.stringify({
      port: 49398,
      pid: 999_998,
      nonce: 'fake',
      version: '2.0.0',
      level: 'L3',
      startedAt: Date.now(),
    }),
  );
  // 心跳刚更新过：进程可能还活着，只是 HTTP 还没起
  await writeFile(join(h, 'heartbeat'), JSON.stringify({ ts: Date.now(), pid: 999_998 }));

  const { r, line } = await doctor(h);
  assert.match(line('endpoint'), /启动/, '心跳新鲜时应提示"可能正在启动"，而不是断言残留');
  assert.match(r.text, /heartbeat\s+.*新鲜/, '心跳应被判为新鲜');
});
