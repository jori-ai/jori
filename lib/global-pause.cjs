"use strict";
// global-pause — one switch that stops Jori starting new background model work.
//
//   jori pause [24h|3d|until-morning|…] [reason]   (default 24h, at most 7 days)
//   jori resume
//   jori pause --status
//
// Adapted from Hermes Agent's ESTOP (NousResearch/hermes-agent, MIT,
// agent/estop.py): a resumable pause for NEW work only. Work already running is
// never killed. The pause always ends by itself (`until`); the watchdog calls
// `expire` every tick, so the lanes it switched off come back on their own.
//
// What a pause covers:
//   - every fork that starts `claude -p` through max-auth-guard.sh
//     (run-ephemeral-opus/fable, the hum explore/deliver lanes, live-day,
//     call-log, wiki-assoc, the speak-gate audits): `max_auth_scrub` exits 0
//     with a log line, so nothing counts as a failed run;
//   - every scripted job kicked through launchd-kick.sh (the *-watch lanes,
//     morning digest, newsletter digest, the installation's *-run scripts);
//   - the hum (its own `hum pause`, set to the same end time).
// What it does not touch: the user's own chat turns (so "resume" works from the
// phone), email triage (the ops supervisor; `jori triage pause` is separate),
// the watchdog, sign-in checks, backups and Gmail watch renewal.
//
// Sentinel: data/.jori-paused (JSON: since, until, reason, by, lanes). A file
// that cannot be parsed still counts as paused, for 24 hours from its mtime.
// Exempt one process: JORI_PAUSE_EXEMPT=1.
//
// Shell check: agent/scripts/lib/global-pause.sh (pure shell, reads until_epoch;
// used by max-auth-guard.sh and launchd-kick.sh). From node:
//   node lib/global-pause.cjs --check   → exit 0 + one line when paused, 1 when not

const fs = require("node:fs");
const path = require("node:path");
const { installTools } = require("./root.cjs");

const MAX_MS = 7 * 24 * 3600 * 1000;
const DEFAULT_MS = 24 * 3600 * 1000;
const CORRUPT_MS = 24 * 3600 * 1000;

const file = () => process.env.JORI_PAUSE_FILE || installTools("data", ".jori-paused");

function read(f = file()) {
  let st;
  try { st = fs.statSync(f); } catch { return null; }
  try {
    const s = JSON.parse(fs.readFileSync(f, "utf8"));
    if (s && typeof s === "object") return s;
  } catch { /* fall through */ }
  return { corrupt: true, since: new Date(st.mtimeMs).toISOString(), until: new Date(st.mtimeMs + CORRUPT_MS).toISOString(), reason: "unreadable pause file" };
}

// The pause in force now, or null. An ended pause is not in force (expire() removes it).
function current(now = Date.now(), f = file()) {
  if (process.env.JORI_PAUSE_EXEMPT === "1") return null;
  const s = read(f);
  if (!s) return null;
  const until = Date.parse(s.until);
  if (Number.isFinite(until) && until <= now) return null;
  return s;
}

const isPaused = (now, f) => !!current(now, f);

// "24h" / "90m" / "3d" / ISO → epoch ms (clamped to MAX_MS from now); null if unparseable.
function parseUntil(spec, now = Date.now()) {
  if (spec == null || spec === "") return now + DEFAULT_MS;
  const s = String(spec).trim().toLowerCase();
  let at = null;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(m|min|mins|h|hr|hrs|hours?|d|days?)$/);
  if (m) {
    const n = parseFloat(m[1]);
    const unit = m[2][0];
    at = now + n * (unit === "m" ? 60e3 : unit === "h" ? 3600e3 : 86400e3);
  } else if (s === "until-morning" || s === "morning") {
    const d = new Date(now);
    if (d.getHours() >= 9) d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
    at = d.getTime();
  } else if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    at = Date.parse(spec);
  }
  if (!Number.isFinite(at) || at <= now) return null;
  return Math.min(at, now + MAX_MS);
}

function write(state, f = file()) {
  // until_epoch (seconds) is what the shell check (agent/scripts/lib/global-pause.sh) reads.
  const u = Date.parse(state.until);
  if (Number.isFinite(u)) state = { ...state, until_epoch: Math.floor(u / 1000) };
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  fs.renameSync(tmp, f);
}

function log(row) {
  try {
    const f = installTools("data", "logs", "global-pause.jsonl");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, JSON.stringify({ ts: new Date().toISOString(), ...row }) + "\n");
  } catch { /* logging never blocks */ }
}

function clear(f = file()) {
  try { fs.unlinkSync(f); return true; } catch { return false; }
}

module.exports = { file, read, current, isPaused, parseUntil, write, clear, log, MAX_MS, DEFAULT_MS };

if (require.main === module) {
  const arg = process.argv[2];
  if (arg === "--check") {
    const s = current();
    if (s) { process.stdout.write(`paused until ${s.until}${s.reason ? ` (${s.reason})` : ""}\n`); process.exit(0); }
    process.exit(1);
  }
  process.stderr.write("usage: global-pause.cjs --check\n");
  process.exit(2);
}
