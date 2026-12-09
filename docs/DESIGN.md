# wbm 设计（Node + TypeScript · 全新实现）

> 本文是唯一权威设计。旧 Python 实现不作为参考基线，只在 §1 复盘其失败根因。
> 状态：设计定稿，待实现。技术栈 Node ≥ 20 + TypeScript，零运行时依赖分发。

---

## 0. 一句话与边界

wbm 是一个**多 agent 会话的消息中枢 + 裁决兜底**的标准 skill：

- 所有跨会话通信经由一个常驻的 Gate 进程，**不存在会话间直连**
- 会话通过 CLI 收发消息，可短等待也可离场后再取
- 无人裁决时，Gate 有**确定的**兜底结论，不是"等着"
- 任何环节都不存在无限等待；坏环境下降级但不崩

做三件事：Gate 常驻进程、CLI 客户端、SKILL.md（自然语言驱动）。

不做两件事：**不做 P2P**、**不做"必须有人在场才能工作"**。

除 Web 面板外，用户侧没有任何"界面"——只有自然语言和命令。

---

## 1. 旧实现为什么必须重写

不是实现瑕疵，是机制错误。每条给出新方案的对策，实现时逐条对照。

| # | 现象 | 真实根因 | 新方案对策 |
|---|------|----------|-----------|
| 1 | 守护进程"用一会就没了" | 裸 `Popen` 拉起，**随机端口**（`--port 0`）。进程其实还活着，只是端口变了；下一个会话连旧端口失败，判定"没起"，再拉一个。多个会话各自拉 → 雪崩重启（实测日志 6 条 listening / 6 个端口） | 固定端口 + endpoint 文件 + 单例抢占 + 服务化托管（§3） |
| 2 | `down` 关不掉 | `down` 只是 `taskkill`，没有持久化"用户希望它停"这个**意图**；任何自愈逻辑都会把它拉回来 | `intent.json` 的 `enabled` 位：关 = 声明意图，不是杀进程（§3.6） |
| 3 | 裁决靠活连接送达 | ask 的结果挂在内存 condition 上，会话断开即丢，重连后无从得知 | 消息落 journal，receiver 凭 cursor 重放（§11） |
| 4 | 全量 JSON 重写 | 每次状态变更重写整个 `state.json`，进程被杀即全丢 | append-only journal + 批量 fsync + 周期快照 |
| 5 | "谁是 Manager"靠推断 | 用 `last_seen` 猜活跃，谁最近说话谁是 | 显式租约 + 单调 epoch + 可测量的 `expiresAt` |
| 6 | 身份自我声明 | 任何会话都能自称 manager 调 `/answer` | Gate 校验租约 token（不只是 epoch，epoch 是公开的） |
| 7 | 策略散落在钩子里 | 钩子里的 Python 逻辑无法单测，改一处不知影响谁 | policy engine 收进 Gate，纯函数，可单测 |
| 8 | critical 永远等人工 | 用"卡死"避免"误放行"，是更严重的失败 | 有限 deadline → `resolution{kind:fallback, value:halt}`（§5.4） |
| 9 | 钩子阻塞会话 | 钩子内同步等消息，网络慢时整个会话卡住 | 钩子只做**有界**注入，超时即放弃本轮（§9.2） |

---

## 2. 设计公理

实现必须满足的不变式，测试逐条断言（§13）。

**I1 唯一中枢** — 任何跨会话消息必过 Gate。代码中不存在"把 A 的地址交给 B"的路径。

**I2 永不沉默** — `requiresReply: true` 的消息，终态必然有 `resolution`。四种来源之一：`reply` / `self` / `fallback` / `policy`。不存在"没人回就永远挂着"。

**I3 永不无限等待** — 每个 `requiresReply` 都有有限 `deadline`。任何 `await` / `sleep` / 网络调用都必须带超时（§5.6）。

**I4 至少一次投递** — 消息先落盘再回 ACK。接收方离线不丢，上线按 cursor 取。

**I5 幂等** — 同 `id` 重复投递/重复裁决不产生二次副作用。裁决是"第一次生效"，后续返回同一 resolution 而非报错。

**I6 单例** — 任一时刻最多一个 Gate 持有租约锁。第二个实例必须自己退出，不能"两个都在跑"。

**I7 意图优先于自愈** — 用户显式关闭后，任何自愈/服务管理器/钩子都不得拉起。

**I8 劣化不停服** — 局部故障（磁盘只读、SSE 断、时钟跳变）降级处理，不整体退出。

---

## 3. 进程模型与常驻

### 3.1 三个角色

```
┌─────────────┐   HTTP + SSE    ┌──────────────────────┐
│  Client     │ ◄─────────────► │  Gate（常驻，单例）   │
│  （CLI/钩子）│                 │  ┌────────────────┐  │
│  短命，随用随起│                │  │ router         │  │
└─────────────┘                 │  │ policy engine  │  │
                                │  │ fallback       │  │
┌─────────────┐                 │  │ timers         │  │
│  Supervisor │ ── 拉起/重启 ──► │  │ journal        │  │
│ 服务管理器/guardian              │  └────────────────┘  │
└─────────────┘                 └──────────────────────┘
```

- **Client**：会话内调用，几十毫秒级退出。不持有状态，不假设 Gate 在。
- **Gate**：唯一常驻进程，持有全部状态与决策权。
- **Supervisor**：Gate 的生死由它管，不由 Client 管。这是 v1 最大的架构错误——**让 Client 负责拉起常驻进程，必然在并发下雪崩**。

### 3.2 为什么裸进程保不住

必须承认的现实（不是理论）：

1. **父进程退出带走** — Windows 作业对象、POSIX 进程组，任一环节没脱离就会被一起收走
2. **console 关闭信号** — 用户关终端，`CTRL_CLOSE` 广播到同 console 的进程
3. **崩溃无人重启** — 未捕获异常、OOM、端口被抢
4. **系统睡眠/休眠** — 休眠后 socket 半死，`connect` 仍成功但请求超时
5. **随机端口导致"看起来死了"** — 最隐蔽的一条，v1 就栽在这里

前四条靠 Supervisor 解决，第五条靠固定端口解决。

### 3.3 三级常驻策略（自动选优）

启动时探测环境，选当前可用的最高级别，并把级别写进 `gate.info`，`wbm status` 如实展示。

