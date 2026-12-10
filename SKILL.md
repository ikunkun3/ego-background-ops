---
name: ego-background-ops
description: "Operate the agent's Chrome/ego browser in the BACKGROUND by default - never steal the user's foreground window. Use whenever browser work happens through ego_* tools, CDP, or bsk_* and the window must stay out of the way: 别抢我前台, 后台操作, 不要弹出来, 我还在用电脑, background scraping, unattended automation, or any browser task where popping the window forward is unacceptable. Carries the exact CDP calls that un-minimize Chrome, the bg-ego.mjs driver that avoids them, and the window-state tooling to verify it."
---

# Ego Background Ops — 浏览器默认后台操作

## 铁律

**浏览器操作默认不占用前台。** 窗口该 minimized 就 minimized，该在后台就在后台。
用户没主动说"我要看"，就不要把窗口弹出来、不要抢焦点、不要 activate 标签页。

这不是"优化"，是默认行为。前台可见是需要理由的例外，不是默认。

---

## 为什么会被抢前台（已实测验证）

本机实测发现，以下**三个** CDP 调用会把最小化窗口弹回 `normal`。Chrome 版本、窗口管理器和其他插件也可能引入额外触发点，所以操作后仍要检查窗口状态。

| CDP 调用 | 后果 | ego 里谁在调 |
|---|---|---|
| `Target.activateTarget` | 弹回前台 ❌ | `switchTab` / `createTab` / `ensureRealTab` / `useSpace` |
| `Page.bringToFront` | 弹回前台 ❌ | `ego-browser --open` 路径 |
| `Target.createTarget`（默认 `background:false`） | 弹回前台 ❌ | `createTab` 未传 background |

**本机回归清单（最小化下已通过测试）**：

- `Runtime.evaluate` — 读写 DOM、取值、点按钮（配合下方合成事件）
- `Input.dispatchMouseEvent` / `dispatchKeyEvent` — 真实输入事件
- `Page.captureScreenshot` — 截图
- `Page.navigate` — 导航
- `Emulation.setDeviceMetricsOverride` — 视口模拟
- `Target.attachToTarget` — 附着标签页（**不激活**）
- `Target.createTarget` + `background:true` — 后台开新标签
- `Target.getTargets` / `Browser.getWindowBounds` — 只读查询

**本机观察**：最小化窗口里 `document.visibilityState === "visible"`、`hasFocus() === true`。
但要注意：**如果窗口从一出生就 minimized，它的渲染器可能根本不出帧**，
`requestAnimationFrame` 永远不触发，任何 `await` 一帧的 `Runtime.evaluate` 都会挂住。
原生补丁会在每个页面 session 自动启用 `Emulation.setFocusEmulationEnabled`，
让最小化页面继续出帧；只装 `bg-ego.mjs` 时没有这层保护，依赖 rAF 的页面需要先打补丁。
**"最小化就不能自动化"是误解；具体网站仍可能自行判断焦点或可见性。**

---

## 决策：用哪条路

```
需要浏览器操作
├─ 只是读页面 / 取值 / 截图 / 点击
│   └─ bg-ego.mjs（本 skill）→ 不调用已知的提窗 API，保持后台
├─ 需要多标签协同
│   └─ bg-ego.mjs 的 tabs / useTab / newTab(background:true)
├─ 用户明确要看（"打开给我看" / "截图我看看"）
│   └─ ego_* 工具，并先 minimize 掉再操作
└─ 需要登录态 / 用户交互 / 验证码
    └─ 这时才允许前台，操作完立刻 minimize
```

---

## 工具一：bg-ego.mjs（主武器）

路径：`tools/bg-ego.mjs`

直连浏览器 CDP，**从不调 `activateTarget`，开标签一律 `background:true`**。
不会主动最小化或恢复窗口；调用期间保持窗口原有状态。

```bash
node tools/bg-ego.mjs <<'EOF'
{"op":"tabs"}
{"op":"useTab","title":"寿司管家"}
{"op":"info"}
{"op":"eval","expr":"document.title"}
{"op":"snapshot"}
{"op":"click","selector":"button.submit"}
{"op":"fill","selector":"#q","value":"搜索词"}
{"op":"goto","url":"https://example.com"}
{"op":"screenshot","path":"C:/tmp/shot.png"}
EOF
```

单条也行：

