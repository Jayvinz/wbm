# wbm —— WorkBuddy 多会话编排

让普通会话通过一句话接入常驻 Manager 的监管。

## 它解决的真实问题

两个 WorkBuddy 会话之间**不能直接通信**。每个会话是独立的上下文窗口，
A 的模型无法给 B 发消息，也没有任何 API 能把 A「升级」成 B 的上级。

所以「提示词让它接入监管」在提示词层面是做不到的。本项目的做法是：

> **提示词负责表态，常驻进程负责落实。**

会话在聊天里说「我加入监管」，只是声明意图；真正让它受控的，
是它每一步都执行 `wbm` 命令。**这是唯一能让提示词产生实际约束力的方式。**

## 架构

```
        ┌──────────────────────────────┐
        │  wbm daemon（唯一常驻主体）   │
        │  状态 / 规则 / 指令队列       │
        └───┬──────┬──────┬──────┬─────┘
            │      │      │      │
         会话A   会话B  会话C   Manager
         (auto) (agent) (human) (LLM)
```

- 会话不是进程，daemon 才是。会话只是 HTTP 客户端。
- 会话之间零直连，所有消息经 daemon 中转。
- daemon 重启后，所有会话一律标记 `offline`，避免幽灵活跃。

## 快速开始

```bash
# 1. 启动常驻进程（后台，脱离终端）
python wbm.py up

# 2. 普通会话接入监管
python wbm.py join --name 写周报 --policy auto

# 3. 受管会话遇到问题/想停下时——这是"受管"的实质
python wbm.py ask "要不要删掉旧版本文件" --level high
#   -> 阻塞，直到有裁决返回

# 4. Manager 侧查看并裁决
python wbm.py inbox
python wbm.py answer a_44b4cf1528 stop --reason "不可逆，交人工"

# 5. 全局视图
python wbm.py status
```

## 三种监管强度

| policy | 谁裁决 | 适用 |
|---|---|---|
| `auto` | 规则引擎立即裁决 | 真正无人值守，值班经理 |
| `agent` | 排队等 Manager 会话（LLM） | 需要判断力，但要有人兜底 |
| `human` | 排队等人工 | 高风险操作 |

规则在 `~/.wbm/policy.json`，支持按会话名覆盖。
`critical` 级别有硬护栏：**任何规则都不能自动放行 critical**。

## 软约束与硬约束（重要）

很多人以为"把提示词写进会话"就管住了，其实只是**软约束**——模型可能忘记、
可能理解偏、可能为了完成任务而"灵活变通"。真正拦住它需要 hook。

| 层 | 机制 | 强度 | 失效条件 |
|---|---|---|---|
| 软约束 | `SKILL.md` + 提示词 | agent **知道**该请示 | 模型不照做，或上下文太长忘了 |
| 硬约束 | `PreToolUse` hook | 动手**前**同步拦截 | daemon 不可达（默认 fail-open） |

只装技能不装 hook，等于"希望它自觉"。要真的拦住，两层都装。

### Skill（软层）

`SKILL.md` 让 agent 在合适的时机想到 wbm：多会话、要人盯、跨会话协商、
要看全局状态。它解决的是**可发现性**——不装技能，agent 根本不知道有这个工具。

### Hook（硬层）

`hooks/wbm_hook.py` 挂在 `PreToolUse` 上，在工具真正执行前同步询问 wbm。
关键性质：

- **只有已 join 的会话被管**，其他会话完全不受影响（技能是全局的，不能误伤）
- 只拦写操作（`Bash`/`Write`/`Edit`/`WebFetch`/`Agent`），`Read`/`Glob`/`Grep` 直接放行
- `rm -rf`、`git push --force`、`drop table` 等升到 `critical`；
  policy 的 critical 硬护栏**不允许自动放行**，`auto` 策略下也照样拦住
- 放行时把裁决理由回传模型（`[wbm] 放行（by）：reason`），让它知道有人在看
- 拦截时返回 **退出码 2**，stderr 作为拒绝理由回给模型

