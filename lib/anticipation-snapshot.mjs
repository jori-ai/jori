// anticipation-snapshot — freeze what one hum-ideation run saw (harness W7b).
//
// Ideation reads the live wiki, Gmail and the web while it runs, so a January
// replay of a December slot would read January's world and look prescient.
// Each dispatched ideation slot therefore saves its complete input here, and
// backtests later run tool-less on these files:
//   data/anticipation/snapshots/<YYYY-MM-DD>-<HH>.json
// Kept SNAP.keep_days days, never synced off the machine (data/ stays local).
//
// Code only: plain file reads of what the prefetch already wrote, plus the
// windows the job reads (feedback 30 days, runs 48 h, the reservoir, resolved
// topics, sent mail of the last 3 days). Nothing here reads what a row means.
// Fail-open: an error is logged in the result, never thrown, and never blocks
// the dispatch. Off switch: `touch data/.anticipation-snapshots-off`.

import fs from "node:fs";
import path from "node:path";

export const SNAP = Object.freeze({ keep_days: 120, feedback_days: 30, runs_hours: 48, sent_days: 3, reservoir_rows: 600, tail_bytes: 4 * 1024 * 1024, max_bytes: 12 * 1024 * 1024 });

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}
function readText(file) {
  try { return fs.readFileSync(file, "utf8"); } catch { return null; }
}

/** The JSONL rows in the last `bytes` of a file, oldest first. Missing file → []. */
export function tailJsonl(file, bytes = SNAP.tail_bytes) {
  let buf;
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, "r");
    try {
      const len = Math.min(bytes, st.size);
      buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
    } finally { fs.closeSync(fd); }
  } catch { return []; }
  const lines = buf.toString("utf8").split("\n");
  if (buf.length >= bytes) lines.shift();
  const out = [];
  for (const l of lines) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l)); } catch { /* a torn line */ }
  }
  return out;
}

const rowMs = (r) => Date.parse(r?.ts || r?.at || r?.created_at || r?.sent_at || "");
const within = (rows, sinceMs) => rows.filter((r) => { const t = rowMs(r); return Number.isFinite(t) && t >= sinceMs; });

/** `<date>-<hour>` in the given zone (the slot's local hour). */
export function slotName(nowMs, tz) {
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz || undefined, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(nowMs)).map((p) => [p.type, p.value]));
    return `${parts.year}-${parts.month}-${parts.day}-${parts.hour}`;
  } catch {
    return new Date(nowMs).toISOString().slice(0, 13).replace("T", "-");
  }
}

/** The snapshot object for one slot, from the data dir. */
export function buildSnapshot({ dataDir, nowMs = Date.now(), gate = null }) {
  const d = (f) => path.join(dataDir, f);
  return {
    v: 1,
    taken_at: new Date(nowMs).toISOString(),
    gate,
    context: readJson(d("hum-ideation-context.json")),
    tasks_text: readText(d("hum-ideation-tasks.txt")),
    digest: readJson(d("hum-ideas-digest.json")),
    scorecard: readJson(d("hum-ideas-scorecard.json")),
    reservoir: tailJsonl(d("hum-ideas.jsonl")).slice(-SNAP.reservoir_rows),
    resolved_topics: tailJsonl(d("hum-resolved-topics.jsonl")),
    feedback_30d: within(tailJsonl(d("hum-feedback.jsonl")), nowMs - SNAP.feedback_days * 86_400_000),
    runs_48h: within(tailJsonl(d("hum-runs.jsonl")), nowMs - SNAP.runs_hours * 3_600_000),
    ideation_runs_recent: tailJsonl(d("hum-ideation-runs.jsonl")).slice(-20),
    sent_mail_3d: within(tailJsonl(d("email-sent.jsonl")), nowMs - SNAP.sent_days * 86_400_000)
      .map((e) => ({ ts: e.ts, to: e.to, cc: e.cc, subject: e.subject, text: String(e.text || "").slice(0, 1500) })),
  };
}

/** Delete snapshots older than keep_days (by the date in the name). Returns the count removed. */
export function prune(dir, nowMs = Date.now(), keepDays = SNAP.keep_days) {
  let removed = 0;
  const cutoff = new Date(nowMs - keepDays * 86_400_000).toISOString().slice(0, 10);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const n of names) {
    const m = /^(\d{4}-\d{2}-\d{2})-\d{2}\.json$/.exec(n);
    if (m && m[1] < cutoff) { try { fs.unlinkSync(path.join(dir, n)); removed++; } catch { /* leave it */ } }
  }
  return removed;
}

/** Write this slot's snapshot (mode 0600) and prune old ones. Never throws. */
export function takeSnapshot({ dataDir, nowMs = Date.now(), tz = null, gate = null } = {}) {
  try {
    if (fs.existsSync(path.join(dataDir, ".anticipation-snapshots-off"))) return { skipped: "off" };
    const dir = path.join(dataDir, "anticipation", "snapshots");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const snap = buildSnapshot({ dataDir, nowMs, gate });
    let body = JSON.stringify(snap) + "\n";
    if (Buffer.byteLength(body) > SNAP.max_bytes) {
      snap.reservoir = snap.reservoir.slice(-150);
      snap.truncated = true;
      body = JSON.stringify(snap) + "\n";
    }
    const file = path.join(dir, `${slotName(nowMs, tz)}.json`);
    fs.writeFileSync(file + ".tmp", body, { mode: 0o600 });
    fs.renameSync(file + ".tmp", file);
    return { file, bytes: Buffer.byteLength(body), pruned: prune(dir, nowMs) };
  } catch (e) {
    return { error: String(e?.message || e).slice(0, 160) };
  }
}
