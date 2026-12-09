/**
 * M7 钩子专项。
 *
 * 钩子是这个系统里**唯一**允许「主动」的地方，也是唯一能让会话停不下来的地方。
 * 所以这里的测试重点不是「功能通不通」，而是**两道闸门守不守得住**：
 *
 * 1. 预算：最多续 N 轮，到顶必须放手
 * 2. 空闲：连续 M 轮待办没变，判定卡住，放手
 *
 * 外加一条同等重要的：**钩子永远不能把自己的失败变成用户的报错**。
 * 每一条异常路径都必须以 exit 0 收场。
 */
process.env.WBM_PORT_BASE = String(49221);

import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GateRuntime } from '../src/gate/runtime.ts';
import { GateClient } from '../src/client/http.ts';
import { FakeClock } from '../src/core/clock.ts';
import {
  decide,
  readState,
  writeState,
  MAX_ROUNDS,
  MAX_IDLE_ROUNDS,
  type HookState,
} from '../src/hook/budget.ts';
import {
  runHook,
  wantsTakeover,
  renderStopContext,
  shortSessionTag,
  cliPrefix,
  HOOK_BUDGET_MS,
} from '../src/hook/main.ts';
import { mePath } from '../src/core/paths.ts';
import { readFile } from 'node:fs/promises';

const homes: string[] = [];
const runtimes: GateRuntime[] = [];

afterEach(async () => {
  for (const rt of runtimes.splice(0)) await rt.stop('afterEach').catch(() => {});
});

after(async () => {
  for (const h of homes.splice(0)) await rm(h, { recursive: true, force: true }).catch(() => {});
});

async function mkHome(tag: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), `${tag}-`));
  homes.push(d);
  return d;
}

interface Rig {
  rt: GateRuntime;
  c: GateClient;
  clock: FakeClock;
  home: string;
  worker: string;
  /** 造一条待裁决的 ask，返回 id */
  ask: (subject?: string) => Promise<string>;
}

/**
 * 起 Gate，并**先让一个 Manager 上任**。
 *
 * 这一步不能省：没有 Manager 在线时，ask 会立刻 `manager-offline` 兜底、
 * 直接进 expired，压根不会留在 pending 里 —— 钩子自然也就无事可做。
 * 而钩子的真实场景恰恰是「Manager 已在任、但这一轮说完了」。
 */
async function rig(tag: string): Promise<Rig> {
  const h = await mkHome(tag);
  const clock = new FakeClock();
  const prev = process.env.WBM_HOME;
  process.env.WBM_HOME = h;
  const rt = new GateRuntime({ log: () => {}, clock });
  try {
    const r = await rt.start();
    assert.equal(r.ok, true, `启动失败：${JSON.stringify(r)}`);
  } finally {
    if (prev === undefined) delete process.env.WBM_HOME;
    else process.env.WBM_HOME = prev;
  }
  runtimes.push(rt);

  const c = new GateClient(rt.endpoint!);
  const jw = await c.post<{ session: { id: string } }>('/join', { name: `${tag}-w`, kind: 'worker' });
  assert.equal(jw.ok, true);
  const worker = jw.ok ? jw.data.session.id : '';

  const jm = await c.post<{ session: { id: string } }>('/join', { name: `${tag}-m`, kind: 'manager' });
  assert.equal(jm.ok, true);
  const mgr = jm.ok ? jm.data.session.id : '';
  const cl = await c.post('/claim', { session: mgr });
  assert.equal(cl.ok, true, `claim 失败：${JSON.stringify(cl)}`);

  let n = 0;
  const ask = async (subject?: string): Promise<string> => {
    n += 1;
    const r = await c.post<{ id: string; status: string }>('/send', {
      from: worker,
      subject: subject ?? `需要裁决 ${n}`,
      body: subject ?? `需要裁决 ${n}`,
      level: 'high',
      toManager: true,
      type: 'ask',
    });
    assert.equal(r.ok, true, `send 失败：${JSON.stringify(r)}`);
    // 必须真的挂起。变成 expired 说明 Manager 没上任，后面的断言全是假的。
    assert.equal(
      r.ok ? r.data.status : '',
      'pending',
      `ask 应停在 pending，实际 ${r.ok ? r.data.status : '?'}`,
    );
    return r.ok ? r.data.id : '';
  };

  return { rt, c, clock, home: h, worker, ask };
}

