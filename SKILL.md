---
name: wbm
description: 多 Agent 会话之间的消息中枢与裁决兜底。当需要跨会话传话、需要有人统一裁决、或想让某个会话"管着"其他会话时使用。所有消息经由单一 Gate 进程，不存在会话间直连；无人裁决时 Gate 给出确定的兜底结论，任何环节都不会无限等待。触发词：多会话协作、跨会话、会话之间传消息、让某个会话管着、找人裁决、需要审批、wbm。
---

# wbm — 多会话消息闸门

## 先确认命令可用

本文所有 `wbm xxx` 都假设 `wbm` 是你的 PATH 上的命令。如果 `which wbm` 没结果，
先装一次（只往你自己的目录写，不需要管理员权限）：

```bash
node scripts/install-cli.mjs          # 装到 ~/bin，POSIX 出 wbm，Windows 另出 wbm.cmd
node scripts/install-cli.mjs --print  # 只看看会生成什么
node scripts/install-cli.mjs --remove # 卸载
```

装完新开终端。如果提示「不在 PATH 里」，照它给出的那行 `export PATH` 做即可。

> 为什么必须装：技能目录不在 PATH 上。不装的话下面每一条命令都得写成
> `node --experimental-strip-types "<技能目录>/bin/wbm.ts" ...`。

## 这个技能解决什么

你手上有多个 Agent 会话在同时干活。它们之间需要传话、需要有人拍板，
而你不想在几个窗口之间手工搬运，也不想让某个会话卡在「等人回答」上。

wbm 提供一个**单一中枢**：所有跨会话消息都进 Gate，由它路由、持久化、
在没人处理时按规则兜底。会话之间**不存在直连**——这是设计上的硬约束，
不是还没做的功能。

## 何时用

- 一个会话要做的事依赖另一个会话的产出，需要问一句
- 多个会话在抢同一份资源，需要统一裁决
- 你想让某个会话「管着」，其他会话向它请示
- 需要在事后回答「这个决定是谁做的、凭什么」

## 何时不用

- 单个会话自己就能做完 —— 直接做，不要引入协调开销
- 只是想让两个会话共享文件 —— 用文件，不用消息
- 需要实时双向聊天 —— 做不到。会话是按轮存在的，没有"轮次之外执行代码"的能力

## 三条红线

**一、不要自己造通信。** 不要用文件、临时脚本、共享内存绕开 Gate。
绕开的每一条路都会在排查时变成一个黑洞：消息去哪了、谁答的、什么时候答的，
全都查不到。

**二、不要假设 Manager 一定在。** 任何 `ask` 都可能返回「没人可问」。
这不是错误，是正常返回，必须处理：

```jsonc
{ "ok": false, "code": "manager-offline",
  "hint": "可自行裁决，或 wbm claim 后自行接管" }
```

**三、绝不无限等。** 所有命令都自带超时，`--wait` 也有硬上限。
看到 `status: pending` 就去做别的，稍后用 `wbm query <id>` 取结论。

## 命令路由表

用户说什么 → 执行什么。

| 用户说 | 执行 |
|--------|------|
| "你来管着" / "你负责裁决" | `wbm claim` |
| "帮我问问 B 那个接口好了没" | `wbm ask "接口好了没" --to <B的会话名>` |
| "现在都有什么事" | `wbm inbox` |
| "都处理掉" / "你来判" | `wbm adjudicate --batch` |
| "开机别自启了" / "别跑了" | `wbm off` |
| "重新起来" | `wbm on` |
| "现在什么状态" | `wbm status` |
| "出什么问题了" | `wbm doctor` |
| "刚才那条有结论了吗" | `wbm query <id>` |
| "这条我不判了，交给人" | `wbm escalate <id> --reason "..."` |
| "我还要一会儿" | `wbm beat <id> --progress "正在查"` |

## 典型流程

### 发起一次请示

```bash
wbm join --name alice           # 接入（只需一次）
wbm ask "数据库迁移能回滚吗？" --level high --wait 30s
```

四种返回，都必须处理：

```jsonc
// ① 有结论（最理想）
{ "ok": true, "status": "resolved",
  "resolution": { "value": "能回滚", "kind": "reply", "by": "..." } }

// ② 没人可问 —— 自己判，别停
{ "ok": false, "code": "manager-offline" }

// ③ 还在排队 —— 稍后取，别等
{ "ok": true, "status": "pending", "id": "m_123" }

// ④ 已转人工 —— 明确有人在管，可以去做别的
{ "ok": true, "status": "pending", "escalated": true, "humanSla": 900 }
```