```bash
node tools/bg-ego.mjs --op eval --expr "document.title"
```

### op 速查

| op | 作用 | 备注 |
|---|---|---|
| `tabs` | 列所有标签（含 targetId / title / url / current） | 先跑这个定位 |
| `useTab` | 附着到指定标签 | 用 `targetId` / `title` / `url` 匹配；**不激活** |
| `newTab` | 后台开新标签并等加载 | 固定 `background:true`；传 false 会报错 |
| `closeTab` | 关标签 | 可按 title / url 匹配，不必先 useTab |
| `info` | url / title / 视口 / visibility / focused | |
| `eval` | 执行 JS 表达式 | `await:true` 支持 Promise |
| `snapshot` | 页面大纲：可交互元素 + 正文摘要 | 比整页 HTML 省 token |
| `click` | 按 selector 或坐标点 | 自动滚动到视口；元素缺失或被遮挡时失败 |
| `fill` | 写值 + 派发 input/change | 受控组件用 `keys` |
| `keys` | 逐字符真实按键 | 对付只认真实输入的框 |
| `goto` | 导航并等 readyState | |
| `scroll` | 滚轮 | `dx` / `dy` |
| `screenshot` | 截图存盘 | 最小化下正常 |
| `window` | 只读报告窗口状态 | 验证用 |

环境变量 `BG_EGO_WS` 可指向别的 CDP 实例，`BG_EGO_STATE` 可指定其他 browser.json；默认读
`%LOCALAPPDATA%\ego-lite-linux\browser.json`。运行需要 Node.js 22+。

可靠性约定：
- 任一命令失败就停止后续命令，CLI 返回非零退出码，避免在错误标签页继续操作。
- `useTab` / `closeTab` 按标题或 URL 匹配到多个标签时会报错，改用唯一 `targetId`。
- `goto` 等待 `document.readyState === "complete"`；SPA 的异步请求或业务渲染仍需另外等待。
- 本工具只保证自身不调用提窗 API；其他会话、插件或网页弹窗仍可能改变窗口状态。

---

## 工具二：原生补丁（让所有 ego_* 路径默认后台）

`bg-ego.mjs` 只保证自己这条链路不抢前台。DSH 自带的 `ego_navigate` /
`ego_tabs` 仍会走 `Target.activateTarget` / `Page.bringToFront`，所以要让**整套工具**
默认后台，必须给 `dsh-ego-browser` 打补丁：

```bash
python install.py --native
```

补丁文件在 `native/ego-linux/src/`，针对 `dsh-ego-browser 0.9.9`：

- 冷启动加 `--start-minimized`，并加 `--disable-features=CalculateNativeWinOcclusion`；
- 传输层丢弃 `Target.activateTarget` / `Page.bringToFront`，`Target.createTarget` 强制
  `background:true`，建窗后立即最小化；
- 每个页面 session 自动 `Emulation.setFocusEmulationEnabled({enabled:true})`，恢复出帧；
- `window-fit.mjs` 在窗口 minimized 时不再强制 `windowState:"normal"`。

原文件备份到 `~/.dsh/skill-backups/ego-native-<时间戳>/`。
**必须完全退出 DSH 再启动**；旧浏览器进程和旧模块不会热加载。
显式前台：启动前设 `EGO_LINUX_FOREGROUND=1`。

验证（隔离临时 profile，不碰真实浏览器）：

```powershell
node tools/verify-native-background.mjs
```

期望输出 `initial/afterActivation/afterResize = "minimized"`、`visibility = "visible"`、
`frames = 10`。任何一步变成 `normal` 或 rAF 超时，补丁就没生效。

---

## 工具三：winstate.ps1（窗口状态）

路径：`tools/winstate.ps1`

