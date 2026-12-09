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
| 1 | 守护进程"用一会就没了" | 裸 `Popen` 拉起，**随机端口**（`--port 0`）。进程其实还活着，只是端口变了；下一个会话连旧端口失败，判定"没起"，再拉一个。多个会话各自拉 → 雪崩重启（实测日志 6 条 listening / 6 个端口） | 固定端口 + endpoint 文件 + 单例抢占 + 有界惰性拉起（§3） |
| 2 | `down` 关不掉 | `down` 只是 `taskkill`，没有持久化"用户希望它停"这个**意图**；任何自愈逻辑都会把它拉回来 | `intent.json` 的 `enabled` 位：关 = 声明意图，不是杀进程（§3.6） |
| 3 | 裁决靠活连接送达 | ask 的结果挂在内存 condition 上，会话断开即丢，重连后无从得知 | 消息落 journal，receiver 凭 cursor 重放（§11） |
| 4 | 全量 JSON 重写 | 每次状态变更重写整个 `state.json`，进程被杀即全丢 | append-only journal + 批量 fsync + 周期快照 |
| 5 | "谁是 Manager"靠推断 | 用 `last_seen` 猜活跃，谁最近说话谁是 | 显式租约 + 单调 epoch + 可测量的 `expiresAt` |
| 6 | 身份自我声明 | 任何会话都能自称 manager 调 `/answer` | Gate 校验租约 token（不只是 epoch，epoch 是公开的） |
| 7 | 策略散落在钩子里 | 钩子里的 Python 逻辑无法单测，改一处不知影响谁 | policy engine 收进 Gate，纯函数，可单测 |
| 8 | critical 永远等人工 | 用"卡死"避免"误放行"，是更严重的失败 | 有限 deadline → `resolution{kind:fallback, value:halt}`（§5.5） |
| 9 | 钩子阻塞会话 | 钩子内同步等消息，网络慢时整个会话卡住 | 钩子只做**有界**注入，超时即放弃本轮（§9.2） |

---

## 2. 设计公理

实现必须满足的不变式，测试逐条断言（§13）。

**I1 唯一中枢** — 任何跨会话消息必过 Gate。代码中不存在"把 A 的地址交给 B"的路径。

**I2 永不沉默** — `requiresReply: true` 的消息，终态必然有 `resolution`。四种来源之一：`reply` / `self` / `fallback` / `policy`。不存在"没人回就永远挂着"。

**I3 永不无限等待** — 每个 `requiresReply` 都有有限 `deadline`。任何 `await` / `sleep` / 网络调用都必须带超时（§5.7）。

**I4 至少一次投递** — 消息先落盘再回 ACK。接收方离线不丢，上线按 cursor 取。

**I5 幂等** — 同 `id` 重复投递/重复裁决不产生二次副作用。裁决是"第一次生效"，后续返回同一 resolution 而非报错。

**I6 单例** — 任一时刻最多一个 Gate 持有租约锁。第二个实例必须自己退出，不能"两个都在跑"。

**I7 意图优先于自愈** — 用户显式关闭后，任何自愈/服务管理器/钩子都不得拉起。

**I8 劣化不停服** — 局部故障（磁盘只读、SSE 断、时钟跳变）降级处理，不整体退出。

---

## 3. 进程模型与常驻

### 3.1 两个角色

```
┌──────────────┐   HTTP + SSE    ┌──────────────────────┐
│  Client      │ ◄─────────────► │  Gate（常驻，单例）   │
│  （CLI/钩子） │                 │  ┌────────────────┐  │
│  短命，随用随起│                 │  │ router         │  │
└──────────────┘                 │  │ policy engine  │  │
        │                        │  │ fallback       │  │
        │ 不在就拉起（惰性）        │  │ timers         │  │
        └───────────────────────►│  │ journal        │  │
                                 │  └────────────────┘  │
                                 └──────────────────────┘
```

- **Client**：会话内调用，几十毫秒级退出。不持有状态，不假设 Gate 在。
- **Gate**：唯一常驻进程，持有全部状态与决策权。

**没有第三个角色。** 早先设计过 Supervisor（系统服务 / guardian 互保），已废弃，理由见 §3.3。

那 v1「让 Client 负责拉起常驻进程必然雪崩」怎么解决？——**把互斥放在 Gate 里，而不是放在拉起方**。任意多个 Client 同时 `ensureGate()` 是安全的：

1. 拉起前先读 endpoint + `ping` 校验 `nonce`，多数情况直接返回，根本不 spawn
2. 真要 spawn 时，多个进程会同时抢单例锁（§3.4）；`open(path,'wx')` 是原子的，**只有一个赢**
3. 输的那些进程不等结果，直接轮询 endpoint 等赢家就绪
4. 起不来就写 cooldown，60s 内不再试

所以「谁拉起」不再重要，重要的是「拉起之后谁活着」——这由锁和 endpoint 决定，与调用者数量无关。

### 3.2 为什么裸进程保不住

必须承认的现实（不是理论）：

1. **父进程退出带走** — Windows 作业对象、POSIX 进程组，任一环节没脱离就会被一起收走
2. **console 关闭信号** — 用户关终端，`CTRL_CLOSE` 广播到同 console 的进程
3. **崩溃无人重启** — 未捕获异常、OOM、端口被抢
4. **系统睡眠/休眠** — 休眠后 socket 半死，`connect` 仍成功但请求超时
5. **随机端口导致"看起来死了"** — 最隐蔽的一条，v1 就栽在这里

解法对应：1、2 靠 `detached: true` + `unref()` + stdio 重定向到日志文件；3 靠下次调用时的惰性恢复（§3.3）；4 靠缩短单次请求超时 + 重试一次；5 靠固定端口 + endpoint 文件 + `nonce` 校验。

**没有一条依赖操作系统替我们记住进程。**

### 3.3 常驻保障：L3 惰性（唯一实现）

这是个**插件**，不是系统软件。这条边界直接决定了常驻方案能做什么、不能做什么。

#### 为什么不做系统服务

早先实现过 L1：Windows 计划任务（XML + `RestartOnFailure`）、macOS LaunchAgent（`SuccessfulExit=false`）、Linux `systemd --user`（`Restart=always` + `linger`）。三平台都跑通了，然后整体删除。理由不是"多平台麻烦"：

1. **会往用户系统里留东西。** 装服务要写系统目录、改注册表 / launchd / systemd 状态。一个会话管理插件不该有这种权限；更糟的是用户卸载插件后残留还在，下次开机还在跑一个已经没人维护的进程。
2. **三个平台的语义对不齐。** launchd 的 `SuccessfulExit=false`、systemd 的 `Restart=always`、计划任务的 `RestartOnFailure` 对「正常退出」的理解各不相同。想统一「用户主动 `off` 之后不许被拉起」这条语义，只能靠一堆平台特例，而特例是 bug 的温床。
3. **它不是插件该干的事。** 插件的边界是自己的源码目录 + 自己的数据目录。越过这条线就是「在做操作系统的事」，而插件没有资格也没有责任去承担系统级语义。

#### 那怎么保证「一直在」

用**惰性拉起（lazy spawn）**：不追求「任何时刻都在」，只保证**任何一次调用都不会因为 Gate 不在而失败**。

| 场景 | 表现 |
|------|------|
| Gate 正常运行 | 直接连，无额外开销 |
| Gate 崩溃了 | 下一次 CLI 调用 / 钩子触发时自动拉起，恢复用时通常 < 1s |
| 用户主动 `off` | `intent.enabled=false`，任何路径都不拉起（I7） |
| 机器刚启动，还没有任何会话 | **Gate 不在**——这是有意的取舍 |
| 拉起失败 | 写 cooldown 60s，期间快速失败并明确报错，不反复重试 |

代价说清楚：**「机器刚启动、且还没有任何会话碰过它」这段时间 Gate 不在。** 这段窗口里没人发消息，也就没有消息会丢——消息是落盘的，离线目标走 store-only（§5.2）。

#### 级别由实现方式自述，不由探测决定

```ts
// src/gate/liveness.ts
export function liveness(): LivenessStatus {
  return {
    level: 'L3',
    note: '随用随起：钩子/CLI 发现不在就拉起；崩溃后下次调用即恢复。不保证机器刚启动时就在。',
    hint: '需要更强保障时，可由 Agent 会话侧挂守护钩子（不写入系统服务）',
  };
}
```

这个函数**不做任何 IO**。级别是编译期常量，不是运行时探测结果。

早先的版本去读 `service.json` 判断「装没装服务」，那是把**配置**当成了**能力**——装了服务但服务没起来时，它照样报 L1。诚实报级要求：报告的是「这套实现能保证什么」，而不是「用户配了什么」。

`wbm status` 必须原样展示 `note` 与 `hint`。降级不是错误，是设计。

#### 未来若要更强（L2 也是可选的，L1 不会回来）

唯一可接受的加强方式是**会话侧守护钩子**：由 Agent 会话在自己的生命周期里周期性调一次 `wbm status`（几毫秒），顺带维持 Gate 存活。仍然只碰自己的目录，不碰系统。

