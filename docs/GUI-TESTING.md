# GUI 自动化实测手册

> 这份文档不是"用例清单"，而是**怎么亲手复现**。
> 面板坏起来的样子和接口坏掉完全不是一回事：接口返回 200，
> 人看到的却可能是"点了没反应"、"数字停在那不动"、
> "右上角说已连接而左边说 Gate normal"。
> 这些只有把页面真的渲染出来才看得见。

---

## 1. 为什么必须单独做一层 GUI 测试

`e2e-real.test.ts` 用 HTTP 请求验证了"接口对不对"，它覆盖不到下面这些：

| 只有渲染后才暴露的 | HTTP 测试为什么测不到 |
|---|---|
| 标签点了不切换 / 切了但内容没换 | 页面根本不是 HTTP 的一部分 |
| 倒计时停在某个数字不动 | 轮询逻辑在浏览器里跑 |
| 裁决后卡片不从列表消失 | 要看点击→fetch→DOM 更新的完整链路 |
| Gate 死了但顶栏还写「Gate normal」 | 两个独立的数据源在屏幕上打架 |
| 样式失效（红框不红、灰字不可读） | 需要 `getComputedStyle` 才算得出来 |

---

## 2. 技术路线：CDP 而不是 Playwright

### 2.1 为什么不用 Playwright

项目有一条硬约束：**打包产物零依赖**（`npm run build` 出来 47 个文件，不含 `node_modules`）。
为了跑 GUI 测试往 devDependencies 里塞一个带浏览器下载的 Playwright，
会让"装开发环境"从 30 秒变成 3 分钟，而收益只是省下几百行 CDP 调用。

### 2.2 实际用了什么

- **Chrome DevTools Protocol**，通过 WebSocket 直连
- Node 22 **自带** `WebSocket` 和 `fetch`，**一行依赖都不用加**
- 只用到 4 个命令：

| 命令 | 用途 |
|---|---|
| `Page.navigate` | 打开页面 |
| `Runtime.evaluate` | 读 DOM、点按钮、跑断言表达式 |
| `Page.captureScreenshot` | 落截图供人复核 |
| `Emulation.setDeviceMetricsOverride` | 固定视口，让截图可比 |

### 2.3 浏览器发现顺序

找不到就**整组 skip**，不制造"明明没浏览器却红一片"的噪音。

```
Windows : C:/Program Files/Google/Chrome/Application/chrome.exe
          C:/Program Files (x86)/Google/Chrome/Application/chrome.exe
          C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe
          C:/Program Files/Microsoft/Edge/Application/msedge.exe
macOS   : /Applications/Google Chrome.app/Contents/MacOS/Google Chrome
          /Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge
Linux   : /usr/bin/google-chrome | /usr/bin/chromium | /usr/bin/chromium-browser
```

---

## 3. 怎么跑

### 3.1 前置条件

```bash
node --version        # 需要 v20.11+（用到了 --experimental-strip-types）
```

浏览器二选一：Chrome 或 Edge，装在默认路径。**不需要** `npm i`，**不需要** `npx playwright install`。

### 3.2 命令

```bash
# 只跑 GUI 层（约 20 秒）
npm run test:gui

# 或者直接指定
node --test --experimental-strip-types tests/gui-panel.test.ts

# 与其余全部测试一起跑
npm test
```

### 3.3 产物在哪

```
docs/screenshots/
  g1-status.png           首屏三张卡片填满真实值
  g2-events.png           按 hash 直达事件流
  g3-queue.png            队列页：critical 徽标 + escalated 虚线
  g4-answered.png         裁决后事件流留痕
  g4-events-tail.txt      最后 6 条事件的纯文本（可 diff）
  g5-disconnected.png     Gate 死后：胶囊变灰、右上翻红
  g5-reconnected.png      Gate 恢复：自动回到正常
  g6-no-token.png         事件流里 token 显示为 ***
```

