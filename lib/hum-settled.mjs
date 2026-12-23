// hum-settled.mjs — "has the user already settled this?", asked before a hum idea
// is written and before any hum message goes out.
//
// THE GAP IT CLOSES. Every hum dedup was short and keyed to one idea or ping
// (48 h, 72 h, 24 h windows; see lib/hum-settled-index.mjs). A subject the user
// had answered, planned or ticked off weeks earlier came back as a new idea with
// a new id and passed them all. The send-time resolve-first gate did not catch
// it either: it asks whether Jori's records ANSWER what a message raises, and a
// heads-up such as "check the opening hours before you go" is
// not answered by any record — the user had simply already planned exactly
// that. This check asks the other question: did the user already deal with it?
//
// HOW. Code owns retrieval, a model owns the judgment (Rule #0b):
//   1. syncIndex(): the durable index of what the user did (answers, reactions,
//      pings told, tasks ticked off or moved, topics closed, questions answered
//      from the records, ideas found untrue). No date cutoff, ever: an old
//      record is not discounted for its age.
//   2. Retrieval, by meaning AND by words, over every store, with no date
//      cutoff and no discount for age:
//      - by meaning: the candidate is embedded locally (nomic-embed-text) and
//        compared with every index row (vectors cached, so only new rows are
//        embedded); the user's OWN chat messages are searched over the whole
//        history (jori_messages pgvector, role user, no since), and so is what
//        the assistant already told them in chat (role assistant); the wiki
//        (every page type: day pages, projects, work records, feedback) through
//        its hybrid search (FTS5 + vectors).
//      - by words: lib/hum-settled-fts.mjs, one local FTS5 index (BM25) over the
//        index rows, every mail message in the user's threads (both
//        directions, back to the first one), every calendar event, and the
//        whole chat. Its best hits per store are re-scored by meaning (each
//        hit embedded once, cached).
//      A record is shortlisted at cosine >= SHORTLIST_FLOOR, or, as one of a
//      store's best word matches, at >= LEXICAL_FLOOR. When nothing from any
//      store clears it, nothing was settled and no model is called.
//      The travel timeline is read into the index from a snapshot refreshed
//      at most every TRAVEL_TTL_MS (`bin/travel list`).
//   3. Judgment: Jev decide() first (site `hum-settled-subject`, one choice over
//      the shortlisted records + none, and what changed), then the Claude
//      ladder (Sonnet, then Opus when a tier's answer fails the schema). In the
//      site's first SHADOW_DAYS the Claude ladder decides and Jev is compared.
//      A private-lane candidate (finance, stocks, health) never reaches Jev, and
//      private records are never shown for a non-private candidate.
//   4. Every model verdict is logged with the record it matched (or the nearest
//      one) and that record's date: data/hum-settled-blocks.jsonl
//      (`outcome: blocked | new`). `bin/hum-settled stats` reads it for the
//      weekly hum-review.
//
// WHERE IT RUNS. bin/hum-ideas-append (Rule 14, before claim-check);
// lib/hum-resolve-first.mjs resolveFirst() (before the records are read), which
// jori-send-curl runs for every chat-channel hum send: hum-ping, hum-ask,
// hum-deliver-qual (a block there is a resolve-first drop, so hum-ping exits 12
// and retires the reservoir idea behind it); and checkHeadsUp(), which
// jori-send-curl runs (through `hum-settled gate`) for every other proactive
// message a role sends to the chat or questions channel, the role heads-ups.
// HEADS_UP_EXEMPT says which sends are not heads-ups (an answer in the
// conversation it was asked in, the chat agent's own replies, a reminder the
// user asked for, a P1 mail pointer, a digest pointer, private-data alerts).
//
// NOT CHECKED: the `watch` lane (reminders the user asked for), the
// `location_context` lane (where-were-you questions: the location store decides
// those, resolve-first's locationGuard) and the installation's protected lanes. The rest is checked whatever its urgency:
// urgency is no reason to tell the user something they already handled.
//
// FAIL-OPEN, only on a tool outage (embedder down, no model answer, deadline):
// the idea or message goes on unchecked, the failure is counted, and after
// OUTAGE_PAGE_AFTER consecutive failures the system channel gets one note per
// episode (and a quiet ✅ when it runs again). Kill switch:
// data/.hum-settled-off or HUM_SETTLED_OFF=1.

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { installTools } from "./root.cjs";
import { dataDir, syncIndex, isPrivateLane, travelSnapshotFile } from "./hum-settled-index.mjs";

const require = createRequire(import.meta.url);
const { instance, localConfig } = require("./instance.cjs");
const OWNER = instance().owner_name;

export const SITE = "hum-settled-subject";
export const blocksFile = (dir = dataDir()) => path.join(dir, "hum-settled-blocks.jsonl");
export const stateFile = (dir = dataDir()) => path.join(dir, "hum-settled-state.json");
export const vectorsFile = (dir = dataDir()) => path.join(dir, ".cache", "hum-settled-vectors.json");
export const verdictCacheFile = (dir = dataDir()) => path.join(dir, ".cache", "hum-settled-verdicts.json");
export const killSwitch = (dir = dataDir()) => path.join(dir, ".hum-settled-off");

