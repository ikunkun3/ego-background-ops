#!/usr/bin/env node
/**
 * bg-ego.mjs - drive the LIVE ego agent browser over raw CDP without ever
 * raising its window.
 *
 * Why this exists: these CDP calls were observed to un-minimize a Windows
 * Chrome window, and the ego tool chain issues them routinely:
 *
 *   Target.activateTarget   (switchTab / createTab / useSpace / ensureRealTab)
 *   Page.bringToFront       (ego-browser --open)
 *   Target.createTarget     (default `background: false`)
 *
 * Everything else an agent needs - DOM reads, Runtime.evaluate, Input events,
 * Page.captureScreenshot - runs perfectly on a minimized window: the renderer
 * is never backgrounded (Chrome is launched with
 * --disable-renderer-backgrounding / --disable-backgrounding-occluded-windows /
 * --disable-background-timer-throttling), so requestAnimationFrame keeps
 * running at full rate and document.visibilityState stays "visible".
 *
 * This script therefore speaks CDP directly: it attaches to the target it is
 * told to use, never activates a target, and creates tabs with
 * `background: true`. The window can stay minimized the whole time.
 *
 * Usage (stdin accepts JSON Lines, one command object per line):
 *   node bg-ego.mjs <<'EOF'
 *   {"op":"info"}
 *   {"op":"goto","url":"https://example.com"}
 *   {"op":"eval","expr":"document.title"}
 *   {"op":"click","selector":"a"}
 *   {"op":"fill","selector":"#q","value":"hello"}
 *   {"op":"snapshot"}
 *   {"op":"screenshot","path":"shot.png"}
 *   {"op":"newTab","url":"https://example.com","background":true}
 *   EOF
 *
 * Or one-shot: node bg-ego.mjs --op eval --expr "document.title"
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function readState() {
  // Explicit overrides let tests drive an isolated instance instead of the
  // live agent browser. BG_EGO_STATE is the browser.json path, not a CDP URL.
  if (process.env.BG_EGO_WS) {
    if (!/^wss?:\/\//.test(process.env.BG_EGO_WS)) {
      throw new Error("BG_EGO_WS must be a ws:// or wss:// URL");
    }
    return { wsUrl: process.env.BG_EGO_WS };
  }
  const p = process.env.BG_EGO_STATE || join(
    process.env.LOCALAPPDATA || join(process.env.USERPROFILE || ".", "AppData", "Local"),
    "ego-lite-linux",
    "browser.json",
  );
  let state;
  try {
    state = JSON.parse(readFileSync(p, "utf8"));
  } catch (error) {
    throw new Error(`cannot read ego browser state ${p}: ${error.message}`);
  }
  if (!state.wsUrl || !/^wss?:\/\//.test(state.wsUrl)) {
    throw new Error(`ego browser state ${p} has no valid wsUrl`);
  }
  return state;
}

export class Cdp {
  constructor(wsUrl) {
    if (typeof WebSocket !== "function") {
      throw new Error("Node.js 22+ is required (global WebSocket is unavailable)");
    }
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ready = new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error("CDP connection timeout")), 10000);
      this.ws.onopen = () => {
        clearTimeout(timer);
        res();
      };
      this.ws.onerror = () => {
        clearTimeout(timer);
        rej(new Error(`CDP connection failed: ${wsUrl}`));
      };
    });
    this.ws.onmessage = (ev) => {
      let m;
      try {
        m = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) reject(new Error(m.error.message || JSON.stringify(m.error)));
        else resolve(m.result ?? {});
      }
    };
    this.ws.onclose = () => {
      const error = new Error("CDP connection closed");
      for (const { reject } of this.pending.values()) reject(error);
      this.pending.clear();
    };
  }

  call(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState !== 1) {
        reject(new Error(`CDP socket is not open: ${method}`));
        return;
      }
      const id = ++this.id;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 30000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

/** Attach to a page target WITHOUT activating it. */
export async function attach(cdp, preferUrl) {
  const { targetInfos } = await cdp.call("Target.getTargets");
  const pages = targetInfos.filter(
    (t) => t.type === "page" && !t.url.startsWith("devtools://"),
  );
  if (!pages.length) throw new Error("no page target to attach to");
  // A real page beats about:blank: Chrome always keeps a blank spare target,
  // and attaching to it silently reads the wrong document.
  const real = pages.filter((t) => !/^about:blank$/.test(t.url));
  const pool = real.length ? real : pages;
  const target =
    (preferUrl && pages.find((t) => t.url.includes(preferUrl) || (t.title || "").includes(preferUrl))) ||
    pool[0];
  const { sessionId } = await cdp.call("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  return { target, sessionId };
}

function resolveTab(targetInfos, cmd, action) {
  const pages = targetInfos.filter((t) => t.type === "page");
  if (cmd.targetId) {
    const hit = pages.find((t) => t.targetId === cmd.targetId);
    if (!hit) throw new Error(`no tab with targetId ${cmd.targetId}`);
    return hit;
  }
  const matches = pages.filter((t) =>
    (cmd.url && t.url.includes(cmd.url)) ||
    (cmd.title && (t.title || "").includes(cmd.title)),
  );
  if (!matches.length) throw new Error(`no matching tab to ${action}`);
  if (matches.length > 1) {
    const choices = matches.map((t) => `${t.targetId} (${t.title || t.url})`).join("; ");
    throw new Error(`tab match is ambiguous; pass targetId. Matches: ${choices}`);
  }
  return matches[0];
}

/** Resolve a CSS selector to viewport coordinates (for synthetic input). */
const HIT_SCRIPT = (sel) => `(() => {
  const el = document.querySelector(${JSON.stringify(sel)});
  if (!el) return null;
  el.scrollIntoView({ block: "center", inline: "center" });
  const r = el.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return null;
  const x = Math.round(r.left + r.width / 2);
  const y = Math.round(r.top + r.height / 2);
  const top = document.elementFromPoint(x, y);
  return { x, y, w: Math.round(r.width), h: Math.round(r.height),
           covered: top ? (el === top || el.contains(top)) : false };
})()`;

async function evalIn(cdp, sessionId, expr, awaitPromise = false) {
  const r = await cdp.call(
    "Runtime.evaluate",
    { expression: expr, returnByValue: true, awaitPromise },
    sessionId,
  );
  if (r.exceptionDetails) {
    throw new Error(
      r.exceptionDetails.exception?.description ||
        r.exceptionDetails.text ||
        "evaluation failed",
    );
  }
  return r.result?.value;
}

function requiredString(cmd, key) {
  if (typeof cmd[key] !== "string" || !cmd[key]) {
    throw new Error(`${cmd.op || "command"} requires a non-empty string: ${key}`);
  }
  return cmd[key];
}

function optionalTimeout(cmd) {
  const value = cmd.timeout ?? 20000;
  if (!Number.isFinite(value) || value <= 0) throw new Error("timeout must be a positive number");
  return value;
}

function finiteOption(cmd, key, fallback) {
  const value = cmd[key] ?? fallback;
  if (!Number.isFinite(value)) throw new Error(`${cmd.op} ${key} must be a finite number`);
  return value;
}

export async function run(cmd, cdp, session) {
  if (!cmd || typeof cmd.op !== "string") throw new Error("command requires an op");
  switch (cmd.op) {
    case "tabs": {
      const { targetInfos } = await cdp.call("Target.getTargets");
      return targetInfos
        .filter((t) => t.type === "page")
        .map((t) => ({
          targetId: t.targetId,
          title: t.title,
          url: t.url,
          attached: !!t.attached,
          current: t.targetId === session.target.targetId,
        }));
    }

    case "useTab": {
      // Re-attach to another tab WITHOUT Target.activateTarget.
      const { targetInfos } = await cdp.call("Target.getTargets");
      const hit = resolveTab(targetInfos, cmd, "use");
      const { sessionId } = await cdp.call("Target.attachToTarget", {
        targetId: hit.targetId,
        flatten: true,
      });
      session.target.targetId = hit.targetId;
      session.sessionId = sessionId;
      return { targetId: hit.targetId, title: hit.title, url: hit.url };
    }

    case "closeTab": {
      // Each CLI invocation attaches fresh, so resolve the victim by
      // targetId / title / url rather than trusting the attach default.
      let id = cmd.targetId;
      if (!id && (cmd.title || cmd.url)) {
        const { targetInfos } = await cdp.call("Target.getTargets");
        const hit = resolveTab(targetInfos, cmd, "close");
        id = hit.targetId;
      }
      if (!id) id = session.target.targetId;
      await cdp.call("Target.closeTarget", { targetId: id });
      return { closed: id };
    }

    case "info": {
      const v = await evalIn(
        cdp,
        session.sessionId,
        `({url: location.href, title: document.title,
           w: innerWidth, h: innerHeight,
           visibility: document.visibilityState,
           focused: document.hasFocus()})`,
      );
      return v;
    }

    case "eval":
      return await evalIn(cdp, session.sessionId, requiredString(cmd, "expr"), cmd.await === true);

    case "goto": {
      const url = requiredString(cmd, "url");
      await cdp.call("Page.enable", {}, session.sessionId).catch(() => {});
      const nav = await cdp.call("Page.navigate", { url }, session.sessionId);
      if (nav.errorText) throw new Error(`navigation failed: ${nav.errorText}`);
      // Poll document.readyState instead of waiting on an event: no listener
      // bookkeeping, and it survives a same-document (hash) navigation.
      const timeout = optionalTimeout(cmd);
      const deadline = Date.now() + timeout;
      let ready = null;
      while (Date.now() < deadline) {
        await sleep(120);
        ready = await evalIn(
          cdp,
          session.sessionId,
          "document.readyState",
        ).catch(() => null);
        if (ready === "complete") break;
      }
      if (ready !== "complete") throw new Error(`navigation timeout after ${timeout}ms: ${url}`);
      return await evalIn(
        cdp,
        session.sessionId,
        `({url: location.href, title: document.title})`,
      );
    }

    case "click": {
      let point = null;
      if (cmd.selector) {
        point = await evalIn(cdp, session.sessionId, HIT_SCRIPT(cmd.selector));
        if (!point) throw new Error(`selector not found or not visible: ${cmd.selector}`);
        if (!point.covered) throw new Error(`selector is covered by another element: ${cmd.selector}`);
      } else {
        if (!Number.isFinite(cmd.x) || !Number.isFinite(cmd.y)) {
          throw new Error("click requires selector or finite x/y coordinates");
        }
        point = { x: cmd.x, y: cmd.y, covered: true };
      }
      const base = { x: point.x, y: point.y, button: "left", clickCount: 1 };
      await cdp.call(
        "Input.dispatchMouseEvent",
        { type: "mouseMoved", x: point.x, y: point.y },
        session.sessionId,
      );
      await cdp.call(
        "Input.dispatchMouseEvent",
        { type: "mousePressed", ...base },
        session.sessionId,
      );
      await sleep(30);
      await cdp.call(
        "Input.dispatchMouseEvent",
        { type: "mouseReleased", ...base },
        session.sessionId,
      );
      return { clicked: true, ...point };
    }

    case "fill": {
      requiredString(cmd, "selector");
      if (cmd.value === undefined || cmd.value === null) throw new Error("fill requires value");
      const ok = await evalIn(
        cdp,
        session.sessionId,
        `(() => { const el = document.querySelector(${JSON.stringify(cmd.selector)});
                  if (!el || el.disabled || el.readOnly) return false;
                  el.focus(); el.value = ${JSON.stringify(String(cmd.value))};
                  el.dispatchEvent(new Event("input", {bubbles:true}));
                  el.dispatchEvent(new Event("change", {bubbles:true}));
                  return true; })()`,
      );
      if (!ok) throw new Error(`selector not found or not editable: ${cmd.selector}`);
      return { filled: true };
    }

    case "keys": {
      // Real key events (for inputs that ignore synthetic `value` writes).
      requiredString(cmd, "selector");
      requiredString(cmd, "text");
      const focused = await evalIn(
        cdp,
        session.sessionId,
        `(() => { const el = document.querySelector(${JSON.stringify(cmd.selector)});
                  if (!el) return false;
                  el.focus(); return document.activeElement === el; })()`,
      );
      if (!focused) throw new Error(`selector not found or not focusable: ${cmd.selector}`);
      for (const ch of cmd.text) {
        await cdp.call(
          "Input.dispatchKeyEvent",
          { type: "char", text: ch },
          session.sessionId,
        );
        await sleep(8);
      }
      return { typed: cmd.text.length };
    }

    case "snapshot": {
      // A compact, readable page outline: interactive elements first, then text.
      const v = await evalIn(
        cdp,
        session.sessionId,
        `(() => {
          const sel = 'a,button,input,select,textarea,[role=button],[role=link],[onclick]';
          const out = [];
          for (const el of document.querySelectorAll(sel)) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) continue;
            const label = (el.innerText || el.value || el.getAttribute('aria-label') ||
                           el.getAttribute('placeholder') || el.tagName).trim().slice(0, 80);
            out.push({ tag: el.tagName.toLowerCase(), label,
                       id: el.id || undefined, name: el.getAttribute('name') || undefined,
                       x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) });
            if (out.length >= 120) break;
          }
          return { url: location.href, title: document.title,
                   text: (document.body?.innerText || '').replace(/\\s+/g,' ').slice(0, 1200),
                   interactive: out };
        })()`,
      );
      return v;
    }

    case "screenshot": {
      const { data } = await cdp.call(
        "Page.captureScreenshot",
        { format: cmd.format || "png", captureBeyondViewport: false },
        session.sessionId,
      );
      if (cmd.path) {
        requiredString(cmd, "path");
        mkdirSync(dirname(resolve(cmd.path)), { recursive: true });
        const bytes = Buffer.from(data, "base64");
        writeFileSync(cmd.path, bytes);
        return { saved: cmd.path, bytes: bytes.length };
      }
      return { base64Length: data.length };
    }

    case "newTab": {
      // background: true is the whole point - the default raises the window.
      if (cmd.url !== undefined) requiredString(cmd, "url");
      if (cmd.background === false) {
        throw new Error("newTab background:false would raise the window; use background:true");
      }
      const { targetId } = await cdp.call("Target.createTarget", {
        url: cmd.url || "about:blank",
        background: true,
      });
      await sleep(300);
      const { sessionId } = await cdp.call("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      session.target.targetId = targetId;
      session.sessionId = sessionId;
      // Wait for the document, otherwise the caller reads the blank spare page:
      // a fresh target reports readyState "complete" for about:blank before the
      // real navigation commits.
      if (cmd.wait !== false && cmd.url) {
        const timeout = optionalTimeout(cmd);
        const deadline = Date.now() + timeout;
        let loaded = false;
        while (Date.now() < deadline) {
          const st = await evalIn(
            cdp,
            sessionId,
            `({ready: document.readyState, href: location.href})`,
          ).catch(() => null);
          if (st && st.ready === "complete" && st.href !== "about:blank") {
            loaded = true;
            break;
          }
          await sleep(150);
        }
        if (!loaded) throw new Error(`new tab load timeout after ${timeout}ms: ${cmd.url}`);
      }
      const info = await evalIn(
        cdp,
        sessionId,
        `({url: location.href, title: document.title})`,
      ).catch(() => ({}));
      return { targetId, attached: true, ...info };
    }

    case "scroll": {
      await cdp.call(
        "Input.dispatchMouseEvent",
        {
          type: "mouseWheel",
          x: finiteOption(cmd, "x", 400),
          y: finiteOption(cmd, "y", 300),
          deltaX: finiteOption(cmd, "dx", 0),
          deltaY: finiteOption(cmd, "dy", 600),
        },
        session.sessionId,
      );
      return { scrolled: true };
    }

    case "window": {
      // Report (never change) the hosting window state.
      const { windowId } = await cdp.call("Browser.getWindowForTarget", {
        targetId: session.target.targetId,
      });
      const { bounds } = await cdp.call("Browser.getWindowBounds", { windowId });
      return { windowId, state: bounds.windowState, bounds };
    }

    default:
      throw new Error(`unknown op: ${cmd.op}`);
  }
}

export function parseArgs(argv) {
  if (!argv.length) return null;
  if (!argv[0].startsWith("--")) return null;
  const o = {};
  const numeric = new Set(["x", "y", "dx", "dy", "timeout"]);
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!key.startsWith("--") || i + 1 >= argv.length) {
      throw new Error(`invalid CLI arguments near: ${key}`);
    }
    const k = key.slice(2);
    const raw = argv[i + 1];
    if (raw.startsWith("--")) throw new Error(`missing value for ${key}`);
    let value = raw === "true" ? true : raw === "false" ? false : raw;
    if (numeric.has(k)) {
      value = Number(raw);
      if (!Number.isFinite(value)) throw new Error(`${key} requires a number`);
    }
    o[k] = value;
  }
  return [o];
}

