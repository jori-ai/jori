// usage-stale — which skills, tools-mcp tools and bin CLIs Jori actually uses.
//
// Adapted from Hermes Agent's skill curator (NousResearch/hermes-agent, MIT,
// agent/curator.py + tools/skill_usage.py): usage counts per skill, and
// active → stale → archive-candidate by days since last use. Jori's version is
// READ-ONLY: it records nothing new and never hides, moves or deletes anything.
// It reads what is already on disk:
//
//   - Claude Code transcripts (~/.claude/projects/**.jsonl, subagents included):
//     every tool_use — `mcp__tools__<name>` (a tools-mcp tool), `Skill`
//     (input.skill), and `Bash` (each `bin/<name>` or bare known CLI name at a
//     command position);
//   - data/cron-runs.jsonl labels (cron jobs run their CLI by name);
//   - schedules and code: a CLI named in the crontab text, a launch-agent plist,
//     an agent/scripts trigger, a playbook (jobs/*.md) or another bin/lib file is
//     "referenced" and never an archive candidate, used or not.
//
// States (days since last use, with the user's away windows not counted):
//   active     used within stale_after_days (default 60)
//   stale      not used for stale_after_days, used within archive_after_days (default 120)
//   candidate  not used for archive_after_days AND not referenced anywhere
// `pinned` names (yearly work like taxes) are always active.
// Config (optional): agent/local/config/usage-stale.json
//   { "stale_after_days": 60, "archive_after_days": 120, "pinned": ["…"],
//     "away": [["<from YYYY-MM-DD>","<to YYYY-MM-DD>"]] }   (days the user is away and Jori idles)
// Output: data/usage-stale.json (bin/usage-stale). A candidate is a proposal
// for the weekly review; archiving goes through the usual self-improve approval.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import readline from "node:readline";

export const DEFAULTS = Object.freeze({
  stale_after_days: 60,
  archive_after_days: 120,
  pinned: [],
  away: [],
});
const DAY = 86400e3;

/** Days between `then` and `now`, minus the days of any away window between them. */
export function activeDaysSince(then, now, away = []) {
  if (!Number.isFinite(then)) return Infinity;
  let ms = Math.max(0, now - then);
  for (const [a, b] of away) {
    const s = Math.max(then, Date.parse(a));
    const e = Math.min(now, Date.parse(b) + DAY);
    if (e > s) ms -= e - s;
  }
  return Math.max(0, ms) / DAY;
}

export function stateFor({ lastUsed, referenced, pinned }, cfg, now) {
  if (pinned) return "active";
  const d = activeDaysSince(lastUsed, now, cfg.away);
  if (d < cfg.stale_after_days) return "active";
  if (d < cfg.archive_after_days || referenced) return "stale";
  return "candidate";
}

