import test from "node:test";
import assert from "node:assert/strict";
import { executeCommands, parseArgs, run } from "../tools/bg-ego.mjs";

const session = () => ({ target: { targetId: "page-1" }, sessionId: "session-1" });

function fakeCdp(handler) {
  const calls = [];
  return {
    calls,
    call: async (method, params = {}, sessionId) => {
      calls.push({ method, params, sessionId });
      return handler(method, params, sessionId) ?? {};
    },
  };
}

test("parseArgs preserves booleans and converts numeric options", () => {
  assert.deepEqual(parseArgs([
    "--op", "newTab", "--url", "https://example.com", "--background", "true",
    "--timeout", "2500", "--wait", "false",
  ]), [{
    op: "newTab", url: "https://example.com", background: true, timeout: 2500, wait: false,
  }]);
});

test("parseArgs rejects missing and malformed values", () => {
  assert.throws(() => parseArgs(["--op"]), /invalid CLI arguments/);
  assert.throws(() => parseArgs(["--op", "--timeout", "2"]), /missing value/);
  assert.throws(() => parseArgs(["--op", "click", "--x", "nan"]), /requires a number/);
  assert.equal(parseArgs([]), null);
});

test("eval rejects a missing expression before touching CDP", async () => {
  const cdp = fakeCdp(() => ({}));
  await assert.rejects(run({ op: "eval" }, cdp, session()), /requires.*expr/);
  assert.equal(cdp.calls.length, 0);
});

test("goto surfaces Page.navigate errorText", async () => {
  const cdp = fakeCdp((method) => method === "Page.navigate" ? { errorText: "net::ERR_FAILED" } : {});
  await assert.rejects(
    run({ op: "goto", url: "https://invalid.example" }, cdp, session()),
    /net::ERR_FAILED/,
  );
});

test("goto timeout is a failure rather than a false success", async () => {
  const cdp = fakeCdp((method) => method === "Runtime.evaluate" ? { result: { value: "loading" } } : {});
  await assert.rejects(
    run({ op: "goto", url: "https://example.com", timeout: 1 }, cdp, session()),
    /navigation timeout/,
  );
});

test("newTab uses background:true and reports load timeout", async () => {
  const cdp = fakeCdp((method) => {
    if (method === "Target.createTarget") return { targetId: "new-page" };
    if (method === "Target.attachToTarget") return { sessionId: "new-session" };
    if (method === "Runtime.evaluate") return { result: { value: { ready: "loading", href: "about:blank" } } };
    return {};
  });
  await assert.rejects(
    run({ op: "newTab", url: "https://example.com", timeout: 1 }, cdp, session()),
    /new tab load timeout/,
  );
  const create = cdp.calls.find((c) => c.method === "Target.createTarget");
  assert.equal(create.params.background, true);
});

test("keys refuses to type when the selector is not focusable", async () => {
  const cdp = fakeCdp((method) => method === "Runtime.evaluate" ? { result: { value: false } } : {});
  await assert.rejects(
    run({ op: "keys", selector: "#missing", text: "secret" }, cdp, session()),
    /not found or not focusable/,
  );
  assert.equal(cdp.calls.some((c) => c.method === "Input.dispatchKeyEvent"), false);
});

test("click validates coordinates before dispatching mouse events", async () => {
  const cdp = fakeCdp(() => ({}));
  await assert.rejects(run({ op: "click", x: 10 }, cdp, session()), /finite x\/y/);
  assert.equal(cdp.calls.length, 0);
});

test("newTab refuses the foreground-raising background:false option", async () => {
  const cdp = fakeCdp(() => ({}));
  await assert.rejects(
    run({ op: "newTab", background: false }, cdp, session()),
    /would raise the window/,
  );
  assert.equal(cdp.calls.length, 0);
});

test("useTab and closeTab reject ambiguous title matches", async () => {
  const targetInfos = [
    { type: "page", targetId: "a", title: "Inbox", url: "https://a.example" },
    { type: "page", targetId: "b", title: "Inbox", url: "https://b.example" },
  ];
  const cdp = fakeCdp(() => ({ targetInfos }));
  await assert.rejects(run({ op: "useTab", title: "Inbox" }, cdp, session()), /ambiguous.*targetId/);
  await assert.rejects(run({ op: "closeTab", title: "Inbox" }, cdp, session()), /ambiguous.*targetId/);
  assert.equal(cdp.calls.some((c) => c.method === "Target.attachToTarget"), false);
  assert.equal(cdp.calls.some((c) => c.method === "Target.closeTarget"), false);
});

test("scroll rejects non-finite coordinates and deltas", async () => {
  const cdp = fakeCdp(() => ({}));
  await assert.rejects(run({ op: "scroll", dy: "invalid" }, cdp, session()), /dy must be a finite number/);
  assert.equal(cdp.calls.length, 0);
});

test("executeCommands fails fast and does not act on a stale tab", async () => {
  const cdp = fakeCdp(() => ({ targetInfos: [] }));
  const results = await executeCommands([
    { op: "useTab", targetId: "missing" },
    { op: "goto", url: "https://should-not-run.example" },
  ], cdp, session());
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, false);
  assert.equal(cdp.calls.some((c) => c.method === "Page.navigate"), false);
});
