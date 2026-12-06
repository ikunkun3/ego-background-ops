import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const nativeRoot = process.env.EGO_NATIVE_ROOT || join(
  process.env.USERPROFILE || "",
  ".dsh", "profiles", "desktop", "node_modules", "dsh-ego-browser", "runtime", "ego-linux", "src",
);
const chrome = process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
if (!existsSync(join(nativeRoot, "chrome.mjs"))) throw new Error("Set EGO_NATIVE_ROOT to the ego runtime src directory");
if (!existsSync(chrome)) throw new Error("Set CHROME_PATH to a Chrome executable");

// Must be set before importing paths.mjs/chrome.mjs: they capture these at import time.
const temp = mkdtempSync(join(tmpdir(), "ego-native-background-"));
process.env.LOCALAPPDATA = temp;
process.env.EGO_LINUX_PROFILE = join(temp, "profile");
process.env.EGO_LINUX_CHROME = chrome;
delete process.env.EGO_LINUX_CDP_URL;
delete process.env.EGO_LINUX_FOREGROUND;

const load = (name) => import(pathToFileURL(join(nativeRoot, name)).href);
const { ensureBrowser, stopBrowser } = await load("chrome.mjs");
const { connectCdp } = await load("transport.mjs");
const { createTabsApi } = await load("tabs.mjs");
const { createWindowFit } = await load("window-fit.mjs");

let cdp;
try {
  const browser = await ensureBrowser({ headless: false });
  cdp = await connectCdp(browser.wsUrl);
  const tabs = createTabsApi(cdp, { port: null, getScope: () => null });
  const { targetId } = await tabs.createTab("data:text/html,<title>native-background</title><h1>background</h1>");
  const { sessionId } = await cdp.call("Target.attachToTarget", { targetId, flatten: true });
  const { windowId } = await cdp.call("Browser.getWindowForTarget", { targetId });
  const state = async () => (await cdp.call("Browser.getWindowBounds", { windowId })).bounds.windowState;
  const initial = await state();

  await cdp.call("Target.activateTarget", { targetId });
  await cdp.call("Page.bringToFront", {}, sessionId);
  const afterActivation = await state();
  await createWindowFit(cdp).follow({ width: 390, height: 844 }, targetId);
  const afterResize = await state();

  const plain = await cdp.call("Runtime.evaluate", {
    expression: "({ title: document.title, visibility: document.visibilityState, two: 1 + 1 })",
    returnByValue: true,
  }, sessionId);
  assert.equal(plain.result?.value?.two, 2, "renderer did not answer a plain evaluation");
  const rendered = await Promise.race([
    cdp.call("Runtime.evaluate", {
      expression: `(async () => ({ visibility: document.visibilityState, frames: await new Promise(resolve => { let n=0; const tick=()=>++n===10?resolve(n):requestAnimationFrame(tick); requestAnimationFrame(tick); }) }))()`,
      awaitPromise: true,
      returnByValue: true,
    }, sessionId),
    new Promise((_, reject) => setTimeout(() => reject(new Error("requestAnimationFrame was suspended in the minimized window")), 5000)),
  ]);

  assert.equal(initial, "minimized", "cold start did not stay minimized");
  assert.equal(afterActivation, "minimized", "activation raised the native window");
  assert.equal(afterResize, "minimized", "viewport fitting raised the native window");
  assert.equal(rendered.result?.value?.visibility, "visible");
  assert.equal(rendered.result?.value?.frames, 10);
  console.log(JSON.stringify({ ok: true, headless: false, initial, afterActivation, afterResize, ...rendered.result.value }, null, 2));
} finally {
  try { cdp?.close(); } catch {}
  try { await stopBrowser(); } catch {}
  rmSync(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
}