/** Inventory: { skills:[name], tools:[name], clis:[name] }. */
export function inventory({ toolsDir, home = os.homedir() }) {
  const skills = [];
  try {
    for (const e of fs.readdirSync(path.join(home, ".claude", "skills"), { withFileTypes: true })) {
      if (e.isDirectory() && !e.name.startsWith(".")) skills.push(e.name);
    }
  } catch { /* no skills dir */ }
  const tools = new Set();
  const toolFiles = [path.join(toolsDir, "agent", "tools-mcp", "index.mjs")];
  for (const sub of ["modules", "_ext"]) {
    try { for (const f of fs.readdirSync(path.join(toolsDir, "agent", "tools-mcp", sub))) if (f.endsWith(".mjs")) toolFiles.push(path.join(toolsDir, "agent", "tools-mcp", sub, f)); } catch {}
  }
  for (const f of toolFiles) {
    let src = "";
    try { src = fs.readFileSync(f, "utf8"); } catch { continue; }
    for (const m of src.matchAll(/^\s{2,6}name:\s*["']([a-z][a-z0-9_]+)["']/gm)) tools.add(m[1]);
  }
  const clis = [];
  try {
    for (const e of fs.readdirSync(path.join(toolsDir, "bin"), { withFileTypes: true })) {
      if (e.isFile() && !e.name.startsWith(".") && !/\.(md|json|txt)$/.test(e.name)) clis.push(e.name);
    }
  } catch {}
  return { skills: skills.sort(), tools: [...tools].sort(), clis: clis.sort() };
}

// Words that start a shell command: start of string, or after ; & | ( ` $( && || or a newline.
const CMD_START = /(?:^|[;&|(`\n]|\$\()\s*(?:sudo\s+|env\s+(?:\w+=\S*\s+)*|(?:\w+=\S*\s+)+)?([^\s;&|()`'"]+)/g;

/** CLI names a Bash command runs: bin/<name> anywhere, or a bare known name at a command position. */
export function clisInCommand(cmd, known) {
  const out = new Set();
  if (typeof cmd !== "string") return out;
  for (const m of cmd.matchAll(/(?:^|[\s"'=(/])(?:[\w.~$/{}-]*\/)?bin\/([A-Za-z0-9][\w.-]*)/g)) if (known.has(m[1])) out.add(m[1]);
  for (const m of cmd.matchAll(CMD_START)) {
    const w = path.basename(m[1]);
    if (known.has(w)) out.add(w);
  }
  return out;
}

function bump(map, key, ts) {
  const r = map.get(key) || { count: 0, last: -Infinity };
  r.count++;
  if (ts > r.last) r.last = ts;
  map.set(key, r);
}

function walkJsonl(dir, since, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkJsonl(p, since, out);
    else if (e.name.endsWith(".jsonl")) {
      try { if (fs.statSync(p).mtimeMs >= since) out.push(p); } catch {}
    }
  }
  return out;
}

/** Usage maps from transcripts: { skills, tools, clis } each Map name → {count, last}. */
export async function scanTranscripts({ projectsDir, since, known }) {
  const use = { skills: new Map(), tools: new Map(), clis: new Map() };
  const files = walkJsonl(projectsDir, since);
  for (const f of files) {
    const rl = readline.createInterface({ input: fs.createReadStream(f, { encoding: "utf8" }), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.includes('"tool_use"')) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      const ts = Date.parse(o.timestamp) || 0;
      if (ts && ts < since) continue;
      const content = o?.message?.content;
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        if (b?.type !== "tool_use" || typeof b.name !== "string") continue;
        const t = b.name.match(/^mcp__tools__(.+)$/);
        if (t) bump(use.tools, t[1], ts);
        else if (b.name === "Skill" && b.input?.skill) bump(use.skills, String(b.input.skill).replace(/^\//, ""), ts);
        else if (b.name === "Bash") for (const c of clisInCommand(b.input?.command, known)) bump(use.clis, c, ts);
      }
    }
  }
  return { use, files: files.length };
}

/** cron-runs.jsonl: a label that is a CLI name counts as a use of it. */
export function scanCronRuns(file, since, known, into) {
  let text = "";
  try { text = fs.readFileSync(file, "utf8"); } catch { return; }
  for (const line of text.split("\n")) {
    if (!line) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    const ts = Date.parse(r.start || r.end) || 0;
    if (ts < since || !known.has(r.label)) continue;
    bump(into, r.label, ts);
  }
}

/** CLI names referenced by schedules, triggers, playbooks or other code (a file naming itself does not count). */
export function referencedClis({ toolsDir, known, crontabText = "" }) {
  const refs = new Set();
  const take = (text, own = null) => {
    for (const m of text.matchAll(/bin\/([A-Za-z0-9][\w.-]*)/g)) {
      const n = m[1].replace(/[.]+$/, "");
      if (known.has(n) && n !== own) refs.add(n);
    }
  };
  take(crontabText);
  const roots = ["agent/scripts", "agent/launch-agents", "agent/launchd", "agent/ops-agent", "agent/chat-agent", "agent/supervisor", "agent/tools-mcp", "bin", "lib", "plugins", "agent/local", "system"];
  const walk = (dir, depth = 0) => {
    if (depth > 6) return;
    let es;
    try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      if (e.name === "node_modules" || e.name.startsWith(".")) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (/\.(sh|mjs|cjs|js|md|plist|json|py)$/.test(e.name) || !e.name.includes(".")) {
        try { if (fs.statSync(p).size < 2_000_000) take(fs.readFileSync(p, "utf8"), e.name); } catch {}
      }
    }
  };
  for (const r of roots) walk(path.join(toolsDir, r));
  return refs;
}

export async function report({ toolsDir, home = os.homedir(), now = Date.now(), cfg: cfgIn = null, crontabText = "" } = {}) {
  let local = {};
  try { local = JSON.parse(fs.readFileSync(path.join(toolsDir, "agent", "local", "config", "usage-stale.json"), "utf8")); } catch {}
  const cfg = { ...DEFAULTS, ...local, ...(cfgIn || {}) };
  const pinned = new Set(cfg.pinned || []);
  const inv = inventory({ toolsDir, home });
  const knownClis = new Set(inv.clis);
  const lookback = cfg.archive_after_days + 60; // enough history to tell stale from candidate, plus away time
  const since = now - lookback * DAY;
  const { use, files } = await scanTranscripts({ projectsDir: path.join(home, ".claude", "projects"), since, known: knownClis });
  scanCronRuns(path.join(toolsDir, "data", "cron-runs.jsonl"), since, knownClis, use.clis);
  const refs = referencedClis({ toolsDir, known: knownClis, crontabText });
  const rows = (kind, names, map, refSet = new Set()) => names.map((name) => {
    const u = map.get(name) || { count: 0, last: -Infinity };
    const referenced = refSet.has(name);
    const row = {
      kind, name, uses: u.count,
      last_used: Number.isFinite(u.last) && u.last > 0 ? new Date(u.last).toISOString() : null,
      referenced, pinned: pinned.has(name),
    };
    row.state = stateFor({ lastUsed: u.last, referenced: kind === "cli" ? referenced : kind === "tool", pinned: row.pinned }, cfg, now);
    return row;
  });
  // tools-mcp tools are part of the served list on purpose: never "candidate" (stale at most).
  const all = [
    ...rows("skill", inv.skills, use.skills),
    ...rows("tool", inv.tools, use.tools),
    ...rows("cli", inv.clis, use.clis, refs),
  ];
  const counts = {};
  for (const r of all) counts[`${r.kind}:${r.state}`] = (counts[`${r.kind}:${r.state}`] || 0) + 1;
  return {
    generated_at: new Date(now).toISOString(),
    config: { stale_after_days: cfg.stale_after_days, archive_after_days: cfg.archive_after_days, away: cfg.away, pinned: [...pinned] },
    transcripts_scanned: files,
    counts,
    rows: all,
  };
}