但这条也**默认不做**：它会让每个会话都多一次调用，收益只是把「崩溃到下次调用」的窗口从几十秒缩到几秒，不值得。`liveness()` 保留 `'L2'` 这个类型位是为了将来可扩展，不为它写代码。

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

`ensureGate()` 的幂等性：

```ts
// 任何 Client 想连 Gate，都走这里；不在则尝试拉起
export async function ensureGate(): Promise<EnsureResult> {
  // 1. 意图优先（I7）：用户关了，任何路径都不许拉
  const intent = await readIntent();
  if (!intent.enabled) return { ok: false, reason: 'disabled', … };

  // 2. 冷却期：上次拉起失败后静默，避免「失败—重试—再失败」拖垮机器
  if (intent.cooldownUntil > Date.now()) return { ok: false, reason: 'cooldown', … };

  // 3. 已经在跑？直接返回，多数调用走这条，零 spawn
  const ep = await readEndpoint();
  if (ep && (await pingGate(ep)).alive) return { ok: true, endpoint: ep, spawned: false };

  // 4. 拉起。**这里不加锁**——互斥在 Gate 内部（§3.4）
  const pid = spawnDetached().pid;

  // 5. 等它真的能应答（8s 上限），只认 ping 的 nonce
  const ready = await waitReady(8000);
  if (!ready) { await bumpCooldown(60_000); return { ok: false, reason: 'not-ready', … }; }
  return { ok: true, endpoint: ready, spawned: true };
}
```

**这里刻意不加"拉起锁"，与早先设计不同。** 原因是加了反而错了：

- 拉起锁要放在共享目录里，它自身就变成了第二个单例问题（锁谁清、陈旧怎么判）
- 真正的互斥在 Gate 里：`open(lock,'wx')` 原子创建，**N 个进程同时拉起也只有 1 个能 listen**
- 输的那些进程不会白等：它们在第 5 步轮询 endpoint，赢家写好后立刻返回 `spawned: true/false` 都算成功

所以并发拉起的最坏结果是「多 spawn 了几下、多退出了几个进程」，而不是 v1 那种「多个 Gate 各自 listen 在随机端口上」。

`spawnDetached` 三个细节都不能省：

```ts
spawn(process.execPath, ['--experimental-strip-types', entry, 'serve'], {
  detached: true,                    // CLI 退出后 Gate 继续活
  stdio: ['ignore', logFd, logFd],    // 指向日志文件，不是 inherit（否则 EPIPE 崩 Gate）
  env: { ...process.env, WBM_HOME: home, WBM_GATE_DAEMON: '1' },
  windowsHide: true,                 // Windows 不弹黑窗
}).unref();
```

**要点：冷却 + 意图 + 复核 nonce，缺一个就会出现 v1 那种反复拉起。**

`waitReady` 只认 `ping` 成功，**不看 pid 存活**：进程活着但 HTTP 没起来（还在重放 journal）和没起是同一种「不可用」。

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

| 命令 | 动作 | `enabled` |
|------|------|-----------|
| `wbm off` | 优雅停机 | → `false` |
| `wbm on` | 立即启动 | → `true` |
| `wbm restart` | 停机再起 | 不变 |

只有三条。**没有 `service install/uninstall`**——那是系统服务方案才需要的命令，随 §3.3 一起删掉了。

`off` 的语义是「声明意图」，不是「杀进程」：写 `enabled=false` 然后走优雅停机。区别在于，`off` 之后**任何**路径（CLI `ensureGate`、钩子、`wbm on` 之外的一切）都不会把它拉回来。这是 I7。

反过来，如果只 `taskkill` 而不写意图，下一个会话调 `status` 就会看到「不在」→ 拉起 → 用户困惑「我明明关了」。v1 就栽在这。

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

全部机制只用 Node + 自己的文件，不依赖任何系统机制。

- **顶层兜底**：Gate 挂 `uncaughtException` / `unhandledRejection` → 记录 + shutdown，不留半死状态
- **崩溃后恢复**：下次 `ensureGate()` 拉起时 `recover()` 重放 journal，把 `working` 状态按 `startedAt + thinkBudget` 与最后心跳重建（§11.2）
- **心跳文件**：`heartbeat` 每 5s 写一次 `{ts, pid}`，供判活留旁证
- **判活用「与」条件**：心跳超过 15s 未更新 **且** `ping` 失败，才断言死了。只看心跳会把 GC 抖动的 Gate 误判成死的；只看 ping 会把「端口在但正在重放 journal」误判成活的
- **连续崩溃保护**：1 分钟内崩 3 次 → cooldown 60s + 写 `gate.crashloop` 事件，`wbm status` 高亮提示

心跳文件不参与任何决策，只用于 `doctor` 与人工排障。**判活的唯一权威仍是 `ping` 的 `nonce`**——心跳是旁证，不是依据。这条界限要守住，否则会滑向「心跳新鲜就当活着」，而那正是 v1 误判的另一种形式。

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
  | 'pending'     // requiresReply 且等待认领，走 queueDeadline
  | 'working'     // 已被 Manager 认领（start），走 thinkDeadline
  | 'escalated'   // 已转人工但不终止（escalate），走 escalationDeadline
  | 'resolved'    // 有结论
  | 'expired'     // 过 deadline，且兜底已完成
  | 'revoked';    // 发送方撤回
```

`pending` / `working` / `escalated` 是**等待中的三个不同状态**，各有独立 deadline（§5.4）。合并它们会退化成一个时限，等于放弃区分"没人管"和"正在管"。

`resolved` 与 `expired` 都必须有 `resolution`（I2）；`pending`/`working`/`escalated` 三者**没有** `resolution`——这是判断"是否已终结"的可靠依据。

状态机（合法迁移，其余一律拒绝并记 `msg.invalid-transition`）：

```
queued ──► delivered ──► acked ──┬──► resolved
   │                             │
   │                             └──► pending ──start──► working ──reply──► resolved
   │                                     │                 │
   │                                     │                 └──escalate──► escalated
   │                                     │                                    │
   │                                     └─queueDeadline 到─► expired        ├─reply──► resolved
   │                                                    working─thinkDeadline 到─► expired
   │                                                                           └─humanSla 到─► expired
   └──► revoked（仅 queued / pending 可撤）
```

`expired` 与 `resolved` 的区别：`resolved` 是有人真答了；`expired` 是时间到了兜底。但**两者都必有 resolution**（I2）。

非法迁移举例（必须被拒，不能静默接受）：

| 尝试 | 为什么非法 |
|------|-----------|
| `expired → working` | 已终结，不可复活 |
| `resolved → escalated` | 已有结论，转人工无意义 |
| `escalated → escalated` | 重复转交，幂等返回而非新建事件 |
| `pending → resolved`（无 `start`） | 必须先认领，否则无法区分"谁判的" |
| `revoked → *` | 撤回是终态 |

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
│         ├─ 到期未回复 → §5.5 的时限分级处理（含 pending→working 两段）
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
3. **超时必须回信。** Manager 在线但一直不回，到 deadline 由 Gate 给结论（§5.5），并明确标注 `kind=policy|fallback`。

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
   ├─ 1. 认领：wbm start <id>...   ← 必须显式声明「我开始处理了」
   │      产生 ask.started 事件，状态 pending → working
   │      从此这条走 thinkBudget，不再走 queueFloor
   │
   ├─ 2. 分组：按「是否互相依赖」切分
   │      独立件 → 并行；有依赖 → 同组串行，组间并行
   │
   ├─ 3. 扇出：每条（组）派一个子代理，携带最小上下文
   │      · 只给它这一条的问题 + 相关规则 + 必要背景
   │      · 不给它整个队列（否则每个子代理都重复读一遍全部上下文）
   │      · 结果格式固定：{decision, confidence, reason}
   │      · 子代理跑超过 20s 仍未返回 → 发一次 wbm beat <id>（§5.4）
   │
   ├─ 4. 汇聚：等全部返回（带整体超时）
   │      · 单个子代理失败不影响其余
   │      · 超时的子代理视为「无结论」，交回 Manager 决定
   │
   └─ 5. 回写：批量 reply，一次提交多条
          · 单条写入毫秒级，不构成瓶颈
          · 幂等：同一 ask_id 重复 reply 只第一次生效
```

第 1 步的 `start` 是整个机制的关键闸门：

- **不做 `start`**，消息停在 `pending`，走 `queueFloor`（等人来）
- **做了 `start`**，状态转 `working`，改走 `thinkBudget`（人已经在想）

这两段的时限可以差 3 倍以上，因为语义完全不同：前者在等一个可能不存在的人，后者在等一个已经开始的工作。

#### 并发上限

不能无限扇出（会耗尽额度与上下文）。硬上限由 Gate 侧的 `adjudication.concurrency` 控制：

| 队列深度 N | 并发 | 说明 |
|---|---|---|
| 1–5 | = N | 全并行 |
| 6–10 | 5 | 两轮 |
| > 10 | 5 | 超出部分排队，且必须分批反馈进度，避免发送方以为被遗忘 |