export async function executeCommands(cmds, cdp, session) {
  const results = [];
  for (const cmd of cmds) {
    try {
      results.push({ op: cmd.op, ok: true, result: await run(cmd, cdp, session) });
    } catch (error) {
      results.push({ op: cmd.op, ok: false, error: String(error.message || error) });
      // Fail fast: continuing after useTab/goto fails could act on the wrong page.
      break;
    }
  }
  return results;
}

export async function main(argv = process.argv.slice(2), stdin = null) {
  let cmds = parseArgs(argv);
  if (!cmds) {
    const input = stdin === null ? readFileSync(0, "utf8") : stdin;
    cmds = input
      .split("\n")
      .map((line, index) => ({ line: line.trim(), number: index + 1 }))
      .filter(({ line }) => line && !line.startsWith("#"))
      .map(({ line, number }) => {
        try {
          return JSON.parse(line);
        } catch (error) {
          throw new Error(`invalid JSON on stdin line ${number}: ${error.message}`);
        }
      });
  }
  if (!cmds.length) throw new Error("no commands supplied; use --op info or JSON lines on stdin");

  const state = readState();
  const cdp = new Cdp(state.wsUrl);
  let results;
  try {
    await cdp.ready;
    const session = await attach(cdp, cmds.find((c) => c.preferUrl)?.preferUrl);
    results = await executeCommands(cmds, cdp, session);
  } finally {
    cdp.close();
  }
  console.log(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
  if (results.some((r) => !r.ok)) process.exitCode = 1;
  return results;
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((e) => {
    console.error(String(e.stack || e));
    process.exitCode = 1;
  });
}
