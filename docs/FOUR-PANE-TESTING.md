# 四格会话实测手册

> 这份文档记录的是**最硬的一层验证**：四个真实宿主进程同时在场，
> 跨进程问询、钩子注入、裁决回写，全链路跑一遍。
>
> 结论先说：**9/9 通过**，过程中抓到 2 个真缺陷（都已修复并加回归）。
> 但真正有价值的不是"通过了"，而是**为什么前一次是假绿的** —— 见 §5。

---

## 1. 为什么要做到这一层

前几层的验证各有盲区：

| 层 | 测了什么 | 测不到什么 |
|---|---|---|
| 单元测试 | 纯函数、状态机 | 进程边界、文件竞争 |
| `e2e-real.test.ts` | 起真 Gate 进程，HTTP 打接口 | **钩子**（那是宿主调用的，不是我们调的） |
| `gui-panel.test.ts` | 面板渲染、点击链路 | 同上，且面板只是观察者 |
| **四格实测** | **钩子 → 会话 → 裁决闭环** | 真实用户的模型行为差异 |

只有四格这一层能回答唯一真正重要的问题：

> **我说「你来管着」之后，别的会话发来的问题，真的会被我自动处理吗？**

这个问题没法用单测回答，因为它依赖宿主的钩子协议、
依赖模型在拿到注入文本后是否照做、依赖跨进程的文件与网络。

---

## 2. 为什么用 codebuddy CLI，而不是 GUI 自动化

### 2.1 GUI 路线试过，然后放弃了

原计划是操作 WorkBuddy 的图形界面，新开多个会话窗口。
实际撞到的是**架构限制，不是配置问题**：

- WorkBuddy 是 Electron 应用，Windows 上 Electron 有**全局单例锁**
- 在隔离桌面（Session 2）里启动第二个实例时，它会把请求转交给
  Session 1 里已有的实例，**然后自己退出**
- 表现：`open_app` 返回成功，但进程列表里始终没有新进程；
  主窗口的 `StartTime` 一直停在 `07:47`，说明根本没有新实例起来

日志证据：

```
所有 WorkBuddy-app.exe  StartTime = 2026/12/9 7:47:40~48
会话 2 进程列表：只有 workbuddy-cu-child-host，无 WorkBuddy 主进程
```

所以 GUI 路线在当前环境下不可行。

### 2.2 为什么 CLI 反而是更好的实测对象

| 维度 | GUI | CLI |
|---|---|---|
| 进程独立性 | 受单例锁限制，起不来第二个 | 每次 `-p` 都是全新进程 |
| 钩子协议 | 同一套 | **同一套**，且能看到完整 stdin JSON |
| 可断言 | 只能读像素/DOM | 退出码、stdout、文件、HTTP 全可查 |
| 可重复 | 人工点，不可重放 | 一条命令，可 CI |

关键点：**钩子是宿主无关的能力**。codebuddy CLI 和 WorkBuddy 桌面版
用的是同一个 `settings.json` 钩子协议，测 CLI 就等于测了协议本身。

---

## 3. 四个格子怎么分工

```
┌─────────────────────┬─────────────────────┐
│ 格子 M · Manager    │ 格子 A · 提问者      │
│                     │                     │
│ codebuddy -y -p     │ wbm join 前端       │
│   "你来管着"        │ wbm ask "..."       │
│                     │ wbm query <id>      │
│ → 钩子自动 claim    │ → 取回结论          │
├─────────────────────┼─────────────────────┤
│ 格子 B · 旁观者     │ 格子 C · 审计        │
│                     │                     │
│ wbm join 旁观者     │ wbm status --json   │
│ wbm whoami          │ 观察 pending→0      │
│                     │                     │
│ → 验证不会误伤      │ → 验证队列真的在动  │
└─────────────────────┴─────────────────────┘
```

| 格子 | 角色 | 在测什么 |
|---|---|---|
| **M** | Manager | UserPromptSubmit 钩子能否自动 claim；Stop 钩子能否把它拉回来干活 |
| **A** | 提问者 | 跨进程 `ask` 是否真的排队（而不是被 fallback 掉）；结论能否取回 |
| **B** | 旁观者 | 普通会话会不会被误判成 Manager |
| **C** | 审计 | 队列状态是否真的从 pending 走到 0 |

---

## 4. 怎么跑

