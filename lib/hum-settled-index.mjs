// hum-settled-index.mjs — the durable index of subjects the user already settled.
//
// WHY. Every dedup the hum had before this was short and keyed to one idea or
// one ping: consumed_recent 48 h, the claim-check drop ledger 72 h, resolved
// topics 48 h, the novelty gate 72 h, the cross-send key 24 h. A subject the user
// answered, planned or ticked off weeks earlier came back as a brand-new idea
// with a new id and passed every one of them (the worked example is in
// system/changelog.md: a rental-car return asked, answered, planned, and its task
// ticked off, then re-sent 19 days later). This index remembers what the user
// did about a subject with NO date cutoff; lib/hum-settled.mjs reads it before
// an idea is written or a hum message goes out.
//
// WHAT IS IN IT. One row per thing the user did, built in code from the ledgers
// that already record it (nothing here judges meaning, Rule #0b):
//   hum_response    a reply to a hum ping or question (data/hum-responses.jsonl);
//                   a deferral or snooze ("remind me later") is left out
//   hum_ping        a hum ping that went out, with the reaction when there is
//                   one (data/hum-feedback.jsonl): "told" or "reacted"
//   task            a project task the user ticked off, or moved to a new date
//                   (data/projects/tasks.json)
//   resolved_topic  a topic the user closed from a hum ping (hum-resolved-topics)
//   answered_first  a question hum did not ask because the records answered it
//                   (data/hum-question-suppressions.jsonl; text only when not private)
//   found_untrue    an idea the truth gate dropped (data/hum-ideas-dropped.jsonl,
//                   which hum-ideas-append prunes after 72 h, so the index is
//                   where it stays)
//   idea_archive    every archived hum idea, every date (data/hum-ideas-archive.jsonl):
//                   one consumed by a ping no feedback row records ("told"), one
//                   closed with a reason ("idea_closed": the reason, as written,
//                   says who closed it and why; the model reads it), and one
//                   retired because its premise died or it named a place the user
//                   was not going to be ("found_untrue"). Ideas that only aged out
//                   (expired_window, stale_age, ranker_retired, bad_dow) or whose
//                   consumption was undone settle nothing and are left out.
//   sent_mail       an email the user sent (data/email-sent.jsonl, full text);
//                   the older history is in the mail store of
//                   lib/hum-settled-fts.mjs, searched by words
//   travel          a stay or trip on the travel timeline (`bin/travel list`,
//                   snapshot data/.cache/hum-settled-travel.json, refreshed by
//                   lib/hum-settled.mjs at most every 30 min)
// Mail threads and the calendar are too large to embed whole; they are searched
// by words (lib/hum-settled-fts.mjs) and re-scored by meaning at check time.
// Row: {key, h, source, kind, at, lane, private, no_jev, raised, settled, ref, subject}. The file
// is append-only; a later row with the same key replaces the earlier one (a
// ping that gains a reaction is re-written). `h` is the hash of what the row
// says, so a sync appends only what changed.
//
// HOW IT STAYS CURRENT. syncIndex() rebuilds every row from the ledgers and
// appends the ones that are new or changed (cheap: local files only). It runs
// before every check, so the index can never fall behind. What the user does
// also writes itself through at the moment it is recorded, so it is in the
// index before the next sync: a reply (noteResponse, from lib/hum-responses.mjs
// appendResponse), a reaction to a ping (noteFeedback, from `jori hum feedback`
// in bin/jori) and a task they ticked off or moved (noteTask, from
// plugins/projects/lib/project-tasks.js). Each row carries `subject` (the ping's
// dedup key, the task id, the question's subject) so one subject's records sit
// together. Vectors for retrieval live in lib/hum-settled.mjs's cache, not here;
// the lexical twin of the index is lib/hum-settled-fts.mjs.

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { installTools } from "./root.cjs";
import { privateByLabel } from "./jev-gates.mjs";