| 级别 | 机制 | 前提 | 保证 |
|------|------|------|------|
| **L1 服务化** | Windows 计划任务（`ONLOGON` + `RestartOnFailure`）／ macOS LaunchAgent（`KeepAlive`）／ Linux `systemd --user`（`Restart=always`） | 有对应用户级服务管理器 | 登录后自动起、崩溃自动重启、无终端依赖 |
| **L2 互保** | `gate` 与 `guardian` 两个进程互看心跳，任一方死另一方重启它 | 无服务管理器权限 | 崩溃自愈；重启机器后需首次触发 |
| **L3 惰性** | 钩子/CLI 发现 Gate 不在则 `ensureGate()`（带全局锁 + 冷却） | 无 | 随用随起；**不保证一直在** |

**不假装 L3 等于常驻。** 如果当前级别是 L3，`wbm status` 必须显式提示"降级：进程不保证常在，建议执行 `wbm service install`"。诚实报级比虚假承诺重要。

#### Windows 计划任务（L1）

用 XML 定义而非命令行参数，因为需要 `RestartOnFailure`：

```xml
<Settings>
  <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
  <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>   <!-- 不限时 -->
  <RestartOnFailure>
    <Interval>PT1M</Interval>
    <Count>3</Count>
  </RestartOnFailure>
  <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
  <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
</Settings>
```

注册：`schtasks /Create /XML <tmp.xml> /TN wbm-gate /F`
撤销：`schtasks /Delete /TN wbm-gate /F`

`MultipleInstancesPolicy=IgnoreNew` 是第二道单例保险：即使锁逻辑有 bug，任务计划也不会起第二个。

#### macOS LaunchAgent（L1）

`~/Library/LaunchAgents/com.wbm.gate.plist`：

```xml
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>10</integer>
```

`SuccessfulExit=false` 意味着"正常退出不重启，异常退出才重启"——配合 §3.6 的 `enabled` 语义，用户主动 `down` 后不会被拉起。

#### Linux systemd --user（L1）

```ini
[Service]
ExecStart=%h/.wbm/bin/wbm.mjs gate run
Restart=always
RestartSec=2
```

再加 `loginctl enable-linger $USER`，否则登出即停。

### 3.4 单例：三重校验 + 原子抢占

Node 无内建 `flock`，用「原子创建 + 内容校验 + 陈旧判定」实现：

```ts
type LockFile = { pid: number; nonce: string; port: number; startedAt: number };

async function acquire(): Promise<LockHandle | null> {
  // 1. 原子创建：'wx' 在文件已存在时必失败，不覆盖
  try {
    const fh = await open(lockPath, 'wx');
    await fh.write(JSON.stringify(lock));
    return handle;
  } catch (e) { if (e.code !== 'EEXIST') throw e; }

  // 2. 已存在：读出来，判断持有者是否真活着
  const cur = await readJson(lockPath);
  if (await isAlive(cur)) return null;        // 真活着 → 我退出（I6）

  // 3. 陈旧锁：抢占时要原子，否则两个进程同时判陈旧会双双删掉对方的新锁
  const tomb = `${lockPath}.stale-${randomUUID()}`;
  try { await rename(lockPath, tomb); } catch { return null; }  // rename 失败说明别人抢先
  await unlink(tomb).catch(() => {});
  return acquire();                            // 重试一次，此时应是干净状态
}
```

`isAlive` 必须**双判**，缺一不可：

```ts
async function isAlive(l: LockFile): Promise<boolean> {
  if (!pidExists(l.pid)) return false;                 // pid 复用会误判活
  const r = await httpGet(`http://127.0.0.1:${l.port}/ping?nonce=${l.nonce}`, 800);
  return r?.nonce === l.nonce;                          // 端口被别的程序占用也会误判活
}
```

只看 pid → 被 PID 复用骗；只看端口 → 被别的程序骗。两个都对上才算活。

### 3.5 固定端口 + endpoint 文件

**这是修 v1 雪崩的关键。**

规则：

1. 默认端口固定（`48731`），不是 0
2. 被占用时**递增探测** `48731..48750`，找到可用即用
3. 实际端口写入 `~/.wbm/endpoint.json`（含 `port` / `pid` / `nonce` / `version` / `startedAt`）
4. Client 读 endpoint，`ping` 校验 `nonce` 匹配才认为自己连对了东西

```ts
type Endpoint = {
  port: number;
  pid: number;
  nonce: string;      // 每次 Gate 启动随机生成，用于识别"是不是同一个实例"
  version: string;
  level: 'L1' | 'L2' | 'L3';
  startedAt: number;
};
```

为什么必须校验 `nonce`：端口固定后，"旧 endpoint 文件 + 端口被他人占用"会变成新的误判源。Client 必须确认对面是自己那个 Gate，否则宁可报"未运行"，也不能把消息发给陌生进程。

`ensureGate()` 全局幂等：

```ts
// 任何 Client 想连 Gate，都走这里；不在则尝试拉起
async function ensureGate(): Promise<Endpoint | null> {
  const ep = await readEndpoint();
  if (ep && await pingOk(ep)) return ep;

  // 拉起要加锁 + 冷却，否则 N 个会话同时 up 还是雪崩
  const got = await tryAcquireSpawnLock();          // 5s 超时的独占锁
  if (!got) return await waitEndpoint(3000);        // 别人在拉，我等着

  const intent = await readIntent();
  if (!intent.enabled) throw new GateOff();         // I7：用户关了就不许拉

  if (Date.now() < intent.cooldownUntil) return null;   // 冷却期内不重试
  try {
    await spawnDetached();                          // 见 §3.3 的级别选择
    return await waitEndpoint(5000);
  } catch { await bumpCooldown(30_000); return null; }  // 失败后 30s 内不再试
}
```

要点：**冷却 + 锁 + 意图三件事，缺一个就会出现 v1 那种反复拉起。**

### 3.6 显式关闭：声明意图，而不是杀进程

用户说"关掉"时，他要的是"以后别再自己起来"，不是"这次死的干净"。

```ts
type Intent = {
  enabled: boolean;        // 用户是否希望 Gate 运行
  cooldownUntil: number;   // 拉起失败后的静默期
  updatedAt: number;
  by: string;              // 谁改的（便于排查）
};
```

命令语义（这是设计里最容易做错的地方）：

| 命令 | 动作 | `enabled` | 服务注册 |
|------|------|-----------|----------|
| `wbm off` | 优雅停机 | → `false` | 保留 |
| `wbm on` | 立即启动 | → `true` | 保留 |
| `wbm service install` | 注册自启 + 启动 | → `true` | 建立 |
| `wbm service uninstall` | 撤销自启 + 停机 | → `false` | 移除 |
| `wbm restart` | 停机再起 | 不变 | 不变 |

`off` 与 `uninstall` 的区别：`off` 是"这次先停，机制保留"，`uninstall` 是"彻底不要这个自启项"。

所有停机走**同一路径**（§3.7），不做"有时优雅有时强杀"。

### 3.7 优雅停机（有界）

```ts
async function shutdown(reason: string): Promise<void> {
  state = 'draining';                 // 新请求一律 503 + Retry-After，不再接受
  await flushJournal();               // 事件落盘（§11）
  await resolveAllPending('gate-shutdown');  // §5.2：所有挂起 ask 立刻兜底，绝不留悬空
  await closeServer({ timeoutMs: 3000 });    // 关闭 keep-alive 连接
  await releaseLock();
  await writeEndpoint(null);          // 清 endpoint，避免陈旧文件
  process.exit(0);
}
```

`resolveAllPending` 是关键：**Gate 要死了，挂着的 ask 必须当场有结论**（`kind:fallback, value:'gate-shutdown'`），不能等下家接管。否则会话等一个永远不会来的裁决。

触发路径：`SIGTERM` / `SIGINT` / `wbm off` 的 HTTP 调用 / `unhandledRejection` 兜底（记录后走 shutdown，不静默死）。

硬超时保护：shutdown 自身最多 8s，超时 `process.exit(1)`。**连"优雅退出"也不能无限等**（I3）。

### 3.8 自愈与防止"拉不起来"

- Gate 顶层挂 `uncaughtException` / `unhandledRejection`：记录 + shutdown，不留半死状态
- 心跳文件 `heartbeat`（每 5s 写一次 `{ts, pid}`），供 guardian（L2）判断
- guardian 判定"死了"：心跳超过 15s 未更新 **且** `ping` 失败（双条件，避免 Gate 忙时误判）
- 连续崩溃保护：1 分钟内崩 3 次 → 进入 cooldown 60s，写事件 `gate.crashloop`，`wbm status` 高亮提示

---

## 4. 数据模型

### 4.1 唯一原语：Message

`ask` 不是特殊物种，只是 `requiresReply: true` 的 `notify`。统一原语的好处：路由、持久化、兜底、审计全部只写一份。

```ts
type ActorRef =
  | { kind: 'session'; id: string }
  | { kind: 'manager' }
  | { kind: 'gate' };

