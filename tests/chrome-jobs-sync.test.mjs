// chrome-jobs-sync.test.mjs — keeps agent/config/chrome-jobs.json honest.
//
// webhook-auth.sh pins every job in that list to the ops supervisor, because
// ops is the only supervisor that loads the chrome-devtools MCP. The list was
// hand-maintained inline in webhook-auth.sh and drifted both ways: runner-only
// jobs (cdp-runner from Bash, which works from any supervisor or from a plain
// cron script) were pinned to the heavy tier for nothing — two jobs routed
// "haiku" ran heavy every day — while nothing
// would have noticed a NEW MCP job missing from it.
//
// Rule checked here, both directions:
//   1. a live playbook that drives the chrome-devtools MCP must be listed
//      (a playbook the installation runs: a task's job or a job-routing entry,
//      kernel or local — a playbook file nothing registers is not dispatched);
//   2. a listed job must have a playbook that still drives the MCP.
// "Live" = not marked SUPERSEDED/RETIRED on its first line.
// Also covers bin/chrome-session-vault discovery (its section at the end).
//
// Run: node --test tests/chrome-jobs-sync.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const REPO = path.resolve(import.meta.dirname, "..");
const JOBS_DIR = path.join(REPO, "agent", "ops-agent", "jobs");
const CONFIG = path.join(REPO, "agent", "config", "chrome-jobs.json");

// Uses of the ops agent's own Chrome MCP (the :9222 automation profile). A
// suffixed `chrome-devtools-<name>` MCP (another person's browser) is a
// different server and is not what pins a job to ops here. cdp-runner /
// run-action from Bash are deliberately absent.
const MCP_USE = /mcp__chrome-devtools(?!-)|`chrome-devtools` MCP|\bcdp\.(navigate|evaluate)\b/;

// Kernel playbooks plus enabled plugins' jobs/ (a plugin pins its own Chrome
// jobs with `"chrome": true` in plugin.json, merged in by lib/registry.cjs).
function livePlaybooks() {
  const out = new Map();
  const dirs = [JOBS_DIR];
  try { dirs.push(...createRequire(import.meta.url)(path.join(REPO, "lib", "plugins.cjs")).jobDirs()); } catch {}
  for (const dir of dirs) for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".md")) continue;
    const text = fs.readFileSync(path.join(dir, f), "utf8");
    const first = text.split("\n", 1)[0];
    if (/^\**\s*(SUPERSEDED|RETIRED)/i.test(first)) continue;
    out.set(f.replace(/\.md$/, ""), text);
  }
  return out;
}

// Kernel list + this installation's agent/local/chrome-jobs.json, merged as webhook-auth.sh reads them.
const { loadRegistry } = createRequire(import.meta.url)(path.join(REPO, "lib", "registry.cjs"));
const listed = new Set(loadRegistry("chrome-jobs").jobs);
const playbooks = livePlaybooks();
const registered = new Set();
for (const t of loadRegistry("tasks").tasks) { registered.add(t.name); if (t.job) registered.add(t.job); }
for (const j of Object.keys(loadRegistry("job-routing").jobs || {})) registered.add(j);

test("every playbook that drives the chrome-devtools MCP is pinned to ops", () => {
  const missing = [...playbooks].filter(([j, t]) => registered.has(j) && MCP_USE.test(t)).map(([j]) => j).filter((j) => !listed.has(j));
  assert.deepEqual(missing, [], `add to agent/config/chrome-jobs.json: ${missing.join(", ")}`);
});

test("every pinned job still drives the chrome-devtools MCP", () => {
  const stale = [...listed].filter((j) => !playbooks.has(j) || !MCP_USE.test(playbooks.get(j)));
  assert.deepEqual(stale, [], `remove from agent/config/chrome-jobs.json (no MCP use, or no live playbook): ${stale.join(", ")}`);
});