配置（`~/.workbuddy/settings.json`）：

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|Write|Edit|MultiEdit|WebFetch|Agent",
        "hooks": [
          { "type": "command",
            "command": "python \"<wbm 目录>/hooks/wbm_hook.py\"" }
        ]
      }
    ]
  }
}
```

### 失败姿态：默认 fail-open

daemon 挂了怎么办？默认**放行**并留痕。理由：监管进程崩溃不应该让整个
agent 一起瘫掉，那是把可用性绑在一个非关键路径上。

需要严格时设 `WBM_HOOK_STRICT=1`（或 hook 加 `--strict`），改为 fail-closed。

一个真实的坑：早期版本把 `/ask` 的 HTTP 超时和客户端超时设成一样，
结果客户端先断，`r is None`，超时分支永远走不到——**静默放行且不留痕**。
现在服务端 `ask_timeout = 客户端超时 - 3s`，保证 daemon 先返回明确结果。

### 子进程环境：白名单，不是黑名单

`spawn` 拉起子会话时**不能**用 `dict(os.environ)`。daemon 通常由某个 agent 会话的
shell 启动，那个 shell 被宿主注入了上百个变量，其中至少两个会让子 CLI 假故障：

| 变量 | 症状 |
|---|---|
| `CODEBUDDY_API_KEY_DISABLED=1` | 子会话报 `Authentication required`——假的，账号明明已登录 |
| `NODE_OPTIONS`（指向沙箱 shim） | 子会话加载不到依赖，报模型/endpoint 配置错误 |

关键教训是**黑名单永远漏**：这类变量会随宿主版本增加，一个个剔除必然漏掉新的，
而且症状都是"CLI 起不来"，跟变量名毫无关联。所以只保留进程跑起来必需的系统变量
（`PATH`/`USERPROFILE`/`APPDATA`/`TEMP` 等），其余一律不带。

需要额外透传时用 `WBM_CHILD_ENV_PASSTHROUGH=HTTP_PROXY,HTTPS_PROXY` 显式声明，
包括代理在内都不隐式继承。

白名单的隐含风险也踩过一次：漏了 `WBM_HOME`，子会话于是去读 `~/.wbm/port`，
和真实 daemon 的目录对不上，`wbm ask` 直接报"daemon 未运行"。所以 `child_env()`
里 `WBM_HOME` 是单独显式补的，不依赖列表维护。

## 会话内如何被约束（提示词版）

不装 hook 时，至少把这段写进会话提示词（或 `CODEBUDDY.md`）：

```
你已接入 wbm 监管。必须遵守：
1. 每完成一个步骤、以及任何删除/覆盖/外发操作之前，执行：
     wbm ask "<你要做什么>" --level high
