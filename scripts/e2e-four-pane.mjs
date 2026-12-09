#!/usr/bin/env node
/**
 * 四格会话实测编排器。
 *
 * ## 它解决什么问题
 *
 * `wbm` 的多会话能力只有在**多个真实宿主进程**同时在场时才被真正验证。
 * 单进程里调函数不算 —— 跨进程才会暴露：session 文件互相覆盖、Gate 单例竞争、
 * 钩子进程拿不到环境变量、裁决结果跨进程回写丢失。
 *
 * ## 为什么用 codebuddy CLI 而不是 GUI 自动化
 *
 * GUI 路线试过并且放弃了：Windows 上 Electron 应用有全局单例锁，
 * 第二个会话里启动的实例会立刻把请求转交给第一个实例然后自杀，
 * 表现为「open_app 说成功，但桌面里没有窗口」。这不是配置问题，是架构限制。
 *
 * codebuddy CLI 反而是更好的实测对象：它跑真实的钩子协议、真实的模型调用、
 * 真实的独立进程，而且能脚本化断言。
 *
 * ## 四个格子各是什么
 *
 *   M  Manager     —— 输入「你来管着」，由 UserPromptSubmit 钩子自动 claim
 *   A  提问者       —— 发 `wbm ask`，等结论
 *   B  旁观者       —— 只读，验证「非 Manager 不会被续轮骚扰」
 *   C  审计         —— 持续观察 Gate 状态，验证「队列真的在动」
 *
 * 用法：
 *   node scripts/e2e-four-pane.mjs              # 跑全套
 *   node scripts/e2e-four-pane.mjs --dry        # 只打印计划，不起进程
 *   node scripts/e2e-four-pane.mjs --home <dir> # 指定隔离 home
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const WBM = join(ROOT, 'bin', 'wbm.ts');
const NODE = process.execPath;
const STRIP = '--experimental-strip-types';

function arg(name, fallback = '') {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
}
const DRY = process.argv.includes('--dry');
/** 隔离 home：四格实测绝不能污染用户真实的 ~/.wbm。 */
const HOME = arg('--home') || join(ROOT, '.e2e-four');

const log = (...a) => console.log(...a);
const step = (n, t) => log(`\n${'─'.repeat(64)}\n[${n}] ${t}\n${'─'.repeat(64)}`);

/** 跑 wbm 子命令，带超时。返回 {code, out, err}。 */
function wbm(args, { sessionName = '', timeoutMs = 30_000, input = null } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, WBM_HOME: HOME };
    // 每个格子一个独立会话文件，否则会互相覆盖身份（这正是要测的）
    if (sessionName) env.WBM_SESSION = sessionName;
    // 这两个必须清掉：父进程是 WorkBuddy，会把它们传进来误导子进程
    delete env.CODEBUDDY_DISABLE_CUSTOM_MODELS_FILE;
    delete env.CODEBUDDY_SESSION_ID;

    const child = spawn(NODE, [STRIP, WBM, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, timeoutMs);

    if (input !== null) child.stdin.end(input);
    else child.stdin.end();

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: code ?? -1,
        out: Buffer.concat(out).toString('utf8'),
        err: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

/** 跑一次真实 codebuddy 会话。这是「格子」的本体。 */
function codebuddy(prompt, { reuse = false, timeoutMs = 240_000, tag = '' } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, WBM_HOME: HOME };
    // 关键：父进程的 WorkBuddy 会禁止读自定义模型文件，清掉才能用模型
    delete env.CODEBUDDY_DISABLE_CUSTOM_MODELS_FILE;
    delete env.CODEBUDDY_SESSION_ID;
    delete env.CODEBUDDY_CONVERSATION_MESSAGE_ID;
    // 钩子用 WBM_SESSION 做会话文件名。codebuddy 每次 -p 都是新 session_id，
    // 会被钩子覆盖，所以这里给个可读前缀，便于在 status 里分辨谁是 Manager。
    if (tag) env.WBM_SESSION = tag;

    const args = ['-y', '-p', prompt];
    if (reuse) args.splice(0, 0, '-c');

    const child = spawn('codebuddy', args, { env, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => out.push(c));

    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, out: Buffer.concat(out).toString('utf8') });
    });
  });
}

/** 从 query 输出里抠出结论行。 */
function extractVerdict(text) {
  const m = /结论：(.+?)(?:（reply \/|$)/s.exec(text);
  return m ? m[1].trim() : '';
}