export const dataDir = () => process.env.JORI_DATA_DIR || installTools("data");
export const indexFile = (dir = dataDir()) => path.join(dir, "hum-settled-index.jsonl");
// Lanes whose text is money or health detail: Jori-model-only (agent/CLAUDE.md
// § Financial Operations rule 5, § Health). Same set as lib/hum-resolve-first.mjs.
export const PRIVATE_LANES = new Set(["finance", "stocks", "health", "exercise"]);
// Also every intent or lane the installation names jori-model-only
// (lib/jev-gates.mjs privateByLabel: its send-intents prefixes and lanes), and an
// archive lane such as "ideas:health-care" by its category.
export const isPrivateLane = (lane) => {
  const l = String(lane || "").toLowerCase();
  if (!l) return false;
  const parts = l.split(":");
  if (parts.some((p) => PRIVATE_LANES.has(p) || PRIVATE_LANES.has(p.split("-")[0]))) return true;
  try { return Boolean(privateByLabel(l, parts[0])); } catch { return false; }
};

// Machine values the ledgers write for "later" (lib/hum-vetoes.mjs uses the same sets).
const DEFERRED_DISPOSITIONS = new Set(["deferred", "snoozed"]);
const SNOOZE_REACTIONS = new Set(["snooze", "💤"]);
// Sources whose rows can stop being true (a ping later put off, a task reopened).
const RETIRABLE = new Set(["hum_ping", "hum_response", "task", "travel", "idea_archive"]);
const isDeferral = (r) => DEFERRED_DISPOSITIONS.has(r?.disposition) || SNOOZE_REACTIONS.has(String(r?.reply_text ?? "").trim());