type Message = {
  id: string;                       // 'm_' + 单调序号 + 随机后缀
  seq: number;                      // journal 全局单调序号，用于 cursor
  createdAt: number;
  from: ActorRef;
  to: ActorRef;
  type: 'notify' | 'ask' | 'reply';
  requiresReply: boolean;
  subject: string;
  body: string;
  level: 'info' | 'low' | 'high' | 'critical';
  deadline: number | null;          // requiresReply 时绝不为 null（I3）
  correlId: string | null;          // reply 指向原 ask
  status: MessageStatus;
  resolution: Resolution | null;
  attempts: number;                 // 投递尝试次数，用于审计
};

type MessageStatus =
  | 'queued'      // 已落盘，未投递
  | 'delivered'   // 已推给接收方（SSE 或游标可取）
  | 'acked'       // 接收方确认收到
  | 'resolved'    // 有结论
  | 'expired'     // 过 deadline，且兜底已完成
  | 'revoked';    // 发送方撤回
```

状态机（合法迁移，其余一律拒绝并记 `msg.invalid-transition`）：

```
queued ──► delivered ──► acked ──► resolved
   │            │           │
   │            └───────────┴──► expired（deadline 到，兜底产生 resolution）
   └──► revoked（仅 queued 可撤）
```

`expired` 与 `resolved` 的区别：`resolved` 是有人真答了；`expired` 是时间到了兜底。但**两者都必有 resolution**（I2）。

### 4.2 Resolution：把"谁的决定"记清楚

```ts
type Resolution = {
  by: string;        // actor id，或 'gate'（兜底时）
  at: number;
  value: string;
  reason?: string;
  kind: 'reply' | 'self' | 'fallback' | 'policy';
  epoch?: number;    // 由 Manager 裁决时，必须带当时的租约 epoch
};
```

`kind` 是整个设计的审计基石：

| kind | 含义 | 谁产生 |
|------|------|--------|
| `reply` | 管理者想清楚了 | Manager / 人工 |
| `self` | 发送方自裁（Gate 告知"没人在"） | 发送方 |
| `fallback` | Gate 替它兜底（超时/停机/无人） | Gate |
| `policy` | 规则引擎裁决 | Gate |

没有这个字段，事后无法回答"这条到底是人判的还是机器判的"——v1 就答不上来。

### 4.3 Actor 与租约

```ts
type Session = {
  id: string;
  name: string;
  kind: 'worker' | 'manager';
  state: 'idle' | 'working' | 'blocked' | 'gone';
  joinedAt: number;
  lastSeenAt: number;
  policy: 'auto' | 'agent';
};