test("webhook-auth.sh reads the list instead of hardcoding it", () => {
  const sh = fs.readFileSync(path.join(REPO, "agent", "scripts", "lib", "webhook-auth.sh"), "utf8");
  assert.match(sh, /chrome-jobs\.json/);
  assert.doesNotMatch(sh, /new Set\(\[\s*"/, "inline chrome set is back in webhook-auth.sh");
});

// ─── bin/chrome-session-vault: which running Chromes the sign-in sweep reads ──
// parseChromes, fed fixture `ps -axo pid=,lstart=,command=` lines. A headless
// test Chrome started with --remote-debugging-port=0 and a profile in the temp
// directory is not a browser with sign-ins to keep: taking it for one made
// every sweep fail on localhost:0 and buried the real profiles' failures.

const vault = () => import("../bin/chrome-session-vault");
const APP = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const TMP = ["/var/folders", "/private/var/folders", "/tmp", "/private/tmp"];
const psLine = (pid, args) => `${pid} Mon Dec  7 10:14:13 2026     ${APP} ${args}`;
const REAL = psLine(43789, "--remote-debugging-port=9222 --user-data-dir=/Users/someone/.cache/chrome-devtools-mcp/chrome-profile --no-first-run");
const SHOP = psLine(90152, "--remote-debugging-port=9224 --user-data-dir=/Users/someone/.cache/chrome-devtools-mcp/chrome-profile-shop --no-first-run");
const HEADLESS_TEST = psLine(33525, "--headless=new --use-mock-keychain --remote-debugging-port=0 --user-data-dir=/var/folders/c0/abc123/T/dbg-Z6Dafz --no-first-run");
const RENDERER = psLine(43790, "--type=renderer --remote-debugging-port=9222 --user-data-dir=/Users/someone/.cache/chrome-devtools-mcp/chrome-profile");

test("session vault: the signed-in automation Chromes are kept, with port, profile, pid and start time", async () => {
  const { parseChromes } = await vault();
  const got = parseChromes([REAL, SHOP, RENDERER].join("\n"), { tmp: TMP });
  assert.deepEqual(got.map((c) => c.port), ["9222", "9224"]);
  assert.equal(got[0].profile, "chrome-profile");
  assert.equal(got[0].pid, "43789");
  assert.ok(got[0].started && !Number.isNaN(Date.parse(got[0].started)));
});

test("session vault: a headless test Chrome on port 0 with a temp profile is skipped", async () => {
  const { parseChromes } = await vault();
  assert.deepEqual(parseChromes([HEADLESS_TEST, REAL].join("\n"), { tmp: TMP }).map((c) => c.port), ["9222"]);
});

test("session vault: each disqualifier is enough on its own", async () => {
  const { parseChromes } = await vault();
  const lines = [
    psLine(1, "--remote-debugging-port=0 --user-data-dir=/Users/someone/profile-a"),
    psLine(2, "--headless --remote-debugging-port=9300 --user-data-dir=/Users/someone/profile-b"),
    psLine(3, "--headless=new --remote-debugging-port=9301 --user-data-dir=/Users/someone/profile-c"),
    psLine(4, "--remote-debugging-port=9302 --user-data-dir=/private/tmp/puppeteer_dev_profile-x"),
    psLine(5, "--user-data-dir=/Users/someone/profile-d"),
  ];
  assert.deepEqual(parseChromes(lines.join("\n"), { tmp: TMP }), []);
});

test("session vault: a persistent profile whose name merely contains 'tmp' or 'headless' is kept", async () => {
  const { parseChromes } = await vault();
  const line = psLine(6, "--remote-debugging-port=9225 --user-data-dir=/Users/someone/.cache/headless-tmp-profile --no-first-run");
  assert.deepEqual(parseChromes(line, { tmp: TMP }).map((c) => c.port), ["9225"]);
});

test("session vault: the default temp list includes the system temp dir and the usual roots", async () => {
  const { tempDirs } = await vault();
  const dirs = tempDirs({ TMPDIR: "/var/folders/zz/yy/T/" });
  for (const d of ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", "/var/folders/zz/yy/T"]) assert.ok(dirs.includes(d), d);
});

test("session vault: empty or unreadable ps output yields no Chromes", async () => {
  const { parseChromes } = await vault();
  assert.deepEqual(parseChromes(""), []);
  assert.deepEqual(parseChromes(undefined), []);
});