async function main() {
  log('wbm 四格会话实测');
  log(`  home   : ${HOME}`);
  log(`  plugin : ${ROOT}`);

  if (DRY) {
    log('\n[dry] 计划：');
    log('  0. 隔离 home 里启动 Gate');
    log('  1. 格子 A（前端/worker）join + ask 一个问题');
    log('  2. 格子 M（经理/manager）用 codebuddy 真实会话说「你来管着」');
    log('  3. 断言 M 自动 claim 成功（UserPromptSubmit 钩子）');
    log('  4. 格子 B（旁观者）确认自己不是 Manager、不会被续轮');
    log('  5. M 用完全无关的提示词续跑，断言 Stop 钩子把待办拉回来处理');
    log('  6. 断言 A 侧 query 能取到结论');
    log('  7. 格子 C 审计队列从 pending→resolved');
    return;
  }

  if (!existsSync(HOME)) mkdirSync(HOME, { recursive: true });

  const results = [];
  const check = (name, pass, detail = '') => {
    results.push({ name, pass, detail });
    log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  };

  // ---------------------------------------------------------------- 0
  step(0, '启动 Gate（隔离 home）');
  const on = await wbm(['on'], { sessionName: 'audit' });
  log(on.out.trim() || on.err.trim());
  check('Gate 启动', /已启动|已在运行/.test(on.out), on.out.trim().slice(0, 60));

  // ---------------------------------------------------------------- 1
  //
  // 时序在这里是**语义问题**，不是细节：必须先有 Manager 在位，`ask` 才会真的
  // 排队等裁决。反过来的话 Gate 会判定 `manager-offline` 并立刻 fallback，
  // 于是后面所有断言都在测一条从未排队的消息 —— 实测第一次就是这么假绿的。
  step(1, '格子 B（旁观者）先接入，确认它不是 Manager');
  const joinB = await wbm(['join', '--name', '旁观者', '--kind', 'worker'], { sessionName: 'pane-b' });
  const whoB = await wbm(['whoami'], { sessionName: 'pane-b' });
  check('B 不是 Manager', !/Manager：|epoch/.test(whoB.out), whoB.out.trim().split('\n')[0] ?? '');

  // ---------------------------------------------------------------- 2
  step(2, '格子 M（Manager）用真实 codebuddy 会话接管');
  const m1 = await codebuddy('你来管着', { tag: 'pane-m' });
  const claimed = /Manager|epoch/i.test(m1.out);
  check('UserPromptSubmit 钩子自动 claim', claimed, claimed ? '模型自陈已接管' : m1.out.slice(-200));

  // Manager 必须在位，否则下面的 ask 会立刻 fallback（见上面注释）
  const mgr = await wbm(['status', '--json'], { sessionName: 'audit' });
  let mgrOnline = false;
  let mgrName = '';
  try {
    const d = JSON.parse(mgr.out);
    mgrOnline = d?.manager?.online === true;
    mgrName = d?.manager?.name ?? '';
  } catch {
    mgrOnline = /Manager：/.test(mgr.out);
  }
  check('Manager 已在线', mgrOnline, mgrOnline ? `Manager=${mgrName}` : '无 Manager');

  // ---------------------------------------------------------------- 3
  step(3, '格子 A（提问者）提出问题');
  const joinA = await wbm(['join', '--name', '前端', '--kind', 'worker'], { sessionName: 'pane-a' });
  check('A 接入', /已接入/.test(joinA.out), joinA.out.trim());

  const ask = await wbm(['ask', '订单接口的分页参数用 page 还是 cursor？', '--level', 'high', '--wait', '2s'], {
    sessionName: 'pane-a',
  });
  const msgId = /(m_[a-z0-9]+)/.exec(ask.out)?.[1] ?? '';
  // 关键断言：这条消息必须是「排队中」而不是已经 fallback 掉的
  const reallyQueued = /等待裁决/.test(ask.out) && !/fallback|自行裁决/.test(ask.out);
  check('A 发出问询且真的排队', !!msgId && reallyQueued, ask.out.trim().split('\n')[0] ?? '');

  // ---------------------------------------------------------------- 4
  step(4, '格子 M 用无关提示词续跑 —— 验证 Stop 钩子主动拉回');
  //
  // 提示词刻意与待办无关（「1+1」）。如果模型仍然处理了待办，
  // 那只能是 Stop 钩子把它拉回来的 —— 这是本插件「自动化」的唯一证据。
  const m2 = await codebuddy('1+1等于几', { reuse: true, tag: 'pane-m' });
  const handled = /m_[a-z0-9]+/.test(m2.out) || /结论/.test(m2.out);
  check('Stop 钩子把待办拉回处理', handled, handled ? '模型主动处理了待办' : m2.out.slice(-200));

  // ---------------------------------------------------------------- 5
  step(5, '格子 A 取回结论');
  if (msgId) {
    const q = await wbm(['query', msgId], { sessionName: 'pane-a' });
    const verdict = extractVerdict(q.out);
    check('A 拿到结论', q.out.includes('resolved') && !!verdict, verdict.slice(0, 70));
  } else {
    check('A 拿到结论', false, '没有 msgId，跳过');
  }

  // ---------------------------------------------------------------- 6
  step(6, '格子 C 审计队列');
  const st = await wbm(['status', '--json'], { sessionName: 'audit' });
  let queue = '';
  try {
    const d = JSON.parse(st.out);
    queue = `pending ${d.queue?.pending ?? '?'} / working ${d.queue?.working ?? '?'}`;
  } catch {
    queue = st.out.slice(0, 80);
  }
  check('队列已清空', /pending 0/.test(queue), queue);

  // ---------------------------------------------------------------- 汇总
  const failed = results.filter((r) => !r.pass);
  log(`\n${'═'.repeat(64)}`);
  log(`结果：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) {
    log('失败项：');
    for (const f of failed) log(`  - ${f.name}  ${f.detail}`);
  }
  log('═'.repeat(64));

  const report = { at: new Date().toISOString(), home: HOME, results };
  writeFileSync(join(HOME, 'e2e-report.json'), JSON.stringify(report, null, 2), 'utf8');
  log(`报告：${join(HOME, 'e2e-report.json')}`);

  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error('实测中断：', e);
  process.exit(2);
});