```bash
cd wbm

# 预演（不起任何进程）
node scripts/e2e-four-pane.mjs --dry

# 跑全套（用隔离 home，绝不污染你自己的 ~/.wbm）
node scripts/e2e-four-pane.mjs

# 指定 home
node scripts/e2e-four-pane.mjs --home /tmp/wbm-test

# 或者用 npm 脚本
npm run test:four
```

输出示例：

```
[0] 启动 Gate（隔离 home）
  PASS  Gate 启动  Gate 已启动：127.0.0.1:48735（L3）
[2] 格子 M（Manager）用真实 codebuddy 会话接管
  PASS  UserPromptSubmit 钩子自动 claim  模型自陈已接管
  PASS  Manager 已在线  Manager=hook-2dff99
[3] 格子 A（提问者）提出问题
  PASS  A 发出问询且真的排队  已发出，等待裁决（m_mxg4y2qmb69874）
[4] 格子 M 用无关提示词续跑 —— 验证 Stop 钩子主动拉回
  PASS  Stop 钩子把待办拉回处理  模型主动处理了待办
[5] 格子 A 取回结论
  PASS  A 拿到结论  用 cursor：订单是高写入流数据...
════════════════════════════════════════════════════════════════
结果：9/9 通过
```

报告落在 `<home>/e2e-report.json`。

---

## 5. 最关键的一次失败：假绿

**这是整份文档最值得读的一节。**

第一次跑，6/8 通过。两个失败：Stop 钩子没拉回待办、A 没拿到 Manager 的裁决。
表面看是「钩子不工作」，但 journal 给出了完全不同的真相：

```json
{"seq": 4, "type": "ask.fallback",
 "data": {"reason": "manager-offline：无人在线，请自行裁决",
          "message": {"resolution": {"by": "gate", "value": "self", "kind": "fallback"}}}}
```

**问题在时序，不在钩子。** 我先 `ask` 后让 Manager 上位，
Gate 一看「没有 Manager」就立刻按兜底规则自己答了。
后续所有断言都在测一条**从未排过队的消息**。

### 为什么这比"测试失败"更危险

如果那次测试碰巧通过了（比如 fallback 恰好返回了形似结论的文本），
我会得到一个**看起来很绿、实际什么都没验证**的结果，然后据此说「插件能用」。
假绿比红更危险，因为它会让人停止怀疑。

### 修了什么

1. **时序改掉**：先 `B 接入` → `M 接管` → `断言 Manager 在线` → `A 提问`
2. **加了一条守卫断言**：`A 发出问询且真的排队` 必须同时满足
   `匹配 "等待裁决"` **且** `不匹配 "fallback|自行裁决"`
3. **在脚本里写了注释**说明这个语义，防止后人再改回去

```js
// 关键断言：这条消息必须是「排队中」而不是已经 fallback 掉的
const reallyQueued = /等待裁决/.test(ask.out) && !/fallback|自行裁决/.test(ask.out);
```

---

## 6. 抓到的真缺陷

### 6.1 会话显示名撞车（已修）

**现象**：`wbm status` 里出现两个 `hook-01a25a`，分不清哪个是 Manager。

**根因**：`ensureSession` 用 `key.slice(0, 6)` 生成显示名。
宿主的 session_id 是 ULID（`01a25ae1-1ada-7256-...`），
**前 6 位编码的是毫秒级时间戳的高位** —— 同一秒启动的会话必然相同。

```ts
// 修前
name: `hook-${key.slice(0, 6)}`    // 01a25ae1... → "01a25a"
                                   // 01a25add... → "01a25a"  ← 撞了
```

**修法**：取尾部随机段，且只对「像 id 的字符串」做截断，
人起的名字（`pane-m`、`mgr`）原样保留。

```ts
export function shortSessionTag(key: string): string {
  const s = key.trim();
  if (!s) return 'local';
  // 只对像 ULID/UUID 的 id 做截尾：至少 2 个 `-` 且总长 > 20
  const looksLikeId = (s.match(/-/g)?.length ?? 0) >= 2 && s.length > 20;
  if (!looksLikeId) return s;
  const tail = s.slice(s.lastIndexOf('-') + 1);
  return tail.length >= 6 ? tail.slice(-6) : tail || s;
}
```