默认 `concurrency = 5`，可在 `intent.json` 调整。**上限存在的意义不是省资源，而是让"最坏耗时"可计算**——这是能给 `thinkBudget` 定值的前提。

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

### 5.4 状态推进与心跳

#### 四态与三段超时

```
pending ──start──► working ──reply──► resolved
   │                  │
   │                  ├─beat─────► working（刷新心跳，顺延 thinkDeadline）
   │                  │
   │                  └─escalate─► escalated（转交人工，不终止）
   │                                   │
   │                                   ├─human reply──► resolved
   │                                   └─escalationDeadline 到──► expired（halt）
   │
   └─queueDeadline 到──► expired（fallback）

working ──thinkDeadline 到 且 心跳超时──► expired（fallback）
```

三条 deadline 互不覆盖：

| 状态 | 计时依据 | 到期的含义 |
|------|----------|-----------|
| `pending` | `queueDeadline = createdAt + queueFloor` | 一直没人认领，不必再等 |
| `working` | `thinkDeadline = startedAt + thinkBudget`，可被心跳顺延 | 认领了但没进展，疑似卡死 |
| `escalated` | `escalationDeadline = escalatedAt + humanSla` | 已交人工，但人也没答复 |

#### escalated：转交但不终止

`wbm escalate <id> --reason <s>` 不是「停下等人」，而是**把这条挂上人工标签、继续做别的事**。

语义（这是与其他设计的核心差异）：

| 维度 | 行为 |
|------|------|
| 发送方 | **仍在等**，但已被告知「已转人工」+ 预期时间，不是静默等待 |
| Agent | **不等这条**，可以继续处理其他待办、继续正常轮次 |
| Gate | 保留 `escalated` 状态，不改 `resolution`（还没结论） |
| 人工 | 在面板/`status` 看到高亮条目，可随时 `reply` |
| 超时 | `humanSla` 到点后 `halt`，与 `working` 超时的 `halt` 同值 |

状态迁移要点：

1. `escalate` **不产生 `resolution`**，只改 `status` 和记 `ask.escalated` 事件
2. `escalated` 状态下**心跳无效**（Agent 已经交出去了，不该继续占着）
3. 人工 `reply` 是唯一正常出口，`kind=reply`
4. `escalationDeadline` 也可被人工 `beat --as human` 顺延（人在处理但还没结论）
5. `escalated` 可被 Agent **收回**（`wbm start <id>` 再次认领，回到 `working`），用于"人不在，我自己判了吧"

第 5 条容易被忽略但很实用：转交不等于放弃，Agent 发现人工迟迟不来可以收回自己做决定。这比死等或强行兜底都好。

#### 为什么需要 `humanSla`

`escalated` 不能无限挂着——那会让发送方真的无限等，违反 I2/I3。所以人工侧也有 SLA：

| level | humanSla | 到期的含义 |
|-------|---------|-----------|
| `info` | 1800s | 人 30 分钟没理，走 policy 兜底 |
| `low` | 1200s | 同上 |
| `high` | 900s | 同上（无规则则保守值） |
| `critical` | 1800s | `halt`，明确报告"已转人工但仍未确认" |

`humanSla` 比 `thinkBudget` 长得多，因为**人的响应速度天然比 Agent 慢**，用 Agent 的时限要求人不合理。但它仍然是有限的——这是「永不无限等待」在人工路径上的落实。

#### 心跳

`wbm beat <id>` 的语义是「我还在处理这条，别兜底」。Gate 收到后：

```ts
type Heartbeat = {
  at: number;            // 本次心跳时间
  progress?: string;     // 可选：一句进展，纯给人看
  round: number;         // 第几次心跳
};
```

有效条件（三者同时成立才顺延）：

1. 消息状态是 `working`（`pending` 和终态心跳无效）
2. 调用者是当前租约持有者（token 校验，与 reply 同级别）
3. 距上次心跳 ≥ `heartbeat.minInterval`（默认 10s，防止刷）

顺延规则：

```
thinkDeadline = max(thinkDeadline, now + heartbeat.extension)   // extension 默认 60s
总顺延次数 ≤ heartbeat.maxRounds（默认 6）
```

**顺延有硬上限**，这是 I3 的要求。`maxRounds × extension` 是绝对天花板，到顶后无论怎么心跳都兜底，并记 `ask.heartbeat-exhausted` 事件——这是明确的异常信号，说明某个裁决真的失控了，需要人介入，而不是无限续命。

#### critical 的顺延为什么更保守

`critical` 给 4 × 120s（而非 6 × 60s），是有意的取舍：

**drag 没有收益。** 其他级别的兜底是"猜一个保守值"，质量差所以要尽量拖到有人答；但 `critical` 的兜底是 `halt`——干净停下、明确报告"需你确认"。这个结论本身是安全的，拖久了只是把"安全的暂停"延后。**延迟没有换来更好的决定，只延长了卡住的时间。**

**更长时间会诱导错误行为。** 给足 15 分钟，Agent 更可能强行给出一个它并不确定的结论（"总得有个答案"），而在 critical 场景下，一个错的 `continue` 比 `halt` 危险得多。**时限短在这里是保护，不是缺陷。**

#### critical 的出口：`escalate_to_human`

真正复杂的 critical（要不要回滚生产库、要不要跳过灰度）不该由 Agent 靠延长思考解决。所以提供一条显式路径：

```
wbm escalate <id> --reason <s>
```

**转交但不终止**（详见上节）：状态转 `escalated`，Agent 继续做别的，发送方被告知"已转人工"。不产生 `resolution`。

三件事各归其位：

| 情况 | 处理 | 耗时 | 结果 |
|------|------|------|------|
| 简单 critical | Agent 在 600s 内判完 | 一次思考 | `reply` |
| 复杂但有把握 | 心跳续命，最多 4×120s | 最长 1080s | `reply` |
| **没把握 / 要人担责** | `escalate` 转人工，Agent 不等 | 秒级转交 | 人工 `reply`，或 `humanSla` 到 → `halt` |

关键在第三行：**Agent 能主动承认"这个我不该独自决定"，同时不中断自己的工作。** 这比单纯缩短时限有效——缩短只限制了下限，`escalate` 提供了正确出口且不阻塞。

对发送方而言，`escalate` 是**比兜底更好的中间态**：它知道"有人会看"，而不是"系统替我猜了"。回信里明确写：

```jsonc
{ "ok": true, "status": "escalated",
  "escalatedAt": 1796805915, "humanSla": 900,
  "hint": "已转人工，最迟 15 分钟内会有结论；期间可继续处理其他事项" }
```

#### 为什么不靠"Manager 还活着"来推断

旧设计的死路：只要 Manager 在线就认为它在处理。但 Manager 可能：
- 卡在一个超长的推理上
- 在等一个永远不返回的子代理
- 已经崩了但进程还在

心跳是**逐条的、显式的、可观测的**。它回答的是"这一条有没有进展"，而不是"那个会话还在不在"。前者是裁决需要的信号，后者不是。

#### 反向收益：真决策可以给更长时限

有了 `working` 这个明确状态，`thinkBudget` 可以设得比原 `deadline` 大得多，因为：

- 只有**已经开始的**工作才受它约束，不会让排队中的消息白等
- 心跳机制保证卡死的能被识别，不会真的无限期占用
- 顺延上限保证最坏情况可计算

这就是"没人管"和"在管"分离后的直接收益。

### 5.5 时限分级

`pending` 段与 `working` 段分开定值：

| level | queueFloor（pending） | thinkBudget（working） | 顺延上限 | 到期处理 |
|-------|----------------------|----------------------|---------|----------|
| `info` | 600s | 300s | 6 × 60s | policy 裁决 |
| `low` | 300s | 240s | 6 × 60s | policy 裁决 |
| `high` | 180s | **300s** | 6 × 60s | policy（无规则则 fallback 保守值） |
| `critical` | 300s | **600s** | 4 × 120s | 转 `escalated` 或 `halt` | humanSla 1800s |

`escalated` 状态有独立的 `humanSla`（§5.4），不参与上表的 Agent 侧计时。

**注意 `high` 的两段是反的**：排队上限 180s < 思考预算 300s。这是有意的——宁可让发送方等短一点（没人管就早点兜底），一旦有人接手就给它足够时间把事想清楚。旧设计把两者塞进同一个 180s，等于强迫 Manager 在"刚认领就快超时"的状态下工作。

对比旧设计：`high` 原来总时限 180s，Manager 一旦认领就必然时间不够。现在**排队上限仍是 180s**（保护发送方不被无限拖），但**真正开始思考后有 300s**，还能靠心跳再延最多 360s。总耗时上限变成：

```
最坏 = queueFloor + thinkBudget + (maxRounds × extension)
high:  180 + 300 + 360 = 840s
```

发送方看到的仍是"180s 内要么有人开始处理，要么给结论"——**它不必知道后面还能多久**。这是关键：延长的是裁决端的工作时间，不是请求端的等待承诺。