type Lease = {
  sessionId: string;
  epoch: number;        // 单调递增，换人必变
  token: string;        // 私密凭证，只有持有者知道（v1 缺这个）
  issuedAt: number;
  expiresAt: number;    // 数字，可测量；不靠"最近活跃"推断
  renewedAt: number;
};
```

三个要点：

1. **`epoch` 公开、`token` 私密**。注入给 Manager 的上下文里可以有 epoch（便于它自称），但 token 只留在它的进程环境里。v1 只有 epoch，所以任何会话抄一个数字就能冒充 Manager。
2. **`expiresAt` 是数字，不是推断**。"谁是 Manager"必须是一个可查询的事实，不是对 `last_seen` 的猜测。
3. **换人必换 epoch**。旧 Manager 拿着旧 epoch + 旧 token，任何写操作被拒，并被明确告知"你已被接管"。

租约续期有三个来源，任一即可，互为兜底：Manager 会话的任何一次 CLI 调用、Stop 钩子、watchdog。**续期不做成"必须定时"**，否则 Manager 一忙就掉权。

---

## 5. Gate 的职责

### 5.1 路由

```ts
function route(msg: Message, s: State): RouteDecision {
  if (msg.to.kind === 'manager') {
    const lease = s.lease;
    if (!lease || lease.expiresAt <= now()) {
      return { action: 'bounce', reason: 'manager-offline' };   // §5.2 立即回信
    }
    return { action: 'deliver', to: lease.sessionId };
  }
  if (msg.to.kind === 'session') {
    const t = s.sessions.get(msg.to.id);
    if (!t || t.state === 'gone') return { action: 'store-only' };  // 不丢，等它回来取
    return { action: 'deliver', to: t.id };
  }
  return { action: 'reject', reason: 'bad-target' };
}
```

`store-only` 是 I4 的体现：目标不在也**不报错**，消息进队列，目标上线按 cursor 取走。

### 5.2 兜底决策树（Gate 的核心价值）

用户要的"Gate 也要有兜底职责"，具体化成这棵树：

```
收到 requiresReply 的消息 M：
│
├─ 目标是 manager？
│   ├─ 无租约 / 租约过期
│   │     └─► 立即 resolve(kind=fallback, value='manager-offline')
│   │         回信给发送方：「管理者不在线，请自行裁决或稍后再试」
│   │         并记 ask.fallback 事件。发送方**不阻塞**。
│   │
│   └─ 租约有效
│         ├─ 投递 + 挂 deadline timer
│         ├─ 到期未回复 → §5.4 的时限分级处理
│         └─ 期间租约失效（Manager 掉线/被接管）
│               └─► 同"无租约"分支，立刻回信
│
├─ 目标是在线会话 → 投递 + deadline
│
└─ 目标是离线会话 → store-only，发送方立刻收到 ack
                   （message 留在队列，目标上线自取，发送方不被它拖住）
```

三条硬规则：

1. **无人可问时立刻回信，不让发送方等。** 等一个不存在的人是最差体验。
2. **回信内容说明可行动选项**，不是干巴巴的 `"error"`：`{ ok:false, code:'manager-offline', hint:'可自行裁决(self) 或稍后重试' }`。
3. **超时必须回信。** Manager 在线但一直不回，到 deadline 由 Gate 给结论（§5.4），并明确标注 `kind=policy|fallback`。

### 5.3 裁决执行：子代理扇出

**Manager 会话不亲自逐条思考。** 它是调度者，不是执行者。

#### 为什么必须扇出

串行裁决的耗时是 `条数 × 单条思考`。5 条 × 40s = 200s，而 `high` 的 deadline 只有 180s——**第 5 条必然兜底**。这不是极端情况，是日常队列深度下的必然结果。

更糟的是它自我强化：兜底产生的结论质量低 → 需要更多复核 → 队列更长 → 更多兜底。

扇出后耗时是 `向上取整(条数 / 并发) × 单条`。同样 5 条，并发 5 就是约 45s，**在超时前有 4 倍余量**。

#### 执行模型

```
Manager 会话收到一批待办（inbox 返回 N 条）
   │
   ├─ 1. 分组：按「是否互相依赖」切分
   │      独立件 → 并行；有依赖 → 同组串行，组间并行
   │
   ├─ 2. 扇出：每条（组）派一个子代理，携带最小上下文
   │      · 只给它这一条的问题 + 相关规则 + 必要背景
   │      · 不给它整个队列（否则每个子代理都重复读一遍全部上下文）
   │      · 结果格式固定：{decision, confidence, reason}
   │
   ├─ 3. 汇聚：等全部返回（带整体超时）
   │      · 单个子代理失败不影响其余
   │      · 超时的子代理视为「无结论」，交回 Manager 决定
   │
   └─ 4. 回写：批量 reply，一次 HTTP 提交多条
          · 单条写入毫秒级，不构成瓶颈
          · 幂等：同一 ask_id 重复 reply 只第一次生效
```

#### 并发上限

不能无限扇出（会耗尽额度与上下文）。硬上限由 Gate 侧的 `adjudication.concurrency` 控制：

| 队列深度 N | 并发 | 说明 |
|---|---|---|
| 1–5 | = N | 全并行 |
| 6–10 | 5 | 两轮 |
| > 10 | 5 | 超出部分排队，且必须分批反馈进度，避免发送方以为被遗忘 |

默认 `concurrency = 5`，可在 `intent.json` 调整。**上限存在的意义不是省资源，而是让"最坏耗时"可计算**——这是能给 deadline 定值的前提。

#### 子代理的结论不算最终裁决

子代理产出的是**建议**，`resolution.by` 记为 `manager:<子代理标识>`，`kind` 仍为 `reply`（因为是 Manager 授权的）。这样审计时能区分：

- `reply` + `by=manager` — Manager 亲自判的
- `reply` + `by=manager:sub-7` — 子代理判的，Manager 认可
- `fallback` + `by=gate` — Gate 兜底

三者可信度不同，事后追责和调规则时用途完全不同。

#### 失败降级

扇出不是必需的。以下情况自动退回串行或兜底，**不阻塞发送方**：

| 情况 | 处理 |
|---|---|
| 无法派子代理（平台不支持/额度耗尽） | 退回串行，且**只处理最紧急的 K 条**，其余立即兜底并说明 |
| 子代理全部超时 | Manager 拿到"无结论"清单，自行决定或让 Gate 兜底 |
| 分组本身耗时过长 | 超过 20s 直接放弃分组，按到达顺序扇出 |

关键原则：**扇出是优化，不是依赖。** 它失败时系统仍然给出结论（可能质量差些），而不是卡住。

### 5.4 时限分级

deadline 必须按「**排队等待 + 思考时间**」两段计算，不能只按单条思考时间：

```
deadline = createdAt + queueFloor(level) + thinkBudget(level)
                                    ↑
                          实际还会被 admitAt 修正：
                          deadline = max(createdAt + queueFloor,
                                         admitAt   + thinkBudget)
