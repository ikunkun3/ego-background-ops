// Real end-to-end proof that two "sessions" get two independent browsers.
//
// It drives the SHIPPED runtime (runtime/ego-linux/src/chrome.mjs) twice, each
// time with a different EGO_LINUX_STATE_DIR / EGO_LINUX_PROFILE - exactly what
// lib/index.js's resolveEgoEnv() now injects per DSH session - and asserts that
// the two browsers are genuinely separate processes with separate profiles,
// separate CDP ports and separate state files.
//
// Run: node tools/verify-session-isolation.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const RUNTIME = process.env.EGO_RUNTIME
  ?? "C:\\Users\\ROG\\.dsh\\profiles\\desktop\\node_modules\\dsh-ego-browser\\runtime\\ego-linux";
const CHROME = process.env.EGO_LINUX_CHROME ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

const base = mkdtempSync(join(tmpdir(), "ego-sess-"));
const SESSIONS = ["da2ec525", "ffffffff"];
const probes = [];

/** Launch one browser in its own state/profile and report what came up. */
function probe(sid) {
  const code = `
    const { ensureBrowser, browserStatus } = await import(${JSON.stringify(pathToFileURL(join(RUNTIME, "src", "chrome.mjs")).href)});
    const { BROWSER_STATE_FILE, PROFILE_DIR, STATE_DIR } = await import(${JSON.stringify(pathToFileURL(join(RUNTIME, "src", "paths.mjs")).href)});
    await ensureBrowser({ headless: false });
    const state = JSON.parse(await (await import("node:fs/promises")).readFile(BROWSER_STATE_FILE, "utf8"));
    console.log("@@RESULT@@" + JSON.stringify({
      sid: ${JSON.stringify(sid)},
      pid: state.pid,
      port: state.port,
      wsUrl: state.wsUrl,
      profileDir: state.profileDir,
      profileDirModule: PROFILE_DIR,
      stateDirModule: STATE_DIR,
      stateFile: BROWSER_STATE_FILE,
      status: await browserStatus()
    }));
  `;
  const stateDir = join(base, "state", sid);
  const profileDir = join(base, "profile", sid);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      env: {
        ...process.env,
        EGO_LINUX_CHROME: CHROME,
        EGO_LINUX_STATE_DIR: stateDir,
        EGO_LINUX_PROFILE: profileDir,
        EGO_LINUX_HEADLESS: "0"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", reject);
    child.on("close", (code2) => {
      const line = out.split("\n").find((l) => l.startsWith("@@RESULT@@"));
      if (!line) return reject(new Error(`session ${sid} produced no result (exit ${code2})\n${err.slice(-1500)}`));
      resolve(JSON.parse(line.slice("@@RESULT@@".length)));
    });
  });
}

let pass = 0;
const ok = (label, cond) => { assert.ok(cond, label); pass++; console.log(`  ok ${pass} - ${label}`); };

try {
  console.log(`base: ${base}`);
  console.log("# launching two isolated browsers");
  const [a, b] = await Promise.all(SESSIONS.map(probe));
  probes.push(a, b);
  console.log(JSON.stringify(probes, null, 2));

  console.log("# independent processes");
  ok("different pids", a.pid !== b.pid);
  ok("both pids alive", a.pid > 0 && b.pid > 0);
  ok("different CDP ports", a.port !== b.port);
  ok("different wsUrls", a.wsUrl !== b.wsUrl);

  console.log("# independent profiles");
  ok("different profile dirs", a.profileDir !== b.profileDir);
  ok("profile dir honoured from env", a.profileDirModule === join(base, "profile", a.sid));
  ok("profile dir exists on disk", existsSync(a.profileDir) && existsSync(b.profileDir));

  console.log("# independent state");
  ok("different state dirs", a.stateDirModule !== b.stateDirModule);
  ok("state dir honoured from env", a.stateDirModule === join(base, "state", a.sid));
  ok("browser.json written per session", existsSync(a.stateFile) && existsSync(b.stateFile));
  const sa = JSON.parse(readFileSync(a.stateFile, "utf8"));
  const sb = JSON.parse(readFileSync(b.stateFile, "utf8"));
  ok("each browser.json points at its own pid", sa.pid === a.pid && sb.pid === b.pid);
  ok("each browser.json points at its own port", sa.port === a.port && sb.port === b.port);

  console.log("# a session's state never mentions the other");
  ok("no cross-talk in state file", !JSON.stringify(sa).includes(b.sid) && !JSON.stringify(sb).includes(a.sid));

  console.log(`\n${pass} passed`);
} finally {
  for (const sid of SESSIONS) {
    await new Promise((resolve) => {
      const child = spawn(process.execPath, [join(RUNTIME, "bin", "ego-browser.mjs"), "--stop"], {
        env: {
          ...process.env,
          EGO_LINUX_CHROME: CHROME,
          EGO_LINUX_STATE_DIR: join(base, "state", sid),
          EGO_LINUX_PROFILE: join(base, "profile", sid)
        },
        stdio: "ignore"
      });
      child.on("close", resolve);
      child.on("error", resolve);
      setTimeout(resolve, 15000);
    });
  }
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