const clip = (s, n) => {
  const t = String(s ?? "").trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
const sha = (s) => createHash("sha256").update(String(s)).digest("hex").slice(0, 16);
const isIso = (v) => typeof v === "string" && Number.isFinite(Date.parse(v));

export function readJsonl(p) {
  try {
    return fs.readFileSync(p, "utf8").split("\n").filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}
function readJson(p) { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } }

// "dream:idea-…" / "general_preference" / "ideas" → the lane the row belongs to.
const laneOf = (lane) => (lane ? String(lane) : null);

function finish(row) {
  if (!row || !row.raised || !isIso(row.at)) return null;
  row.lane = laneOf(row.lane);
  row.private = Boolean(row.private) || isPrivateLane(row.lane);
  if (!row.no_jev) delete row.no_jev;
  if (!row.subject) delete row.subject;
  const { h: _old, ...body } = row;
  row.h = sha(JSON.stringify(body));
  return row;
}

/** A reply to a hum ping or question. `pingTexts` maps ping_id → what the ping said (for "(idea)" tapbacks). */
export function fromResponse(r, pingTexts = new Map()) {
  if (!r || !String(r.reply_text || "").trim() || !isIso(r.ts)) return null;
  // Putting it off ("later", a snooze) means remind me later: it settles nothing
  // (the same reading as lib/hum-vetoes.mjs recentPlacePitches).
  if (isDeferral(r)) return null;
  const said = r.ping_text && r.ping_text !== "(idea)" ? r.ping_text : (pingTexts.get(r.ping_id) || r.subject || null);
  return finish({
    key: `resp:${r.ping_id || sha(r.ts)}:${sha(r.reply_text)}`,
    source: "hum_response", kind: "answered", at: r.ts, lane: r.lane,
    raised: clip(said, 420), settled: clip(r.reply_text, 420), ref: r.ping_id || null,
    subject: r.dedup_key || r.subject_key || null,
  });
}

/** A hum ping that went out (hum-feedback row). */
export function fromFeedback(f) {
  const head = Array.isArray(f?.findings) ? f.findings[0] : null;
  const said = head?.signal || null;
  if (!said || !isIso(f.sent_at)) return null;
  const reacted = f.reaction && String(f.reaction).trim();
  if (reacted && SNOOZE_REACTIONS.has(reacted)) return null; // snoozed: remind me later, not settled
  return finish({
    key: `ping:${f.ping_id || sha(f.sent_at + said)}`,
    source: "hum_ping", kind: reacted ? "reacted" : "told", at: reacted && isIso(f.reaction_at) ? f.reaction_at : f.sent_at,
    lane: f.lane || head?.topic, raised: clip(said, 420),
    settled: reacted ? `reacted "${clip(f.reaction, 40)}" to it` : "it was sent to them",
    ref: f.ping_id || null, dedup_key: head?.dedup_key || null, sent_at: f.sent_at, message_id: f.message_id || null,
    subject: head?.dedup_key || null,
  });
}

// Who closed a task in the user's name: their own list ("user") or their word in
// chat ("chat"). A task a job closed settles nothing.
const USER_CLOSERS = new Set(["user", "chat"]);

/** A project task the user closed, or moved to a later date. Tasks a job closed settle nothing. */
export function fromTask(t) {
  if (!t || !t.title) return null;
  const raised = clip(t.why ? `${t.title}. (${clip(t.why, 200)})` : t.title, 420);
  if (USER_CLOSERS.has(t.closed_by) && isIso(t.closed_at)) {
    const how = t.status === "done" ? "ticked it off" : `closed it (${t.status || "closed"})`;
    return finish({
      key: `task:${t.id}`, source: "task", kind: "handled", at: t.closed_at, lane: "tasks",
      raised, settled: clip(`${how}${t.close_note && t.close_note !== "ticked off on the task list" ? `: ${t.close_note}` : ""}`, 300), ref: t.id,
      subject: t.project ? `${t.project}:${t.id}` : t.id,
    });
  }
  const moved = (t.slips || []).filter((s) => s && s.by === "user" && s.moved_to);
  if (moved.length && t.status !== "done") {
    const last = moved[moved.length - 1];
    const at = isIso(last.at) ? last.at : isIso(`${last.at}T12:00:00Z`) ? `${last.at}T12:00:00Z` : null;
    return finish({
      key: `task:${t.id}`, source: "task", kind: "planned", at, lane: "tasks",
      raised, settled: `moved it to ${last.moved_to}`, ref: t.id,
      subject: t.project ? `${t.project}:${t.id}` : t.id,
    });
  }
  return null;
}

/** A topic the user closed from a hum ping. */
export function fromResolvedTopic(r) {
  if (!r || !r.topic || !isIso(r.ts)) return null;
  return finish({
    key: `topic:${r.source_ping_id || sha(r.ts + r.topic)}`, source: "resolved_topic", kind: "handled", at: r.ts, lane: r.lane || null,
    raised: clip(r.topic, 420), settled: clip(r.resolution || "closed it", 300), ref: r.source_ping_id || null,
  });
}

/** A question hum kept from the user because the records already answered it. Private rows carry no text and are skipped. */
export function fromSuppression(r) {
  if (!r || typeof r.question !== "string" || !r.question.trim() || !isIso(r.ts)) return null;
  if (r.outcome !== "not_sent" && r.outcome !== "answered_instead") return null;
  // Dropped by this check itself: already indexed as the record it matched; a
  // second copy would let one (possibly wrong) block vouch for the next.
  if (r.settled_by === "settled_subject") return null;
  return finish({
    key: `asked-first:${r.decision_id || sha(r.ts + r.question)}`, source: "answered_first", kind: "known", at: r.ts, lane: r.lane,
    raised: clip(r.question, 420), settled: clip(r.answer ? `already answered from the records: ${r.answer}` : "already answered from the records", 420),
    ref: r.decision_id || null,
  });
}

/** An idea the truth gate dropped. */
export function fromDropped(r) {
  if (!r || !(r.text || r.subject) || !isIso(r.ts)) return null;
  return finish({
    key: `dropped:${r.idea_id || sha(r.ts + r.subject)}`, source: "found_untrue", kind: "found_untrue", at: r.ts, lane: "ideas",
    raised: clip(r.text || r.subject, 420), settled: clip(`found untrue: ${r.reason || "dropped by the truth gate"}`, 300), ref: r.idea_id || null,
  });
}

// Machine values hum-ideas-append / the reservoir write when an idea only aged
// out or was retired by rank: nothing was learned about the subject.
const AGED_OUT = new Set(["expired_window", "stale_age", "ranker_retired", "bad_dow"]);
// Retired because what it said stopped being true at the time.
const UNTRUE = new Set(["premise_dead", "geo_stale"]);

/**
 * The archive is append-only and writes several rows per idea (the idea, then
 * its reaction, consumption, revert…): fold them into one record per id, later
 * fields winning, in file order.
 */
export function foldArchive(rows) {
  const m = new Map();
  for (const r of rows) {
    if (!r?.id) continue;
    m.set(r.id, { ...(m.get(r.id) || {}), ...r });
  }
  return [...m.values()];
}

// A consumption the reservoir's own bookkeeping wrote (a reaction row filed as
// an idea): it says nothing about the subject.
const BOOKKEEPING_REASONS = new Set(["reaction-log entry (not an idea)"]);

/** An archived hum idea (folded, see foldArchive), any date. `pingIds`: pings the feedback ledger already holds. */
export function fromArchivedIdea(r, pingIds = new Set()) {
  if (!r || !r.id) return null;
  const text = r.subject || r.body || r.rationale || null;
  if (!text) return null;
  const lane = r.lane || (r.category ? `ideas:${r.category}` : "ideas");
  const base = { lane, raised: clip(r.rationale && r.subject ? `${r.subject}. ${clip(r.rationale, 200)}` : text, 420), ref: r.id, subject: r.id };
  if (r.consumed) {
    // A consumption that was undone (unconsumed, reverted, restored) settled nothing.
    if (r.unconsumed_at || r.reverted_at || r.restored_at) return null;
    const at = isIso(r.consumed_at) ? r.consumed_at : isIso(r.created_at) ? r.created_at : null;
    const reason = r.consumed_reason || r.consume_reason || null;
    const why = reason && !BOOKKEEPING_REASONS.has(reason) ? reason : null;
    if (r.ping_id && pingIds.has(r.ping_id) && !why) return null; // the ping row says it
    if (why) {
      return finish({ ...base, key: `idea:${r.id}`, source: "idea_archive", kind: "idea_closed", at, settled: clip(`an earlier idea about it was closed: ${why}`, 420) });
    }
    if (r.ping_id) return finish({ ...base, key: `idea:${r.id}`, source: "idea_archive", kind: "told", at, settled: "it was raised with them as a hum ping" });
    return null;
  }
  if (r.expired && UNTRUE.has(r.expire_reason)) {
    return finish({ ...base, key: `idea:${r.id}`, source: "idea_archive", kind: "found_untrue", at: r.expired_at, settled: clip(`found untrue: ${r.expire_detail || r.expire_reason}`, 300) });
  }
  return null; // aged out (AGED_OUT) or still open: nothing settled
}

/** An email the user sent (data/email-sent.jsonl). */
export function fromSentMail(r) {
  if (!r || r.kind !== "sent" || r.from_me === false || !isIso(r.ts)) return null;
  const body = String(r.text || "").split("<div")[0];
  if (!r.subject && !body.trim()) return null;
  const to = clip(String(r.to || "").split("<")[0] || r.to, 80);
  return finish({
    key: `mail-sent:${r.message_id || sha(r.ts + r.subject)}`, source: "sent_mail", kind: "emailed", at: r.ts, lane: "mail", no_jev: true,
    raised: clip(`${r.subject || "(no subject)"}: ${body}`, 420), settled: `emailed ${to || "someone"} about it`, ref: r.thread_id || r.message_id || null,
    subject: r.thread_id || null,
  });
}

/** A stay or trip on the travel timeline (the `travel list --json` row). */
export function fromTravel(seg) {
  if (!seg || !seg.id || !isIso(seg.arrive_at)) return null;
  const where = seg.place_label || seg.metro || "?";
  const span = `${String(seg.arrive_at).slice(0, 10)} to ${String(seg.depart_at || "").slice(0, 10) || "?"}`;
  return finish({
    key: `travel:${seg.id}`, source: "travel", kind: "on_timeline", at: seg.updated_at && isIso(seg.updated_at) ? seg.updated_at : seg.arrive_at, lane: "travel", no_jev: true,
    raised: clip(`${where} (${seg.metro || ""}), ${span}${seg.note ? `: ${seg.note}` : ""}`, 420), settled: "it is on the travel timeline", ref: seg.id,
    subject: `travel:${seg.metro || where}`,
  });
}

export const travelSnapshotFile = (dir = dataDir()) => path.join(dir, ".cache", "hum-settled-travel.json");

/**
 * A stop or booking on a trip plan in the trip database (the raw rows lib/trip-db.mjs
 * keeps in data/.cache/trip-db.json). A heads-up to go to something already on
 * the plan is settled: it is planned.
 */
export function fromTripStop(item, tripName = "") {
  if (!item || !item.id || item.deleted) return null;
  const p = item.data?.plan || {};
  const title = tripText(p.title || item.data?.hotel?.name || item.data?.note || "");
  if (!title) return null;
  const date = item.day_id || String(item.id).slice(0, 10);
  const time = p.t1 || item.start_time || "";
  return finish({
    key: `trip:${item.trip_id}:${item.id}`, source: "trip_plan", kind: "on_plan", at: isIso(item.updated_at) ? item.updated_at : `${date}T00:00:00Z`, lane: "travel", no_jev: true,
    raised: clip(`${title}, ${date}${time ? ` ${time}` : ""}${tripName ? ` (${tripName})` : ""}${p.why ? `: ${tripText(p.why)}` : ""}`, 420),
    settled: "it is on the trip plan (trip database)", ref: item.id, subject: `trip:${item.trip_id}:${date}`,
  });
}
export function fromTripBooking(r) {
  if (!r || !r.id || r.deleted || !isIso(r.starts_at)) return null;
  return finish({
    key: `trip-booking:${r.id}`, source: "trip_plan", kind: r.status === "confirmed" ? "booked" : "on_plan", at: r.starts_at, lane: "travel", no_jev: true,
    raised: clip(`${tripText(r.title)} (${r.kind}), ${String(r.starts_at).slice(0, 10)}, ${r.status}`, 420),
    settled: r.status === "confirmed" ? "it is booked (trip database)" : `it is on the trip plan, ${r.status}`, ref: r.id, subject: `trip:${r.trip_id}:${String(r.starts_at).slice(0, 10)}`,
  });
}
const tripText = (s) => String(Array.isArray(s) ? s.join(" ") : s || "").replace(/<[^>]*>/g, " ").replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim(); // lang-regex-ok: HTML markup/entity structure
export const tripSnapshotFile = (dir = dataDir()) => path.join(dir, ".cache", "trip-db.json");

/** Every row the ledgers in `dir` imply today. Pure over the files; no date cutoff. */
export function buildRows(dir = dataDir()) {
  const feedback = readJsonl(path.join(dir, "hum-feedback.jsonl"));
  const pingTexts = new Map();
  for (const f of feedback) {
    const s = Array.isArray(f?.findings) ? f.findings[0]?.signal : null;
    if (f?.ping_id && s) pingTexts.set(f.ping_id, s);
  }
  const out = [];
  const add = (r) => { if (r) out.push(r); };
  const responses = readJsonl(path.join(dir, "hum-responses.jsonl"));
  // A ping the user put off ("later" typed or tapped, a snooze) is not settled,
  // so its own row is left out too: the deferral is what would have said so.
  const deferredPings = new Set(responses.filter((r) => r?.ping_id && isDeferral(r)).map((r) => r.ping_id));
  for (const r of responses) add(fromResponse(r, pingTexts));
  for (const f of feedback) if (!deferredPings.has(f?.ping_id)) add(fromFeedback(f));
  const tasks = readJson(path.join(dir, "projects", "tasks.json"))?.tasks || [];
  for (const t of Array.isArray(tasks) ? tasks : Object.values(tasks)) add(fromTask(t));
  for (const r of readJsonl(path.join(dir, "hum-resolved-topics.jsonl"))) add(fromResolvedTopic(r));
  for (const r of readJsonl(path.join(dir, "hum-question-suppressions.jsonl"))) add(fromSuppression(r));
  for (const r of readJsonl(path.join(dir, "hum-ideas-dropped.jsonl"))) add(fromDropped(r));
  const pingIds = new Set(feedback.map((f) => f?.ping_id).filter(Boolean));
  for (const r of foldArchive(readJsonl(path.join(dir, "hum-ideas-archive.jsonl")))) add(fromArchivedIdea(r, pingIds));
  for (const r of readJsonl(path.join(dir, "email-sent.jsonl"))) add(fromSentMail(r));
  const travel = readJson(travelSnapshotFile(dir))?.segments;
  if (Array.isArray(travel)) for (const seg of travel) add(fromTravel(seg));
  const trip = readJson(tripSnapshotFile(dir));
  if (trip && Array.isArray(trip.items)) {
    const names = new Map((trip.trips || []).map((t) => [t.id, t.name]));
    for (const it of trip.items) add(fromTripStop(it, names.get(it.trip_id) || it.trip_id));
    for (const r of trip.reservations || []) add(fromTripBooking(r));
  }
  return out;
}

/** The index as key → latest row (a `removed` row retires its key). */
export function readIndex(file = indexFile()) {
  const m = new Map();
  for (const r of readJsonl(file)) {
    if (!r || !r.key) continue;
    if (r.removed) m.delete(r.key); else m.set(r.key, r);
  }
  return m;
}

function appendRows(rows, file) {
  if (!rows.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

/**
 * Bring the index up to date with the ledgers: append every row that is new or
 * changed. Returns {index: Map, added: n}. Never throws (an unreadable ledger
 * adds nothing; the index read still returns what is there).
 */
export function syncIndex({ dir = dataDir(), file = indexFile(dir), dryRun = false } = {}) {
  let index = readIndex(file);
  let added = 0;
  try {
    const fresh = [];
    const seen = new Set();
    const built = buildRows(dir);
    for (const r of built) {
      if (seen.has(r.key)) continue; // a ledger repeat (the same tapback logged twice)
      seen.add(r.key);
      if (index.get(r.key)?.h !== r.h) fresh.push(r);
    }
    // A row the ledgers no longer imply (a ping the user later put off) is
    // retired. Only for a source that produced rows this sync, and never when
    // the build came back much smaller than the index: an unreadable ledger
    // must not wipe what is known.
    // Only sources whose ledgers keep their whole history can retire a row:
    // hum-ideas-dropped.jsonl is pruned after 72 h by hum-ideas-append, and the
    // index is where those drops stay.
    const sources = new Set(built.map((r) => r.source).filter((src) => RETIRABLE.has(src)));
    if (built.length >= index.size * 0.5) {
      for (const [key, r] of index) {
        if (!seen.has(key) && sources.has(r.source)) fresh.push({ key, removed: true, at: new Date().toISOString() });
      }
    }
    if (fresh.length && !dryRun) appendRows(fresh, file);
    else if (fresh.length) index = new Map(index);
    for (const r of fresh) { if (r.removed) index.delete(r.key); else index.set(r.key, r); }
    added = fresh.length;
  } catch { /* fail-soft: the index as it was */ }
  return { index, added };
}

// Under a test runner, a write-through goes only to a data dir the test chose
// (an explicit `dir`, or JORI_DATA_DIR), never to the installation's index.
const unsandboxedTest = (opts) => !opts?.dir && Boolean(process.env.NODE_TEST_CONTEXT) && !process.env.JORI_DATA_DIR;

/** Write one reaction through at the moment it is recorded (`jori hum feedback`). Best effort, never throws. */
export function noteFeedback(row, opts = {}) {
  if (unsandboxedTest(opts)) return false;
  const dir = opts.dir || dataDir();
  try {
    const r = fromFeedback(row);
    if (!r) return false;
    appendRows([r], indexFile(dir));
    return true;
  } catch { return false; }
}

/** Write one task through when the user ticks it off or moves it (project-tasks.js). Best effort, never throws. */
export function noteTask(task, opts = {}) {
  if (unsandboxedTest(opts)) return false;
  const dir = opts.dir || dataDir();
  try {
    const r = fromTask(task);
    if (!r) return false;
    appendRows([r], indexFile(dir));
    return true;
  } catch { return false; }
}

/** Write one reply through at the moment it is recorded (lib/hum-responses.mjs). Best effort, never throws. */
export function noteResponse(row, { dir = dataDir() } = {}) {
  try {
    const r = fromResponse(row);
    if (!r) return false;
    const file = indexFile(dir);
    appendRows([r], file);
    return true;
  } catch { return false; }
}