`deadline` 的两段值在消息创建时算定写入 journal，`start` 时写入 `startedAt`。Gate 重启后从 journal 恢复：`pending` 的重算 `queueDeadline`，`working` 的按 `startedAt + thinkBudget` 和我最后一次心跳取大。**timer 是加速器，journal 才是真相。**

`critical` 的 `halt` 语义（v1 设计错误已修正）：

- 会话**停下**，输出"此项需你确认，已暂停"给用户
- 是**结论**，不是**卡死**：会话可以继续接受新指令
- 可被后续 `reply` 覆盖：用户后来答了，Gate 允许用 `reply` 覆盖 `fallback` 结论（仅这一类允许覆盖，其余不可）

### 5.6 policy engine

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

### 5.7 有界性审计（每个可能的阻塞点）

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
| `ensureGate` 拉起后等就绪 | 8s | 判 `not-ready`，写 cooldown 60s |

**静态检查进 CI**：AST 扫描 `src/` 下所有 `await`、`setTimeout`、`fetch`、`sleep`、`wait`，缺少显式 timeout 参数即失败。这是 I3 的机器保证，不靠自觉。

### 5.8 劣化三态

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
`ask.pending`（需要人看）`ask.started`（已认领，转 working）`ask.beat`（心跳顺延）`ask.escalated`（主动交人工）`ask.auto`（规则当场裁掉）`ask.answered` `ask.fallback` `ask.halt` `ask.overridden` `ask.heartbeat-exhausted`（顺延到顶，异常信号）

### 6.6 存储与运维
`store.compacted` `store.degraded` `store.corrupt-recovered` `doctor.report`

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

裁决进度
  wbm start <id>...                声明「我开始处理了」，pending → working
                                   产生 ask.started，从此走 thinkBudget
                                   也可用于从 escalated 收回（重新认领）
  wbm beat <id> [--progress <s>]  心跳，顺延 thinkDeadline（默认 +60s，上限 6 次）
                                   --as human 用于顺延 humanSla
  wbm escalate <id> --reason <s>   转交人工但不终止（§5.4）
                                   Agent 继续做别的，发送方被告知已转人工
  wbm progress <id> <state>        更新可读进展（不参与计时，只给人看）

消息
  wbm send <msg> [--to <id|manager>] [--level <l>]
  wbm ask <question> [--level <l>] [--wait 30s]
  wbm reply <id> <answer> [--kind reply|self]
  wbm reply --batch <file|->        批量 reply，一次提交多条（扇出汇聚用）
  wbm inbox [--since <seq>] [--peek] [--state <s>]
                                   取待处理，--peek 不推进游标
                                   --state 过滤 pending|working|escalated
                                   escalated 条目单独标注，便于优先看
  wbm watch [--since <seq>] [--timeout 120s]
  wbm tail                                 跟 SSE 实时流

运维
  wbm replay --since <ts> [--type <t>]
  wbm export --out <file>
  wbm gc [--keep-days 7] [--apply]
                                   清理旧 journal。**默认只统计不删**（§11.2）
                                   --apply 才真删；没有快照时一条都不删
  wbm panel [--port 48732]         起 Web 面板（§10）。常驻，Ctrl-C 退出
                                   与 Gate 分端口，不在关键路径上

钩子（§9.2）
  wbm hook install                 打印可直接粘贴的 settings.json 片段（**不替你改**）
  wbm hook status                  看当前会话的续轮预算、空闲轮数、已见待办
  wbm hook run --event <e> --stdin 手工执行一次（排障用，读 stdin 的 JSON）
```

`ask` 的返回值契约（决定调用方怎么写）：

```jsonc
// ① 有结论（reply / policy / fallback 都算）
{ "ok": true, "status": "resolved",
  "resolution": { "value": "continue", "kind": "policy", "by": "gate" } }

// ② 无人可问，立刻回信
{ "ok": false, "code": "manager-offline",
  "hint": "可自行裁决，或 wbm claim 后自行接管" }

// ③ 短等待到期，还没结论（不是错误，不是卡死）
{ "ok": true, "status": "pending", "id": "m_123",
  "hint": "稍后 wbm inbox 取" }

// ④ 短等待到期，且已被转交人工
{ "ok": true, "status": "pending", "id": "m_123",
  "escalated": true, "escalatedAt": 1796805915, "humanSla": 900,
  "hint": "已转人工，最迟 15 分钟内会有结论；不是没人管" }
```

四种返回覆盖全部情况，**没有第五种（悬挂）**。这是 I2/I3 在接口层的落实。

③ 与 ④ 都是 `status: pending`（都还没结论，都要稍后取），差别只在 `escalated` 标记。这样做的理由：

- **调用方的基本分支不变**：判 `resolution` 有无 → 判 `status` → 都不是就稍后取。④ 不需要新增分支
- **但能区分关键差异**：③ 是"排队中，可能马上有人接"，④ 是"明确在等人"。对调用方的决策不同——前者值得再等一会，后者该去做别的事
- **`humanSla` 让调用方能算出预期**：知道最迟多久有结果，而不是盲目等

`escalated` 为 `true` 时，`status` 一定是 `pending`（不可能同时是 `resolved`）。若收到 `status: resolved` + `escalated: true`，说明人工已答复，此时以 `resolution` 为准，`escalated` 仅作历史标记。

`inbox` 返回的条目形态（`--json`）：

```jsonc
{ "ok": true, "state": "pending", "items": [
    { "id": "m_12", "state": "pending", "level": "high",
      "text": "数据库迁移是否可回滚？", "remainingMs": 120000,
      "startedAt": null, "escalated": false }
  ],
  "escalated": [                      // 单独一组，不混入 items
    { "id": "m_09", "level": "critical", "escalatedAt": 1796805915,
      "remainingMs": 420000, "reason": "涉及生产库回滚" }
  ] }
```

`escalated` 单列一组而非并入 `items`，直接对应上面「已转人工的条目不要混在待办里」的取舍：Manager 扫 `items` 就是全部要它自己判的，扫 `escalated` 只是知情。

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
| `Stop` | 每轮结束 | `POST /inbox`，有待办则 `exit 2` 注入摘要让会话继续 | 1.5s，超时即返回 0 |
| `UserPromptSubmit` | 用户发言前 | 判断"提示词是否要求接管"，是则 `claim` 并注入租约上下文 | 1.5s |

#### 三道保险，一道都不能省

`exit 2` 是唯一能让会话"不结束"的原生机制，也是唯一能让会话**永不结束**的机制。所以续轮不是无条件的：

| 闸门 | 阈值 | 为什么 |
|------|------|--------|
| **预算** | 最多 12 轮 | 硬上限。到顶就放手，让会话正常结束 |
| **空闲** | 连续 3 轮待办集合没变 | Manager 拿着活却没往前推（卡在某个工具上、或在等用户），再续只是空转 |
| **超时** | 单次钩子 1.5s | 钩子是同步阻塞的，它慢会话就慢。超时即当没这回事 |

用「集合没变」而不是「多久没动」，是因为时间判断必然在某一侧出错——会话一轮可能几秒也可能几分钟。而「同一批 id 连续出现」是**无关于速度**的事实。

两个计数都在 `hook-state.json`，按 `sessionId` 分片：换了 Manager 就是新的预算。不分片的话，新上任的 Manager 会继承上一个会话用剩的额度，可能一轮都没有。

**状态归零也有讲究**：待办清空时必须归零，否则下次 Manager 上任直接撞上 "budget-exhausted"，还以为自己没额度。

#### 钩子绝不能把自己的失败变成用户的报错

整个 `runHook` 的每条路径都以 `exit 0` 收场，只有「确实要注入」才是 `exit 2`。stdin 不是 JSON、Gate 不在、HTTP 超时、内部异常——全部安静放过。一次偶发的文件读失败不该让会话莫名卡住。

同理，**Gate 不在时钩子不等待**：`ensureGate` 要等 8s 就绪，远超预算。钩子只负责「踢一脚」——spawn 出去就不管，本轮返回"不在"，下一轮自然用上。钩子是加速器，不是前提。

#### 多会话隔离：`me` 文件必须按会话分

同一台机器上同时有多个 Agent 会话，这正是要解决的场景，不是边缘情况。如果共用一份 `me`，B 的 `join` 会覆盖 A 的 token，A 下一次写操作就莫名其妙「不是 Manager 了」。

所以路径是 `home/sessions/<安全化的 session_id>`，无 session key 时才用 `home/me`（命令行手工用的单会话模式）。

- **不能是 `home/me/<key>`**：那会让 `home/me` 变成目录，而单会话模式需要它是文件，两种形态争同一路径，结果是「先跑过钩子，之后 `wbm whoami` 报 EISDIR」
- **session_id 必须安全化**：它来自外部输入，可能含 `/`、`..`，直接拼路径就是路径穿越。只保留 `[A-Za-z0-9_-]`，截断到 64 字符

`Stop` 钩子的注入内容必须包含**队列深度与建议动作**，让 Manager 一轮就能决定扇出规模：

```jsonc
<system-reminder data-role="wbm-manager">
你是当前 Manager（epoch=7），有 4 条待办等你裁决：
  m_12 [high] 数据库迁移是否可回滚？
  m_13 [low]  日志级别默认值？
  m_14 [info] 测试用例命名规范？
  m_15 [critical] 生产是否允许直接改配置？
  另有 1 条已转人工（m_09，剩 420s），无需你处理。