**断言不读截图**。截图只给人看——像素比对在字体/DPI/主题变化下会碎，
而且失败信息毫无指向性。所有断言都走 `Runtime.evaluate` 读真实 DOM 和计算样式。

---

## 4. 用例逐条说明

### G1 首屏渲染：不出现占位符

**要防的 bug**：数据源接错。一个字段接错，页面上就是一行 `—`，而页面看起来"能用"。

**怎么测**：把 11 个关键字段的 `textContent` 全取出来，**逐个**断言不等于 `''` 也不等于 `'—'`。

**关键断言**：

- `#sPort` 必须以 Gate 的真实端口开头
- `#sLevel` 必须是 `L3`
- `#sMgr` 必须含 `mgr`（Manager 名字）
- `#sPending` 必须是 `1`（**真实数字，不是"有内容就行"**）
- `#home` 必须是真实路径（含临时目录前缀），而不是悬空破折号

`#home` 这条尤其重要：多开 `WBM_HOME` 时，光看端口分不出哪个面板看的是哪份数据。

---

### G2 标签切换：内容真换 + 写进 URL hash

**要防的 bug**：两个 section 同时 `data-active`（内容叠在一起，或点了没反应）。

**怎么测**：

1. 点「队列」→ 断言队列 section 有 `data-active`，**且状态 section 没有**
2. 断言 `location.hash === '#queue'`
3. 断言当前按钮 `aria-current="true"`（读屏软件靠它）
4. `Page.navigate` 到 `/#events` → 断言落在事件流页（可分享链接）

第 4 条是 consumer 视角的验证：用户把链接发给别人，对方打开应该看到同一页。

---

### G3 队列页：徽标、倒计时、escalated 分组

**要防的 bug**：队列渲染成一个没有层次的列表，critical 和 info 长得一样。

**怎么测**：

| 断言 | 为什么 |
|---|---|
| `#queue .lvl.critical` 恰好 1 个 | critical 必须被单独标出来 |
| critical 徽标的计算色 R 显著大于 G/B | **红系**——深浅主题都是，所以只看色相不看具体值 |
| escalated 行的 `borderStyle === 'dashed'` | 已转人工和"还在等"是两种状态，靠边框区分比靠读文字快 |
| 每张卡片都有 `input[data-input]` + `button[data-send]` | 缺一个就等于"这行不能裁决" |
| 倒计时文本含「剩」 | 时限是这个工具的核心，不能只显示状态 |
| 倒计时在 12s 内**至少变过一次** | 静态数字 = 忘了轮询 |

倒计时那条有个坑：`dur()` 在分钟级是「4m56」这种精度，队列页每 3s 拉一次，
所以等 2 秒往往既没跨过轮询也没跨过秒位。正确做法是**轮询等它变**，
上限给足（12s），但必须真的变——不能因为它慢就放过。

---

### G3b urgent 阈值：剩余 60s 内行边框变红

**要防的 bug**：`--bad` 边框规则失效，临界提醒只剩一个几乎看不见的淡字。

**怎么测**：这条不靠真等（最低 `queueFloor` 也是 180s）。
两条路：

1. 样式表里必须有 `.row.urgent` 规则
2. **实算一遍**：造一个 `class="row urgent"` 的元素挂到 body
   （`position:fixed; left:-9999px` 不干扰布局），读它的 `borderColor`，断言红系，然后移除

第 2 条不是作弊：`urgent` 是纯展示逻辑，输入就是 `remainingMs`。
要保证的是"urgent 时边框是红的"，这完全可以在页面里判定。

---

### G4 通过界面完成一次裁决

**要防的 bug**：点了裁决按钮没反应；或卡片消失了但顶部计数没变；
或数据写进去了但事件流里查不到谁干的。

**怎么测**：**真的走界面**——填输入框 + 派发 `input` 事件 + `click()` 按钮。
不直接 POST 接口（那样测的就是接口，不是界面）。

断言四件事：

