// Session-isolation math test.
//
// lib/index.js cannot be imported standalone (it needs @deepseek-ai/dsh-tools),
// so this test extracts the isolation helpers AND the real resolveEgoEnv()
// straight out of the shipped source and evaluates them in a sandbox. If the
// helpers are renamed, moved or their contract changes, this test fails loudly
// instead of silently passing.
//
// Run: node tests/session-isolation.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const LIB = process.env.EGO_LIB
  ?? "C:\\Users\\ROG\\.dsh\\profiles\\desktop\\node_modules\\dsh-ego-browser";
const src = readFileSync(join(LIB, "lib", "index.js"), "utf8");

function grab(name) {
  const re = new RegExp(`^function ${name}\\([^)]*\\) \\{[\\s\\S]*?^\\}`, "m");
  const m = src.match(re);
  assert.ok(m, `helper ${name}() not found in lib/index.js`);
  return m[0];
}
function grabConst(name) {
  const re = new RegExp(`^(?:const|let) ${name} = .*;$`, "m");
  const m = src.match(re);
  assert.ok(m, `declaration ${name} not found in lib/index.js`);
  return m[0];
}

const NAMES = [
  "resolveEgoStateDir", "baseEgoStateDir", "resolveEgoDataDir",
  "sessionShortId", "sessionStateDir", "sessionProfileDir",
  "activeSessionId", "runInSession",
  // the real spawn-env builder, not a re-implementation
  "resolveEgoEnv"
];
const code = [
  "let pendingSessionId;",
  "const { AsyncLocalStorage } = await import(\"node:async_hooks\");",
  "const { join } = await import(\"node:path\");",
  // stubs for the auto-adaptation dependencies resolveEgoEnv() touches
  "const BUNDLED_WRAPPER = \"wrapper\";",
  "const findChromeBinary = () => null;",
  "const isPosixRoot = () => false;",
  "const isHeadlessDetected = () => false;",
  grabConst("AUTO_ADAPT_OFF"),
  grabConst("egoSessionStorage"),
  grabConst("sessionIsolationEnabled"),
  ...NAMES.map(grab),
  "return { resolveEgoStateDir, baseEgoStateDir, resolveEgoDataDir, sessionShortId, sessionStateDir, sessionProfileDir, activeSessionId, runInSession, resolveEgoEnv, setIsolation: (v) => { sessionIsolationEnabled = v; } };"
].join("\n");

const factory = new Function("process", `return (async () => {\n${code}\n})();`);
const fakeProcess = (env = {}) => ({ env, versions: {}, platform: "win32" });
const m = await factory(fakeProcess());

const WIN = { LOCALAPPDATA: "C:\\Users\\T\\AppData\\Local", HOME: "C:\\Users\\T" };
const S1 = "session-da2ec525-c950-4115-b7cb-f863d17ec0ba";
const S2 = "session-ffffffff-1111-2222-3333-444444444444";
const short1 = m.sessionShortId(S1);
const short2 = m.sessionShortId(S2);
/** resolveEgoEnv with an explicit session in async scope. */
const envFor = async (sessionId, baseEnv = WIN, instance = m) =>
  instance.runInSession(sessionId, async () => instance.resolveEgoEnv({}, { platform: "win32", baseEnv: { ...baseEnv } }));

let pass = 0;
const ok = (label, cond) => { assert.ok(cond, label); pass++; console.log(`  ok ${pass} - ${label}`); };

console.log("# session key");
ok("short id is 8 sanitized chars", /^[A-Za-z0-9_-]{8}$/.test(short1) && short1 === "da2ec525");
ok("two sessions get different keys", short1 !== short2);
ok("no session -> empty key", m.sessionShortId(undefined) === "" && m.sessionShortId("") === "");

console.log("# isolation off (default)");
m.setIsolation(false);
ok("state dir falls back to base", m.resolveEgoStateDir(WIN, "win32") === "C:\\Users\\T\\AppData\\Local\\ego-lite-linux");
ok("profile helper is pure: session arg still yields profiles/<sid>", m.sessionProfileDir(S1, WIN, "win32").endsWith(`profiles\\${short1}`) && m.sessionProfileDir("", WIN, "win32") === "C:\\Users\\T\\AppData\\Local\\ego-lite-linux\\profile");
const offEnv = await envFor(S1);
ok("no env injected when off", offEnv.EGO_LINUX_STATE_DIR === undefined && offEnv.EGO_LINUX_PROFILE === undefined);