/** 构造一个干净状态。 */
function st(o: Partial<HookState> = {}): HookState {
  return { rounds: 0, idleRounds: 0, seenIds: [], sessionId: 's1', lastAt: 0, ...o };
}

// ---------------------------------------------------------------- 预算纯函数

test('1. 没有待办 → 不续轮，且计数归零', () => {
  const { decision, next } = decide(st({ rounds: 5, idleRounds: 2, seenIds: ['a'] }), []);
  assert.equal(decision.kind, 'idle');
  assert.equal(next.rounds, 0, '计数必须归零，否则下次 Manager 继承上次额度');
  assert.equal(next.idleRounds, 0);
  assert.deepEqual(next.seenIds, []);
});

test('2. 有待办 → 续轮，计数递增', () => {
  const { decision, next } = decide(st(), ['m1', 'm2']);
  assert.equal(decision.kind, 'continue');
  if (decision.kind === 'continue') {
    assert.equal(decision.rounds, 1);
    assert.equal(decision.remainingRounds, MAX_ROUNDS - 1);
  }
  assert.equal(next.rounds, 1);
  assert.deepEqual(next.seenIds, ['m1', 'm2']);
});

test('3. 待办持续变化 → 不受空闲判定影响，直到预算耗尽', () => {
  let s = st();
  let sawStop = false;
  for (let i = 0; i < MAX_ROUNDS + 2; i++) {
    // 每轮换一批 id，模拟「一直在推进」
    const { decision, next } = decide(s, [`m${i}`]);
    if (decision.kind === 'stop') {
      assert.equal(decision.reason, 'budget-exhausted', '有进展就不该判空转');
      sawStop = true;
      break;
    }
    s = next;
  }
  assert.equal(sawStop, true, `续了 ${MAX_ROUNDS} 轮之后必须停`);
});

test('4. 待办一直没变 → 连续 M 轮后判卡住（早于预算耗尽）', () => {
  let s = st();
  const same = ['m1', 'm2'];
  let stopped: string | null = null;
  for (let i = 0; i < MAX_ROUNDS; i++) {
    const { decision, next } = decide(s, same);
    if (decision.kind === 'stop') {
      stopped = decision.reason;
      break;
    }
    s = next;
  }
  assert.equal(stopped, 'no-progress', '同一批待办连续出现，说明 Manager 空转');
  assert.ok(MAX_IDLE_ROUNDS < MAX_ROUNDS, '空闲闸门必须先于预算闸门生效才有意义');
});

test('5. 待办变化会重置空闲计数（不会把「慢但有效」误判成卡住）', () => {
  let s = st();
  // 每 3 轮有一轮变化，空闲计数不断被打断，于是永远到不了阈值
  const seq = [['a'], ['a'], ['a', 'b'], ['a', 'b'], ['a', 'b'], ['a', 'b', 'c'], ['a', 'b', 'c'], ['a', 'b', 'c']];
  let stopped = false;
  for (const ids of seq) {
    const { decision, next } = decide(s, ids);
    if (decision.kind === 'stop') {
      stopped = true;
      break;
    }
    s = next;
  }
  assert.equal(stopped, false, '中途有变化就必须重新计数，不能累计');
});

test('6. 换了 Manager 会话 → 预算是新的，不继承上一个会话的额度', async () => {
  const h = await mkHome('t6');
  await writeState(h, { rounds: MAX_ROUNDS, idleRounds: 0, seenIds: ['a'], sessionId: 'old', lastAt: 0 });
  const fresh = await readState(h, 'new');
  assert.equal(fresh.rounds, 0, '换人必须重置，否则新 Manager 一上任就没额度了');
  assert.deepEqual(fresh.seenIds, []);
});

