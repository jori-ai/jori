// hum-settled.mjs — "has the user already settled this?", asked before a hum idea
// is written and before any hum message goes out.
//
// THE GAP IT CLOSES. Every hum dedup was short and keyed to one idea or ping
// (48 h, 72 h, 24 h windows; see lib/hum-settled-index.mjs). A subject the user
// had answered, planned or ticked off weeks earlier came back as a new idea with
// a new id and passed them all. The send-time resolve-first gate did not catch
// it either: it asks whether Jori's records ANSWER what a message raises, and a
// heads-up such as "check the after-hours return when you pick the car up" is
// not answered by any record — the user had simply already planned exactly
// that. This check asks the other question: did the user already deal with it?
//
// HOW. Code owns retrieval, a model owns the judgment (Rule #0b):
//   1. syncIndex(): the durable index of what the user did (answers, reactions,
//      pings told, tasks ticked off or moved, topics closed, questions answered
//      from the records, ideas found untrue). No date cutoff, ever: an old
//      record is not discounted for its age.
//   2. Retrieval: the candidate is embedded locally (nomic-embed-text) and
//      compared with every index row (vectors cached, so only new rows are
//      embedded); the user's OWN chat messages are searched over the whole
//      history (jori_messages pgvector, role user, no since), and so is what
//      the assistant already told them in chat (role assistant); the wiki (every
//      page type: day pages, projects, work records, feedback) adds its top hits
//      as context. A row is shortlisted only at cosine >= SHORTLIST_FLOOR; when
//      nothing from the index or the chat clears it, nothing was settled and no
//      model is called.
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
// WHERE IT RUNS. bin/hum-ideas-append (Rule 14, before claim-check) and
// lib/hum-resolve-first.mjs resolveFirst() (before the records are read), which
// jori-send-curl runs for every chat-channel hum send: hum-ping, hum-ask,
// hum-deliver-qual. A block there is a resolve-first drop, so hum-ping exits 12
// and retires the reservoir idea behind it.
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
import { dataDir, syncIndex, isPrivateLane } from "./hum-settled-index.mjs";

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
export const MAX_INDEX_HITS = 8;
export const MAX_CHAT_HITS = 4;
export const MAX_TOLD_HITS = 3;
export const MAX_WIKI_HITS = 3;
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
  const r = await recall(text, { k, chat: false, wiki: true, replies: false, inbox: false, events: false, sourceTimeoutMs: 2500 });
  return (r?.results || []).filter((x) => x.source === "wiki");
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
    made++; dirty = true;
    cache[key] = { h, v: packVec(v) };
    out.set(key, v);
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
 * Returns {records:[{id, source, kind, at, raised, settled, ref, sim}], wiki:[…], queryVec}
 * or {error} when the embedder is down.
 */