```

`admitAt` 是这条消息被纳入某批裁决的时刻。用 `max` 的原因：如果排队很久，纯按 `createdAt` 算会一进来就超期；纯按 `admitAt` 算又会让发送方等过久。两者取大，既保证发送方有下限，也保证 Manager 有足够思考时间。

| level | queueFloor | thinkBudget | 到期处理 | 说明 |
|-------|-----------|-------------|----------|------|
| `info` | 600s | 120s | policy 裁决 | 常规件，规则够用 |
| `low` | 300s | 120s | policy 裁决 | 同上 |
| `high` | 180s | 120s | policy 裁决（无规则则 fallback 保守值） | 要人看，但不能无限等 |
| `critical` | 300s | 180s | `fallback: halt` | 干净停下并报告，不卡死 |

`thinkBudget` 与 §5.3 的并发上限共同给出**最坏耗时保证**：

```
最坏耗时 ≈ queueFloor + 向上取整(队列深度 / 并发) × 单条上限
```

举例：`high` + 队列 10 + 并发 5 + 单条 30s = 180s 内可完成两轮。若实际超出了，说明并发配置或单条耗时失控，**这是需要调参的信号，不是加大 deadline 的理由**——加 deadline 只会掩盖问题。

`critical` 的 `halt` 语义（v1 设计错误已修正）：

- 会话**停下**，输出"此项需你确认，已暂停"给用户
- 是**结论**，不是**卡死**：会话可以继续接受新指令
- 可被后续 `reply` 覆盖：用户后来答了，Gate 允许用 `reply` 覆盖 `fallback` 结论（仅这一类允许覆盖，其余不可）

`deadline` 在消息创建时算定写入 journal，不依赖内存 timer。Gate 重启后从 journal 恢复，把已超期的当场兜底。**timer 是加速器，journal 才是真相。**

### 5.5 policy engine

纯函数，无 IO，可完整单测：

```ts
type Advice = {
  suggested: 'continue' | 'stop' | 'escalate' | null;
  confidence: 'rule' | 'default' | 'fallback';
  matchedRule?: string;
  reason: string;
};

function advise(session: Session, msg: Message, rules: Rule[]): Advice;
```

`confidence` 三档必须区分（v1 把"没命中规则"和"命中规则"混在一起，Manager 会照抄默认值当结论）：

- `rule` — 命中具体规则
- `default` — 命中通用兜底规则
- `fallback` — **没有规则命中，纯默认**，UI 与注入文本必须显式标注"（无规则命中，仅为默认）"

`wouldDecide(msg)`：这条会不会被规则当场裁掉？用于决定"要不要叫醒 Manager"——不需要人管的消息不该产生 `ask.pending` 噪音。

### 5.6 有界性审计（每个可能的阻塞点）

| 阻塞点 | 上限 | 超时行为 |
|--------|------|----------|
| Client → Gate HTTP | 3s（查询）/ 10s（写入） | 返回 `gate-timeout`，Client 不重试（写入有幂等 key） |
| `wbm ask` 短等待 | 30s（默认） | 返回 `pending` + `id`，让用户稍后取，**绝不无限挂** |
| `wbm watch` 长守候 | 120s 一轮 | 正常返回，调用方决定是否再一轮 |
| SSE 连接 | idle 90s | 发心跳 comment；无响应则重连（带 `Last-Event-ID`） |
| Gate 内部 timer | deadline | 兜底裁决 |
| journal fsync | 200ms 批 | 超时降级为 `write-without-sync`，记 `store.degraded` |
| shutdown | 8s | 强制 exit(1) |
| 钩子注入 | 1.5s | 放弃本轮注入，返回 0（不阻塞会话） |
| 单例锁获取 | 5s | 放弃，认为别人在拉 |
| service 注册命令 | 20s | 报错并回滚 |

**静态检查进 CI**：AST 扫描 `src/` 下所有 `await`、`setTimeout`、`fetch`、`sleep`、`wait`，缺少显式 timeout 参数即失败。这是 I3 的机器保证，不靠自觉。

### 5.7 劣化三态

```
normal ──► degraded ──► read-only
```

| 故障 | 状态 | 行为 |
|------|------|------|
| journal fsync 失败 | degraded | 继续接消息，标记"可能丢失最后 N 条"，`wbm status` 红字 |
| SSE 推送失败 | degraded | 退化为 cursor 拉取，消息不丢 |
| 磁盘满 / 只读 | read-only | 拒收新消息（明确报错），仍可查询与裁决已有 |
| 端口被抢 | 重启到邻近端口，写新 endpoint | Client 自动跟随 |
| 时钟回跳 | degraded | 用单调时钟做 deadline，墙钟只做展示 |
| policy 规则文件损坏 | degraded | 用内置默认规则，记 `policy.corrupt` |
| Manager 全掉 | 不影响 Gate | 所有 ask 走 `manager-offline` 兜底 |

原则：**任何单点故障都不导致"整个系统不可用"**，最差是受限可用。

---

## 6. 完整事件流

所有事件 append 到 journal，同时经 SSE 推送。每条含 `seq`（单调）、`ts`、`type`、`data`。

### 6.1 Gate 生命周期
`gate.start` `gate.ready` `gate.draining` `gate.stop` `gate.degraded` `gate.recovered` `gate.crashloop` `gate.level-changed`

### 6.2 会话
`session.join` `session.leave` `session.heartbeat` `session.stale` `session.gone` `session.renamed`

### 6.3 Manager
`manager.claim` `manager.release` `manager.handoff` `manager.expired` `manager.lease-renewed` `manager.rejected`（冒充/过期 token）

### 6.4 消息
`msg.created` `msg.delivered` `msg.acked` `msg.resolved` `msg.expired` `msg.revoked` `msg.invalid-transition`

### 6.5 裁决
`ask.pending`（需要人看）`ask.auto`（规则当场裁掉）`ask.answered` `ask.fallback` `ask.halt` `ask.overridden`

### 6.6 存储与运维
`store.compacted` `store.degraded` `store.corrupt-recovered` `doctor.report` `service.installed` `service.removed`

**事件是审计真相。** 任何时候 `wbm replay --since <ts>` 能还原"谁在什么时候做了什么决定"。这也是排查"进程为什么消失了"的唯一可靠手段——v1 只能靠 `daemon.log` 里几行 listening 猜。

---

## 7. 通信通道：CLI（定案）

### 7.1 决定与理由

**双向通信统一通过 CLI 实现，不走 MCP。** 三个理由按重要性排序：

**① 钩子只能执行 shell 命令。** 这是决定性的一条。唤醒休眠 Manager 唯一的落点是钩子，而钩子能做的只有"跑一个命令、读它的 stdout"。如果通信走 MCP，钩子这条路仍然得单独写一遍 CLI——**等于维护两套协议、两套错误处理、两套超时**。走 CLI，则正常收发与唤醒共用同一条代码路径。

**② 稳定性与可测性。** CLI 是同步的、退出码明确的、可单独执行的。每个命令能在终端里手跑、能写集成测试、能在 bug 发生时用一行命令复现。MCP 工具必须经由模型调用，测试要先构造一次模型轮次，排障时无法脱离会话验证。

**③ 不依赖宿主能力。** MCP 工具是否可用取决于客户端版本与配置；CLI 只要有 Node 就能跑。Gate 本身也要在无 IDE 环境下工作（服务化常驻），不该把核心接口绑在某个客户端的 MCP 实现上。

### 7.2 MCP 的位置：可选薄壳，非必需

如果后续希望"模型直接调工具、不经过 Bash"，可以加一个 MCP 薄壳，但它**只做转发**：

```
MCP tool: wbm_ask(args) → 内部 execFile('bin/wbm.mjs', ['ask', ...]) → 返回 stdout
```

硬约束：

- 薄壳**无状态**，不持有队列、不做决策
- 薄壳**不能替代 CLI**：删掉它，一切照常工作
- 工具调用**必须有界**（≤5s），超时返回 `pending` + id，绝不让模型卡在工具里
- 生命周期 ≤ 会话，**绝不承担常驻职责**

这样 MCP 是"语法糖"，不是"基础设施"。任何把状态或常驻放进 MCP 的设计都是错的——那会退化成 §1 表格里第 1 条（进程随会话消失）。

### 7.3 与 MCP 的能力边界（为什么不能双向）

必须写清楚，避免以后重新讨论：

| 能力 | MCP | CLI |
|------|-----|-----|
| 会话主动发起请求 | ✓ 工具调用 | ✓ 命令 |
| 接收响应（同步） | ✓ 工具返回值 | ✓ stdout + 退出码 |
| **服务端主动推给会话** | ✗ 结构上不可行 | ✗ 同样不可行 |
| 会话休眠时收到通知 | ✗ | ✗ |
| 被钩子调用 | ✗ 钩子只跑 shell | ✓ |
| 会话结束后继续存在 | ✗ 进程随会话销毁 | ✓（独立进程） |

两个 ✗ 是**宿主的限制，不是平台的缺陷**：会话是按轮存在的，没有"轮次之外执行代码"的能力。所以"实时推送"必须换成两个替代品：

1. **轮边界注入**（钩子）—— 会话还在，只是要等下一轮
2. **deadline 兜底**（Gate）—— 等不到就自己给结论

这套设计从一开始就不依赖推送，所有消息都先落盘、按 cursor 取。**通信是否"实时"由轮次决定，不由协议决定。**

---

## 8. CLI 契约

用户侧唯一入口。所有命令都有 `--json` 输出，便于 Agent 解析。

```
进程
  wbm on | off | restart           启停（off 写 intent.enabled=false）
  wbm status [--json]              含当前常驻级别、降级提示
  wbm doctor                       自检：端口/锁/journal/权限/级别
  wbm service install|uninstall|status
  wbm logs [--follow] [--since]