test('7. 状态文件坏掉 → 返回干净状态，不抛错', async () => {
  const h = await mkHome('t7');
  await writeState(h, st()); // 先建目录
  const { writeFile } = await import('node:fs/promises');
  const { budgetPath } = await import('../src/hook/budget.ts');
  await writeFile(budgetPath(h), '{ 这不是 json', 'utf8');
  const s = await readState(h, 's1');
  assert.equal(s.rounds, 0);
  assert.deepEqual(s.seenIds, []);
});

// ---------------------------------------------------------------- 接管意图

test('8. 认出「你来管着」这类说法', () => {
  for (const p of ['你来管着', '接下来你负责裁决', '你接管一下', '当管理者吧', 'you are the manager']) {
    assert.equal(wantsTakeover(p), true, `应识别：${p}`);
  }
});

test('9. 否定句不能误判成接管', () => {
  for (const p of ['不用你管', '别接管这个', '不需要你裁决', 'don\'t you manage this']) {
    assert.equal(wantsTakeover(p), false, `不该识别：${p}`);
  }
});

test('10. 普通对话不触发接管（误判会让会话莫名变成 Manager）', () => {
  for (const p of ['帮我改个 bug', '看看这个文件', '', '    ', '跑一下测试']) {
    assert.equal(wantsTakeover(p), false, `不该识别：${JSON.stringify(p)}`);
  }
});

// ---------------------------------------------------------- 会话显示名

test('10b. 同批启动的宿主会话不能撞名（ULID 前 6 位是时间戳）', () => {
  // 实测四格会话时踩到：两个 Manager 在 status 里都叫 hook-01a25a，分不清谁是谁。
  // ULID 前 6 位编码毫秒级时间高位，同一秒起的会话必然相同。
  const a = '01a25ae1-1ada-7256-92e2-fcc566326413';
  const b = '01a25add-2ed0-77e9-824e-0369d1385f07';
  assert.notEqual(shortSessionTag(a), shortSessionTag(b), '同一批次的两个会话必须能区分');
  assert.equal(shortSessionTag(a), '326413');
  assert.equal(shortSessionTag(b), '385f07');
});

test('10c. 人起的短名原样保留，不被切碎', () => {
  for (const n of ['pane-m', 'mgr', 'abc', 'a-b']) {
    assert.equal(shortSessionTag(n), n, `不该截断：${n}`);
  }
  assert.equal(shortSessionTag(''), 'local', '空值要有兜底');
  assert.equal(shortSessionTag('   '), 'local', '空白也要有兜底');
});

// ---------------------------------------------------------------- 注入文本