**回归测试**：`m7-hooks.test.ts` 测试 10b / 10c，锁定「同批会话必须能区分」
和「人起的短名不被切碎」两条。

**为什么值得修**：这不是美观问题。用户在多会话场景下看到两个同名 Manager，
根本无从判断自己那句「你来管着」到底生效在哪个会话里 ——
而这恰恰是这个工具要解决的问题。

### 6.2 钩子改名后必须重装（运维教训）

`shortSessionTag` 只在 `ensureSession` 里用，而 `ensureSession` 在
`wbm-hook.ts` 里被引用。改完源码**必须重新 `npm run build` 并拷进技能目录**，
否则跑的还是旧代码 —— 第一次重跑时就是因为忘了这步，Manager 名字没变。

```bash
node scripts/build.mjs
cp -r dist/wbm/* ~/.workbuddy/skills/wbm/
```

---

## 7. 环境坑：`CODEBUDDY_DISABLE_CUSTOM_MODELS_FILE`

这是本次最耗时的坑，记下来免得再踩。

### 7.1 现象

在 WorkBuddy 的这个会话里跑 `codebuddy`，永远报：

```
Custom model custom-local:deepseek-v4.1-flash-1017 has no endpoint url configured.
Set the "url" field for this model in your model settings (models.json) and try again.
```

但用户在**自己的终端**里跑同一版本（2.190.0）完全正常。

### 7.2 排查过程（记下来因为它是一次教科书式的排除）

| 步骤 | 尝试 | 结果 |
|---|---|---|
| 1 | 往 `~/.codebuddy/models.json` 加 `custom-local:` 前缀条目 | 无效 |
| 2 | 加 `vendor: "Custom"`（对齐 WorkBuddy 格式） | 无效 |
| 3 | 写入**语法错误的 JSON** | **仍然无效** → 证明它根本没读这个文件 |
| 4 | 用 `NODE_OPTIONS` 挂 `fs.readFileSync` 追踪 | 零记录 |
| 5 | 查 WorkBuddy 自己的日志 | **找到真相** |

### 7.3 真相

日志里两行决定性的信息：

```
[CustomModelsProductProvider] productName=CodeBuddy, isWorkBuddy=false,
  userConfigPath=C:\Users\garen\.codebuddy\models.json
Loaded custom models config from user: C:\Users\garen\.codebuddy\models.json
```

用户终端里 `productName=CodeBuddy`，读得到配置。
而从我这里启动的进程，环境里带着：

```
CODEBUDDY_DISABLE_CUSTOM_MODELS_FILE=1
```

**这个变量是 WorkBuddy 主会话注入的**，子进程继承后禁止读取自定义模型文件。
于是 `custom-local:` 模型查不到 url —— 看起来像配置错，实际是被环境禁用了。

### 7.4 修法

任何从 WorkBuddy 内部唤起 `codebuddy` 的脚本，都必须先清掉它：

```js
delete env.CODEBUDDY_DISABLE_CUSTOM_MODELS_FILE;
delete env.CODEBUDDY_SESSION_ID;              // 否则子会话会复用父会话 id
delete env.CODEBUDDY_CONVERSATION_MESSAGE_ID; // 同上
```

`scripts/e2e-four-pane.mjs` 里已有这三行。

### 7.5 顺带发现的另一件事

`~/.workbuddy/models.json` 顶层是**数组**，而 codebuddy 的解析器要求
`{"models": [...]}` 对象形式：

```js
function parseModelsJson(eA){
  if(!eA||"object"!=typeof eA||Array.isArray(eA)) return {models:[]};
  ...
}
```

所以即使让它去读 WorkBuddy 的配置，也会被静默丢弃（返回空列表，不报错）。
两个产品对同一文件名的格式约定不同，这是个容易埋雷的地方。

---

## 8. 四格测出来的行为，逐条解释

### 8.1 「你来管着」→ 自动 claim

注入给模型的内容（钩子 stdout）：

```json
{"continue":true,"hookSpecificOutput":{
  "hookEventName":"UserPromptSubmit",
  "additionalContext":"<system-reminder data-role=\"wbm-manager\">\n你已成为 Manager（epoch=1）..."}}
```

模型的实际回应（节选）：

> 我已接管，当前状态如下。
> **身份**：Manager，`hook-2dff99`（epoch 1），租约剩余约 14 分钟...