无依赖关系，建议执行：wbm adjudicate --batch --concurrency 4
（扇出后约 40s 可完成；当前最早一条剩余 120s）
</system-reminder>
```

两个细节，都直接决定 Manager 能否在超时前完成：

**① 把剩余时间和建议并发写进注入。** Manager 不用自己算 deadline，照着执行即可。

**② 已转人工的条目不混在待办里。** `inbox` 默认只返回 `pending`/`working`，`escalated` 的单独一行汇总说明。否则 Manager 每轮都会看到它们、每轮都要判断一次"这条要不要我管"，纯属浪费轮次。

**无钩子时的降级**：用户拒绝安装钩子（或平台不支持），则 Manager 无法被唤醒，所有 ask 走 deadline 兜底。此时 `wbm status` / SKILL.md 必须显式标注"钩子未安装：Manager 不会主动接活，只能依赖兜底"。不假装正常。

**安装方式：打印配置，不替你改。** `wbm hook install` 输出可直接粘贴的 JSON 片段，但**不写** `settings.json`——那是宿主的配置，不是插件的数据目录。跨过这条线就又是一次「越界」。

### 9.3 自然语言 → 命令 的映射（示例）

| 用户说 | 执行 |
|--------|------|
| "你来管着" | `wbm claim` |
| "帮我问问 B 那个接口好了没" | `wbm ask "接口好了没" --to <B>` |
| "现在都有什么事" | `wbm inbox` |
| "别跑了" | `wbm off` |
| "开机别自启了" | `wbm off`（本就没有自启项，`off` 就是永久的） |

---

## 10. Web 面板

只读为主，单页，零构建（原生 HTML + fetch + SSE）。`wbm panel [--port 48732]` 起，与 Gate 分端口。

**三个视图**（早期设计写过"四个"，其中"流程图"没做——会话只有几个节点时，一张表的
信息密度更高，画图反而更难读。少一个视图不是欠账，是砍掉了不划算的东西）：

1. **状态**：常驻级别与 `levelNote`、Manager 租约剩余、队列计数、会话列表
2. **队列**：pending / working / escalated，附剩余时限
3. **事件流**：journal 时间线（SSE 直通 Gate，见下）

写操作**仅一个**：`answer`（人工裁决）。早期设计还写了 `claim`（接管），实现里没做——
接管需要写租约，而面板不持有会话身份，硬做就得让面板变成一个"假会话"，
反而把身份模型搅浑。接管仍走 `wbm claim`。

### 10.1 三条硬约束

1. **只读**。除了 `answer`，面板不改任何状态。这不是洁癖：两个控制面必然产生
   「我到底在哪个界面点的」这类排查成本，而收益只是一个按钮的便利。
2. **不是依赖**。面板进程挂了，CLI 的一切照旧。所以这里没有保活、没有崩溃重启、
   没有「面板不在就降级」的逻辑——它本来就不在关键路径上。
3. **不引入构建**。单页原生 HTML + fetch + SSE，没有 bundler、没有 npm 依赖。

### 10.2 事件流：转发，但要做两件事

面板把 Gate 的 `/events`（SSE）搬给浏览器，**不重建**。自己攒一份事件列表要处理
断线重连、快照追赶、seq 空洞、背压——这四件 Gate 已经做对了，面板再实现一遍
只会多一处可能错的地方。

但「原样搬」有两个必须处理的细节，都在实现时踩到：

**① 不能给上游设 `timeout`。** SSE 是长连接，空闲时 Gate 只发 `: ping` 保活，
可以几分钟没有业务事件。`timeout` 计的是 socket 静默时间，于是空闲 5 秒就被判超时、
销毁连接——面板右上角一直显示「事件流断开，正在重连…」。
实测：经面板的连接 **5.09s** 被切断，直连 Gate 能撑满 7s。

正确写法是 `socket.setTimeout` 只在**等响应头**这段窗口里生效，拿到响应头立刻
`setTimeout(0)` 撤掉。注意 `http.request` 没有 `headersTimeout` 选项
（那是 Server 的），客户端侧只能是这个写法。

**② 租约 token 必须脱敏。** `manager.claim` 事件里带明文 token，它足以冒充
Manager 作出裁决。journal 是本机文件，写进去可以接受；但面板是给人看的、
可能被投屏或截图，把 token 摆在事件流里是不必要的暴露。

做法是对 `data:` 行做**逐行**替换（`"token":"..."` → `"token":"***"`），
不重组 SSE 帧结构：帧边界、多行 data、事件 id 全不受影响。
逐行替换比「解析再序列化」安全得多。

三个必须处理的边界：

| 边界 | 不处理的后果 | 处理方式 |
|---|---|---|
| Gate 连不上 | 浏览器挂着一个死连接 | 立刻 502 结束响应 |
| 浏览器先断 | Gate 侧留一堆僵尸订阅 | `req.on('close')` 里销毁上游 |
| 上游中途断 | 面板自己攒出半个流 | 结束响应，让 EventSource 自己重连 |

### 10.3 一个容易漏的点：常驻命令不能被杀

`bin/wbm.ts` 原本无条件 `process.exit(code)`。而 `wbm panel` 起了一个监听端口的
server，它靠事件循环活着——于是「面板已启动」刚打印完，进程就死了，端口一起关了。
用户看到一句成功提示和一个连不上的地址，没有任何报错。

现在 `CmdResult.keepAlive` 显式标记「这条命令接管了进程生命周期」，
入口层见到它只设退出码、不调用 `exit`，由 Ctrl-C / SIGTERM 结束。
SIGINT 处理里先 `server.close()` 再退出，否则 SSE 连接会吊着，
浏览器那边要等自己超时才显示断开。

---

## 11. 存储

### 11.1 append-only journal

```
~/.wbm/
  journal/
    journal-000001.jsonl            # 每行一个事件，含 seq
    journal-000002.jsonl            # 超过 8MB 轮转
    journal-000002.<ts>.jsonl       # 轮转时旧段改名留档（不删）
  snapshot.json         # 周期快照（压缩后的状态投影）
  endpoint.json
  intent.json           # enabled / cooldownUntil
  lock                  # 单例锁
  heartbeat
  starts.json           # 崩溃/启动历史（§3）
  policy.json
  sessions/<key>        # 多会话各自的 token（§9.2）
  me                    # 单会话模式的身份文件