console.log("# isolation on");
m.setIsolation(true);
const s1 = m.sessionStateDir(S1, WIN, "win32");
const s2 = m.sessionStateDir(S2, WIN, "win32");
ok("per-session state dirs differ", s1 !== s2);
ok("state dir layout", s1 === join("C:\\Users\\T\\AppData\\Local\\ego-lite-linux", "sessions", short1));
const p1 = m.sessionProfileDir(S1, WIN, "win32");
ok("per-session profile dir layout", p1 === join("C:\\Users\\T\\AppData\\Local\\ego-lite-linux", "profiles", short1));
ok("profiles differ across sessions", p1 !== m.sessionProfileDir(S2, WIN, "win32"));

console.log("# spawn env (real resolveEgoEnv)");
const onEnv1 = await envFor(S1);
const onEnv2 = await envFor(S2);
ok("spawn env carries the session state dir", onEnv1.EGO_LINUX_STATE_DIR === s1 && onEnv2.EGO_LINUX_STATE_DIR === s2);
ok("spawn env carries the session profile dir", onEnv1.EGO_LINUX_PROFILE === p1);
ok("two conversations spawn different browsers", onEnv1.EGO_LINUX_STATE_DIR !== onEnv2.EGO_LINUX_STATE_DIR && onEnv1.EGO_LINUX_PROFILE !== onEnv2.EGO_LINUX_PROFILE);
const noSessionEnv = m.resolveEgoEnv({}, { platform: "win32", baseEnv: { ...WIN } });
ok("no session in scope -> no injection", noSessionEnv.EGO_LINUX_STATE_DIR === undefined);

console.log("# host override wins");
ok("explicit EGO_LINUX_STATE_DIR wins", m.resolveEgoStateDir({ ...WIN, EGO_LINUX_STATE_DIR: "D:\\custom" }, "win32") === "D:\\custom");
ok("explicit EGO_LINUX_DATA_DIR wins", m.resolveEgoDataDir({ ...WIN, EGO_LINUX_DATA_DIR: "D:\\data" }, "win32") === "D:\\data");
const overrideEnv = await envFor(S1, { ...WIN, EGO_LINUX_STATE_DIR: "D:\\custom", EGO_LINUX_PROFILE: "D:\\custom-profile" });
ok("explicit spawn env is not overwritten", overrideEnv.EGO_LINUX_STATE_DIR === "D:\\custom" && overrideEnv.EGO_LINUX_PROFILE === "D:\\custom-profile");

console.log("# opt-outs");
const envOff = await envFor(S1, { ...WIN, EGO_BROWSER_SESSION_ISOLATION: "0" });
ok("EGO_BROWSER_SESSION_ISOLATION=0 disables injection", envOff.EGO_LINUX_STATE_DIR === undefined && envOff.EGO_LINUX_PROFILE === undefined);
const noAdapt = await factory(fakeProcess({ EGO_BROWSER_AUTO_ADAPT: "0" }));
noAdapt.setIsolation(true);
const noAdaptEnv = await envFor(S1, WIN, noAdapt);
ok("EGO_BROWSER_AUTO_ADAPT=0 does not merge sessions back", noAdaptEnv.EGO_LINUX_STATE_DIR === s1 && noAdaptEnv.EGO_LINUX_PROFILE === p1);

console.log("# posix");
const POSIX = { XDG_STATE_HOME: "/home/t/.local/state", XDG_DATA_HOME: "/home/t/.local/share" };
ok("posix state dir", m.baseEgoStateDir(POSIX, "linux") === "/home/t/.local/state/ego-lite-linux");
ok("posix session state dir", m.sessionStateDir(S1, POSIX, "linux") === join("/home/t/.local/state/ego-lite-linux", "sessions", short1));

console.log("# async scope");
const [a, b] = await Promise.all([
  m.runInSession(S1, async () => { await new Promise((r) => setTimeout(r, 5)); return m.sessionStateDir(m.activeSessionId() ?? "", WIN, "win32"); }),
  m.runInSession(S2, async () => { await new Promise((r) => setTimeout(r, 1)); return m.sessionStateDir(m.activeSessionId() ?? "", WIN, "win32"); })
]);
ok("concurrent calls keep their own session", a === s1 && b === s2);
const [c, d] = await Promise.all([
  m.runInSession(S1, async () => { await new Promise((r) => setTimeout(r, 5)); return m.sessionStateDir(m.activeSessionId() ?? "", WIN, "win32"); }),
  (async () => { await new Promise((r) => setTimeout(r, 1)); return m.sessionStateDir(m.activeSessionId() ?? "", WIN, "win32"); })()
]);
ok("no session in scope -> base dir", c === s1 && d === "C:\\Users\\T\\AppData\\Local\\ego-lite-linux");

console.log(`\n${pass} passed`);