2. 退出码 0 = 继续；3 = 必须停止；5 = 无人裁决，暂停并等待。
3. 每完成一步执行 wbm report "<完成了什么>" 上报。
4. 收到 wbm poll 返回的指令时，无条件优先执行。
```

退出码约定是这个机制能被脚本化的关键：

| 退出码 | 含义 |
|---|---|
| 0 | `continue` 放行 |
| 3 | `stop` 必须停止 |
| 4 | `escalate` 升级人工 |
| 5 | 超时无人裁决，应暂停 |

## 命令一览

| 命令 | 作用 |
|---|---|
| `up` / `down` | 启停常驻守护进程 |
| `join --name X --policy auto` | 接入监管 |
| `leave` | 离开监管 |
| `ask "问题" --level high` | 阻塞等裁决（核心） |
| `poll --wait 25` | 长轮询收指令 |
| `direct 目标 "指令"` | Manager 下发指令 |
| `answer ID continue` | 裁决 |
| `report "进度"` | 上报 |
| `inbox` | Manager 看待裁决队列 |
| `asks --status pending\|answered\|all` | 查请示记录（含已裁决，用于对账/审计） |
| `status [--json]` | 全局状态 |
| `spawn "任务" --name X` | Manager 启动新 headless 会话 |
| `card` / `a2a-ask` / `a2a-answer` / `a2a-get` / `a2a-cancel` / `a2a-list` | A2A 协议接口 |
| `call` / `accept` / `reject` / `hangup` / `say` | 会话间通话 |
| `observe` / `unobserve` | 旁听活跃通话（只读） |
| `export --fmt md\|html\|json` | 导出通话时间线 |
| `replay [--fast] [--speed N]` | 终端逐条回放 |
| `panel` | 打开实时监控面板 |

## 测试

79 个自动化用例，全部断言可观察行为，不 mock：

```bash
python tests/test_all.py            # 全跑（约 4-6 分钟）
python tests/test_all.py -k call    # 只跑名字含 call 的
python tests/test_all.py -v         # 失败时打完整栈
```

每个用例用独立的 `WBM_HOME` 和随机端口，起真 daemon、跑真 CLI、发真 HTTP。
最后两条依赖真实 `codebuddy`：一条验证 spawn 出的真实会话能登记，一条跑完整闭环
（spawn → 子会话自己 `wbm ask` → Manager 裁决 → 子会话拿到结论）。
未登录时明确跳过并给出原因，不伪装通过。

测试暴露并修掉的真缺陷：

| 缺陷 | 表现 | 修复 |
|---|---|---|
| `leave` 不生效 | 离开后仍能 `ask`，统计也仍算在线 | `ask`/`direct`/`call` 校验 `left`；`counts` 区分在线与已离开 |
| A2A 默认路径不可达 | `message/send` 永远返回 `COMPLETED` | 新登记会话策略由 `auto` 改 `human`，`INPUT_REQUIRED` 才可达 |
| 计数口径错 | `status` 把已离开会话算进总数 | `counts.sessions` 只算非 `left/exited` |
| spawn 继承污染环境 | 子会话报假 `Authentication required` | 子进程环境改白名单重建，不再 `dict(os.environ)` |
| 白名单漏 `WBM_HOME` | 子会话找不到 daemon，`ask` 报"daemon 未运行" | `child_env()` 显式带上 `WBM_HOME`；`WBM_URL` 也改为真被读取 |
| spawn 的 `WBM_URL` 是死代码 | 注入了但没有任何代码读它 | `wbm.py`/`hook` 的端口解析优先取 `WBM_URL` |
| spawn 默认权限导致空转 | headless 下子会话所有工具调用被拒，`ask` 永不发生 | 默认 `--permission-mode bypassPermissions`（真正的门在 hook） |
| spawn 用 `DETACHED_PROCESS` | 批处理包装器起不来，spawn 假成功 | 改 `CREATE_NO_WINDOW`；`.cmd/.bat` 显式经 `COMSPEC /c` |
| spawn 失败无痕迹 | 进程秒退，会话永远停在 `spawned` | 加早退探测，失败即报错并记 `exit_reason` |
| 裁决后查不到请示 | `/asks` 只返回 pending，无法对账 | 支持 `status=pending/answered/all` 与 `ask_id` 过滤；新增 `wbm asks` |
| 裁决会“复活”已离开的会话 | leave 后补裁决，状态变回 `working`，在视图里显示"在干活" | `op_answer` 与 `op_ask` 唤醒路径都校验 `left/exited`，`leave` 不可逆 |
| 失权 Manager 收不到提醒 | 钩子先判 `is_manager` 就返回了，而失权者恰好 `is_manager=False` | 把 `stale` 判断提到 `is_manager` 之前 |
| `join` 会把 Manager 降级 | 重连时不带 `kind`，无条件回落成 `worker`，与仍持有 Manager 权形成分裂状态 | `kind` 缺省时沿用旧值 |
| Manager 裁决被记成人工 | `--by` 的 argparse 默认值是 `"human"`，永远优先于推导 | 默认改 `None`，按有无 `--epoch` 推断 |

也有几处是**测试自己写错了**（参数名记错、断言口径过窄），一并修正——
这类也要记，否则下次还会踩：

- `poll` 的参数是 `wait` 不是 `timeout`
- `report` 的参数是 `message` 不是 `text`
- `/answer` 的参数是 `ask_id` 不是 `ask`
- 通话审批参数是 `manage`（对应 CLI 的 `--via-manager`），响铃超时是 `ttl`
- Windows 上 `Path("/tmp/x")` 会解析成 `\tmp\x`，与 git-bash 的 `/tmp` 不是同一目录
- `-p` 模式的 prompt 含换行时，正文会被吃掉——多行任务描述写不得
- `wbm ask` 的问题是**位置参数**，没有 `--question`
- `/manager` 不会自动 join（CLI 的 `upgrade` 会）。写用例时得先 `join`——
  这个差异本身是对的：HTTP 层不该偷偷造会话，CLI 层才做用户心智上的便利

## 已验证

- 两会话同时接入，状态互不干扰
- `auto` 策略：危险操作拦截、普通疑问放行、critical 强制拦截
- `agent` 策略：会话阻塞 → Manager 实时裁决 → 会话被唤醒
- Manager 主动下发指令，会话 `poll` 收到且不重复投递
- 离开监管后拒绝请示、拒绝下发、拒绝呼叫
- daemon 重启后状态持久化，在线会话降级为 `offline`
- 通话：三态握手、审批链路 `pending_manager → ringing → active → closed`
- 消息：`sent → delivered → read` 完整流转，未读即断标记 `unread_dropped`
- 旁听：收到消息带 `[旁听]` 前缀，发言被拒、挂断被允许
- 导出：md / json / html 三格式同源，HTML 播放器可调速拖动
- 面板：SSE 实时推送 + 4s 兜底轮询，可直接裁决/代接/挂断/旁听/下发指令
- 越权边界：非参与方发言/挂断被拒，面板越权需显式 `operator: true`
- hook：未接入会话不干预、只读工具直接放行、`rm -rf` 拦为 `EXIT=2`
- hook：`auto` 策略下 critical 仍被拦，规则不得自动放行
- hook：daemon 不可达时 fail-open 放行 / `--strict` 时 fail-closed 拦截
- hook：裁决超时留痕且 daemon 无残留 pending
- spawn：进程拉起、`WBM_SESSION`/`WBM_URL`/`WBM_HOME` 注入、会话注册（用桩 CLI 验证）
- spawn：污染变量不继承（白名单生效，`CODEBUDDY_API_KEY_DISABLED` 不泄漏）
- spawn：静默秒退被识别为失败并记录 `exit_reason`，而不是假装成功
- **真实 codebuddy 闭环**：spawn → 子会话自行 `wbm ask` → Manager 裁决 → 子会话拿到 `continue`
- asks：默认只看 pending，`--status answered/all` 能查到已裁决记录与理由
- install：预览不落盘、`--write` 幂等、`--uninstall` 干净且不破坏其他配置

## 与 Agent Teams 的区别

WorkBuddy Code 自带的 Agent Teams 是**单会话内**的多智能体协作（team-lead 在同一个
上下文里生成成员）。wbm 管的是**跨会话、跨进程**，且 Manager 可以长期常驻，
不依赖某个会话活着。两者互补：团队内部用 Agent Teams，团队之间用 wbm。

---

# A2A 协议支持

wbm 同时暴露**标准 A2A v1.0** 接口。这不是包装一层好看，而是因为协议里有现成的概念对位：

| A2A 概念 | 在 wbm 里是什么 |
|---|---|
| `TASK_STATE_INPUT_REQUIRED` | 会话卡住、等 Manager 裁决 |
| `Artifact` | 裁决结果（decision / reason / decidedBy） |
| `contextId` | 会话，同一会话的多轮请示归到一组 |
| `tasks/cancel` | 强制终止某个挂起请示 |

「会话有问题先问 Manager」不再是我自造的概念，而是**协议里有名字的状态**。
好处是任何 A2A 客户端都能直接接管，不依赖我的 CLI。

## 端点

| 路径 | 作用 |
|---|---|
| `/.well-known/agent-card.json` | Agent Card 发现（也兼容 `/agent.json`） |
| `/a2a` | JSON-RPC 2.0 端点，单个和批量请求都支持 |

## 方法映射

| A2A 方法 | 行为 |
|---|---|
| `message/send`（无 taskId） | 新建请示，按策略裁决 |
| `message/send`（带 taskId） | 答复，恢复 `INPUT_REQUIRED` 的任务 |
| `tasks/get` | 查任务状态与 Artifact |
| `tasks/cancel` | 取消挂起任务 → `CANCELED` |
| `tasks/list` | 按 contextId 列举 |
| `message/stream` | 显式拒绝，返回 `-32004` |

## 状态映射

| 内部状态 | A2A 状态 |
|---|---|
| pending | `TASK_STATE_INPUT_REQUIRED` |
| continue | `TASK_STATE_COMPLETED` |
| stop | `TASK_STATE_CANCELED` |
| escalate | `TASK_STATE_AUTH_REQUIRED` |
| timeout | `TASK_STATE_FAILED` |

## 用法

```bash
wbm card                     # 看 Agent Card
wbm a2a-ask "要不要发出去" --level high --context sX
wbm a2a-list                 # 列出所有 task
wbm a2a-answer <taskId> "同意，但先去第三页"
wbm a2a-get <taskId>         # 看终态与 Artifact
wbm a2a-cancel <taskId>
```

纯外部客户端（不经过 wbm）也能直接用：

```bash
curl -s http://127.0.0.1:PORT/.well-known/agent-card.json