```

写入策略：

- 批量 fsync：累积 200 条或每 200ms 一次 `fsync`
- 崩溃最多丢 200ms 内的事件，**但已 ACK 的消息不丢**（先落盘再 ACK）
- 快照：每 1000 事件或每 5 分钟，写 `snapshot.json` + 记录 `snapshotSeq`，之后 journal 可截断

不用 SQLite：`node:sqlite` 在 Node 22 仍是 experimental，`better-sqlite3` 需原生编译，与"零依赖单文件分发"冲突。JSONL + 快照在这个数据量级（万级事件/天）完全够用，且**人类可读**、可直接 `grep`——排障价值远高于查询性能。

### 11.2 垃圾回收（`wbm gc`）

journal 是**唯一的审计真相**。删多了，就再也回答不了「这个决定是谁做的、什么时候做的」——
而这正是这套系统存在的理由之一。所以 gc 的三条硬规则优先于一切性能考虑：

| # | 规则 | 违反后的后果 |
|---|---|---|
| 1 | **没有快照就一条都不删** | journal 是全量真相，删掉等于丢失状态，下次恢复出来是错的 |
| 2 | **含等待中消息所涉事件的段一律保留** | 一条 pending 的 ask 引用的 `msg.created` 可能在几十段之前，删了它恢复时消息就"凭空消失" |
| 3 | **默认不动手**，`--apply` 才真删 | 「删掉之后才发现需要它」不可逆 |

**按段删，不按行删。** 按行删要重写文件，中途崩了就得到半个 journal——那是数据损坏，
比磁盘占用严重得多。按段删只是 unlink 整个文件，原子且可重试。

#### 实现时踩到的三个坑

这一节保留下来，因为它们都属于「不报错、只在某天悄悄丢数据」的类型：

**① 段号解析必须认真实命名。** 文件是 `journal-000001.jsonl`，轮转留档是
`journal-000002.<ts>.jsonl`。早期按「开头的数字」解析，留档全部解析成 0，
排序就乱了——而「最后一段永不删」这条保护**依赖排序正确**。排错了会删掉最新数据。
现在 `segNo()` 认 `journal-` 前缀，且同号时让无时间戳的当前段排在最后。

**② 保护下界不能靠扫文件猜。** 早期实现用正则扫最后一段找 `"status":"pending"`。
但 journal 里存的是**事件**，事件里没有 status 字段——状态是从 `msg.created`、
`ask.answered` 这些事件**投影**出来的。正则恒不命中，于是恒返回 0，
等于规则 2 从来没生效过。

**③ 算保护下界时不能信任快照。** 改成「快照 + 重放尾部」后仍然错过一次：
快照里恰好没有那条 pending 消息，于是保护下界算成 0，活数据被删了。
快照落后是**常态**（它是定期打的），损坏也可能发生。
所以 gc **始终全量重放 journal**，`snapshot` 参数只用于确认「确实有快照」。
gc 是低频手动操作，多花的那点时间完全不值得拿数据去换。

#### 输出要说明「为什么没删」

没有快照时，`gc` 不能只列一堆「保留」——用户会以为 gc 坏了，或者去改 `--keep-days`
（而真正的原因在别处）。所以 `GcReport.blockedBy === 'no-snapshot'` 时，
输出直接写明「先让 Gate 跑一段时间，它会自动打快照」。

### 11.3 启动恢复

```
1. 读 snapshot.json（若有）→ 得到 seq=N 的投影
2. 读 journal 中 seq > N 的事件 → 重放
3. 扫描所有 requiresReply 且 status ∉ {resolved,expired}：
   - deadline 已过 → 立即兜底（§5.5）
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
  SKILL.md              # 自然语言驱动入口（§9.1）
  src/
    core/
      types.ts          # Message / Resolution / Lease / Intent
      ids.ts            # 单调 seq + 随机后缀
      clock.ts          # 单调时钟 + 墙钟分离
      timing.ts         # §5.5 时限模型（纯函数）
      state.ts          # 状态迁移纯函数（start/beat/reply/escalate）
      invariants.ts     # I1-I8 的断言函数（运行时可开关）
      atomic.ts         # writeFileAtomic（同路径串行 + 唯一临时名）
      paths.ts          # home 下所有路径的唯一构造点
    store/
      journal.ts        # append + 批量 fsync + 轮转
      snapshot.ts
      projection.ts     # 内存状态机，所有变更经此
      gc.ts             # §11.2 垃圾回收（三条硬规则）
      recovery.ts       # §11.3
    gate/
      server.ts         # HTTP 路由
      singleton.ts      # §3.4 锁
      lifecycle.ts      # 启动/停机/自愈
      liveness.ts       # §3.3 常驻自述（纯函数，无 IO）
      endpoint.ts       # §3.5 endpoint 文件
      ports.ts          # 固定端口 + 递增探测
      intent.ts         # §3.6 intent.json
      ops.ts            # 业务操作（send/ask/start/beat/escalate/reply/adjudicate）
      router.ts         # §5.1
      policy.ts         # §5.6 纯函数
      timers.ts         # deadline 管理（唯一 timer 来源）
      sse.ts
      store.ts          # Gate 内的 store 装配
      runtime.ts        # 装配 + 生命周期 + 心跳文件
    client/
      http.ts           # 带 timeout 的 HTTP 封装
      ensure.ts         # §3.5 惰性拉起
    cli/
      index.ts          # 命令路由
      args.ts           # 参数解析
      commands.ts       # 各命令实现
      me.ts             # 当前会话身份（WBM_SESSION）
      straw.ts          # 轻量文本渲染
    hook/
      main.ts           # §9.2 Stop / UserPromptSubmit 钩子主体
      budget.ts         # §9.2 续轮预算与空闲闸门（纯函数）
      inspect.ts        # 钩子状态读取（wbm hook status 用）
    panel/
      serve.ts          # §10 面板服务端（只读代理 + SSE 转发）
      index.html        # §10 Web 面板（零构建）
  bin/
    wbm.ts              # CLI 入口（常驻命令不 exit，见 §10.3）
    wbm-gate.ts         # Gate 进程入口
    wbm-hook.ts         # 钩子入口（任何异常都 exit 0）
  scripts/
    bundle.mjs          # 复制源码树成可分发的技能目录（不是打包成单文件）
    build.mjs
  tests/