test('10d. 注入的命令必须能直接跑（技能目录不在 PATH 上）', () => {
  // 这条是实打实的坑：钩子原本注入 `wbm inbox`，而 `wbm` 只是 bin/wbm.ts 的
  // 期望命令名，既没装全局命令、技能目录也不在 PATH 里。模型照抄就 command not found，
  // 用户看到 AI 报「找不到 wbm」会以为是插件坏了。
  const cli = cliPrefix('/x/.workbuddy/skills/wbm/bin/wbm-hook.ts');
  assert.match(cli, /wbm\.ts"?$/, '必须指向真实 CLI 入口');
  assert.doesNotMatch(cli, /wbm-hook/, '别把钩子入口当 CLI 用');
  assert.match(cli, /^node /, 'node 一定在 PATH 上，用它当解释器最稳');
});

test('10e. 反推失败时退回 wbm，不塞一个错的绝对路径', () => {
  // 入口名不是预期的形态（比如被包了一层 wrapper）时，宁可给个可能不存在的
  // `wbm`，也不要在提示里写死一条明显错误的路径 —— 后者会让模型困惑更久。
  assert.equal(cliPrefix(''), 'wbm');
  assert.equal(cliPrefix('/usr/local/bin/something-else'), 'wbm');
});

test('10f. 注入文案里不能出现裸的 `wbm ` 命令', () => {
  // 守门断言：将来有人改文案时又写成 `wbm inbox`，这里会红。
  const text = renderStopContext(
    {
      items: [{ id: 'm_1', level: 'high', subject: 'x', remainingMs: null, correlId: null, advice: null }],
      escalated: [],
      suggestedConcurrency: 1,
      earliestRemainingMs: null,
    },
    { rounds: 1, remainingRounds: 11, cli: 'node "/p/wbm.ts"' },
  );
  assert.match(text, /node "\/p\/wbm\.ts" adjudicate/);
  assert.doesNotMatch(text, /建议执行：wbm /, '不能注入裸命令名');
});

test('11. 注入文本含 id / 轮次 / 建议命令，Manager 不用自己算', () => {
  const text = renderStopContext(
    {
      items: [
        {
          id: 'm_12',
          level: 'high',
          subject: '数据库迁移是否可回滚？',
          remainingMs: 120_000,
          correlId: null,
          advice: '倾向 continue',
        },
      ],
      escalated: [{ id: 'm_09', level: 'critical', subject: '生产改配置', remainingMs: 420_000, reason: '涉及生产' }],
      suggestedConcurrency: 4,
      earliestRemainingMs: 120_000,
    },
    { rounds: 1, remainingRounds: 11 },
  );

  assert.match(text, /m_12/);
  assert.match(text, /1\/12/, '必须体现当前轮次，否则模型不知道预算还剩多少');
  assert.match(text, /adjudicate --batch --concurrency 4/);
  assert.match(text, /倾向 continue/, '建议要带上，Manager 少一次推理');
  assert.match(text, /m_09/, '已转人工的要点名，但不必它处理');
  assert.match(text, /最早一条只剩/);
});

test('12. 没有 escalated 时不该出现那一行（避免噪音）', () => {
  const text = renderStopContext(
    {
      items: [
        { id: 'm_1', level: 'low', subject: 'x', remainingMs: null, correlId: null, advice: null },
      ],
      escalated: [],
      suggestedConcurrency: 1,
      earliestRemainingMs: null,
    },
    { rounds: 1, remainingRounds: 11 },
  );
  assert.doesNotMatch(text, /已转人工/);
});

// ---------------------------------------------------------------- 端到端

test('13. Gate 不在时：安静退出，不抛错，不长时间阻塞', async () => {
  const h = await mkHome('t13');
  const t0 = Date.now();
  const out = await runHook(JSON.stringify({ hook_event_name: 'Stop' }), { home: h });
  const cost = Date.now() - t0;

  assert.equal(out.exit, 0);
  assert.equal(out.stdout, '');
  assert.ok(cost < HOOK_BUDGET_MS + 600, `钩子不该拖住会话，实际 ${cost}ms`);
});

test('14. stdin 不是 JSON → 安静 exit 0（不是我们的输入就当没看见）', async () => {
  const h = await mkHome('t14');
  for (const raw of ['', '   ', 'not json at all', '{"broken":']) {
    const out = await runHook(raw, { home: h });
    assert.equal(out.exit, 0, `输入 ${JSON.stringify(raw)} 应安静退出`);
    assert.equal(out.stdout, '');
  }
});

test('15. 有待办 → exit 2 且注入 stopReason', async () => {
  const g = await rig('t15');
  const id = await g.ask('生产库要不要回滚？');

  const out = await runHook(
    JSON.stringify({ hook_event_name: 'Stop', session_id: 'host-1' }),
    { home: g.home },
  );

  assert.equal(out.exit, 2, '有待办必须续轮，否则 Manager 收不到活');
  const body = JSON.parse(out.stdout) as { continue: boolean; stopReason: string };
  assert.equal(body.continue, false);
  assert.match(body.stopReason, new RegExp(id));
  assert.match(body.stopReason, /adjudicate/);
});

test('16. 没有待办 → exit 0，不续轮', async () => {
  const g = await rig('t16');
  const out = await runHook(
    JSON.stringify({ hook_event_name: 'Stop', session_id: 'host-2' }),
    { home: g.home },
  );
  assert.equal(out.exit, 0, '没活就该让会话正常结束');
  assert.equal(out.stdout, '');
});

test('17. 同一批待办连续出现 → 第 M 轮停止续命（不死循环）', async () => {
  const g = await rig('t17');
  await g.ask('这条一直没人判');

  const exits: number[] = [];
  for (let i = 0; i < MAX_IDLE_ROUNDS + 1; i++) {
    const out = await runHook(
      JSON.stringify({ hook_event_name: 'Stop', session_id: 'host-3' }),
      { home: g.home },
    );
    exits.push(out.exit);
  }

  assert.deepEqual(
    exits.slice(0, MAX_IDLE_ROUNDS),
    Array(MAX_IDLE_ROUNDS).fill(2),
    `前 ${MAX_IDLE_ROUNDS} 轮应续轮`,
  );
  assert.equal(exits[exits.length - 1], 0, '待办没变化就该收手，不能无限续');
});

test('18. 待办被处理后，下一次钩子立刻回到 exit 0', async () => {
  const g = await rig('t18');
  const id = await g.ask('会被答掉的');

  const first = await runHook(
    JSON.stringify({ hook_event_name: 'Stop', session_id: 'host-4' }),
    { home: g.home },
  );
  assert.equal(first.exit, 2);

  await g.c.post('/reply', { id, value: '批了', kind: 'reply', by: 'human' });

  const second = await runHook(
    JSON.stringify({ hook_event_name: 'Stop', session_id: 'host-4' }),
    { home: g.home },
  );
  assert.equal(second.exit, 0, '活干完了就该放手');
});

test('19. 钩子自己会 join（不依赖用户先手工 join）', async () => {
  const g = await rig('t19');
  // 此时 home/me 不存在
  const out = await runHook(
    JSON.stringify({ hook_event_name: 'Stop', session_id: 'host-5' }),
    { home: g.home },
  );
  assert.equal(out.exit, 0, '没有待办');

  const meRaw = await readFile(mePath(g.home, 'host-5'), 'utf8');
  const me = JSON.parse(meRaw) as { sessionId: string };
  assert.ok(me.sessionId, '钩子必须自己建会话，否则 Manager 上任前它什么都看不见');

  // 会话真的进了 Gate
  const st = await g.c.post<{ sessions: Array<{ id: string }> }>('/status', {});
  assert.ok(st.ok && st.data.sessions.some((s) => s.id === me.sessionId));
});

test('20. 同机多会话：me 文件按 session_id 隔离，不互相覆盖 token', async () => {
  const g = await rig('t20');

  const prev = process.env.WBM_SESSION;
  try {
    process.env.WBM_SESSION = 'host-A';
    await runHook(JSON.stringify({ hook_event_name: 'Stop' }), { home: g.home });
    const a = JSON.parse(await readFile(mePath(g.home, 'host-A'), 'utf8')) as { sessionId: string };

    process.env.WBM_SESSION = 'host-B';
    await runHook(JSON.stringify({ hook_event_name: 'Stop' }), { home: g.home });
    const b = JSON.parse(await readFile(mePath(g.home, 'host-B'), 'utf8')) as { sessionId: string };

    assert.notEqual(a.sessionId, b.sessionId, '两个宿主会话必须是两个 Gate 会话');
    assert.notEqual(
      mePath(g.home, 'host-A'),
      mePath(g.home, 'host-B'),
      '文件必须分开，否则 B 的 join 会覆盖 A 的凭证',
    );

    // A 的身份还在
    const aAgain = JSON.parse(await readFile(mePath(g.home, 'host-A'), 'utf8')) as {
      sessionId: string;
    };
    assert.equal(aAgain.sessionId, a.sessionId);
  } finally {
    if (prev === undefined) delete process.env.WBM_SESSION;
    else process.env.WBM_SESSION = prev;
  }
});

test('21. session_id 里的路径穿越字符不会逃出 home', async () => {
  const g = await rig('t21');
  const prev = process.env.WBM_SESSION;
  try {
    process.env.WBM_SESSION = '../../../etc/passwd';
    const p = mePath(g.home, '../../../etc/passwd');
    assert.ok(
      p.startsWith(g.home),
      `会话标识必须被收敛成安全文件名，实际路径 ${p}`,
    );
    assert.doesNotMatch(p, /\.\./);
  } finally {
    if (prev === undefined) delete process.env.WBM_SESSION;
    else process.env.WBM_SESSION = prev;
  }
});

test('22. 用户 prompt 要求接管 → 写入 token 并注入上下文', async () => {
  const g = await rig('t22');
  const out = await runHook(
    JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'host-6', prompt: '接下来你来管着' }),
    { home: g.home },
  );

  assert.equal(out.exit, 0, 'prompt 钩子不该拦输入');
  const body = JSON.parse(out.stdout) as {
    continue: boolean;
    hookSpecificOutput: { additionalContext: string };
  };
  assert.equal(body.continue, true);
  assert.match(body.hookSpecificOutput.additionalContext, /Manager/);
  assert.match(
    body.hookSpecificOutput.additionalContext,
    /不要把它读出来/,
    '注入文本必须警告不要把 token 吐出来',
  );

  const me = JSON.parse(await readFile(mePath(g.home, 'host-6'), 'utf8')) as { token?: string };
  assert.ok(me.token, 'claim 之后 token 必须落到本机会话文件');
  assert.doesNotMatch(out.stdout, new RegExp(me.token!), 'token 绝不能出现在注入文本里');
});