会话
  wbm join --name <n> [--kind worker|manager]
  wbm leave
  wbm whoami

管理者
  wbm claim [--name <n>]           申请租约（打印 epoch）
  wbm release
  wbm handoff --to <session>
  wbm adjudicate [--batch] [--concurrency 5]
                                   取一批待办并扇出子代理裁决（§5.3）
                                   由 Manager 会话调用；--batch 一次处理全部

消息
  wbm send <msg> [--to <id|manager>] [--level <l>]
  wbm ask <question> [--level <l>] [--wait 30s]
  wbm reply <id> <answer> [--kind reply|self]
  wbm reply --batch <file|->        批量 reply，一次提交多条（扇出汇聚用）
  wbm inbox [--since <seq>] [--peek]      取待处理，--peek 不推进游标
  wbm watch [--since <seq>] [--timeout 120s]
  wbm tail                                 跟 SSE 实时流

运维
  wbm replay --since <ts> [--type <t>]
  wbm export --out <file>
  wbm gc [--keep-days 7]
  wbm panel [--port 48732]
```

`ask` 的返回值契约（决定调用方怎么写）：

```jsonc
// 有结论（reply / policy / fallback 都算）
{ "ok": true, "status": "resolved",
  "resolution": { "value": "continue", "kind": "policy", "by": "gate" } }

// 无人可问，立刻回信
{ "ok": false, "code": "manager-offline",
  "hint": "可自行裁决，或 wbm claim 后自行接管" }

// 短等待到期，还没结论（不是错误，不是卡死）
{ "ok": true, "status": "pending", "id": "m_123",
  "hint": "稍后 wbm inbox 取" }
```

三种返回覆盖全部情况，**没有第四种（悬挂）**。这是 I2/I3 在接口层的落实。

`reply --batch` 是扇出汇聚的专用入口，格式：

```jsonc
// stdin 或文件，每行一个
{"ask_id":"m_1","decision":"continue","kind":"reply","by":"manager:sub-3","reason":"..."}
{"ask_id":"m_2","decision":"stop","kind":"reply","by":"manager:sub-4","reason":"..."}
```

单次上限 50 条，超出分多次提交。返回逐条结果 + 汇总，**允许部分失败**（不因一条无效整批回滚）。

---

## 9. Skill 形态

### 9.1 SKILL.md 只写三件事

1. **何时用**：多会话协作、需要跨会话裁决、需要"有人管着"
2. **命令路由表**：用户说什么 → 执行什么命令
3. **红线**：不要自己造通信、不要假设 Manager 一定在、必须处理 `manager-offline`

不含实现细节。实现细节在 `references/`，需要时才读。

### 9.2 钩子的角色（唯一允许"主动"的地方）

钩子不是通信通道，只做**有界注入**。它是普通 shell 执行者，所以调用的就是 §8 的同一批 CLI 命令——**没有第二套接口**（§7.1 的直接收益）。

| 钩子 | 时机 | 执行什么 | 上限 |
|------|------|----------|------|
| `Stop` | 每轮结束 | `wbm inbox --peek --json`，有待办则 `exit 2` 注入摘要让会话继续 | 1.5s，超时即返回 0 |
| `UserPromptSubmit` | 用户发言前 | 判断"提示词是否要求接管"，是则 `wbm claim` 并注入租约上下文 | 1.5s |

`Stop` 钩子的注入内容必须包含**队列深度与建议动作**，让 Manager 一轮就能决定扇出规模：

```jsonc
<system-reminder data-role="wbm-manager">
你是当前 Manager（epoch=7），有 4 条待办等你裁决：
  m_12 [high] 数据库迁移是否可回滚？
  m_13 [low]  日志级别默认值？
  m_14 [info] 测试用例命名规范？
  m_15 [critical] 生产是否允许直接改配置？
