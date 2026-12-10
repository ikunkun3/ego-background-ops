# ego-background-ops

让 DSH 的 ego / Chrome 浏览器**默认在后台工作**：读取页面、点击、输入、切换标签、截图，都不主动把窗口弹到用户前台。

这是一个可直接安装的 DSH skill，同时提供独立的 Node.js CDP 驱动。

## 为什么需要它

部分 ego 工具路径会调用 `Target.activateTarget`、`Page.bringToFront`，或以默认 `background:false` 创建标签。在 Windows 上，这些调用可能把已经最小化的 Chrome 重新提到前台。

`tools/bg-ego.mjs` 直接使用 CDP：

- 附着标签时不调用 `Target.activateTarget`；
- 不调用 `Page.bringToFront`；
- 新标签固定使用 `background:true`，拒绝 `background:false`；
- 命令失败后立即停止，不再对可能错误的标签执行后续操作；
- 窗口工具只读报告状态，只有显式 `-Action minimize|restore` 才改变窗口。

## 环境

- DSH ego-browser 正在运行，并存在 `browser.json`；
- Node.js **22 或更新版本**（使用内置 `WebSocket`）；
- `bg-ego.mjs` 依赖 Node.js 标准库，无 npm 第三方依赖；
- `winstate.ps1` 使用 Win32 API，仅支持 Windows；CDP 驱动本身可在其他平台配合 `BG_EGO_WS` 使用。

## 安装为 DSH skill

将完整目录复制到：

```text
%USERPROFILE%\.dsh\skills\ego-background-ops
```

也可以直接克隆为该目录：

```powershell
git clone https://github.com/ikunkun3/ego-background-ops "$env:USERPROFILE\.dsh\skills\ego-background-ops"
```

或一条命令自动探测并安装：

```bash
python install.py            # 自动探测 skill 目录并复制
python install.py --link     # 开发模式：目录联接，改一处生效
python install.py --native   # 同时给本机 dsh-ego-browser 0.9.9 打原生后台补丁
```

新会话中选择 `ego-background-ops` skill 即可。若当前会话的 skill 目录已经缓存，重新打开会话。

## 原生后台补丁（让所有 ego_* 路径都后台）

只装 skill 时，`bg-ego.mjs` 自带的后台行为立即生效；但 DSH 原来的 `ego_navigate` / `ego_tabs` 仍可能调用 `Target.activateTarget` / `Page.bringToFront`。要让整套 ego 工具默认后台，需要给 `dsh-ego-browser` 打补丁：

```bash
python install.py --native
```

补丁内容（`native/ego-linux/src/`）：

- Chrome 冷启动带 `--start-minimized`，并关闭 Windows 原生遮挡检测，避免最小化窗口的渲染器被冻结；
- 传输层默认丢弃 `Target.activateTarget` 与 `Page.bringToFront`，新标签强制 `background:true`，建窗后立即最小化；
- 每个页面 session 自动启用焦点仿真，让最小化窗口的 `requestAnimationFrame` 继续运行；
- 窗口缩放逻辑保留原 `minimized` 状态，不再强行恢复 `normal`。

原文件会备份到 `~/.dsh/skill-backups/ego-native-<时间戳>/`。**完全退出并重启 DSH** 后生效；旧浏览器进程不会热加载补丁。

需要临时把窗口放到前台时，设置 `EGO_LINUX_FOREGROUND=1` 再启动。

### 验证

```powershell
node tools/verify-native-background.mjs
```

该脚本使用隔离的临时 profile 冷启动真实 Chrome，验证建标签、激活、窗口缩放后仍为 `minimized`，页面可见且 rAF 正常，不会碰用户正在用的浏览器。

## 每个对话一个独立浏览器（默认开启）

`python install.py --native` 同时会安装会话隔离补丁（`native/lib/index.js` + `native/ego-linux/src/paths.mjs`）。装上之后，**每个 DSH 会话第一次用到浏览器时，会各自新开一个互不干扰的 Chrome**：

| 维度 | 隔离后 |
| --- | --- |
| Chrome 进程 | 每个会话一个独立 pid、独立 CDP 端口 |
| 用户数据 | 独立的 `--user-data-dir`，cookie / 登录态 / 缓存互不共享 |
| 标签与窗口 | 独立的 task space、标签、窗口尺寸、鼠标位置 |
| 状态文件 | 独立的 `browser.json` / `task-spaces.json` / `ego-cast.json` / `spaces-server.json` |
| 常驻 shim | 每个会话一个 `--serve` 进程，不再全插件共用一个 |
| 并发 | 会话间不再共用一把全局串行锁，一个会话的调用不会阻塞另一个 |

目录布局：

```text
%LOCALAPPDATA%\ego-lite-linux\sessions\<会话短ID>\   # browser.json 等状态
%LOCALAPPDATA%\ego-lite-linux\profiles\<会话短ID>\   # Chrome user-data-dir
```

会话短 ID 取自 DSH session id，去掉 `session-` 前缀后清洗并截前 8 位。

开关与覆盖：

- 关闭隔离（回到所有会话共用一个浏览器）：在插件设置里把 `sessionIsolatedBrowsers` 设为 `false`，或在宿主环境设 `EGO_BROWSER_SESSION_ISOLATION=0`；
- 宿主环境里显式写了 `EGO_LINUX_STATE_DIR` / `EGO_LINUX_DATA_DIR` / `EGO_LINUX_PROFILE` 时，以你写的为准；
- `ego_status` / `ego_doctor` 的返回里会带 `session`、`stateDir`、`profileDir`，可以直接确认当前会话用的是哪个浏览器。