curl -s -X POST http://127.0.0.1:PORT/a2a \
  -H "Content-Type: application/json" -H "A2A-Version: 1.0" \
  -d '{"jsonrpc":"2.0","id":"1","method":"message/send","params":{
        "message":{"messageId":"m1","role":"ROLE_USER","contextId":"sX",
                   "parts":[{"data":{"question":"要不要清空缓存","level":"high"}}]}}}'
```

## 一个设计取舍

A2A Task **不另建状态机**，而是对内部 `asks` 的投影。原因是双份真相必然不一致。
代价是 A2A 的 `submitted` 态在这里没有实际停留时间（新请示直接进裁决或
`INPUT_REQUIRED`），属于有意简化，不是遗漏。

## 为什么 Manager 要靠"注入"而不是"轮询"（关键设计）

会话是**按轮存在**的：用户说一句话，模型跑几轮，然后停下等下一句。它没有
"空闲时执行代码"的概念。这意味着任何"Manager 后台轮询队列"的方案都走不通——
没有后台，只有轮。

三条路及其问题：

| 做法 | 问题 |
|---|---|
| 要求用户每轮先敲 `wbm pending` | 把 CLI 负担转嫁给用户，和"说一句话就接管"的初衷相悖 |
| `Stop` 钩子把人重新叫醒 | 会形成自我驱动的循环，容易失控烧 token |
| `UserPromptSubmit` 注入 | 不占轮、不阻塞、不产生意外轮次——**选它** |

具体做法：用户每次发消息时，钩子把队列摘要塞进 `hookSpecificOutput.additionalContext`。
模型这一轮**开局就看见**"有 3 条在等我"，不需要任何人提醒，也永远不会因为忘了轮询而漏。
队列为空时不注入（省 token），失权时注入一句"你已被接管，停手"。

代价是**只能被动等用户开口**：如果下属急等裁决而用户一直不说话，Manager 不会主动醒来。
这是刻意的——宁可慢，也不让模型自己给自己排轮次。

## epoch：换人之后旧 Manager 必须失权

用户很可能关掉旧 Manager 重开一个。旧会话如果还能裁决，两边会对着同一条请示
互相覆盖，下属看到的结果取决于谁的请求后到。所以每次升级 `epoch + 1`：

- 同一会话重复 `upgrade` **不**涨 epoch（否则它自己每轮刷新就把自己作废了）
- 带过期 epoch 的裁决被拒（`stale manager epoch`，退出码 4）
- **但只比 epoch 数字不够**：epoch 是公开的（注入内容里就写着），任何会话抄过去
  就能裁决。所以 CLI 同时自报 session，daemon 核对"你是不是当前 Manager 本人"，
  不是就报 `not the current manager`
- **不带 epoch 的裁决完全跳过校验**——人是最后兜底，人被系统卡住就没意义了

归属也记清：Manager 带 `--epoch` 裁的记 `manager`，不带记 `human`。
审计时"谁拍板的"比"拍板成什么"更值钱，全记 `human` 就追不回去了。

## spawn 的一条环境限制（实测）

`spawn` 由 daemon 派生子进程。daemon 自己如果是**被沙箱限制的后台常驻进程**，
它可能被禁止再派生子进程——此时连 `cmd /c echo` 都会返回 `code=5`
（`ERROR_ACCESS_DENIED`）、零输出、几十毫秒退出。实测结论：

| daemon 启动方式 | spawn 能否工作 |
|---|---|
| 前台终端里直接跑 `python daemon.py` | ✅ 正常 |
| 普通机器 / 容器里 `wbm up` | ✅ 正常 |
| 受沙箱限制的环境里 `wbm up`（无 console 的后台进程） | ❌ `code=5` |

这不是 wbm 的缺陷，是运行环境不允许"后台进程再派生进程"。遇到时错误信息会直接
说明原因和三种解法，不再表现为"spawn 成功但会话不动"。

顺带两个 Windows 上的坑，都已修掉：

- `DETACHED_PROCESS` 会让 npm 的 `.cmd` 包装器起不来（批处理要 console），改 `CREATE_NO_WINDOW`
- `.cmd`/`.bat` 显式经 `COMSPEC /c` 调用，不依赖 `CreateProcess` 的隐式解析

## 已通过 A2A 验证

- Agent Card 可发现，`supportedInterfaces` 同时声明 JSONRPC 与 HTTP+JSON
- 请示 → `INPUT_REQUIRED` → 同 taskId 追加消息 → `COMPLETED`，Artifact 正确
- `critical` + 危险词 → `CANCELED`，理由带命中规则
- `tasks/cancel` 把挂起任务置为 `CANCELED`
- 未知 taskId → `-32001`；streaming → `-32004`
- 外部 curl 客户端全程可用，未注册 contextId 自动登记

---

# 会话间通话（call）

普通会话不能直接找另一个会话说话——协议上不允许，技术上也没通道。
所以要经过 **Manager 中转的、需要对方同意的双向通话**。

## 为什么必须走 Manager

如果允许任意会话直接建连，等于绕过了监管：一个受管会话可以随时拉个"同伙"
私聊，Manager 完全不知情。所以通话的默认路径是**申请 → 审批 → 响铃 → 同意 → 建连**，
Manager 是必经节点，但它默认放行（只在 `--via-manager` 时阻塞审批）。

## 状态机

```
  pending_manager ──forward──> ringing ──accept──> active ──hangup──> closed
         │                       │                    │
         └──过期──> expired      ├──reject──> rejected│
                                 └──过期──> expired  └──过期──> closed