// Calibrated on the ledgers (system/changelog.md, 2026-12-10): the records that
// settled the worked examples scored 0.72–0.88 against the repeat (an answered
// question 0.72, a ticked-off task 0.81, an answer 0.81, a chat plan 0.87),
// while a weather ping's nearest unrelated rows topped out at 0.69. Below the
// floor a record is not even shown to the model, and with nothing above it no
// model is called; the model, not this number, decides what is settled.
export const SHORTLIST_FLOOR = Number(process.env.HUM_SETTLED_FLOOR || 0.7);
// A store's best word matches (BM25) are kept a little below the meaning floor:
// sharing the rare words (a company, a place, a code) is evidence of its own.
// Calibrated on the worked example (system/changelog.md, 2026-12-10): its
// calendar events and booking mail scored 0.70–0.76 by meaning while sharing
// its rare words; word matches about other matters in the same probes scored
// 0.62–0.69, so most of those stay out.
export const LEXICAL_FLOOR = Number(process.env.HUM_SETTLED_LEXICAL_FLOOR || 0.65);
export const MAX_FTS_HITS = { index: 8, mail: 6, calendar: 5, chat: 6 };
export const MAX_MAIL_HITS = 3;
export const MAX_CALENDAR_HITS = 3;
export const TRAVEL_TTL_MS = 30 * 60_000;
export const MAX_INDEX_HITS = 8;
export const MAX_CHAT_HITS = 4;
export const MAX_TOLD_HITS = 3;
export const MAX_WIKI_HITS = 4;
// New index rows embedded per check; the first run backfills over a few checks
// (or at once: `hum-settled index`). ~22 ms each on the host's Ollama.
export const EMBED_BUDGET = Number(process.env.HUM_SETTLED_EMBED_BUDGET || 400);
export const SHADOW_DAYS = 7;
export const OUTAGE_PAGE_AFTER = 3;
const VERDICT_TTL_MS = 3 * 86400_000;
// `watch`: reminders the user asked for. `location_context`: a where-were-you
// question is settled only by the location store naming that stop
// (lib/hum-resolve-first.mjs locationGuard); an answer about another, similar
// stop must never stand in for it.
const EXEMPT_LANES = new Set(["watch", "location_context"]);
const PROTECTED_LANES = new Set(localConfig("hum-lanes", { protected_lanes: [] }).protected_lanes.map((l) => String(l).toLowerCase()));

const KINDS = {
  answered: "answered a question about it",
  deferred: "put it off",
  reacted: "reacted to a ping about it",
  told: "was told about it",
  handled: "dealt with it",
  planned: "planned it",
  known: "already had it answered from the records",
  found_untrue: "had it checked and found untrue at the time",
  said: "said so in chat",
  memory_note: "memory note",
  idea_closed: "had an earlier idea about it closed (the reason says by whom and why)",
  emailed: "emailed someone about it",
  mail_in: "received an email about it",
  mail_list: "received a mailing-list email about it",
  on_calendar: "has it on the calendar",
  on_timeline: "has it on the travel timeline",
};
export const CHANGES = ["none", "new_date", "changed_booking", "new_risk", "new_information", "different_matter"];