export async function shortlist(candidate, deps = {}) {
  const dir = deps.dir || dataDir();
  const embed = deps.embed || defaultEmbed;
  const qv = await embed(candidate.text);
  if (!qv) return { error: "embedder unavailable" };
  const priv = isPrivateLane(candidate.lane);
  const { index } = deps.index ? { index: deps.index } : syncIndex({ dir, dryRun: Boolean(deps.dryRun) });
  const usable = new Map([...index].filter(([, r]) => (priv || !r.private) && !(candidate.ping_id && r.ref === candidate.ping_id)));
  const { vectors, missing } = await vectorsFor(usable, { dir, embed, budget: deps.embedBudget ?? EMBED_BUDGET });
  const scored = [];
  for (const [key, row] of usable) {
    const v = vectors.get(key);
    if (!v) continue;
    const sim = cosine(qv, v);
    if (sim >= SHORTLIST_FLOOR) scored.push({ ...row, sim });
  }
  scored.sort((a, b) => b.sim - a.sim);
  const records = scored.slice(0, MAX_INDEX_HITS).map((r) => ({
    source: r.source, kind: r.kind, at: r.at, lane: r.lane, raised: r.raised, settled: r.settled, ref: r.ref || r.key, sim: Number(r.sim.toFixed(3)), ...(r.private ? { private: true } : {}),
  }));
  // The chat, the whole history: the user's own words (a plan stated in chat),
  // and what the assistant already told them there (a briefing, an answer, a
  // role's note), which no hum ledger records. An assistant message carries no
  // lane (bank alerts and stock moves are sent in chat too), so it counts as
  // private: a shortlist holding one is judged on the Max ladder only, and its
  // text never reaches the ledger, a refusal or the resolve-first answer.
  const searchChat = deps.searchChat || defaultSearchChat;
  const fromChat = async (role, k, max, kind, settled) => {
    try {
      return ((await searchChat(candidate.text, { queryVec: qv, k, role })) || [])
        .filter((m) => typeof m.content === "string" && m.content.trim() && (m.similarity ?? 0) >= SHORTLIST_FLOOR)
        .slice(0, max)
        .map((m) => ({ source: role === "user" ? "chat" : "chat_told", kind, at: m.created_at, lane: null, raised: clip(m.content, 420), settled, ref: `chat:${m.id}`, sim: Number((m.similarity ?? 0).toFixed(3)), ...(role === "user" ? {} : { private: true }) }));
    } catch { return []; }
  };
  const [said, toldAll] = await Promise.all([
    fromChat("user", 10, MAX_CHAT_HITS, "said", `${OWNER} said this in chat`),
    fromChat("assistant", 6, MAX_TOLD_HITS, "told", `the assistant told ${OWNER} this in chat`),
  ]);
  // A hum ping is in the chat too, and is already in the index with its lane
  // (and left out above when private); its chat copy, matched by the chat
  // message id hum-ping recorded, is left out here, so only what no ledger holds
  // (a briefing, an answer, a role's note) is added, and the Jev rung is not
  // withheld for a record that was never private.
  const pingMessages = new Set([...index.values()].map((r) => r.message_id).filter(Boolean));
  const told = toldAll.filter((t) => !pingMessages.has(String(t.ref).slice("chat:".length)));
  const all = [...records, ...said, ...told].sort((a, b) => b.sim - a.sim);
  let wiki = [];
  if (all.length) {
    try {
      wiki = ((await (deps.searchWiki || defaultSearchWiki)(candidate.text, { k: 6 })) || [])
        .slice(0, MAX_WIKI_HITS)
        .map((w) => ({ source: "wiki", kind: "memory_note", at: null, lane: null, raised: clip(`${w.title || w.id}: ${w.snippet || ""}`, 420), settled: "a memory page (Jori's notes; settles only what it says the user decided, did or was told)", ref: `wiki:${w.id}`, sim: null }));
    } catch { wiki = []; }
  }
  return { records: all, wiki, embed_missing: missing };
}

// ── The judgment ─────────────────────────────────────────────────────────────

const INSTRUCTIONS = `\`candidate\` is something ${OWNER}'s assistant is about to raise with ${OWNER} (a heads-up, a suggestion or a question). \`records\` are things ${OWNER} already did or was already told about related matters, each with its date: questions they answered, pings they reacted to or were sent, project tasks they ticked off or moved, plans they stated in chat, questions answered from the records, ideas found untrue, and memory notes. Does one record already SETTLE the candidate, so raising it would repeat something ${OWNER} has answered, planned, handled or been told? Pick that record ONLY when it is the same specific matter (the same booking, event, person, task or question, not merely the same topic) AND nothing material has changed since that record: no new date or time, no new or changed booking, no new risk or deadline, no new fact the record did not have. Restating, reformatting or converting what the record settled (the same time in another time zone, the same plan in more words) is not a material change, but a nudge that the moment itself has come (it starts within the next few hours, leave now) is new. A heads-up to do something ${OWNER} already planned or already did is settled. A record's age never makes it stale by itself. Putting something off (a snooze, "later", "another day") never settles it. An idea found untrue settles only while what made it untrue still holds. A memory note settles only what it says ${OWNER} decided, did or was told. A record the assistant wrote in chat settles only what it actually told ${OWNER}. A different matter, a material change, or not sure: none.`;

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
    ...(priv ? { skipJev: "private-lane" } : recs.some((r) => r.private) ? { skipJev: "private-record" } : {}),
    jevTimeoutMs: 8000,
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
  if (!sl.records.length) { if (!opts.dryRun) noteHealthy({ dir, notify }); return { checked: true, block: false, reason: "nothing related on record", shortlisted: 0, latency_ms: Date.now() - started }; }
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
    const strip = (r) => r && { source: r.source, kind: r.kind, at: r.at, ref: r.ref, sim: r.sim, ...(priv || r.private ? { private: true } : { raised: r.raised, settled: r.settled }) };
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