```

三态握手是核心：**申请方无法单方面建立通道**。这一点和 A2A 的
`INPUT_REQUIRED` 是同一个思路——停住、等对方表态、再继续。

## 用法

```bash
# 前端会话申请与后端通话
wbm call 后端 --reason "接口字段对不上" --session sFE

# 需要 Manager 先过一道
wbm call 后端 --reason "想改 schema" --via-manager --session sFE

# 后端查看有没有人来电
wbm incoming --session sBE

# 同意 / 拒接
wbm accept c_5392e31bc3 --session sBE
wbm reject c_5392e31bc3 --reason "风险太高" --session sBE

# 双向对话（两侧地位完全对等）
wbm say c_5392e31bc3 "用 camelCase 还是 snake_case？" --session sFE
wbm say c_5392e31bc3 "统一 camelCase" --session sBE

# 收消息（通话消息走同一个 poll 队列）
wbm poll --session sFE

# 挂断 + 复盘
wbm hangup c_5392e31bc3 --session sFE
wbm call-info c_5392e31bc3
```

| 命令 | 作用 |
|---|---|
| `call <目标> --reason` | 申请通话 |
| `--via-manager` | 先经 Manager 审批 |
| `accept` / `reject` / `hangup` | 接听 / 拒接 / 挂断 |
| `say <call_id> "内容"` | 发言，投给对端 |
| `incoming` | 待接来电 |
| `calls [--all]` | 通话列表 |
| `call-info` | 详情含完整消息记录 |
| `forward <call_id>` | Manager 批准转达 |

## 关键约束（都已实测）

| 约束 | 行为 |
|---|---|
| 非参与方发言 | 拒绝，`非通话参与方不能发言` |
| 挂断后发言 | 拒绝，`通道已不可用（closed）` |
| 自己呼叫自己 | 拒绝 |
| 目标不存在 | 拒绝 |
| 同一对会话重复申请 | 复用未结束的那条，不重复响铃 |
| 响铃无人接 | TTL（默认 120s）后 `expired` |
| 通话超长 | `session_ttl`（默认 3600s）后 `closed` |
| daemon 重启 | 所有未结束通话强制 `closed`，通道不跨进程存活 |

## 一个必须注意的联动

会话卡在等裁决（`blocked`）时，仍然**必须能收到来电**，否则一个正在等人的
会话永远不知道有人在找它。所以通话事件会打断 `blocked` 投递。

但反过来有个坑：`poll` 曾会把 `blocked` 直接改成 `working`，
导致「有人等你确认」这件事被掩盖。已修正为：**poll 后重新检查是否仍有待裁决 ask**，
有则维持 `blocked`。

## 与 A2A 的关系

两者解决不同层面的问题，不要混用：

| | 管什么 | 谁在两端 |
|---|---|---|
| `ask` / A2A Task | 会话向**监管方**请示 | 会话 ↔ Manager |
| `call` | 会话向**平级会话**协商 | 会话 ↔ 会话 |

一句话：`ask` 是向上请示，`call` 是横向协商。`call` 的申请在
`--via-manager` 模式下仍然经过 `ask` 那套审批，两层是叠加而非替代。

# 消息级确认（已读 / 送达）

`say` 默认会**等到对方把消息取走**才返回，而不是发进队列就宣告成功。
发出去 ≠ 对方看到，这个区别在跨会话协作里是关键。

```
sent ──投递到对端队列──> delivered ──对端 poll 取走──> read
                                                └── 未读就挂断 ──> unread_dropped