const clip = (s, n) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n)}…` : t; }; // lang-regex-ok: whitespace collapse for display, no meaning read
const sha = (s) => createHash("sha256").update(String(s)).digest("hex").slice(0, 24);
function readJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fallback; } }
function writeJsonAtomic(p, obj) {
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, p);
  } catch { /* a cache or a counter, never a dependency */ }
}

export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  const d = Math.sqrt(na) * Math.sqrt(nb);
  return d ? dot / d : 0;
}

// Vectors are stored as base64 float32 (a 768-d vector is ~4 KB, not ~15 KB of JSON).
const packVec = (v) => Buffer.from(new Float32Array(v).buffer).toString("base64");
const unpackVec = (s) => { try { const b = Buffer.from(s, "base64"); return Array.from(new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4)); } catch { return null; } };
export const rowText = (r) => `${r.raised}${r.settled ? ` — ${r.settled}` : ""}`;

async function defaultEmbed(text) {
  const { embed } = await import("./hum-novelty.mjs");
  return embed(text);
}
async function defaultSearchChat(text, { queryVec, k, role = "user" }) {
  const { searchChat } = await import("./chat-recall.mjs");
  return searchChat(text, { k, role, sinceDays: null, queryVec, timeoutMs: 6000 });
}
async function defaultSearchWiki(text, { k }) {
  const { recall } = await import("./unified-recall.mjs");
  const r = await recall(text, { k, chat: false, wiki: true, replies: false, inbox: false, events: false, sourceTimeoutMs: 4000 });
  return (r?.results || []).filter((x) => x.source === "wiki");
}

// The travel timeline, read into the index (lib/hum-settled-index.mjs fromTravel).
// Refreshed at most every TRAVEL_TTL_MS; a failed read keeps the last snapshot.
async function defaultFetchTravel() {
  const r = spawnSync(installTools("bin/travel"), ["list", "--from", "2000-01-01", "--json"], { encoding: "utf8", timeout: 12_000 });
  if (r.status !== 0) throw new Error(`travel list exit ${r.status}`);
  const j = JSON.parse(r.stdout);
  if (!Array.isArray(j)) throw new Error("travel list: not a list");
  return j;
}
export async function refreshTravel({ dir = dataDir(), fetchTravel = defaultFetchTravel, nowMs = Date.now(), force = false } = {}) {
  const file = travelSnapshotFile(dir);
  const cur = readJson(file, null);
  if (!force && cur && nowMs - Date.parse(cur.fetched_at || "") < TRAVEL_TTL_MS) return { refreshed: false };
  // The trip plan rides along: one read of the trip database refreshes the copy
  // lib/trip-db.mjs keeps in data/.cache/trip-db.json, which buildRows indexes
  // (fromTripStop). Fail-soft: the last copy stays.
  try { spawnSync(installTools("bin/trip"), ["list", "--json"], { encoding: "utf8", timeout: 20_000 }); } catch { /* keep the last copy */ }
  try {
    const segments = await fetchTravel();
    writeJsonAtomic(file, { fetched_at: new Date(nowMs).toISOString(), segments });
    return { refreshed: true, segments: segments.length };
  } catch (e) {
    // Keep the last snapshot; stamp the attempt so a broken CLI is not re-run every check.
    if (cur) writeJsonAtomic(file, { ...cur, fetched_at: new Date(nowMs).toISOString(), last_error: String(e?.message || e) });
    return { refreshed: false, error: String(e?.message || e) };
  }
}

/** Embed the index rows that have no vector yet (up to `budget`). Returns key → vector. */
export async function vectorsFor(index, { dir = dataDir(), embed = defaultEmbed, budget = EMBED_BUDGET } = {}) {
  const file = vectorsFile(dir);
  const cache = readJson(file, {});
  const out = new Map();
  let made = 0, missing = 0, dirty = false;
  for (const [key, row] of index) {
    const h = sha(rowText(row));
    const c = cache[key];
    if (c && c.h === h) { const v = unpackVec(c.v); if (v) { out.set(key, v); continue; } }
    if (made >= budget) { missing++; continue; }
    const v = await embed(rowText(row));
    if (!v) { missing++; break; } // embedder gone: stop asking it
    made++;
    out.set(key, v);
    // A mail, calendar or chat word hit is embedded per check, not cached: the
    // cache stays the size of the index instead of growing with every hit.
    if (String(key).startsWith("fts:")) continue;
    dirty = true;
    cache[key] = { h, v: packVec(v) };
  }
  if (dirty) writeJsonAtomic(file, cache);
  return { vectors: out, made, missing };
}

/** Is this candidate outside the check (a reminder the user asked for, a protected lane)? */
export function exemptLane(lane) {
  const l = String(lane || "").toLowerCase();
  return EXEMPT_LANES.has(l) || PROTECTED_LANES.has(l);
}

/**
 * Retrieval: the records worth showing the model for `candidate`, best first.
 * Returns {records:[{source, kind, at, raised, settled, ref, sim, private?, no_jev?}], wiki:[…],
 * embed_missing, stores:{…}} or {error} when the embedder is down. No date cutoff anywhere.
 */
export async function shortlist(candidate, deps = {}) {
  const dir = deps.dir || dataDir();
  const embed = deps.embed || defaultEmbed;
  const qv = await embed(candidate.text);
  if (!qv) return { error: "embedder unavailable" };
  const priv = isPrivateLane(candidate.lane);
  // A harness that stubs any part of retrieval runs on its stubs alone: the
  // live word index and the travel timeline are read only when it injects them
  // too (deps.searchWords, deps.fetchTravel). Production injects nothing.
  const stubbed = Boolean(deps.index || deps.embed || deps.searchChat || deps.searchWiki);
  const live = !stubbed;
  if ((live || deps.fetchTravel) && !deps.dryRun) { try { await refreshTravel({ dir, fetchTravel: deps.fetchTravel }); } catch {} }
  const { index } = deps.index ? { index: deps.index } : syncIndex({ dir, dryRun: Boolean(deps.dryRun) });
  // A replay (`hum-settled check --as-of`, the weekly audit) sees only what was
  // on record before the message went out. Calendar events, the travel timeline
  // and the wiki carry no "known since" date and are read as they are now.
  const asOfMs = deps.asOf ? Date.parse(deps.asOf) : null;
  const before = (at) => asOfMs == null || !(Date.parse(at || "") >= asOfMs);
  const usable = new Map([...index].filter(([, r]) => (priv || !r.private) && !(candidate.ping_id && r.ref === candidate.ping_id) && (r.source === "travel" || before(r.at))));

  // By words, every store (lib/hum-settled-fts.mjs). Fail-soft: a store that
  // cannot be read adds nothing, and is reported in `stores`.
  let words = { index: [], mail: [], calendar: [], chat: [] };
  const stores = {};
  if (deps.searchWords || live) {
    try {
      if (deps.searchWords) words = { ...words, ...(await deps.searchWords(candidate.text)) };
      else {
        const { syncAll, searchFts } = await import("./hum-settled-fts.mjs");
        const { db, counts, errors } = await syncAll({ dir, index, fetchChat: deps.fetchChat, skipChat: Boolean(deps.dryRun && deps.skipChatSync) });
        try { words = searchFts(db, candidate.text, { k: MAX_FTS_HITS }); } finally { db.close(); }
        Object.assign(stores, { synced: counts, ...(errors.length ? { errors } : {}) });
      }
    } catch (e) { stores.error = String(e?.message || e); }
  }
  // Every word hit outside the index is embedded once (cached by store and key).
  const pingMessages = new Set([...index.values()].map((r) => r.message_id).filter(Boolean));
  const ext = new Map();
  for (const s of ["mail", "chat"]) words[s] = (words[s] || []).filter((h) => before(h.at));
  for (const h of words.mail || []) ext.set(`fts:mail:${h.key}`, { store: "mail", hit: h, raised: clip(`${h.title}${h.body ? `: ${h.body}` : ""}`, 420) });
  for (const h of words.calendar || []) ext.set(`fts:calendar:${h.key}`, { store: "calendar", hit: h, raised: clip(`${h.title}${h.body ? ` (${h.body})` : ""}, ${String(h.at || "").slice(0, 16)}`, 420) });
  for (const h of words.chat || []) {
    if (h.kind === "told" && pingMessages.has(String(h.key))) continue; // a hum ping: the index has it
    ext.set(`fts:chat:${h.key}`, { store: "chat", hit: h, raised: clip(h.body, 420) });
  }
  const toEmbed = new Map([...[...ext].map(([k, x]) => [k, { raised: x.raised, settled: null }]), ...usable]);
  const { vectors, missing } = await vectorsFor(toEmbed, { dir, embed, budget: deps.embedBudget ?? EMBED_BUDGET });
  const simOf = (key) => { const v = vectors.get(key); return v ? cosine(qv, v) : null; };

  // The index: by meaning over every row, plus its best word matches.
  const lexIndex = new Set((words.index || []).map((h) => h.key));
  const scored = [];
  for (const [key, row] of usable) {
    const sim = simOf(key);
    if (sim == null) continue;
    if (sim >= SHORTLIST_FLOOR || (lexIndex.has(key) && sim >= LEXICAL_FLOOR)) scored.push({ ...row, sim, ...(lexIndex.has(key) ? { words: true } : {}) });
  }
  scored.sort((a, b) => b.sim - a.sim);
  const records = scored.slice(0, MAX_INDEX_HITS).map((r) => ({
    source: r.source, kind: r.kind, at: r.at, lane: r.lane, raised: r.raised, settled: r.settled, ref: r.ref || r.key, sim: Number(r.sim.toFixed(3)),
    ...(r.private ? { private: true } : {}), ...(r.no_jev ? { no_jev: true } : {}), ...(r.words ? { words: true } : {}),
  }));

  // The chat, the whole history: the user's own words (a plan stated in chat),
  // and what the assistant already told them there (a briefing, an answer, a
  // role's note), which no hum ledger records. An assistant message carries no
  // lane (bank alerts and stock moves are sent in chat too), so it counts as
  // private: a shortlist holding one is judged on the Max ladder only, and its
  // text never reaches the ledger, a refusal or the resolve-first answer.
  const searchChat = deps.searchChat || defaultSearchChat;
  const chatRec = (m, role, sim, viaWords) => ({
    source: role === "user" ? "chat" : "chat_told", kind: role === "user" ? "said" : "told", at: m.created_at, lane: null, raised: clip(m.content, 420),
    settled: role === "user" ? `${OWNER} said this in chat` : `the assistant told ${OWNER} this in chat`, ref: `chat:${m.id}`, sim: Number(sim.toFixed(3)),
    ...(role === "user" ? {} : { private: true }), ...(viaWords ? { words: true } : {}),
  });
  const fromChat = async (role, k, max) => {
    try {
      return ((await searchChat(candidate.text, { queryVec: qv, k, role })) || [])
        .filter((m) => typeof m.content === "string" && m.content.trim() && (m.similarity ?? 0) >= SHORTLIST_FLOOR && before(m.created_at))
        .slice(0, max).map((m) => chatRec(m, role, m.similarity ?? 0, false));
    } catch { return []; }
  };
  const [saidSem, toldSem] = await Promise.all([fromChat("user", 10, MAX_CHAT_HITS), fromChat("assistant", 6, MAX_TOLD_HITS)]);
  // A hum ping is in the chat too, and is already in the index with its lane
  // (and left out above when private); its chat copy, matched by the chat
  // message id hum-ping recorded, is left out here, so only what no ledger holds
  // (a briefing, an answer, a role's note) is added, and the Jev rung is not
  // withheld for a record that was never private.
  const chatSeen = new Set([...saidSem, ...toldSem].map((r) => r.ref));
  const saidWords = [], toldWords = [];
  for (const [key, x] of ext) {
    if (x.store !== "chat" || chatSeen.has(`chat:${x.hit.key}`)) continue;
    const sim = simOf(key);
    if (sim == null || sim < LEXICAL_FLOOR) continue;
    const role = x.hit.kind === "said" ? "user" : "assistant";
    (role === "user" ? saidWords : toldWords).push(chatRec({ id: x.hit.key, content: x.hit.body, created_at: x.hit.at }, role, sim, true));
  }
  const said = [...saidSem, ...saidWords].sort((a, b) => b.sim - a.sim).slice(0, MAX_CHAT_HITS);
  const told = [...toldSem, ...toldWords].filter((t) => !pingMessages.has(String(t.ref).slice("chat:".length))).sort((a, b) => b.sim - a.sim).slice(0, MAX_TOLD_HITS);

  // Mail threads and the calendar: their best word matches that also clear the
  // word floor by meaning. Judged on the Max ladder only (no_jev): mail and
  // calendar text does not go to a non-Anthropic model.
  const extRecs = (store, max, mk) => [...ext].filter(([, x]) => x.store === store)
    .map(([key, x]) => ({ x, sim: simOf(key) })).filter((e) => e.sim != null && e.sim >= LEXICAL_FLOOR)
    .sort((a, b) => b.sim - a.sim).slice(0, max).map(({ x, sim }) => ({ ...mk(x.hit), raised: x.raised, sim: Number(sim.toFixed(3)), no_jev: true, words: true }));
  const mail = extRecs("mail", MAX_MAIL_HITS, (h) => ({
    source: "mail", kind: h.kind || "mail_in", at: h.at || null, lane: "mail", ref: `mail:${h.key}`,
    settled: h.kind === "emailed" ? `${OWNER} sent this email` : `${OWNER} received this email`,
  }));
  const calendar = extRecs("calendar", MAX_CALENDAR_HITS, (h) => ({
    source: "calendar", kind: "on_calendar", at: h.at || null, lane: "calendar", ref: `calendar:${h.key}`,
    settled: `this event is on ${OWNER}'s calendar`,
  }));

  const all = [...records, ...said, ...told, ...mail, ...calendar].sort((a, b) => b.sim - a.sim);

  // The wiki, every page type, through its own hybrid (word + meaning) search;
  // its hits are re-scored here by meaning and kept at the word floor. A memory
  // page settles only what it says the user decided, did or was told.
  let wiki = [];
  try {
    const hits = ((await (deps.searchWiki || defaultSearchWiki)(candidate.text, { k: 8 })) || []).slice(0, 8);
    const scoredWiki = [];
    for (const w of hits) {
      const text = clip(`${w.title || w.id}: ${w.snippet || ""}`, 420);
      const v = await embed(text);
      const sim = v ? cosine(qv, v) : null;
      if (sim == null || sim < LEXICAL_FLOOR) continue;
      const date = w.date || w.updated || w.updated_at || null;
      scoredWiki.push({ source: "wiki", kind: "memory_note", at: date, lane: null, raised: text, settled: "a memory page (Jori's notes; settles only what it says the user decided, did or was told)", ref: `wiki:${w.id}`, sim: Number(sim.toFixed(3)) });
    }
    wiki = scoredWiki.sort((a, b) => b.sim - a.sim).slice(0, MAX_WIKI_HITS);
  } catch { wiki = []; }
  return { records: all, wiki, embed_missing: missing, stores };
}

