// change-asks — the questions about the user's own task changes, checked before they are asked.
//
// When the user ticks off, deletes or re-dates one of their project tasks on their
// own list, the half-hourly sync used to send a tap-to-answer card at once ("You
// ticked off X. Did you finish it, or don't you need it any more?"). Most never
// reached the user: the speak gate found the answer already on record (the email
// sent minutes before the tick, a booking confirmation, what was said in chat) and
// held the card, after it had been written and judged.
//
// Now code picks and a turn writes, the way the call follow-ups work: the sync
// queues each change here; the trigger dispatches the projects job's task-change
// turn (jobs/projects.md § The task-change turn), which checks every item against
// the records and either settles it (the answer is recorded on the task) or writes
// the question in its own words. The tap choices stay code-owned (optionsFor), and
// the card still ends with `(project task · <id> · <kind>)`, which the chat agent
// reads to file a typed answer.
//
// State: data/projects/change-asks.json  {v, items: {<ref>: item}}
//   ref     `<task id>:<kind>`        kind  completed | deleted | rescheduled
//   facts   what the change was (the dates for a re-date), so the same change is
//           never queued twice and a new one is
//   status  due → claimed → asked | held | settled | skipped
// Test seam: PROJECTS_CHANGE_ASKS_FILE.

"use strict";

const fs = require("node:fs");
const path = require("node:path");

const LIB = path.join(__dirname, "..", "..", "..", "lib");
const { installTools } = require(path.join(LIB, "root.cjs"));

const KINDS = new Set(["completed", "deleted", "rescheduled"]);
const DAY = 864e5;
/** An item asked, held or settled this recently, about the same facts, is not queued again. */
const REMEMBER_DAYS = 14;
/** A claim not finished in this long is taken back (the turn died). */
const CLAIM_MS = 2 * 3600e3;
/** After this many claims with no outcome the item is left unasked. */
const MAX_CLAIMS = 2;
/** A change older than this is not worth asking about any more. */
const STALE_DAYS = 3;
const KEEP = 300;

const file = () => process.env.PROJECTS_CHANGE_ASKS_FILE || installTools("data", "projects", "change-asks.json");

function load(f = file()) {
  try {
    const s = JSON.parse(fs.readFileSync(f, "utf8"));
    if (s && typeof s === "object" && s.items && typeof s.items === "object") return s;
  } catch { /* none yet */ }
  return { v: 1, items: {} };
}

function save(s, f = file()) {
  const items = Object.entries(s.items).sort((a, b) => String(b[1].queued_at).localeCompare(String(a[1].queued_at))).slice(0, KEEP);
  s.items = Object.fromEntries(items);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 1));
  fs.renameSync(tmp, f);
}

const refOf = (c) => `${c.id}:${c.kind}`;
const factsOf = (c) => (c.kind === "rescheduled" ? `${c.from || "none"}->${c.to || "none"}` : c.kind);
const CLOSED = new Set(["asked", "held", "settled"]);

/**
 * Queue the sync's changes. Returns {queued: [ref], known: [{ref, why}]}. A change
 * already asked, held or settled in the last REMEMBER_DAYS with the same facts is
 * known: it is not queued again (a task ticked, reopened and ticked again).
 */
function queue(s, changes, names = {}, now = Date.now()) {
  const queued = [], known = [];
  for (const c of changes || []) {
    if (!KINDS.has(c.kind) || !c.id) continue;
    const ref = refOf(c);
    const facts = factsOf(c);
    const prev = s.items[ref];
    const at = prev && Date.parse(prev.updated_at || prev.queued_at);
    if (prev && prev.facts === facts && Number.isFinite(at) && now - at < REMEMBER_DAYS * DAY) {
      if (CLOSED.has(prev.status)) { known.push({ ref, why: `already ${prev.status} on ${String(prev.updated_at || "").slice(0, 10)}` }); continue; }
      if (prev.status === "due" || prev.status === "claimed") continue; // already waiting
    }
    s.items[ref] = {
      ref, id: c.id, kind: c.kind, title: c.title || "", project: c.project || null,
      project_name: names[c.project] || null, from: c.from || null, to: c.to || null, due: c.due || null,
      facts, status: "due", claims: 0, queued_at: new Date(now).toISOString(), updated_at: new Date(now).toISOString(),
    };
    queued.push(ref);
  }
  return { queued, known };
}

/** Items waiting for the turn: due ones, plus claims that timed out. Stale ones are skipped first. */
function due(s, now = Date.now()) {
  const out = [];
  for (const it of Object.values(s.items)) {
    if (it.status === "claimed" && now - Date.parse(it.claimed_at) >= CLAIM_MS) {
      if ((it.claims || 0) >= MAX_CLAIMS) { mark(it, "skipped", { note: "never checked: the turn did not finish twice" }, now); continue; }
      it.status = "due";
    }
    if (it.status !== "due") continue;
    if (now - Date.parse(it.queued_at) >= STALE_DAYS * DAY) { mark(it, "skipped", { note: "too old to ask about" }, now); continue; }
    out.push(it);
  }
  return out;
}

function claim(s, now = Date.now()) {
  const items = due(s, now);
  for (const it of items) { it.status = "claimed"; it.claims = (it.claims || 0) + 1; it.claimed_at = new Date(now).toISOString(); it.updated_at = it.claimed_at; }
  return items;
}

function release(s, now = Date.now()) {
  let n = 0;
  for (const it of Object.values(s.items)) {
    if (it.status !== "claimed") continue;
    it.status = "due"; it.claims = Math.max(0, (it.claims || 1) - 1); it.updated_at = new Date(now).toISOString(); n += 1;
  }
  return n;
}

function mark(it, status, extra = {}, now = Date.now()) {
  Object.assign(it, extra, { status, updated_at: new Date(now).toISOString() });
  return it;
}

/** The card's options for a kind: code-owned, the same as the chat agent's procedure expects. */
function optionsFor(kind) {
  if (kind === "completed") return ["Finished it", "Don't need it any more", "Something else|type it"];
  if (kind === "deleted") return ["Not needed any more", "Already done", "Keep it, that was a mistake"];
  if (kind === "rescheduled") return ["Waiting on someone", "Ran out of time", "Plans changed", "Not a priority right now", "Something else|type it"];
  return [];
}

/** The line every task-change card ends with (the chat agent files a typed answer by it). */
const footer = (it) => `(project task · ${it.id} · ${it.kind})`;

/** What the turn reads: the item and the change, no state plumbing. */
function brief(it) {
  return { ref: it.ref, task: it.id, change: it.kind, title: it.title, project: it.project, project_name: it.project_name, from: it.from, to: it.to, queued_at: it.queued_at, options: optionsFor(it.kind).map((o) => o.split("|")[0]) };
}

module.exports = { load, save, queue, due, claim, release, mark, optionsFor, footer, brief, refOf, factsOf, file, KINDS, REMEMBER_DAYS, CLAIM_MS, MAX_CLAIMS, STALE_DAYS };
