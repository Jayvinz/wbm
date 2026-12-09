---
name: wbm
display_name: 多会话编排
display_name_en: Multi-Session Orchestration
description: "当任务需要多个会话协作、需要有人盯着别跑偏、或需要跨会话通话协商时使用。把当前会话接入常驻 Manager 监管：动手前自动请示、卡住时有人裁决、可与其他会话双向通话、全过程有监控面板和时间线回放。触发词：多会话、多个 agent、会话协作、接入监管、接管、审议、审批、盯着点、别跑偏、跑偏了、卡住了、要不要继续、跨会话、通知另一个会话、和另一个会话商量、通话、wbm。也可用于查看整个系统状态、导出通话记录、打开监控面板。"
description_zh: 把会话接入常驻 Manager 监管，支持动手前请示、跨会话通话、实时监控面板与时间线回放。
description_en: Attach a session to a long-running Manager for pre-action approval, cross-session calls, a live panel, and timeline replay.
version: 0.1.0
author: "Jayvinz"
license: MIT
tags:
  - orchestration
  - multi-agent
  - session
  - approval
  - a2a
agent_created: true
---

# wbm —— 多会话编排

## 这个技能解决什么

WorkBuddy 的每个会话有独立的上下文窗口，**会话之间无法直接通信**。
所以"让 A 会话去管 B 会话"在提示词层面做不到——只能靠一个常驻进程当中转站。

wbm 就是这个中转站。它把"谁在做什么、要不要放行、谁能跟谁说话"这些
跨会话的事，落到一个独立于任何会话存活的服务里。

## 能力分两层，别混

| 层 | 机制 | 强度 |
|---|---|---|
| 软约束 | 本技能（SKILL.md）+ 提示词 | agent **知道**该请示，但可能忘记 |
| 硬约束 | `PreToolUse` hook | 动手**前**同步拦截，绕不过去 |

只装技能、不装 hook，效果取决于模型自觉。要真的拦住，必须两层都装。

## 两种角色：干活的和管事的

一个会话要么是 **worker**（干活、遇事请示），要么是 **Manager**（裁决、调度）。
同一个技能，两套动作。**用户不应该为了当 Manager 去敲命令**——他说一句话就应该完成升级。

### 用户想接管时的说法（都能触发）

> 你来管着 / 你当管理者 / 这个活儿你盯着 / 你来裁决 / 剩下的听你安排

听到这类话，立刻执行：

```bash
wbm upgrade --name 给这个会话起的名字
```

这一条命令同时完成三件事：没 join 就自动 join、标记为 Manager、**打印一份交接单**——
里面有待裁决队列、每条的建议、下属状态、以及接下来该用哪条命令。读完就能开始干活。

### Manager 每轮的标准动作

```bash
wbm pending          # 看队列（带建议），每轮开头跑一次
wbm answer <ask_id> continue --reason "理由" --epoch <交接单里的 epoch>
```

`--epoch` 必须带。它防的是：用户关掉旧 Manager 重开一个之后，旧会话手里的裁决
还在路上，两边对着同一条互相覆盖。带 epoch 的裁决一旦过期会被直接拒掉（退出码 4）。

想批量处理可以用 `wbm pending --json` 拿结构化队列，自己判断后逐条 `wbm answer`。

### 不用记得住：待裁决会自动出现

装了 hook 之后，只要你是当前 Manager，**用户每次发消息时队列摘要会自动附在上下文里**
（`UserPromptSubmit` 注入）。你不需要等用户说"看看队列"，也不会因为忘了轮询而漏掉。

注入的内容长这样：

```
你是 wbm 的 Manager，当前有 2 条待裁决。
epoch=3
- a_xxx [high] worker1: 要清空缓存目录吗  ← 建议终止（依据：命中不可逆操作）
- a_yyy [info] worker2: 报错了能重试吗    ← 建议放行（依据：普通错误，允许自行重试一次）
```

### 裁决的分寸（重要）

建议只是参考，**最终判断在你**：

- 标了「建议放行/终止」且带规则依据的：常规情况直接照裁，不用回头问用户
- `critical` 级别的：**没有建议**，这类操作后果不可逆，必须你自己看清楚再决定；
  拿不准就 `escalate` 升级给人
- 不要逐条把"要不要放行"转述给用户——那样等于没接管，只是多绕了一层

### 停手与换人

```bash
wbm leave            # 当前会话退出监管 / Manager 卸任
```

想换人接管就让另一个会话 `wbm upgrade`，旧的会自动失权。

**失权后你会收到明确提醒。** 如果你已经不再是当前 Manager，下一轮开口时会看到：

```
你之前是 wbm 的 Manager，但已被另一个会话接管（当前 epoch=2，你手上的已过期）。
停止裁决，不要再发 wbm answer，避免与当前 Manager 对冲。
```