用 `browser.json` 的 pid 精确锁定 agent 窗口——**不要按标题找**，标题一直在变。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools/winstate.ps1 -Action report
powershell -NoProfile -ExecutionPolicy Bypass -File tools/winstate.ps1 -Action minimize
powershell -NoProfile -ExecutionPolicy Bypass -File tools/winstate.ps1 -Action restore
```

输出：

```
AGENT_PID=41884
AGENT_WINDOWS=1
AGENT_WINDOW hwnd=5443388 minimized=True title=... - Google Chrome
FOREGROUND pid=23600 minimized=False is_agent=False title=...
```

`is_agent=True` 就是抢了前台。操作前后各跑一次做回归。

必须用 `powershell -NoProfile -ExecutionPolicy Bypass -File <路径>` 调用。
直接 `&` 会被执行策略拒。

---

## 用 ego_* 工具时的后台纪律

ego 工具链本身（`page.evaluate` / `page.locator().click()` / `page.goto`）不抢焦点。
会抢焦点的是工具层里的 `switchTab` / `createTab`，而原生补丁已在传输层统一拦截。

- **已打原生补丁**：直接用 `ego_*` 即可，切标签、开新标签、打开 URL 都保持后台；
- **未打补丁**：新标签用 `bg-ego.mjs` 的 `newTab(background:true)`，切标签用
  `useTab` + `goto`，避开 `ego_navigate` 和 `ego-browser --open`；
- 无论哪种情况，操作完跑一次 `winstate.ps1 -Action report`，`is_agent=True` 就
  `-Action minimize`。

### 共享实例的坑

同一个 ego 浏览器被多个会话共用时，别的会话切标签会把窗口拽到前台，
还会把你的附着目标抢走。症状是 `info` 返回的 URL 突然变了、窗口标题乱跳。
看到这个就 `tabs` 重新定位，别硬跑。

---

## 工具四：每个对话一个独立浏览器（默认开启，随 `--native` 一起装）

装了原生补丁后，**每个 DSH 会话第一次用到浏览器时各自新开一个 Chrome**，互不干扰：

- 独立 pid、独立 CDP 端口、独立 `--user-data-dir`；
- cookie / 登录态 / 缓存 / task space / 标签 / 窗口尺寸 / 鼠标位置全部独立；
- 独立 `browser.json` / `task-spaces.json` / `ego-cast.json` / `spaces-server.json`；
- 每个会话一个 `--serve` 常驻 shim，不再全插件共用一个；
- 会话间不共用全局串行锁，一个会话的调用不会卡住另一个。

布局：`%LOCALAPPDATA%\ego-lite-linux\sessions\<会话短ID>\` 与 `...\profiles\<会话短ID>\`。

关闭或覆盖：

- 插件设置 `sessionIsolatedBrowsers: false`，或环境变量 `EGO_BROWSER_SESSION_ISOLATION=0`；
- 宿主环境显式的 `EGO_LINUX_STATE_DIR` / `EGO_LINUX_DATA_DIR` / `EGO_LINUX_PROFILE` 优先级最高。

确认当前会话用的是哪个浏览器：`ego_status` / `ego_doctor` 的返回里带
`session`、`stateDir`、`profileDir`。TUI 面板与 cast server 没有自己的会话，跟随最近活跃的会话。

验证（起两个真浏览器，跑完自动清理）：

```powershell
node tools/verify-session-isolation.mjs
node tests/session-isolation.test.mjs   # 15 条断言，不需要装 dsh-ego-browser
```

**注意**：隔离是每会话一个浏览器，所以"别的会话把窗口拽到前台"这个坑在隔离后基本消失，
但同一个会话里的并发调用仍然共享同一个浏览器。

---

## 首次配置（可选）

原生补丁已经覆盖启动参数与提窗调用，**不需要再手改 `chromeArgs`**。
`CHROME_BLOCKED` 会拒绝 `--headless`、`--no-startup-window`、`--user-data-dir`
等危险参数，别往配置里塞。

`disableFrameRelay: true` 可关掉看板 / screencast / cast worker；纯后台批量任务可以开，
代价是失去可视化面板。

---

## 自检清单

操作前：
- [ ] 真的需要浏览器吗？能用 HTTP 就别开浏览器
- [ ] 用 `bg-ego.mjs` 还是 ego_*？多标签/新标签 → bg-ego.mjs
- [ ] `winstate.ps1 -Action report` 记下基线

操作后：
- [ ] `winstate.ps1 -Action report`，`is_agent` 必须 `False`
- [ ] 是 `True` → 立刻 `-Action minimize`，并检查是哪个调用干的

---

## 反面清单（别做）

- ❌ 为了"保险"把窗口弹出来看一眼
- ❌ 用 `ego_navigate` 在共享实例上换页
- ❌ 用 `Target.createTarget` 不传 `background:true`
- ❌ 按窗口标题找 agent 窗口（标题一直在变）
- ❌ 以为"最小化就点不了"——最小化什么都能点
- ❌ 操作完不管窗口状态
