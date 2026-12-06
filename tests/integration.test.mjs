import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attach, Cdp, run } from "../tools/bg-ego.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = (body) => `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><title>BG test</title>${body}`)}`;

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    process.platform === "win32" && "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    process.platform === "win32" && "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    process.platform === "darwin" && "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    process.platform === "linux" && "/usr/bin/google-chrome",
    process.platform === "linux" && "/usr/bin/chromium",
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p));
}

async function waitForPort(profile) {
  const file = join(profile, "DevToolsActivePort");
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const [port] = readFileSync(file, "utf8").split("\n");
      if (Number(port) > 0) return Number(port);
    } catch {}
    await sleep(100);
  }
  throw new Error("Chrome did not write DevToolsActivePort");
}

async function windowState(cdp, session) {
  const result = await run({ op: "window" }, cdp, session);
  assert.equal(result.state, "minimized", `window was raised: ${JSON.stringify(result)}`);
}

const chrome = findChrome();
// 无显示器（headless CI / SSH 环境）下跳过：验证"保持最小化"需要真实窗口管理器。
const noDisplay = process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;

test("isolated Chrome stays minimized through every supported operation", { skip: !chrome || noDisplay, timeout: 60000 }, async () => {
  const profile = mkdtempSync(join(tmpdir(), "bg-ego-test-"));
  const child = spawn(chrome, [
    `--user-data-dir=${profile}`,
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--start-minimized",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "about:blank",
  ], { stdio: "ignore" });

  let cdp;
  try {
    const port = await waitForPort(profile);
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    cdp = new Cdp(version.webSocketDebuggerUrl);
    await cdp.ready;
    const session = await attach(cdp);

    const { windowId } = await cdp.call("Browser.getWindowForTarget", {
      targetId: session.target.targetId,
    });
    await cdp.call("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
    await windowState(cdp, session);

    const created = await run({
      op: "newTab",
      url: page(`<input id="q" value=""><button class="same" onclick="window.clicks=(window.clicks||0)+1">Same</button><button class="same">Same</button>`),
    }, cdp, session);
    assert.equal(created.attached, true);
    await windowState(cdp, session);

    assert.equal(await run({ op: "eval", expr: "document.title" }, cdp, session), "BG test");
    await run({ op: "fill", selector: "#q", value: "ab" }, cdp, session);
    await run({ op: "keys", selector: "#q", text: "c" }, cdp, session);
    assert.equal(await run({ op: "eval", expr: "document.querySelector('#q').value" }, cdp, session), "abc");
    await run({ op: "click", selector: "button.same" }, cdp, session);
    assert.equal(await run({ op: "eval", expr: "window.clicks" }, cdp, session), 1);
    await windowState(cdp, session);

    const snapshot = await run({ op: "snapshot" }, cdp, session);
    assert.equal(snapshot.interactive.filter((el) => el.label === "Same").length, 2,
      "same-label controls must not be deduplicated");

    const shot = join(profile, "nested", "shot.png");
    const saved = await run({ op: "screenshot", path: shot }, cdp, session);
    assert.equal(saved.bytes, statSync(shot).size);
    assert.ok(saved.bytes > 0);

    await run({ op: "goto", url: page("<h1>navigated</h1>") }, cdp, session);
    assert.match((await run({ op: "info" }, cdp, session)).url, /^data:text\/html/);
    await windowState(cdp, session);

    const tabs = await run({ op: "tabs" }, cdp, session);
    assert.ok(tabs.some((tab) => tab.current));
    await run({ op: "closeTab", targetId: created.targetId }, cdp, session);
  } finally {
    if (cdp) cdp.close();
    if (process.platform === "win32" && child.pid) {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGKILL");
    }
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