### 当管理者

```bash
wbm claim                       # 上任，拿到 token（存在本机，不显示）
wbm inbox                       # 看有哪些要判
wbm adjudicate --batch          # 批量认领，输出可直接分派给子代理的清单
# …… 子代理各自判断 ……
wbm reply --batch -             # 汇总回写（从 stdin 读，允许部分失败）
wbm release                     # 交还
```

`adjudicate` 的输出是给子代理用的：它已经把每条的主题、剩余时间、
回写格式都排好了。**不要逐条 `wbm start` + `wbm reply`** —— 那是串行，
条数一多必然超时。

### 处理超时

`beat` 顺延，但**有上限**（默认 60s × 6 次）。到顶会记
`ask.heartbeat-exhausted`，这是异常信号：说明某条裁决失控了。

真的判不了，用 `escalate` 交给人工 —— 它**不终止**这条消息，
只是把状态转成 `escalated` 并延长 SLA。你可以继续做别的。

## 消息级别与时限

| 级别 | 排队上限 | 认领后思考时间 | 适用 |
|------|----------|----------------|------|
| `info` | 600s | 120s | 参考性询问，答不上也能继续 |
| `low` | 480s | 180s | 可以等 |
| `high` | 180s | 300s | 正常业务阻塞（默认） |
| `critical` | 300s | 120s | 出事时的强制确认 |

**`high` 的两段是反的**：排队 180s 比思考 300s 短。这是故意的——
宁可让发送方早点拿到兜底结论去做别的，一旦有人接手就给足时间想清楚。

`info` 的排队上限比 `critical` 还长，也是故意的：越低级的询问越不急于下结论。

## 装钩子（可选，但强烈建议给 Manager 装）

没有钩子时，Manager 不会被主动唤醒 —— 它只在你跟它说话时才看队列。
所有 ask 仍会在 deadline 到点后兜底，不会丢，但响应会慢。

```bash
wbm hook install        # 打印要粘进宿主配置的片段（不会替你改配置）
wbm hook run stop       # 手工验一次，看看会注入什么
wbm hook status         # 看续轮预算用了多少
```

也可以用脚本一次装好（会识别 WorkBuddy / codebuddy / Claude 三家的配置位置）：

```bash
node scripts/install-hooks.mjs                # 自动探测
node scripts/install-hooks.mjs --host workbuddy --force
node scripts/install-hooks.mjs --remove
```

它默认**不覆盖**已有钩子（退出码 2）—— 钩子会改变会话行为，两边打架很难查。
确认要覆盖时显式加 `--force`。

钩子做两件事：

- **Stop**：每轮结束问一次「还有没有要判的」。有就注入摘要并让会话继续。
- **UserPromptSubmit**：你说「你来管着」时自动 `claim`。

续轮有两道闸门，都不可关：

1. **预算**：最多 12 轮
2. **空闲**：连续 3 轮待办集合没变化 → 判定卡住，放手

所以会话不会停不下来。如果它停得太早，`wbm hook status` 能看到原因。

## 排障

```bash
wbm status          # Gate 在不在、谁在管、队列多深、保障级别
wbm doctor          # 端口/锁/journal/权限 逐项自检
wbm logs --tail 50  # Gate 日志
wbm replay --since 2h   # 事件回放：谁在什么时候做了什么决定
```

常见情况：

| 现象 | 原因 | 怎么办 |
|------|------|--------|
| `ask` 立刻返回 `manager-offline` | 没人 `claim` | `wbm claim`，或接受这个结果自己判 |
| `ask` 一直 `pending` | Manager 在但没看到 | 稍后 `wbm query <id>`；或直接接管 |
| `beat` 被拒 `beat-too-soon` | 心跳太密 | 等提示的秒数再发 |
| `escalate` 报 `token-required` | 不是 Manager | 先 `claim`，或加 `--as human` |
| 命令报 `Gate 没在运行` | 进程不在 | 下一条命令会自动拉起；或 `wbm on` |

## 一个必须知道的事实

**Gate 不保证任何时刻都在。** 它是随用随起的：崩溃后下一次调用即恢复，
但机器刚启动、还没有任何会话碰过它时，它不在。

这不是缺陷，是有意的取舍——它不往你的系统里写任何东西（不装服务、
不改注册表、不动 launchd/systemd），代价就是这一段空窗。

空窗期不会有消息丢失：消息是落盘的，离线目标走 store-only。