1. 卡片**立刻**消失（不等下一次轮询）——"点了没反应"是这类界面最让人怀疑的地方
2. `#queue .row` 数量从 N 变成 N-1
3. 切到事件流，能找到该 id 和裁决内容
4. 把最后 6 条事件写进 `g4-events-tail.txt`（可 diff 的文本，比截图更适合 code review）

---

### G5 Gate 死后界面不撒谎

**这条抓到过真缺陷**，详见第 5 节。

**怎么测**：从 `lock` 文件读出 Gate 的 pid，`SIGKILL` 掉。

六条断言，分两组：

**断开时（①②③④）**

1. `#conn` 出现「重连 / 断开 / 失联 / 无响应」
2. `#tGate` 不再是 `normal`/`ready`，必须是「未知 / 离线 / 断开」
3. `#dGate` 的 class 含 `off` 或 `warn`（指示灯真的变了，不只是文字）
4. `#tMgr` 不再是 `Manager xxx`（Gate 都没了，Manager 不可能还在线）

**恢复时（⑤⑥）**

5. Gate 重新拉起后，`#conn` 回到「已连接」**且** `#tGate` 回到 `normal`/`ready`
6. `#tQueue` 的 `style.opacity` 被清空（陈旧标记要撤掉）

**为什么必须等**：连接文字由 SSE 的 `onerror` **立刻**改，
而胶囊要等 status 轮询（2s）才改。两者的更新节拍不同，
读到一次旧值就判"没修好"是假失败。所以 ② 用轮询等 15s。

---

### G6 token 不出现在页面上

**要防的 bug**：`manager.claim` 事件里的明文 token 被直接渲染出来。
它足以冒充 Manager 作出裁决。

**怎么测**：两条正向 + 一条反向。

1. 页面文本里不许有 `"token":"非*内容`
2. 正文里不许有 16 位以上的疑似 token 明文
3. **但必须能看到 `"token":"***"`**

第 3 条是关键：只看"没有明文"是不够的——万一那条事件压根没渲染，
用例会假绿。必须确认脱敏**真的发生了**。

> ⚠️ 读事件流前要先 `clearFilters()`。筛选按钮是开关，上一个用例留下的
> 筛选状态会让你"看不到本该看到的事件"，表现为莫名其妙的"事件流里没有"。

---

### G7 前端脚本零报错

**要防的 bug**：某处 JS 抛错，后续渲染全部停摆，但页面看起来"只是没数据"。

**怎么测**：

1. 6 个关键节点（`sState` `sPort` `queue` `events` `conn` `home`）全在
2. 三个标签挨个点一遍，每次都断言对应 section 拿到 `data-active`

任何一处脚本抛错，都会让后续渲染停摆，第二条立刻失败。

---

## 5. 这一层抓到过的真缺陷

### 5.1 界面自相矛盾

**发现方式**：G5 第一版跑完后**看截图**——右上角红字写着「事件流断开，正在重连…」，
而就在它左边，一个绿点理直气壮地写着「Gate normal」。

**根因**：`loadStatus()` 在 Gate 不可达时提前 `return`：

```js
if (!d || !d.ok) {
  setConn(false, 'Gate 无响应');
  return;                    // ← 顶栏胶囊从此再也不更新
}
```

顶栏那几个胶囊是**上一次**成功请求的结果。一旦提前 return，
它们就永久停在旧值上。屏幕上同时出现两个互相矛盾的断言，
用户只能猜哪个是真的。

**修法**：加 `markStale()`，Gate 不可达时把实体状态一起打成"未知"：

```js
function markStale() {
  $('dGate').className = 'dot off';
  $('tGate').textContent = 'Gate 未知';
  $('dMgr').className = 'dot off';
  $('tMgr').textContent = 'Manager 未知';
  $('conn').style.color = 'var(--bad)';
  // 数字类胶囊也要标出来：它们是上次读到的值，现在不成立了
  for (const id of ['tQueue', 'tLevel']) {
    const el = $(id);
    el.style.opacity = '.45';
    el.title = 'Gate 不可达，以下是最后一次读到的值';
  }
}
```

