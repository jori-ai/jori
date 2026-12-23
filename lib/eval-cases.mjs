// eval-cases — every time the user corrects Jori, keep the case.
//
// A correction that is fixed and forgotten teaches nothing next week. Each
// place that already records a correction (a reminder that never came, a
// watch match the user rejected, a reply rewritten after the fact, a daily
// summary the user corrected, a question Jori asked whose answer it already
// had) also files one case here. The weekly behaviour suite (bin/behavior-eval,
// harness plan W5b) replays them against the current Jori, so a fix counts
// only when the old mistake no longer happens.
//
// One case: { id, at, area, source, input, jori_did, right, grader, meta }
//   area      what kind of decision ("watch", "chat-reply", "daily-summary",
//             "hum-question", "ask-check", …): one file per area
//   source    which capture point filed it (e.g. "watch miss")
//   input     a pointer to what the deciding call saw (a message id, a date,
//             a rule id, a snapshot path), not a copy of it
//   jori_did  what Jori did, as recorded
//   right     what was right, in the user's words where there are any
//   grader    "code" when a check can decide it, "model" when it takes judgment
//
// Storage: data/evals/cases/<area>.jsonl, local and gitignored (data/), mode
// 0600: cases quote the user and can carry money or health text, so they never
// go to the synced database. Appending never throws: a capture point must not
// fail because of this file. Off switch: data/.eval-cases-off.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export const GRADERS = ["code", "model"];
const AREA = /^[a-z0-9][a-z0-9-]{1,40}$/;
const MAX_FIELD = 4000;

function root() {
  if (process.env.EVAL_CASES_ROOT) return process.env.EVAL_CASES_ROOT;
  try { return require("./root.cjs").installTools(); } catch { return path.join(path.dirname(new URL(import.meta.url).pathname), ".."); }
}
export const casesDir = () => path.join(root(), "data", "evals", "cases");
const offFile = () => path.join(root(), "data", ".eval-cases-off");

function clip(v) {
  if (v == null) return null;
  if (typeof v !== "string") v = JSON.stringify(v);
  return v.length > MAX_FIELD ? v.slice(0, MAX_FIELD) + "…" : v;
}

/** Validate a case; returns the cleaned row or throws with the reason. */
export function cleanCase(c, now = Date.now()) {
  if (!c || typeof c !== "object") throw new Error("case must be an object");
  if (!AREA.test(String(c.area || ""))) throw new Error("area: lowercase slug");
  if (!c.source) throw new Error("source required");
  if (c.jori_did == null || c.jori_did === "") throw new Error("jori_did required");
  const grader = c.grader || "model";
  if (!GRADERS.includes(grader)) throw new Error(`grader must be ${GRADERS.join("|")}`);
  const at = new Date(now).toISOString();
  return {
    id: c.id || `ev-${crypto.createHash("sha1").update(`${c.area}|${c.source}|${c.input ?? ""}|${c.jori_did}|${at}`).digest("hex").slice(0, 10)}`,
    at,
    area: c.area,
    source: String(c.source),
    input: clip(c.input),
    jori_did: clip(c.jori_did),
    right: clip(c.right),
    grader,
    meta: c.meta && typeof c.meta === "object" ? c.meta : null,
  };
}

/** File one case. Never throws; returns the row, or null when off or invalid. */
export function appendCase(c, { now = Date.now() } = {}) {
  try {
    if (fs.existsSync(offFile())) return null;
    const row = cleanCase(c, now);
    fs.mkdirSync(casesDir(), { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(casesDir(), `${row.area}.jsonl`), JSON.stringify(row) + "\n", { mode: 0o600 });
    return row;
  } catch (e) {
    try { process.stderr.write(`eval-cases: not filed: ${e.message}\n`); } catch {}
    return null;
  }
}

/** Cases of one area (or every area), oldest first; `since` an ISO time. */
export function readCases({ area = null, since = null } = {}) {
  let files = [];
  try { files = fs.readdirSync(casesDir()).filter((f) => f.endsWith(".jsonl")); } catch { return []; }
  if (area) files = files.filter((f) => f === `${area}.jsonl`);
  const rows = [];
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(casesDir(), f), "utf8").split("\n")) {
      if (!line) continue;
      try { const r = JSON.parse(line); if (!since || r.at >= since) rows.push(r); } catch {}
    }
  }
  return rows.sort((a, b) => a.at.localeCompare(b.at));
}

/** Counts per area, total and in the last 7 days. */
export function caseStats({ now = Date.now() } = {}) {
  const week = new Date(now - 7 * 86400e3).toISOString();
  const out = {};
  for (const r of readCases()) {
    const s = (out[r.area] ||= { total: 0, week: 0, code: 0, model: 0 });
    s.total++; s[r.grader]++;
    if (r.at >= week) s.week++;
  }
  return out;
}