test('23. 普通 prompt 不接管，但会顺手续租（不掉权）', async () => {
  const g = await rig('t23');
  // 先接管
  await runHook(
    JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'host-7', prompt: '你来管着' }),
    { home: g.home },
  );
  const before = JSON.parse(await readFile(mePath(g.home, 'host-7'), 'utf8')) as {
    token: string;
    epoch: number;
  };

  // 之后每句话都只是普通对话
  const out = await runHook(
    JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'host-7', prompt: '帮我看看这个函数' }),
    { home: g.home },
  );
  assert.equal(out.exit, 0);
  assert.equal(out.stdout, '', '不是接管意图就不该注入任何东西');

  const st = await g.c.post<{ manager: { sessionId: string; epoch: number } | null }>('/status', {});
  assert.ok(st.ok);
  assert.equal(st.data.manager?.epoch, before.epoch, '续租不该换 epoch');
});

test('24. 未知事件 → 安静退出（不猜、不报错）', async () => {
  const g = await rig('t24');
  for (const ev of ['PreToolUse', 'SessionStart', 'Nonsense', '']) {
    const out = await runHook(JSON.stringify({ hook_event_name: ev }), { home: g.home });
    assert.equal(out.exit, 0, `事件 ${ev} 应安静放过`);
    assert.equal(out.stdout, '');
  }
});