// ── The judgment ─────────────────────────────────────────────────────────────

const INSTRUCTIONS = `\`candidate\` is something ${OWNER}'s assistant is about to raise with ${OWNER} (a heads-up, a suggestion or a question). \`records\` are things ${OWNER} already did or was already told about related matters, each with its date: questions they answered, pings they reacted to or were sent, project tasks they ticked off or moved, plans they stated in chat, what the assistant told them in chat, questions answered from the records, earlier ideas closed or found untrue, emails they sent or received, events on their calendar, stays on their travel timeline, and memory notes (day pages, projects, work records). Does one record already SETTLE the candidate, so raising it would repeat something ${OWNER} has answered, planned, handled or been told? Pick that record ONLY when it is the same specific matter (the same booking, event, person, task or question, not merely the same topic) AND nothing material has changed since that record: no new date or time, no new or changed booking, no new risk or deadline, no new fact the record did not have. Restating, reformatting or converting what the record settled (the same time in another time zone, the same plan in more words) is not a material change, but a nudge that the moment itself has come (it starts within the next few hours, leave now) is new. A heads-up to do something ${OWNER} already planned or already did is settled. A record's age never makes it stale by itself. Putting something off (a snooze, "later", "another day") never settles it. An idea found untrue settles only while what made it untrue still holds. A memory note settles only what it says ${OWNER} decided, did or was told. A record the assistant wrote in chat settles only what it actually told ${OWNER}. An earlier idea closed by the assistant settles only what its reason says ${OWNER} answered, did or decided (an idea skipped or expired by the assistant settles nothing). An email settles what it shows was booked, confirmed, asked or answered; a mailing-list email settles nothing. A calendar event or a stay on the travel timeline shows the plan exists (when and where), not that every question about it was answered. A different matter, a material change, or not sure: none.`;