恢复连接时要把 `opacity` 和 `title` 还原，否则一次断线会让胶囊永久变淡。

**为什么 HTTP 层测不出来**：`/api/status` 返回 `{ok:false}` 是**正确**的。
错的是"面板拿到 false 之后没有清理旧状态"。这是渲染层的 bug，
只有真的渲染出来、并且**同时看两个位置**才能发现。

### 5.2 端口诊断把 EACCES 报成"被占用"

严格说这属于 `e2e-real.test.ts`，但它是**同一次实测**发现的，一并记在这里。

`WBM_PORT_BASE=49700` 起不来，报「端口全部被占用」。
真因：Windows 预留了整段端口（本机 `netsh int ipv4 show excludedportrange protocol=tcp`
显示 49673–49872），落在里面的端口 bind 返回 **`EACCES`**，端口其实是**空着**的。

原 `tryListen()` 只回布尔，于是把"系统不让我们绑"报成"被占用"，
用户照着去查"谁占了我的端口"永远查不到。**诊断方向从一开始就是错的，比不报错更糟。**

修法见 `src/gate/ports.ts`：`classifyBindError()` 分开 `in-use` / `denied` / `other`，
`describeNoPort()` 在整段被拒时说"被系统预留"并给出 `netsh` 排查命令。

---

## 6. 写新 GUI 用例的规矩

### 6.1 读 DOM，不读截图

```js
// ✅ 读真实文本
await cdp.evaluate('document.querySelector("#sState").textContent')

// ✅ 读真实计算样式（class 名会改，颜色语义不会）
await cdp.evaluate('getComputedStyle(el).borderColor')

// ❌ 比对截图像素
```

截图像素在字体/DPI/主题/滚动条下都会变，失败信息还只说"图不一样"。

### 6.2 等条件成立，不等固定时长

```js
// ✅
await waitFor('document.querySelector("#conn").textContent.includes("已连接")', 15_000)

// ❌
await sleep(3000)
```

`sleep` 在下一次机器变慢时就会随机红。

### 6.3 用真实交互，不走捷径

```js
// ✅ 填输入框 + 派发 input + 点按钮
input.value = '同意'; input.dispatchEvent(new Event('input', { bubbles: true }));
button.click();

// ❌ 直接 POST /api/answer（那测的是接口，不是界面）
```

### 6.4 每个用例清理自己造成的状态

- 切标签前先确认起点
- 读事件流前先 `clearFilters()`
- 造消息用**独立** `WBM_SESSION`（共用 `me` 文件会复用同一个会话）

### 6.5 端口段要避开系统预留区

Windows 上 `49673–49872` 等段被排除，bind 返回 `EACCES`。
本文件用 `51400`（Gate）/ `51480`（面板）/ `51490`（CDP），彼此错开 10 以上。

面板端口**必须动态探测**（`freePort()`），不能硬编码：
它要是落进 Gate 的扫描段 `base..base+19`，两个组件会抢同一个号，
报"端口已被占用"，而真凶是我们自己。

---

## 7. 已知局限

1. **只测了 Chromium**。Firefox / Safari 没测。面板只用了
   `fetch` / `EventSource` / CSS 变量 / 可选链，理论上跨浏览器兼容，
   但没有证据。
2. **没有视觉回归**。截图只留档供人看，没有做基线比对。
   加进来需要一套稳定的像素比对规则（字体渲染跨机器差异很大），
   收益不抵成本。
3. **没有测极端窗口宽度**。固定 1280×900。窄屏下侧栏折行、
   表格横向滚动这些没验证过。
4. **没有测深色主题**。`prefers-color-scheme` 的两套变量都在，
   但只在默认（浅色）下跑过断言。颜色断言写成"红系"而不是具体 RGB，
   理论上两套主题都过，但没有实证。
5. **没有性能断言**。首屏从导航到状态填充约 3–5 秒（含 Gate 启动），
   没有设上限。真要卡这个问题，得把"Gate 启动"和"页面渲染"分开计时。