看到这段就**真的停手**——不要继续按记忆里的队列裁决，也不要自己把 epoch 改成新值
（改了也会被 `not the current manager` 挡回来）。要重新接手，让用户再说一次「你来管着」。

### 两个容易被绕过的点（已知并已拦）

- **抄 epoch 没用**：epoch 是公开的（注入内容里就写着）。所以裁决时除了 epoch，
  CLI 还会带上自己的 session，daemon 会核对"你是不是当前 Manager 本人"，
  不是就报 `not the current manager`。
- **人工永远能兜底**：不带 `--epoch` 的 `wbm answer` 不做任何代际校验，
  人被系统卡住就没意义了。这种裁决在记录里标记为 `human`，Manager 裁的标记为
  `manager`——审计时能分清是模型自作主张还是人下的令。

## 典型触发场景

用户说这些的时候，主动考虑接入：

- "这个活儿挺大，分几个会话做" / "多开几个 agent"
- "你盯着点，别乱改"
- "删之前先问我"
- "让另一个会话跟你对一下接口"
- "看看现在都在干嘛"（→ 面板）

## 怎么用

### 第一步：确认 daemon 在跑

```bash
wbm status
```

没跑就起一个（后台常驻，脱离终端）：

```bash
wbm up
```

### 第二步：把当前会话接进去

```bash
wbm join --name 我给这个会话起的名字 --policy agent
```

`--policy` 决定谁裁决：

| 策略 | 谁裁决 | 适合 |
|---|---|---|
| `auto` | 内置规则引擎，立即返回 | 无人值守，跑批 |
| `agent` | 一个 Manager 会话（LLM） | 有主管盯着 |
| `human` | 人工 `wbm answer` | 高危操作 |

**重要**：`auto` 下普通请求会被规则直接放行，不会等人。
想真的被拦住，用 `agent` 或 `human`。

### 第三步：动手前请示（核心）

```bash
wbm ask "我要删除 build 目录重新构建" --level high
```

这会**阻塞**直到有裁决返回，退出码可直接用于脚本：

| 退出码 | 含义 | 该怎么做 |
|---|---|---|
| 0 | `continue` | 继续原计划 |
| 3 | `stop` | 必须停止，不要换个说法重试 |
| 4 | `escalate` | 升级人工，等指示 |
| 5 | 超时无人裁决 | 暂停并报告，不要擅自继续 |

### 第四步：与其他会话通话

前提是**对方同意**，申请方无法单方面建连。

```bash
wbm call sBE --reason "对齐接口字段"          # 申请
wbm incoming                                  # 对方查看来电
wbm accept c_xxx                              # 对方同意
wbm say  c_xxx "用 snake_case 还是 camelCase"  # 双向发言
wbm poll                                      # 收消息
wbm hangup c_xxx                              # 挂断
```

需要 Manager 先过一道时加 `--via-manager`。

`say` 默认会等对方**真的取走**消息才返回（`sent → delivered → read`），
发出去不等于对方看到。急着走加 `--no-wait`。

### 查状态 / 复盘

```bash
wbm status                    # 全局视图
wbm panel                     # 开浏览器里的实时监控面板
wbm calls                     # 通话列表
wbm export c_xxx --fmt html   # 导出可回放的时间线
wbm replay c_xxx --fast       # 终端里逐条重放
wbm observe c_xxx             # 旁听进行中的通话（只读）
```

面板能直接裁决、代接、挂断、旁听、下发指令，不用回命令行。

## 装 hook（要硬约束才装）

在 `~/.workbuddy/settings.json` 里加：

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|Write|Edit|MultiEdit|WebFetch|Agent",
        "hooks": [
          {
            "type": "command",
            "command": "python \"<本技能目录>/hooks/wbm_hook.py\""
          }
        ]
      }
    ]
  }
}
```

hook 的行为：

- 只有**已 join** 的会话才被管，其他会话完全不受影响
- 只拦写操作（Bash/Write/Edit/WebFetch/Agent），Read/Glob/Grep 直接放行
- 命中 `rm -rf`、`git push --force`、`drop table` 等升到 `critical`，
  policy 的硬护栏不允许自动放行，必须人工 `wbm answer`
- daemon 不可达时**默认放行**（fail-open），避免监管挂了把 agent 一起拖死；
  要严格模式设 `WBM_HOOK_STRICT=1`

## 退出监管

```bash
wbm leave
```

离开后 hook 自动不再干预该会话。

## 不要做的事

- 不要用 `auto` 策略然后期待被阻止——它会自动放行
- 不要在 `stop` 之后换个措辞重试同一操作
- 不要在没有 `call_id` 的情况下猜通话 id，用 `wbm calls` 查
- 不要手工改 `~/.wbm/state.json`，那是 daemon 的持久化文件

## 参考

完整命令、A2A 协议映射、状态机细节见本目录 `README.md`。