const CHANGE_INSTRUCTIONS = `Compared with the closest record, what is new in \`candidate\`? none: nothing material, it restates what ${OWNER} already answered, planned, handled or was told. new_date: a new or moved date or time. changed_booking: a booking was made, changed or cancelled since. new_risk: a new risk, deadline or problem. new_information: another new fact the records did not have. different_matter: no record is about the same specific matter.`;

const CHANGE_CRITERIA = {
  none: "nothing material is new: it restates what the records already settled",
  new_date: "a new or moved date or time since the closest record",
  changed_booking: "a booking was made, changed or cancelled since the closest record",
  new_risk: "a new risk, deadline or problem the records did not have",
  new_information: "another new fact the records did not have",
  different_matter: "no record is about the same specific matter",
};

function recordLine(r) {
  const when = r.at ? String(r.at).slice(0, 10) : "undated";
  return `${r.id} (${when}, ${KINDS[r.kind] || r.kind}): "${r.raised}"${r.settled ? ` → ${r.settled}` : ""}`;
}

function promptFor(candidate, recs) {
  const claim = candidate.change_claim ? `\nThe assistant says this changed since: "${clip(candidate.change_claim, 300)}". Judge that claim against the records; it is not proof.` : "";
  return `${INSTRUCTIONS}\n\n${CHANGE_INSTRUCTIONS}\n\nToday is ${new Date().toISOString().slice(0, 10)}.\n\nCandidate (${candidate.kind || "message"}, lane ${candidate.lane || "?"}):\n"${clip(candidate.text, 1200)}"${claim}\n\nRecords:\n${recs.map(recordLine).join("\n")}\n\nReply with JSON only: {"settled_by": "<record id, or none>", "change": "<${CHANGES.join("|")}>", "what_changed": "<when not settled: what is new, in a few words; else empty>", "why": "<one sentence>"}`;
}

