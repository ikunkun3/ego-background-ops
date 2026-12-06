import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const nativeRoot = process.env.EGO_NATIVE_ROOT || join(
  process.env.USERPROFILE || "",
  ".dsh", "profiles", "desktop", "node_modules", "dsh-ego-browser", "runtime", "ego-linux", "src",
);
const available = existsSync(join(nativeRoot, "transport.mjs"));
const options = { skip: !available && "Set EGO_NATIVE_ROOT to the ego runtime src directory" };
const load = (name) => import(pathToFileURL(join(nativeRoot, name)).href);

test("native transport suppresses activation and synthesizes its ACK", options, async () => {
  const { keepCdpInBackground } = await load("transport.mjs");
  const result = keepCdpInBackground(JSON.stringify({ id: 7, method: "Target.activateTarget", params: { targetId: "t" } }));
  assert.equal(result.payload, null);
  assert.deepEqual(JSON.parse(result.response), { id: 7, result: {} });
});

test("native transport suppresses bringToFront", options, async () => {
  const { keepCdpInBackground } = await load("transport.mjs");
  assert.equal(keepCdpInBackground(JSON.stringify({ id: 8, method: "Page.bringToFront", params: {} })).payload, null);
});

test("native transport forces background target creation", options, async () => {
  const { keepCdpInBackground } = await load("transport.mjs");
  const result = keepCdpInBackground(JSON.stringify({
    id: 9, method: "Target.createTarget", params: { url: "about:blank", background: false, browserContextId: "ctx" },
  }));
  const message = JSON.parse(result.payload);
  assert.equal(message.params.background, true);
  assert.equal(message.params.browserContextId, "ctx");
  assert.equal(message.id, 9);
});

test("explicit foreground mode preserves activation", options, async () => {
  const { keepCdpInBackground } = await load("transport.mjs");
  const payload = JSON.stringify({ id: 10, method: "Target.activateTarget", params: { targetId: "t" } });
  assert.deepEqual(keepCdpInBackground(payload, true), { payload, response: null });
});

test("native createTab is background-only by default", options, async () => {
  const { createTabsApi } = await load("tabs.mjs");
  const calls = [];
  const cdp = { call: async (method, params) => {
    calls.push({ method, params });
    return method === "Target.createTarget" ? { targetId: "new-tab" } : {};
  } };
  const tabs = createTabsApi(cdp, { port: null, getScope: () => null });
  assert.deepEqual(await tabs.createTab("about:blank", "ctx"), { targetId: "new-tab" });
  assert.equal(calls[0].method, "Target.createTarget");
  assert.equal(calls[0].params.background, true);
  assert.equal(calls.some((c) => c.method === "Target.activateTarget"), false);
});

test("window-fit leaves a minimized window minimized while following metrics", options, async () => {
  const { createWindowFit } = await load("window-fit.mjs");
  const calls = [];
  const cdp = { call: async (method, params) => {
    calls.push({ method, params });
    if (method === "Browser.getWindowForTarget") return { windowId: 1 };
    if (method === "Browser.getWindowBounds") return { bounds: { windowState: "minimized", width: 1280, height: 900 } };
    return {};
  } };
  await createWindowFit(cdp).follow({ width: 390, height: 844 }, "tab");
  assert.equal(calls.some((c) => c.method === "Browser.setWindowBounds"), false);
});

test("window-fit restore preserves a window minimized after the follow", options, async () => {
  const { createWindowFit } = await load("window-fit.mjs");
  let state = "normal";
  const writes = [];
  const cdp = { call: async (method, params) => {
    if (method === "Browser.getWindowForTarget") return { windowId: 1 };
    if (method === "Browser.getWindowBounds") return { bounds: { windowState: state, left: 1, top: 2, width: 1280, height: 900 } };
    if (method === "Browser.setWindowBounds") { writes.push(params.bounds); state = params.bounds.windowState; }
    return {};
  } };
  const fit = createWindowFit(cdp);
  await fit.follow({ width: 390, height: 844 }, "tab");
  state = "minimized";
  await fit.follow({ width: 0, height: 0 }, "tab");
  assert.equal(writes.at(-1).windowState, "minimized");
});
