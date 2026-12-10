# Changelog

## Unreleased

- **Each conversation now gets its own browser by default.** `native/lib/index.js` and
  `native/ego-linux/src/paths.mjs` add per-session isolation: every DSH session spawns its
  own Chrome with its own `user-data-dir`, its own `browser.json` / `task-spaces.json` /
  `ego-cast.json` / `spaces-server.json`, and its own resident shim, lock chain, cast worker
  and idle-reaper state. Two conversations never share cookies, logins, tabs, window or cursor.
- Added the `sessionIsolatedBrowsers` setting (default on) with a TUI field and a gateway key;
  set it to `false` to go back to one shared browser. An explicit `EGO_LINUX_STATE_DIR` or
  `EGO_LINUX_PROFILE` in the host environment still wins.
- The session id now travels through `AsyncLocalStorage` (`runInSession` / `activeSessionId`)
  instead of a module variable, so concurrent tool calls cannot lose their session. `runInSession`
  no longer writes the legacy module-level id, which used to leak one conversation's id into every
  concurrently running call that had no session of its own.
- Session isolation is injected **before** the `EGO_BROWSER_AUTO_ADAPT` early return, so turning
  off environment self-adaptation no longer silently merges every conversation back into one
  shared browser. `EGO_BROWSER_SESSION_ISOLATION=0` is the dedicated opt-out.
- Fixed `withEgoLock` serializing unrelated sessions, `ensureResidentTransport` reusing one
  `--serve` process for every session, `makeEnsureWorker` spawning the cast worker without the
  session env, and the idle reaper / unload effect stopping the wrong browser.
- The TUI panel and cast server, which have no session of their own, follow the most recently
  active session (`panelSessionId` / `currentStateDir`).
- The login-extension bridge token is now host-level (`baseEgoStateDir`) and each import job
  carries its own `stateDir`, so an import writes into the browser that asked for it.
- `ego_status`, `ego_auth_flush`, `ego_login_import` and `ego_doctor` now receive the session
  and report `session` / `stateDir` / `profileDir`.
- Added `tests/session-isolation.test.mjs` (15 assertions) and
  `tools/verify-session-isolation.mjs`, which launches two real isolated browsers and proves
  they have different pids, CDP ports, profiles and state files.
- Added the native background patch for `dsh-ego-browser 0.9.9` (`native/ego-linux/src/`,
  applied by `python install.py --native`): Chrome cold-starts with `--start-minimized`,
  the transport drops `Target.activateTarget` / `Page.bringToFront` and forces
  `Target.createTarget` to `background:true`, every page session gets focus emulation so a
  window minimized from birth still produces frames, and window fitting keeps `minimized`.
- Fixed the cold-start regression where the first target created its own window and popped
  to the foreground: `--no-startup-window` is now only used in explicit foreground mode.
- Added `tools/verify-native-background.mjs` and `tests/native-runtime.test.mjs`; documented
  the native patch, its backup/restore path and the `EGO_LINUX_FOREGROUND=1` opt-out.

## 1.0.0 - 2026-12-04

- Added the background-first DSH skill and dependency-free CDP driver.
- Prevented foreground tab creation and ambiguous tab selection.
- Added fail-fast command execution and non-zero failure exit codes.
- Added validation for navigation, clicking, filling, keyboard input and scrolling.
- Added isolated-Chrome regression tests that verify the window stays minimized.