/** The Claude ladder: Sonnet, then Opus when an answer fails the schema. Throws when no tier answers. */
async function claudeLadder(candidate, recs, { deadlineAt }) {
  const { runToollessDetailed, parseModelJson } = await import("./jev-claude.mjs");
  const { MODELS } = require("./models.cjs");
  const ids = new Set(recs.map((r) => r.id));
  const prompt = promptFor(candidate, recs);
  for (const [tier, model] of [["sonnet", MODELS.sonnet], ["opus", MODELS.opus]]) {
    const left = (deadlineAt ?? Infinity) - Date.now();
    if (left < 3000) throw new Error("deadline");
    const { out, error } = await runToollessDetailed({ model, prompt, timeoutMs: Math.min(60000, left) });
    if (error) throw new Error(`${error.kind}: ${error.message}`); // the next tier would fail the same way
    const j = parseModelJson(out);
    if (!j || typeof j.settled_by !== "string") continue;
    const settledBy = ids.has(j.settled_by) ? j.settled_by : j.settled_by === "none" ? null : undefined;
    if (settledBy === undefined) continue;
    return {
      settled_by: settledBy, change: CHANGES.includes(j.change) ? j.change : null,
      what_changed: typeof j.what_changed === "string" ? clip(j.what_changed, 200) : null,
      why: typeof j.why === "string" ? clip(j.why, 300) : null, decided_by: `claude-${tier}`,
    };
  }
  throw new Error("no model tier answered with a listed record");
}

// The site's shadow week starts at its first real decision (a dry run does not start it).
async function inShadow(dir, nowMs, def, { stamp = true } = {}) {
  const st = readJson(stateFile(dir), {});
  const days = Number.isFinite(def?.shadow_days) ? def.shadow_days : SHADOW_DAYS;
  if (def?.shadow_until) return nowMs < Date.parse(def.shadow_until);
  if (!st.first_decision_at) { if (stamp) writeJsonAtomic(stateFile(dir), { ...st, first_decision_at: new Date(nowMs).toISOString() }); return true; }
  return nowMs < Date.parse(st.first_decision_at) + days * 86400_000;
}

/** Jev first (site hum-settled-subject), the Claude ladder below it. Resolves {settled_by, change, what_changed, why, decided_by}. Throws when nothing could answer. */
export async function judgeSettled(candidate, recs, { dir = dataDir(), deadlineAt = null, nowMs = Date.now(), decideFn = null, ladder = null, dryRun = false } = {}) {
  const [{ decide }, { answerConfidence, jevSiteDef }] = await Promise.all([import("./jev-shadow.mjs"), import("./jev.mjs")]);
  const def = jevSiteDef(SITE) || {};
  const shadow = await inShadow(dir, nowMs, def, { stamp: !dryRun });
  let memo = null;
  const legacy = () => (memo ||= (ladder || claudeLadder)(candidate, recs, { deadlineAt }));
  const tpl = def.settled_template;
  if (!tpl?.instructions) return legacy(); // no question on file: the Claude ladder alone
  const criteria = { ...tpl.fixed_criteria };
  for (const r of recs) criteria[r.id] = clip(recordLine(r), 300);
  const ids = new Set(recs.map((r) => r.id));
  const priv = isPrivateLane(candidate.lane);
  const { value, used } = await (decideFn || decide)({
    site: SITE, id: candidate.id || null, privacyScreen: true,
    state: { candidate: { text: clip(candidate.text, 1500), kind: candidate.kind || null, lane: candidate.lane || null, ...(candidate.change_claim ? { says_changed: clip(candidate.change_claim, 300) } : {}) }, records: recs.map((r) => ({ id: r.id, date: r.at ? String(r.at).slice(0, 10) : null, kind: r.kind, raised: r.raised, settled: r.settled })), today: new Date(nowMs).toISOString().slice(0, 10) },
    questions: {
      settled_by: { type: "choice", instructions: tpl.instructions, criteria },
      change: { type: "choice", instructions: tpl.change_instructions || CHANGE_INSTRUCTIONS, criteria: tpl.change_criteria || CHANGE_CRITERIA },
    },
    interpret: (a) => {
      const pick = a?.settled_by?.choice;
      const change = CHANGES.includes(a?.change?.choice) ? a.change.choice : null;
      return { value: { settled_by: ids.has(pick) ? pick : null, change, what_changed: null, why: null, decided_by: "jev" }, confidence: answerConfidence(a?.settled_by) };
    },
    legacy, alwaysShadow: shadow,
    same: (a, b) => (a?.settled_by || null) === (b?.settled_by || null),
    ...(priv ? { skipJev: "private-lane" } : recs.some((r) => r.private) ? { skipJev: "private-record" } : recs.some((r) => r.no_jev) ? { skipJev: "mail-calendar-record" } : {}),
    jevTimeoutMs: 8000,
    ...(dryRun ? { dryRun: true } : {}), // a replay or audit (`hum-settled check --dry-run|--as-of`): logged, never a disagreement to review
  });
  // The site's own first week: the Claude ladder's verdict stands, Jev is compared.
  if (shadow && used === "jev") return legacy();
  return value;
}

// ── Bookkeeping ──────────────────────────────────────────────────────────────