注意它自己还补了一句判断：「如果希望我持续照看队列，请把 `wbm hook install`
输出的片段粘贴到宿主配置中」—— 模型意识到钩子未生效时会主动提示。

### 8.2 无关提示词 → 待办被自动处理

这是**整个插件存在的意义**。测试用 `1+1等于几`，完全不提待办：

- 模型先答 `2`
- **然后被 Stop 钩子拉回来**，主动处理了 `m_mxg4y2qmb69874`
- 并且质疑了规则引擎：系统建议 `escalate`（命中「生产」「迁移」两词），
  模型核查后认为「这条建议过重了……为这种问题升级人工，本质上是给系统
  规则命中加一条不必要的人工确认」

这说明 Stop 钩子的 `exit 2` 续轮是真生效的，不是模型"自己想起来"。

### 8.3 结论有实质内容，不是模板

同一个问题「订单接口的分页参数用 page 还是 cursor？」，
不同轮次的结论都是具体的技术判断：

> 用 cursor：订单是高写入流数据，新单不断插在头部，page/offset 分页
> 会因数据变动产生重复和漏项；cursor 以 (created_at, id) 为锚点...

另一个问题（DB 迁移脚本放哪）的结论更完整：

> 放 `wbm/migrations/`，不要放进 `src/`。三条约定：① 目录在仓库根，
> 与 `src/` 平级——迁移是部署产物，不该被 TSC 编译；② 文件名
> `YYYYMMDDHHMMSS_动词_对象.sql`，按字典序即执行序；③ 已执行的文件永不修改...
> **边界说明**：以上只定「文件放哪 + 怎么命名」。真正对生产库执行迁移、
> 写回滚方案，仍然要人工确认后再动，这条我没有替你放行。

最后那句「边界说明」是模型自己划的，提示词里没要求 —— 这是设计里
「Manager 要能划边界」的意外收获。

---

## 9. 写四格实测的 5 条规矩

1. **隔离 home，绝不共用 `~/.wbm`**。四格会频繁 join/claim，
   用你的真实目录会把真实会话状态搅乱。脚本默认 `.e2e-four`。

2. **先有 Manager，再发问**。反过来会触发 `manager-offline` fallback，
   所有断言都在测一条从未排队的消息（见 §5）。

3. **断言要能识破 fallback**。`等待裁决` 和 `自行裁决` 是一对反向信号，
   只查前者会被兜底文本骗过。

4. **每个格子独立 `WBM_SESSION`**。共用会让会话文件互相覆盖，
   表现为「我莫名其妙不是 Manager 了」—— 这正是设计文档里提到过的坑。

5. **提示词要刻意无关**。验证 Stop 钩子时用 `1+1`，不提待办。
   一旦提示词里暗示了待办，就分不清是钩子的功劳还是模型读懂了你的话。

---

## 10. 已知局限

| 局限 | 说明 | 影响 |
|---|---|---|
| 只测了 codebuddy CLI | WorkBuddy 桌面版 GUI 因单例锁无法起第二个实例 | 钩子协议相同，风险可控；但桌面版的 UI 层未验证 |
| 模型行为有随机性 | 结论措辞每次都不同，只能断言"有实质内容" | 不能用快照测试，只能查关键片段 |
| `-c` 续接会话依赖宿主 | codebuddy 的 `-c` 取「最近一次会话」 | 并行跑多个 Manager 会互相抢 |
| 未测长时运行 | 单次实测约 2 分钟 | 租约 15 分钟过期后的交接未覆盖 |
| 未测崩溃恢复 | 钩子进程被 kill 的场景只在 `e2e-real.test.ts` 覆盖 | 组合场景（崩溃 + 有待办）未测 |

---

## 11. 相关文件

| 文件 | 作用 |
|---|---|
| `scripts/e2e-four-pane.mjs` | 四格编排器 |
| `scripts/install-hooks.mjs` | 装/卸钩子，支持 codebuddy / workbuddy / claude |
| `src/hook/main.ts` | 钩子主逻辑（含 `shortSessionTag`） |
| `src/hook/budget.ts` | 续轮预算与空转判定 |
| `tests/m7-hooks.test.ts` | 钩子单测（含 10b/10c 撞名回归） |
| `docs/GUI-TESTING.md` | 面板层实测手册（L6） |
| `docs/DESIGN.md` | 设计文档，§13 是测试分层 |