无依赖关系，建议执行：wbm adjudicate --batch --concurrency 4
（扇出后约 40s 可完成；当前最早一条剩余 120s）
</system-reminder>
```

注意最后一行：**把剩余时间和建议并发写进注入**，Manager 不需要自己算 deadline，直接照着执行。这是"减少一轮思考"的细节，但直接决定它能否在超时前完成。

`exit 2` 是唯一让会话"不结束"的原生机制，用它实现"Manager 留任"——但必须配合**预算**（最多续 N 轮）与**空闲检测**（连续 M 轮无新消息就停），否则会话永不退出。

**无钩子时的降级**：用户拒绝安装钩子（或平台不支持），则 Manager 无法被唤醒，所有 ask 走 deadline 兜底。此时 `wbm status` 必须显式标注"钩子未安装：Manager 不会主动接活，只能依赖兜底"。不假装正常。

### 9.3 自然语言 → 命令 的映射（示例）

| 用户说 | 执行 |
|--------|------|
| "你来管着" | `wbm claim` |
| "帮我问问 B 那个接口好了没" | `wbm ask "接口好了没" --to <B>` |
| "现在都有什么事" | `wbm inbox` |
| "别跑了" | `wbm off` |
| "开机别自启了" | `wbm service uninstall` |

---

## 10. Web 面板

只读为主，单页，零构建（原生 HTML + fetch + SSE）。

四个视图：
1. **流程图**：会话节点 + 消息流向，实时（SSE）
2. **队列**：pending / 超时逼近的 ask，倒计时可视
3. **事件流**：journal 时间线，可过滤
4. **状态**：常驻级别、降级标记、崩溃历史

写操作仅两个：`answer`（人工裁决）、`claim`（接管）。其余全走 CLI。

面板不是依赖：Gate 挂了面板一起挂，不影响 CLI 的降级行为。

---

## 11. 存储

### 11.1 append-only journal

```
~/.wbm/
  journal/
    000001.jsonl        # 每行一个事件，含 seq
    000002.jsonl        # 超过 8MB 轮转
  snapshot.json         # 周期快照（压缩后的状态投影）
  endpoint.json
  intent.json           # enabled / cooldownUntil
  lock                  # 单例锁
  heartbeat
  policy.json
```

写入策略：

- 批量 fsync：累积 200 条或每 200ms 一次 `fsync`
- 崩溃最多丢 200ms 内的事件，**但已 ACK 的消息不丢**（先落盘再 ACK）
- 快照：每 1000 事件或每 5 分钟，写 `snapshot.json` + 记录 `snapshotSeq`，之后 journal 可截断

不用 SQLite：`node:sqlite` 在 Node 22 仍是 experimental，`better-sqlite3` 需原生编译，与"零依赖单文件分发"冲突。JSONL + 快照在这个数据量级（万级事件/天）完全够用，且**人类可读**、可直接 `grep`——排障价值远高于查询性能。

### 11.2 启动恢复

```
1. 读 snapshot.json（若有）→ 得到 seq=N 的投影
2. 读 journal 中 seq > N 的事件 → 重放
3. 扫描所有 requiresReply 且 status ∉ {resolved,expired}：
   - deadline 已过 → 立即兜底（§5.4）
   - deadline 未过 → 重建 timer
4. 检查租约：expiresAt 已过 → 记 manager.expired，进入"无人"状态
5. 写 gate.ready
```

第 3 步是"永不沉默"在重启场景下的落实：**Gate 崩了重启，挂着的 ask 不会烂在那儿。**

---

## 12. 项目结构与构建

```
wbm/
  package.json
  tsconfig.json
  src/
    core/
      types.ts        # Message / Resolution / Lease / Intent
      ids.ts          # 单调 seq + 随机后缀
      clock.ts        # 单调时钟 + 墙钟分离
      invariants.ts   # I1-I8 的断言函数（运行时可开关）
    store/
      journal.ts      # append + 批量 fsync + 轮转
      snapshot.ts
      projection.ts   # 内存状态机，所有变更经此
      recovery.ts     # §11.2
    gate/
      server.ts       # HTTP 路由
      singleton.ts    # §3.4 锁
      lifecycle.ts    # 启动/停机/自愈
      router.ts       # §5.1
      fallback.ts     # §5.2 兜底树
      timers.ts       # deadline 管理（唯一 timer 来源）
      lease.ts        # §4.3
      policy.ts       # §5.5 纯函数
      sse.ts
    service/
      index.ts        # 三级选择
      win32.ts darwin.ts linux.ts
    client/
      ipc.ts          # 带 timeout 的 HTTP 封装
      ensure.ts       # §3.5 幂等拉起
      cli.ts
    hooks/
      stop.ts
      prompt.ts
    panel/
      index.html
    doctor.ts
  bin/wbm.mjs         # esbuild 产物，单文件，Node ≥ 20
  tests/