```

```bash
# 默认：最多等 3 秒已读，超时如实报告仍是 delivered
wbm say c_xxx "接口字段确认一下" --session sFE
# msg_225c164683  已送达  -> sBE
# msg_225c164683  仍是已送达（对方未取走）

# 不等，发完就走
wbm say c_xxx "仅供参考" --no-wait
```

`delivered` 在消息刚落队列时写入，`read` 由对端 `poll` 触发回写
（`calls.mark_read()`），时间戳都留在 `log[]` 里，导出时能看到每条消息
停留了多久才被读。通话结束时仍未读的消息不会被悄悄丢弃，而是标记为
`unread_dropped` 并计入 `unreadDropped` 统计。

# 通话时间线导出与回放

三种格式，同一份数据源（`timeline.build()`），保证导出与回放不会各说一套。

```bash
wbm export c_xxx --fmt md            # 落盘到 ~/.wbm/exports/
wbm export c_xxx --fmt html          # 自包含播放器，双击即开
wbm export c_xxx --fmt json --stdout # 管道给别的工具
wbm replay c_xxx                     # 终端里按真实时间间隔逐条重放
wbm replay c_xxx --fast              # 不等待，直接全部列出
wbm replay c_xxx --speed 4           # 4 倍速
```

`html` 产物是**单文件**，无外部依赖、无构建步骤，内含播放/暂停、上一条/
下一条、进度条拖动、0.5x–8x 调速。数据以 JSON 注入 `__DATA__` 占位符，
注入时转义 `</` 防止提前闭合 script。

时间线不只是消息列表，还包含事件（发起/接听/结束）、**相对时间偏移**、
以及 `gaps`——静默超过 30 秒的区间会被单独标出来，复盘时一眼看到
"这里双方卡了 4 分钟"。

```json
{
  "stats": {"messages": 4, "read": 4, "unreadDropped": 0, "longestGap": 0},
  "gaps": [],
  "timeline": [
    {"offset": 0.0,  "kind": "apply",  "who": "前端"},
    {"offset": 9.7,  "kind": "accept", "who": "后端"},
    {"offset": 14.7, "kind": "say",    "who": "前端", "status": "read"}
  ]
}
```

# Manager 旁听活跃通话

Manager（或任何有 `call_id` 的会话）可以旁听进行中的通话，**只读**。

```bash
wbm observe c_xxx   --session sMG   # 开始旁听
wbm poll            --session sMG   # 收到的消息带 [旁听] 前缀
wbm unobserve c_xxx --session sMG   # 停止旁听
```

旁听的语义边界很明确：

| 行为 | 结果 |
|---|---|
| 收到后续所有消息 | 是，前缀 `[旁听]` |
| 发言 | 拒绝，`旁听者不能发言，只能观察` |
| 挂断 | 允许（旁听者也在 `close` 的 allowed 集合里） |
| 追溯旁听前的消息 | 不补发，旁听只对之后的消息生效 |

不补发是刻意的：旁听是"现在开始看"，不是"把历史也给你"，否则
Manager 会误以为自己是当事人。

# 实时监控面板

```bash
wbm panel          # 打开 http://127.0.0.1:<port>/
wbm panel --no-open  # 只打印地址
```

单页 HTML，无构建步骤，直接由 daemon 在 `/` 提供。五块内容：

| 区域 | 显示 | 可操作 |
|---|---|---|
| 会话 | 状态、策略、asks 数、最后动作 | — |
| 通话 | 状态、参与方、消息数、旁听者 | 代接 / 挂断 / 旁听 / 回放 |
| 待裁决 | 级别、申请人、问题 | 放行 / 停止 / 升级 |
| 下发指令 | 选目标 + 输入框 | 直接投递到会话 poll 队列 |
| 实时事件流 | 全部事件（含 `poll.deliver`） | — |

数据有**两条通路**：`EventSource('/stream')` 实时推送，加上 4 秒兜底轮询。
SSE 挂掉时页面顶部会显示"已断开，重连中"，轮询仍然保证数据不冻结——
纯 SSE 方案在网络抖动时会静默失效，这是刻意的冗余。

面板的越权操作（挂断别人的通话）走显式 `operator: true`，不是靠猜测某个
特殊名字绕过权限校验。`accept` 则以被叫方身份代接，保留"只有被叫方可以
接听"的约束不被破坏。

## 事件总线

面板与导出的底层是 `events.py` 的环形缓冲（`MAX_EVENTS = 2000`）。
`log_event()` 双写文件与总线，但**只发一次**——早期版本在 `op_poll` 里
`log_event` 之后又手动 `BUS.publish` 了一次，导致面板上每个 `poll.deliver`
都出现两条完全相同的帧。已修正。

| 端点 | 用途 |
|---|---|
| `GET /stream?since=N` | SSE，带 `retry: 2000`，15s 心跳 ping |
| `GET /` `/panel` | 监控面板 |
| `GET /export/<id>?fmt=` | 直接下载时间线（html/md/json） |
| `POST /events` | 拉取事件（`since` 或 `limit`） |