```

**注意没有 `service/` 目录。** 这是 §3.3 的直接结果：不碰平台特性，就没有平台相关代码可写。

构建与分发（详见 §16）：**一个目录 + 三个入口**（`bin/wbm.ts` / `bin/wbm-gate.ts` / `bin/wbm-hook.ts`），拷进技能目录即用。无 `node_modules`，无原生编译，无打包步骤。

**为什么不打单文件。** 早先的理由是「Gate 与 CLI 必须版本严格一致，否则协议漂移」。但这个理由不成立，而且代价很大：

1. 手写打包器会引入新的 bug 面（ESM import 提升、循环依赖、具名导出重写），出问题时产物已经不可读
2. esbuild 要装依赖，与「零依赖分发」冲突；把二进制放仓库又要分平台，几十 MB
3. **版本一致有更简单的保证**：三个入口本来就是同一份 `src/` 的三个视角。只要它们在同一个目录里，就不存在漂移。物理位置一致比文件数量更本质

`scripts/bundle.mjs` 做的是复制源码树（丢 tests / docs），不是编译。

源码原样分发（`--experimental-strip-types` 直接跑 `.ts`）的三条限制，实现时必须避开：

- 不支持参数属性（`constructor(private x: T)`）
- 不支持 `interface` 与其他类型的联合声明
- 不作用于 `.mjs`

这三条不构成障碍——上面的写法我们本来就不需要。

---

## 13. 测试

### 13.1 分层

| 层 | 范围 | 手段 |
|----|------|------|
| L1 | 状态机、policy、兜底树、时限 | 纯函数 + 假时钟，毫秒级，无 IO |
| L2 | Gate 全链路 | 真起 Gate，多 Client，随机端口 |
| L3 | 故障注入 | 杀 Gate、断 SSE、锁竞争、只读磁盘、时钟回跳 |
| L4 | 不变式 | 随机压测 5000 条消息，断言 I1-I8 |
| **L5** | **真进程 E2E** | **`spawn` 起独立进程跑 CLI / 钩子 / 面板，测跨进程才暴露的问题** |
| **L6** | **GUI 自动化** | **CDP 驱动真浏览器渲染面板，测「人看到的样子」（见 `docs/GUI-TESTING.md`）** |
| **L7** | **多会话实测** | **四个真实宿主进程同时在场，跑「钩子 → 会话 → 裁决」闭环（见 `docs/FOUR-PANE-TESTING.md`）** |

### 13.1.1 L5 到底补的是什么

前四层都在**同一个进程**里调函数：`new GateRuntime()`、`runHook()`、`runEx()`。
逻辑验证上够用，但恰好绕过了这个工具最容易翻车的一整类问题：

| 只在跨进程才暴露的 | 同进程测试为什么测不到 |
|---|---|
| 入口层 `process.exit` 的时机 | `runEx()` 只返回结果，谁也没真的退出过 |
| 并发拉起时的单例锁 | 同进程里的"并发"是两个 await 交错，`'wx'` 语义没被压到 |
| `kill -9` 后的自动恢复 | 同进程里 `stop()` 是优雅停机，残留状态没人造过 |
| 钩子的 stdin/stdout 契约 | 单测直接塞字符串给 `runHook()`，管道语义被跳过 |
| 进程到底活没活 | `keepAlive` 只是同进程里一个布尔值 |

L5 只测这五件事，每条都必须起独立进程。三条自我约束：
**每例独占 home 与端口段**（端口是全局资源，共用会让顺序决定成败）、
**每个 spawn 带超时兜底**（测试自己不许无限阻塞）、
**结束时按 lock 里的 pid 收尸**（不指望优雅停机，它可能已经卡住了）。

### 13.1.2 L6 又补了什么

L5 用 HTTP 验完了"接口对不对"，但面板是**给人看的**。它真正会坏的地方在 HTTP 之下：

| 只有渲染后才暴露的 | HTTP 测试为什么测不到 |
|---|---|
| 标签点了不切换 / 切了内容没换 | 页面不是 HTTP 的一部分 |
| 倒计时停在某个数字不动 | 轮询逻辑在浏览器里 |
| 裁决后卡片不从列表消失 | 要点完整链路才看得见 |
| Gate 死了但顶栏还写「Gate normal」 | 两个数据源在屏幕上打架 |
| 红框不红、灰字不可读 | 得 `getComputedStyle` 才算得出 |

**用 CDP，不用 Playwright**：打包产物零依赖是硬约束，为一个测试引入带浏览器下载的
Playwright，会把"装开发环境"从 30 秒变成 3 分钟。Node 22 自带 `WebSocket` + `fetch`，
只用 4 个 CDP 命令（`Page.navigate` / `Runtime.evaluate` /
`Page.captureScreenshot` / `Emulation.setDeviceMetricsOverride`）就够了，零依赖。

**读 DOM，不读截图**。截图只留档供人复核；断言一律走 `Runtime.evaluate` 取真实文本与
计算样式——像素比对在字体/DPI/主题变化下会碎，失败信息还没指向性。

详见 `docs/GUI-TESTING.md`（含每条的"要防什么 bug"、抓到的真缺陷复盘、新用例的写法规矩）。

### 13.1.3 L7 又补了什么

L5 起的是**我们自己的**进程，L6 看的是**我们自己的**面板。两层都还差一件事：
**钩子是宿主调用的，不是我们调的。**

L7 把四个真实宿主进程摆在一起，只回答一个问题：

> 我说「你来管着」之后，别的会话发来的问题，真的会被我自动处理吗？

| L7 才测得到的 | 前几层为什么测不到 |
|---|---|
| UserPromptSubmit 钩子是否被宿主真的调用 | 那是宿主的协议，我们无法自己触发 |
| Stop 钩子 `exit 2` 是否真的让会话续轮 | 得让宿主在真实轮次边界看到它 |
| 两个宿主会话的 session 文件会不会互相覆盖 | 单进程只有一个 `me` 文件 |
| 裁决结果能否跨进程回写到提问者 | 需要真进程 + 真 HTTP + 真文件 |
| Manager 显示名撞车 | 得有两个同批启动的宿主会话才暴露 |

**用 codebuddy CLI，不用 GUI 自动化**。WorkBuddy 是 Electron 应用，Windows 上
Electron 的全局单例锁会让隔离桌面里的第二个实例把请求转交给已运行实例后自杀——
`open_app` 报成功但进程列表里始终没有新进程。这不是配置问题，是架构限制。
CLI 反而是更好的实测对象：每次 `-p` 都是全新进程，跑同一套钩子协议，且可脚本化断言。

**抓到 2 个真缺陷**：会话显示名撞车（ULID 前 6 位是时间戳，同批会话必然重名）、
以及一次**假绿**（先 `ask` 后让 Manager 上位，Gate 判定 `manager-offline` 立刻 fallback，
后续断言全在测一条从未排队的消息）。两件事都写进了 `docs/FOUR-PANE-TESTING.md`，
因为假绿比红更危险——它让人停止怀疑。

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

**常驻专项**
10. 连续 20 次 `ensureGate` 只产生 1 个 Gate（互斥在锁，不在调用方）
11. 杀 Gate 后下一次调用在 2s 内恢复服务（惰性拉起）
12. `off` 之后任何路径都不拉起（钩子 / `ensureGate` / `status` 各测一次）
13. 崩溃循环 → 60s cooldown + `gate.crashloop` 事件
14. 端口被占用 → 递增探测成功，endpoint 更新，旧 Client 自动跟随
15. 陈旧锁（pid 已死）能被抢占；活锁不被抢占
16. pid 复用攻击：伪造 pid 存在的锁 → 判为死（nonce 校验拦住）
17. `liveness()` 是纯函数，不读任何文件；伪造残留状态不改变级别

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

**时限模型专项（§5.5）**
32. `pending` 走 `queueFloor`，`working` 走 `thinkBudget`，两条计时互不覆盖
33. `start` 后立即改用 `startedAt + thinkBudget`，不再受 `queueDeadline` 约束
34. 排队久后认领：不因 `createdAt` 早而一进来就超期
35. 队列深度 × 单条耗时超过 `thinkBudget` 时**触发告警**而非静默兜底
36. `high` 认领后可用 300s，远大于排队上限 180s（两段分离的直接收益）

**心跳专项（§5.4）**
37. `beat` 在 `working` 状态才有效；对 `pending` 发心跳被拒
38. `beat` 需当前租约 token，冒充者被拒并记 `manager.rejected`
39. 心跳间隔 < `minInterval`(10s) 被忽略，不刷计时
40. 单次心跳顺延 60s；顺延 6 次后到顶，第 7 次无效且记 `ask.heartbeat-exhausted`
41. 心跳顺延有绝对天花板（maxRounds × extension），不会无限续命
42. 心跳中断（`thinkDeadline` 到且无新心跳）→ 兜底，`kind=fallback`
43. Gate 重启后从 journal 恢复 `working` 状态，按 `startedAt + thinkBudget` 与最后一次心跳取大

**critical 出口专项（§5.4）**
44. `escalate` **不产生 resolution**，只把状态转 `escalated` 并记事件
45. 发送方收到的回信是 `status: escalated` + `humanSla`，**不是** `resolved`
46. `escalated` 状态下 Agent 心跳无效（已交出去，不该继续占）
47. 人工 `reply` 是 `escalated` 的正常出口，`kind=reply`
48. `humanSla` 到点 → `halt`，`reason` 区分 `human-timeout` 与 `heartbeat-exhausted`
49. Agent 可从 `escalated` 收回（`start` 再次认领）回到 `working`
50. `beat --as human` 可顺延 `humanSla`
51. 非 Manager（无有效租约）调用 `escalate` 被拒

**CLI 通道专项（§7）**
52. 钩子内只调 CLI，代码中不存在 `hooks → MCP` 的调用路径
53. 若启用 MCP 薄壳，删掉它后全部功能仍可用（实证）
54. MCP 薄壳工具调用 ≤5s 返回，超时返回 `pending` 而非挂起
55. CLI 每条命令可单独手跑，退出码语义明确（0 成功 / 1 用户错误 / 2 环境错误）

**ask 返回契约专项（§8）**
56. 四种返回互斥：`resolved` / `manager-offline` / `pending` / `pending+escalated`
57. `escalated: true` 时 `status` 必为 `pending`（不可能与 `resolved` 并存）
58. 人工答复后 `status` 转 `resolved`，`escalated` 仅作历史标记，以 `resolution` 为准
59. `humanSla` 出现在 ④ 返回中，调用方能算出预期，不盲目等
60. 不存在第五种返回：任何路径都必须给出四者之一

**收尾**
61. shutdown 超过 8s 强制退出
62. journal fsync 卡住 → 降级但服务继续

**钩子专项（§9.2）**
63. 预算：连续续轮 12 次后必放手，第 13 轮 `continue: false`
64. 空闲：连续 3 轮待办集合没变 → 判定卡住放手（用"集合没变"而非"多久没动"）
65. 待办清空后预算归零——换一个 Manager 不该继承上一个的已耗额度
66. 钩子预算状态按 `sessionId` 分片；换会话视为全新
67. `session_id` 含 `../` 等路径穿越字符时不逃出 home
68. 钩子的**每一条**异常路径都以 `exit 0` 收场，只有真要注入才 `exit 2`
69. 钩子不等 Gate 就绪（`ensureGate` 要 8s，超钩子预算）——只 fire-and-forget 踢一脚
70. 钩子全程只在 home 里写字，不碰别处
71. 注入文本里的最早一条若剩余 ≤120s，必须显式提醒（`<` 会漏掉临界点）

**运维专项（§10、§11.2）**
72. 段号解析认 `journal-000001.jsonl` 与 `journal-000002.<ts>.jsonl`
73. 没有快照 → 一条都不删，且 `blockedBy='no-snapshot'`、理由说对
74. 含等待中消息的段一律保留（保护下界来自**全量重放**，不是猜）
75. 快照落后/损坏时仍能从 journal 发现 pending（不迷信快照）
76. 不带 `--apply` → 只统计，磁盘上一个文件都不少
77. 最后一段永不删；轮转留档与当前段同号时当前段仍算"最后"
78. 段里有半行（崩溃残留）不影响 seq 解析
79. 面板只读：GET 各接口后 journal 事件数不变；写操作只有 `answer`
80. 面板端口被占用 → 明确失败；Gate 不在 → `ok:false` 而不是挂住
81. 面板的常驻命令不能被入口层 `exit` 掉（`keepAlive` 契约）
82. SSE 转发是长连接：静默超过 5s 不能被切断（不能给上游设 `timeout`）
83. 事件流里的租约 token 被脱敏，且 SSE 帧结构不被破坏
84. `writeFileAtomic` 失败时清理临时文件，不在用户目录留 `.tmp-*`
85. 重试退避定时器**不能 unref**——否则进程可能提前退出，写入静默丢失

**真进程 E2E 专项（§13.1 L5）**

86. 入口层退出码语义：`0` 成功 / `1` 用户错误 / `2` 环境错误，且 1 与 2 可区分
87. 全新 home 下 8 个进程并发 `join` → journal 里 `gate.start` 恰好 1 次；锁与 endpoint 同 pid；8 个会话都在册
88. `kill -9` 后残留 endpoint 仍在，下一次**需要 Gate** 的调用自行恢复，且必须是新 pid + 出现 `gate.recovered`
89. `panel` 进程不退出（`keepAlive` 契约）、端口可用、GET 一轮不改 journal、SIGTERM 后放手且端口释放
90. 钩子五条异常路径（非 JSON / 空 / 未知事件 / Gate 不在 / 非法参数）全部 `exit 0`，stdout 为空，耗时 < 3s
91. 有待办时 Stop 钩子 `exit 2`，stdout 是单个 `{continue:false, stopReason}`，注入文本含待办 id 与下一步命令
92. 宿主**不关 stdin** 时钩子不许吊死（800ms 兜底生效）
93. 借假 `HOME`/`USERPROFILE` 验证：全流程一个字节都不写用户主目录，所有产物都在 `WBM_HOME` 之下
94. `off` 后三条复活路径（CLI / 钩子 / ask）全被 intent 拦住，且不产生新的 `gate.start`
95. 端口诊断：`EADDRINUSE` 判 `in-use`、`EACCES`/`EPERM` 判 `denied`，两种文案不许混用（**实测发现的真缺陷**）

**GUI 自动化专项（§13.1 L6，CDP 驱动真浏览器）**

G1. 首屏 11 个关键字段全部填满真实值，无一停在 `—`；端口/级别/Manager/队列数/hone 路径逐项校验
G2. 标签切换：目标 section 激活**且**原 section 失活；`location.hash` 跟随；`aria-current` 正确；带 hash 直达可复现
G3. 队列页：critical 徽标恰好 1 个且计算色为红系；escalated 行虚线边框；每张卡片有输入框+按钮；倒计时在 12s 内至少变一次
G3b. `urgent` 阈值：样式表含 `.row.urgent` 规则，且实算边框色为红系
G4. 走界面完成裁决：填输入框+点按钮后卡片**立刻**消失、计数减 1、事件流留痕（含 id 与结论）
G5. Gate 死后不撒谎：连接提示翻红**且**「Gate normal」胶囊同时变「未知」、指示灯 class 含 off、Manager 不再显示在线；恢复后两者同时回归，陈旧标记被清除
G6. 页面无 token 明文，且**必须能看到 `"token":"***"`**（只验"没有明文"会假绿）
G7. 6 个关键 DOM 节点齐全，三个标签逐个点通（任何脚本抛错都会让后续渲染停摆）

**多会话实测专项（§13.1 L7，四个真实宿主进程）**

P1. 隔离 home 起 Gate，不污染用户 `~/.wbm`
P2. 旁观者会话 `whoami` 不显示 Manager（普通会话不被误伤）
P3. Manager 用真实 codebuddy 会话说「你来管着」，UserPromptSubmit 钩子自动 claim，模型自陈已接管
P4. `status --json` 的 `manager.online === true`（Manager 真的在位，不是只在输出里说在位）
P5. `ask` 的消息**必须真的排队**：匹配「等待裁决」且**不**匹配「fallback / 自行裁决」（防假绿守卫）
P6. Manager 用完全无关的提示词续跑（`1+1等于几`），Stop 钩子仍把待办拉回处理
P7. 提问者 `query` 能取到 Manager 写的结论
P8. 审计侧队列最终 `pending 0`
P9. 同批启动的两个宿主会话显示名必须不同（ULID 前 6 位是时间戳，会撞名）

---

## 14. 落地顺序

按"能验证的最小闭环"推进，每步可独立验收。

| 里程碑 | 内容 | 验收标准 |
|--------|------|----------|
| **M1** | `core` + `store`（journal/投影/恢复）+ 假时钟单测 | L1 全绿；杀掉进程后重放状态一致 |
| **M2** | `gate` 单例 + 固定端口 + endpoint + shutdown | 测试 10-17 全绿（常驻专项） |
| **M3** | 路由 + 兜底树 + policy | 测试 1-9 全绿（兜底专项） |
| **M4** | CLI + SSE + `ask/reply/inbox` + 时限模型 | 测试 32-36 全绿（时限模型专项）；测试 56-60 全绿（ask 契约）；双会话手动走通 |
| **M4.5** | 状态推进 + 心跳 + escalate（`start` / `beat` / `escalate`） | 测试 37-51 全绿（心跳 + critical 出口专项） |
| **M5** | 扇出裁决 `adjudicate --batch` + `reply --batch` | 测试 24-31 全绿（扇出专项） |
| **M6** | 常驻边界：`liveness` 自述 + 心跳文件 + 边界守护测试 | 测试 10-17 全绿；静态扫描确认源码不含任何平台命令 |
| **M7** | 钩子（Stop / Prompt）+ SKILL.md | 自然语言驱动走通"你来管着"；测试 52、63-71 全绿 |
| **M8** | Web 面板 + doctor + gc + 打包分发 | 测试 72-85 全绿；排障一条命令定位；打包产物拷进技能目录后开箱可用 |
| **M9** | 真进程 E2E（L5）：入口退出码 / 并发单例 / 崩溃恢复 / 钩子管道契约 / 写入边界 | 测试 86-95 全绿；全部起独立进程验证，不靠同进程函数调用 |
| **M10** | GUI 自动化（L6）：CDP 驱动真浏览器实测面板 | 测试 G1-G7 全绿；`npm run test:gui` 一条命令跑完；截图留档 |
| **M11** | 多会话实测（L7）：四格真实宿主进程跑通「钩子 → 会话 → 裁决」闭环 | 测试 P1-P9 全绿；`npm run test:four` 一条命令跑完；抓到并修复会话撞名缺陷 |

七条排序理由，都是踩过的坑：

1. **M2 在 M3 之前**——常驻不成立，兜底再优雅也没机会执行。
2. **M4.5 在 M5 之前**——扇出的子代理跑久了要靠心跳续命；没有心跳就先把 `thinkBudget` 定死，扇出稍慢即被兜底。
3. **M5 在 M7 之前**——钩子唤醒的前提是 Manager 一轮能处理完，否则唤醒了也超时，白耗额度。
4. **M4 的时限模型先于 M5 的扇出**——不先把两段时限算对，扇出的效果无法验证（可能本来就够快，也可能本来必超）。
5. **M9 放在最后**——它测的全是"装配层"：入口怎么退出、锁怎么互斥、进程怎么死而复生。
   装配之前写它只能测到空壳；装配之后写它，一跑就抓出了端口诊断那个真缺陷
   （`EACCES` 被报成"被占用"）。这类缺陷在前八层的任何一层都不会暴露，
   因为它们根本不看进程边界。
6. **M10 在 M9 之后**——GUI 要等面板能真跑起来才有东西可渲染。
   它抓的缺陷（Gate 死了顶栏还写 normal）是**看截图**发现的：
   HTTP 层 `/api/status` 返回 `{ok:false}` 完全正确，
   错的是"拿到 false 之后没清理旧状态"——纯渲染层问题。
7. **M11 在 M10 之后**——多会话实测要等钩子（M7）和面板（M8）都装配完，
   再让四个**真实宿主进程**上场。它是唯一能回答「我说『你来管着』之后，
   别人的问题真会被自动处理吗」的一层。
   一跑就抓到会话显示名撞车（同批 ULID 前 6 位相同）和一次**假绿**：
   先 `ask` 后让 Manager 上位，Gate 判 `manager-offline` 立刻 fallback，
   后续断言全在测一条从未排队的消息。假绿比红更危险，它让人停止怀疑。

---

## 15. 已知风险与取舍

1. **机器刚启动时 Gate 不在** → 有意接受（§3.3）。影响窗口内没有会话在跑，也就没有消息会丢；消息是落盘的，离线目标走 store-only。
2. **固定端口有冲突风险** → 递增探测覆盖 20 个端口；endpoint 文件让 Client 总能找到。**另注意**：窗口预留端口段里的端口 bind 返回 `EACCES` 而非 `EADDRINUSE`，两者必须分开报（测试 95），否则用户会去查一个不存在的占用者。
3. **停止会话的代价** → Stop 钩子的 `exit 2` 会让会话多轮，可能消耗额度。用预算 + 空闲检测限制，且**默认关闭**，只在用户明确要求"你一直管着"时启用。
4. **不追求强一致** → 单机场景，最终一致 + 幂等足够。不做分布式共识。
5. **面板是便利不是依赖** → 面板挂了不影响核心流程。

---

## 附：与旧实现的关键差异（一句话版）

| 维度 | 旧 | 新 |
|------|----|----|
| 常驻 | 裸进程 + 随机端口 | 惰性拉起 + 固定端口 + 单例锁（不碰系统） |
| 关闭 | `taskkill` | 意图持久化 `intent.enabled` |
| 拉起者 | 每个 Client 各自 `up`，无互斥 → 雪崩 | 每个 Client 都可惰性 ensure，互斥在 Gate 的原子锁里 |
| 持久化 | 全量 JSON 重写 | append-only journal + 快照 |
| 身份 | epoch（公开，可抄） | epoch + 私密 token |
| 兜底 | 不存在 | 决策树 + 四类 resolution |
| 超时 | 部分缺失 | 全链路有界 + CI 静态检查 |
| **裁决** | **Manager 逐条串行，必超时** | **子代理扇出，并发有上限，最坏耗时可算** |
| **裁决状态** | **只有一个 deadline，认领后必然时间不够** | **pending/working/escalated 三段计时 + 心跳顺延** |
| **通信通道** | Python 钩子各自直连 | **统一 CLI，钩子与正常收发共用一条路径** |
| 通信 | 存在 P2P 痕迹 | 唯一中枢，代码里没有 P2P 路径 |