test('25. 钩子全程只在 home 里写字，不碰别处', async () => {
  const g = await rig('t25');
  await g.ask('留个待办');
  await runHook(JSON.stringify({ hook_event_name: 'Stop', session_id: 'host-8' }), {
    home: g.home,
  });

  // 只看顶层：子目录里是什么由 journal / sessions 各自的实现决定，
  // 这个用例要守的是「有没有往 home 之外跑」，不是「文件叫什么」。
  const ALLOWED = new Set([
    'journal',
    'sessions',
    'me',
    'snapshot.json',
    'endpoint.json',
    'intent.json',
    'lock',
    'heartbeat',
    'policy.json',
    'gate.log',
    'hook-state.json',
    'starts.json',
  ]);

  const top = await readdir(g.home);
  const foreign = top.filter((f) => !ALLOWED.has(f));
  assert.deepEqual(foreign, [], `home 里出现了预期外的条目：${foreign.join(', ')}`);

  // sessions/ 下只能是会话文件，不能有别的
  if (top.includes('sessions')) {
    const inner = await readdir(join(g.home, 'sessions'));
    assert.ok(inner.length > 0, 'sessions/ 目录不该是空的');
    for (const f of inner) {
      assert.doesNotMatch(f, /[\\/]/, `会话文件名不该含路径分隔符：${f}`);
    }
  }
});