```

构建：`esbuild src/client/cli.ts --bundle --platform=node --format=esm --outfile=bin/wbm.mjs`
分发：`bin/wbm.mjs` 一个文件 + `SKILL.md` + `hooks/`，拷进 `~/.workbuddy/skills/wbm/` 即用。无 `node_modules`，无原生编译。

为什么单一入口而不是多文件：Gate 与 CLI 必须**版本严格一致**（否则协议漂移），打包成同一个文件天然保证；且安装零步骤。

---

## 13. 测试

### 13.1 分层

| 层 | 范围 | 手段 |
|----|------|------|
| L1 | 状态机、policy、兜底树、时限 | 纯函数 + 假时钟，毫秒级，无 IO |
| L2 | Gate 全链路 | 真起 Gate，多 Client，随机端口 |
| L3 | 故障注入 | 杀 Gate、断 SSE、锁竞争、只读磁盘、时钟回跳 |
| L4 | 不变式 | 随机压测 5000 条消息，断言 I1-I8 |

### 13.2 必测清单（按设计公理组织）

**兜底专项**
1. 无 Manager 时 ask → 立刻 `manager-offline`，耗时 < 100ms
2. Manager 掉线中途 → 挂起的 ask 立刻回信
3. info 到期 → policy 裁决，`kind=policy`
4. critical 到期 → `fallback:halt`，会话可继续接受新指令
5. Gate 停机时挂起的 ask → 全部 `gate-shutdown`
6. 兜底结论可被后续 reply 覆盖；非兜底结论不可
7. 规则无命中时 `confidence=fallback`，注入文本含"仅为默认"
8. 离线目标的 ask → store-only，发送方立即 ack
9. 双重兜底不重复：timer 与 shutdown 同时触发，只产生一个 resolution

**常驻专项（本轮重点）**
10. 连续 20 次 `ensureGate` 只产生 1 个进程
11. 杀 Gate 后 L1 在 60s 内重启；L2 在 20s 内重启
12. `off` 之后任何路径都不拉起（钩子/ensure/service 各测一次）
13. `service uninstall` 后重启机器不再自启
14. 端口被占用 → 递增探测成功，endpoint 更新，旧 Client 自动跟随
15. 陈旧锁（pid 已死）能被抢占；活锁不被抢占
16. pid 复用攻击：伪造 pid 存在的锁 → 判为死（nonce 校验拦住）
17. 崩溃循环 → 60s cooldown + `gate.crashloop` 事件

**事件流专项**
18. 每个事件有唯一递增 seq
19. SSE 断线重连凭 `Last-Event-ID` 无重复无丢失
20. `manager.claim/handoff/expired` 成对出现，epoch 单调
21. 冒充裁决（错 token）→ `manager.rejected`，状态不变

**有界性专项**
22. 静态扫描：`src/` 内所有 await/fetch/sleep 均带 timeout
23. `ask --wait` 不超时值 +1s

**扇出裁决专项（§5.3）**
24. 5 条独立件 → `adjudicate --batch` 在 `thinkBudget` 内全部完成（假时钟验证）
25. 并发上限生效：10 条 + 并发 5 → 恰好 2 批，不是 10 批也不是 1 批
26. 单条子代理失败 → 其余照常完成，失败条目有明确标记
27. 全部子代理超时 → 不卡住，交回 Manager 并可后续兜底
28. 分组正确性：有依赖的两条不被并行（构造 A 依赖 B 的场景）
29. `reply --batch` 部分失败 → 无效条目不回滚整批，逐条报告
30. 扇出产生的 resolution，`by` 形如 `manager:sub-N`，`kind=reply`
31. 扇出不可用时（模拟平台不支持）→ 退回串行且只处理最紧急 K 条，其余立即兜底

**时限模型专项（§5.4）**
32. `deadline = max(createdAt + queueFloor, admitAt + thinkBudget)`
33. 排队很久后 `admitAt` 修正生效：不因 `createdAt` 早而一进来就超期
34. 队列深度 × 单条耗时超过 `thinkBudget` 时**触发告警**而非静默兜底

**CLI 通道专项（§7）**
35. 钩子内只调 CLI，代码中不存在 `hooks → MCP` 的调用路径
36. 若启用 MCP 薄壳，删掉它后全部功能仍可用（实证）
37. MCP 薄壳工具调用 ≤5s 返回，超时返回 `pending` 而非挂起
38. CLI 每条命令可单独手跑，退出码语义明确（0 成功 / 1 用户错误 / 2 环境错误）

**收尾**
39. shutdown 超过 8s 强制退出
40. journal fsync 卡住 → 降级但服务继续

---

## 14. 落地顺序

按"能验证的最小闭环"推进，每步可独立验收。

| 里程碑 | 内容 | 验收标准 |
|--------|------|----------|
| **M1** | `core` + `store`（journal/投影/恢复）+ 假时钟单测 | L1 全绿；杀掉进程后重放状态一致 |
| **M2** | `gate` 单例 + 固定端口 + endpoint + shutdown | 测试 10-17 全绿（常驻专项） |
| **M3** | 路由 + 兜底树 + policy | 测试 1-9 全绿（兜底专项） |
| **M4** | CLI + SSE + `ask/reply/inbox` + 时限模型 | 测试 32-34、38 全绿；双会话手动走通 |
| **M5** | 扇出裁决 `adjudicate --batch` + `reply --batch` | 测试 24-31 全绿（扇出专项） |
| **M6** | 三级服务化 + `on/off/service` | 真机验证：重启机器/关终端/杀进程三种场景 |
| **M7** | 钩子（Stop / Prompt）+ SKILL.md | 自然语言驱动走通"你来管着"；测试 35 全绿 |
| **M8** | Web 面板 + doctor + gc | 排障一条命令定位 |

三条排序理由，都是踩过的坑：

1. **M2 在 M3 之前**——常驻不成立，兜底再优雅也没机会执行。
2. **M5 在 M7 之前**——钩子唤醒的前提是 Manager 一轮能处理完，否则唤醒了也超时，白耗额度。
3. **M4 的时限模型先于 M5 的扇出**——不先把 deadline 算对，扇出的效果无法验证（可能本来就够快，也可能本来必超）。

---

## 15. 已知风险与取舍

1. **L1 在 Windows 计划任务下能否在用户未登录时运行** → 默认 `ONLOGON`（登录后起），不追求"未登录也在"。`ONSTART` 需要管理员，不做。
2. **固定端口有冲突风险** → 递增探测覆盖；endpoint 文件让 Client 总能找到。
3. **停止会话的代价** → Stop 钩子的 `exit 2` 会让会话多轮，可能消耗额度。用预算 + 空闲检测限制，且**默认关闭**，只在用户明确要求"你一直管着"时启用。
4. **不追求强一致** → 单机场景，最终一致 + 幂等足够。不做分布式共识。
5. **面板是便利不是依赖** → 面板挂了不影响核心流程。

---

## 附：与旧实现的关键差异（一句话版）

| 维度 | 旧 | 新 |
|------|----|----|
| 常驻 | 裸进程 + 随机端口 | 服务化托管 + 固定端口 + 单例 |
| 关闭 | `taskkill` | 意图持久化 `intent.enabled` |
| 拉起者 | 每个 Client 各自 `up` | 只有 Supervisor；Client 仅惰性 ensure（带锁+冷却） |
| 持久化 | 全量 JSON 重写 | append-only journal + 快照 |
| 身份 | epoch（公开，可抄） | epoch + 私密 token |
| 兜底 | 不存在 | 决策树 + 四类 resolution |
| 超时 | 部分缺失 | 全链路有界 + CI 静态检查 |
| **裁决** | **Manager 逐条串行，必超时** | **子代理扇出，并发有上限，最坏耗时可算** |
| **通信通道** | Python 钩子各自直连 | **统一 CLI，钩子与正常收发共用一条路径** |
| 通信 | 存在 P2P 痕迹 | 唯一中枢，代码里没有 P2P 路径 |
