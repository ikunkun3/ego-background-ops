# Changelog

## Unreleased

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