/** Count a failure; page the system channel once per episode. Never throws. */
export function noteOutage(reason, { dir = dataDir(), notify = defaultNotify } = {}) {
  const st = readJson(stateFile(dir), {});
  st.failures = (st.failures || 0) + 1;
  st.last_failure = { at: new Date().toISOString(), reason: clip(reason, 160) };
  if (st.failures >= OUTAGE_PAGE_AFTER && !st.paged_at) {
    st.paged_at = new Date().toISOString();
    try { notify(`⚠️ hum settled-subject check could not run for the last ${st.failures} hum checks (${clip(reason, 100)}). Hum ideas and messages are going out without it until it recovers.`); } catch {}
  }
  writeJsonAtomic(stateFile(dir), st);
}
export function noteHealthy({ dir = dataDir(), notify = defaultNotify } = {}) {
  const st = readJson(stateFile(dir), {});
  if (!st.failures && !st.paged_at) return;
  const paged = st.paged_at;
  writeJsonAtomic(stateFile(dir), { ...st, failures: 0, paged_at: null });
  if (paged) { try { notify("✅ hum settled-subject check is running again."); } catch {} }
}
function defaultNotify(text) {
  if (process.env.HUM_SETTLED_NO_NOTIFY === "1") return;
  spawnSync(installTools("bin/jori-send-curl"), ["--channel", "system", "--skip-precheck", text], { encoding: "utf8", timeout: 20000, stdio: "ignore" });
}

/** Append one verdict to the ledger. Private candidates keep no text. */
export function logVerdict(row, { dir = dataDir() } = {}) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(blocksFile(dir), JSON.stringify(row) + "\n");
    return true;
  } catch { return false; }
}

function cachedVerdict(dir, key, nowMs) {
  const c = readJson(verdictCacheFile(dir), {});
  const hit = c[key];
  return hit && nowMs - Date.parse(hit.ts || "") < VERDICT_TTL_MS ? hit.v : null;
}
function cacheVerdict(dir, key, v, nowMs) {
  const file = verdictCacheFile(dir);
  const c = readJson(file, {});
  for (const [k, x] of Object.entries(c)) if (!(nowMs - Date.parse(x?.ts || "") < VERDICT_TTL_MS)) delete c[k];
  c[key] = { ts: new Date(nowMs).toISOString(), v };
  writeJsonAtomic(file, c);
}

/**
 * The check. `candidate`: {text, lane, kind: idea|ping|question, id, ping_id?,
 * dedup_key?, change_claim?}. `opts.where`: "append" | "send".
 * Resolves {checked, block, reason, match?, nearest?, change?, what_changed?,
 * why?, decided_by?, shortlisted?, latency_ms}. Never throws, never blocks on a failure.
 */
export async function checkSettled(candidate, opts = {}) {
  const started = Date.now();
  const deps = opts.deps || {};
  const dir = deps.dir || dataDir();
  const nowMs = deps.nowMs ?? Date.now();
  const where = opts.where || "send";
  const deadlineAt = started + (opts.deadlineMs ?? 90_000);
  const done = (o) => ({ checked: false, block: false, ...o, latency_ms: Date.now() - started });
  const text = String(candidate?.text || "").trim();
  if (!text) return done({ reason: "empty" });
  if (process.env.HUM_SETTLED_OFF === "1" || fs.existsSync(killSwitch(dir))) return done({ reason: "kill switch" });
  if (exemptLane(candidate.lane)) return done({ reason: "exempt lane" });
  const notify = deps.notify || defaultNotify;
  const c = { ...candidate, text };
  let sl;
  try { sl = await shortlist(c, { ...deps, dir, dryRun: opts.dryRun }); }
  catch (e) { sl = { error: String(e?.message || e) }; }
  if (sl.error) { if (!opts.dryRun) noteOutage(sl.error, { dir, notify }); return done({ reason: `fail-open: ${sl.error}` }); }
  if (!sl.records.length && !sl.wiki.length) { if (!opts.dryRun) noteHealthy({ dir, notify }); return { checked: true, block: false, reason: "nothing related on record", shortlisted: 0, latency_ms: Date.now() - started }; }
  const recs = [...sl.records, ...sl.wiki].map((r, i) => ({ ...r, id: `r${i}` }));
  const cacheKey = sha(JSON.stringify([text, c.change_claim || null, recs.map((r) => [r.ref, r.settled])]));
  let v = cachedVerdict(dir, cacheKey, nowMs);
  let cached = Boolean(v);
  if (!v) {
    try {
      v = await (deps.judge || judgeSettled)(c, recs, { dir, deadlineAt, nowMs, dryRun: Boolean(opts.dryRun) });
    } catch (e) {
      if (!opts.dryRun) noteOutage(`judge: ${String(e?.message || e)}`, { dir, notify });
      return done({ reason: `fail-open: ${clip(e?.message || e, 160)}`, shortlisted: recs.length });
    }
    if (!opts.dryRun) cacheVerdict(dir, cacheKey, v, nowMs);
  }
  if (!opts.dryRun) noteHealthy({ dir, notify });
  const match = v.settled_by ? recs.find((r) => r.id === v.settled_by) || null : null;
  const block = Boolean(match);
  const nearest = match || recs[0];
  const priv = isPrivateLane(c.lane);
  const out = {
    checked: true, block, reason: block ? `settled: ${match.kind} ${String(match.at || "").slice(0, 10)}` : "new",
    match, nearest, change: v.change || null, what_changed: v.what_changed || null, why: match?.private ? null : v.why || null,
    decided_by: cached ? `${v.decided_by || "?"} (cached)` : v.decided_by || null, shortlisted: recs.length, latency_ms: Date.now() - started,
  };
  if (!opts.dryRun) {
    const strip = (r) => r && { source: r.source, kind: r.kind, at: r.at, ref: r.ref, sim: r.sim, ...(r.words ? { words: true } : {}), ...(priv || r.private ? { private: true } : { raised: r.raised, settled: r.settled }) };
    logVerdict({
      ts: new Date().toISOString(), where, outcome: block ? "blocked" : "new",
      candidate: { id: c.id || null, ping_id: c.ping_id || null, dedup_key: c.dedup_key || null, lane: c.lane || null, kind: c.kind || null, private: priv, text: priv ? null : clip(text, 400), ...(c.change_claim && !priv ? { change_claim: clip(c.change_claim, 200) } : {}) },
      matched: block ? strip(match) : null, nearest: block ? null : strip(nearest),
      change: out.change, what_changed: priv ? null : out.what_changed, why: priv || match?.private ? null : out.why,
      decided_by: out.decided_by, shortlisted: recs.length, latency_ms: out.latency_ms,
    }, { dir });
  }
  return out;
}