TUI 面板与 cast server 自身没有会话，它们跟随最近活跃的那个会话。

### 验证

```powershell
node tools/verify-session-isolation.mjs
```

该脚本用两组不同的 `EGO_LINUX_STATE_DIR` / `EGO_LINUX_PROFILE` 驱动真实的 shipped runtime，起两个浏览器，断言它们的 pid、CDP 端口、wsUrl、profile 目录、state 目录两两不同，且各自的 `browser.json` 只指向自己的进程，跑完自动 `--stop` 并清理临时目录。

另有 `tests/session-isolation.test.mjs`（15 条断言）：它从 `native/lib/index.js` 抽取隔离 helper 在沙箱里求值，所以不需要本机装 dsh-ego-browser 就能跑；helper 改名或契约变化时它会失败而不是静默通过。

## 快速使用

先列出标签：

```powershell
node tools/bg-ego.mjs --op tabs
```

读取当前附着的页面：

```powershell
node tools/bg-ego.mjs --op info
node tools/bg-ego.mjs --op snapshot
```

按唯一 `targetId` 附着标签，再点击和输入。将下面的 JSON Lines 通过 stdin 传入：

```json
{"op":"useTab","targetId":"TARGET_ID"}
{"op":"fill","selector":"#q","value":"background test"}
{"op":"click","selector":"button[type=submit]"}
{"op":"screenshot","path":"artifacts/result.png"}
```

PowerShell 示例：

```powershell
@'
{"op":"useTab","targetId":"TARGET_ID"}
{"op":"info"}
'@ | node tools/bg-ego.mjs
```

单条命令也可以全部使用参数：

```powershell
node tools/bg-ego.mjs --op eval --expr "document.title"
node tools/bg-ego.mjs --op goto --url "https://example.com" --timeout 20000
```

### 支持的操作

`tabs`、`useTab`、`newTab`、`closeTab`、`info`、`eval`、`snapshot`、`click`、`fill`、`keys`、`goto`、`scroll`、`screenshot`、`window`。

关键行为：

- `useTab` / `closeTab` 的标题或 URL 匹配不唯一时会失败，需传 `targetId`；
- `click` 会滚动元素到视口中央，并拒绝点击被遮挡的元素；
- `fill` 拒绝禁用或只读控件；只接受真实键盘输入的控件使用 `keys`；
- `goto` 等待 `document.readyState === "complete"`，不等于 SPA 完成全部异步渲染；
- 所有命令共享一次调用内的附着状态，任一失败即终止，进程退出码为 1。

## 窗口状态检查（Windows）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools/winstate.ps1 -Action report
powershell -NoProfile -ExecutionPolicy Bypass -File tools/winstate.ps1 -Action minimize
powershell -NoProfile -ExecutionPolicy Bypass -File tools/winstate.ps1 -Action restore
```

工具通过 `%LOCALAPPDATA%\ego-lite-linux\browser.json` 中的 PID 定位 agent Chrome，避免按不断变化的窗口标题匹配。

## 指定其他浏览器实例

```powershell
$env:BG_EGO_WS = "ws://127.0.0.1:9222/devtools/browser/BROWSER_ID"
# 或者指定另一份状态文件：
$env:BG_EGO_STATE = "D:\path\to\browser.json"
```

`BG_EGO_WS` 优先于 `BG_EGO_STATE`。CDP 能执行页面 JavaScript 并控制浏览器，只连接自己明确选择的实例，不要把调试端口暴露到不可信网络。

## 测试

无需安装依赖：

```powershell
npm test
```

测试包括：

- 参数校验、失败即停、错误退出路径、重复标签保护等单元测试；
- 启动**独立临时 Chrome profile** 的集成回归：最小化后完成建标签、读取、输入、点击、截图、导航和关标签，并反复断言窗口保持 `minimized`；
- 集成测试不会附着或操作用户正在使用的 ego 浏览器。可通过 `CHROME_PATH` 指定 Chrome 可执行文件；测试需要能启动有窗口 Chrome 的桌面环境。

## 已知边界

- 输入与点击只操作顶层文档，不自动穿透 iframe 或 closed shadow root；
- `keys` 发送字符事件，不处理浏览器级快捷键、文件选择框或原生权限弹窗；
- 不等待网络空闲，也不判断业务页面是否已经“加载完成”；SPA 需要按页面条件继续轮询；
- 这不是反检测或指纹伪装工具。原生补丁会启用 CDP 焦点仿真，让最小化页面继续出帧，但它不伪装 `navigator.webdriver`、指纹或网络特征；
- 某些网站仍可能通过 `window.open`、通知或原生权限弹窗抢前台，这类行为不受 CDP 控制；`winstate.ps1 -Action report` 可发现窗口是否被提到前面。

## 发布前审计结论

- 无第三方运行时依赖；
- 无硬编码个人路径、账号、令牌或浏览器登录数据；
- 不把真实浏览器调试文件、截图或临时 profile 纳入版本控制；
- 不承诺“所有环境下绝不抢前台”：其他会话、插件、网页弹窗和窗口管理器仍可能改变焦点，工具会提供回归检查手段。

完整操作规则见 [SKILL.md](SKILL.md)。

## License

MIT