/** What a block says, for a refusal detail or the resolve-first answer. */
export function describeMatch(m) {
  if (!m) return "";
  const when = m.at ? String(m.at).slice(0, 10) : "earlier";
  if (m.private) return `${OWNER} ${KINDS[m.kind] || m.kind} on ${when} (${m.source === "chat_told" ? "in chat" : "a private record"}; not quoted)`;
  return `${OWNER} ${KINDS[m.kind] || m.kind} on ${when}: "${clip(m.raised, 160)}"${m.settled ? ` → ${clip(m.settled, 160)}` : ""}`;
}

// ── Role heads-ups (bin/jori-send-curl, through `hum-settled gate`) ──────────
// geo-gate-ok: not an event sender. This library judges heads-ups that others
// send through jori-send-curl; it recommends nothing itself.

// Sends that are not heads-ups, by the flags and intent the sender passed
// (machine values, never the text): the check is for a role raising something
// on its own, not for an answer, a reminder the user set up, or a record of
// something new by construction.
export const HEADS_UP_EXEMPT = {
  channels_checked: new Set(["chat", "questions"]),
  // A reminder or watch the user asked for; chat replies and @-mention answers;
  // a build or a card the user asked for; a P1 mail pointer (one per new email);
  // purchase and approval cards; the day-before confirmation log; location
  // questions (the location store decides those); tickets and deliveries (one
  // per booking or parcel); hum sends (resolve-first runs this check itself).
  intent_prefixes: ["watch", "hum:", "hum-", "p1-", "mention", "chat-build", "chat-reply", "build-", "self-improve", "approval", "action-approval", "stuck-request", "purchase", "wechat-later", "meeting-confirm", "location", "ticket-confirmation", "shipping", "delivery", "system", "doctor", "resilience", "unknown", "reply", "answer", "task-result", "dispatch",
    // The long-form jobs' pointers (agent/ops-agent/CLAUDE.md § Long-form delivery rule): a new email each run.
    "daily-summary", "weekly-summary", "monthly-summary", "nightly-review", "morning-digest", "newsletter-digest", "dream-digest", "reclassification-digest"],
};

/**
 * Is this send a role heads-up the check should read? `input`: {intent, channel,
 * agent, conversation, no_push, private_intent, skip_precheck, p1_message, question}.
 * Returns {check: bool, reason}.
 */
export function headsUpScope(input = {}) {
  const intent = String(input.intent || "").toLowerCase();
  if (!HEADS_UP_EXEMPT.channels_checked.has(String(input.channel || "chat"))) return { check: false, reason: "channel" };
  if (input.agent === "chat") return { check: false, reason: "the chat agent's own reply" };
  if (input.conversation) return { check: false, reason: "an answer in the conversation it was asked in" };
  if (input.private_intent) return { check: false, reason: "private-data intent" };
  // A send that skips the precheck is an alert no relevance gate may drop
  // (agent/CLAUDE.md § Outbound Precheck: liveness, private data, a job's own failure, approval cards).
  if (input.skip_precheck) return { check: false, reason: "--skip-precheck send" };
  // No intent: an ops turn answering a request the chat agent handed over (it
  // carries no --conversation) or an ad-hoc reply. A solicited answer is never
  // dropped (Rule #2), so only a send that names its job's intent is a heads-up.
  if (!intent) return { check: false, reason: "no intent: likely an answer to a request" };
  if (input.p1_message) return { check: false, reason: "a P1 mail pointer" };
  if (input.no_push && !input.question) return { check: false, reason: "a long-form digest pointer (the email carries it)" };
  if (HEADS_UP_EXEMPT.intent_prefixes.some((p) => intent.startsWith(p))) return { check: false, reason: `intent ${intent}` };
  if (PROTECTED_LANES.has(intent)) return { check: false, reason: "protected lane" };
  return { check: true, reason: "role heads-up" };
}

/**
 * The send-path check for role heads-ups. Resolves {action: send|drop, reason,
 * said?, checked}. Never throws; fails open (send) on any outage.
 */
export async function checkHeadsUp(input = {}, opts = {}) {
  const scope = headsUpScope(input);
  if (!scope.check) return { action: "send", checked: false, reason: `not a heads-up: ${scope.reason}` };
  const text = String(input.message || "").trim();
  if (!text) return { action: "send", checked: false, reason: "empty" };
  const v = await checkSettled(
    { text, lane: input.intent || "heads-up", kind: input.question ? "question" : "heads-up", id: input.id || null, ...(input.role ? { role: input.role } : {}) },
    { where: "heads-up", deadlineMs: opts.deadlineMs ?? 40_000, dryRun: Boolean(opts.dryRun), deps: opts.deps },
  );
  if (v.block && v.match) return { action: "drop", checked: true, reason: v.reason, said: describeMatch(v.match), why: v.why || null, decided_by: v.decided_by || null };
  return { action: "send", checked: Boolean(v.checked), reason: v.reason, ...(v.what_changed ? { what_changed: v.what_changed } : {}) };
}
