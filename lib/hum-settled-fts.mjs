// hum-settled-fts.mjs — the lexical half of the "already settled?" check's
// retrieval: one local SQLite FTS5 index (BM25) over every store the check
// reads, with no date cutoff.
//
// WHY. lib/hum-settled.mjs retrieves by meaning (embeddings) over the settled
// index, the chat (pgvector) and the wiki (hybrid). Embeddings miss what words
// catch (a booking code, a street, a rental company's name), and two of the
// stores are far too large to embed whole: the user's mail threads (tens of
// thousands of messages back to the account's first year) and the calendar
// (every event on every calendar the user keeps). So every store also gets a
// full-text index here, and its best hits are re-scored by meaning in
// lib/hum-settled.mjs. Nothing is discounted for its age: BM25 ranks by the
// words alone.
//
// STORES (column `store`):
//   index     the settled index rows (lib/hum-settled-index.mjs): answers,
//             reactions, pings, tasks, closed and dropped ideas, sent mail,
//             the travel timeline
//   mail      every message in the user's mail threads, both directions
//             (subject + snippet), from the email-people ledger
//             (data/email-people.db, written by bin/email-people), copied in
//             batches of BATCH rows per sync so a first build never holds a send
//   calendar  every event the calendar-people ledger has synced, from every
//             calendar the user keeps (data/calendar-people.db)
//   chat      the whole chat history (jori_messages), the user's own words
//             (role user) and what the assistant told them (role assistant)
//
// HOW IT STAYS CURRENT. sync() runs before every query and copies only what is
// new: the index by row hash, mail by its ledger's rowid watermark (messages
// are only ever added), the calendar by its `synced_at` watermark (the ledger
// upserts an event in place when it moves, is renamed or is cancelled, and its
// copy here is replaced; an event deleted there stays here, as what was once
// planned), the chat (chat and questions channels) by created_at watermark (one REST page of 1000 per sync, so
// the first sync backfills over a few checks, or at once with
// `hum-settled index`). The file is a cache (data/.cache/hum-settled-fts.db):
// deleting it rebuilds it.
//
// Code owns retrieval only (Rule #0b): the words are split by Intl.Segmenter
// for the query, never read for meaning. A model decides what is settled.

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { dataDir } from "./hum-settled-index.mjs";

const require = createRequire(import.meta.url);

export const ftsFile = (dir = dataDir()) => path.join(dir, ".cache", "hum-settled-fts.db");
export const STORES = ["index", "mail", "calendar", "chat"];
// A token in more than this share of all documents carries no signal ("the",
// "your", "with"): dropped from the query so the OR stays selective.
const MAX_DF_SHARE = 0.04;
// …but only once it is in this many documents: a word in a few hundred
// documents is still selective, whatever share of a small index that is.
const MIN_DF_TO_DROP = 200;
const MAX_TOKENS = 24;
const CHAT_PAGE = 1000;
// Rows copied per store per sync: the first build of a large ledger is spread
// over a few checks (or done at once by `hum-settled index`, which passes no cap).
export const BATCH = 20_000;

const clip = (s, n) => { const t = String(s ?? "").trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };

export function openFts(dir = dataDir()) {
  const file = ftsFile(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 4000;
    CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5(store UNINDEXED, key UNINDEXED, at UNINDEXED, kind UNINDEXED, title, body, tokenize = 'unicode61');
    CREATE VIRTUAL TABLE IF NOT EXISTS docs_vocab USING fts5vocab(docs, 'row');
    CREATE TABLE IF NOT EXISTS meta (store TEXT NOT NULL, key TEXT NOT NULL, h TEXT, rid INTEGER NOT NULL, PRIMARY KEY (store, key));
    CREATE TABLE IF NOT EXISTS marks (store TEXT PRIMARY KEY, mark TEXT);
  `);
  return db;
}

function getMark(db, store) { return db.prepare("SELECT mark FROM marks WHERE store = ?").get(store)?.mark ?? null; }
function setMark(db, store, mark) { db.prepare("INSERT INTO marks (store, mark) VALUES (?, ?) ON CONFLICT(store) DO UPDATE SET mark = excluded.mark").run(store, String(mark)); }

function upserter(db) {
  const find = db.prepare("SELECT rid, h FROM meta WHERE store = ? AND key = ?");
  const del = db.prepare("DELETE FROM docs WHERE rowid = ?");
  const ins = db.prepare("INSERT INTO docs (store, key, at, kind, title, body) VALUES (?, ?, ?, ?, ?, ?)");
  const put = db.prepare("INSERT INTO meta (store, key, h, rid) VALUES (?, ?, ?, ?) ON CONFLICT(store, key) DO UPDATE SET h = excluded.h, rid = excluded.rid");
  return (store, key, at, kind, title, body, h = null) => {
    const old = find.get(store, key);
    if (old && h && old.h === h) return false;
    if (old) del.run(old.rid);
    const r = ins.run(store, key, at || "", kind || "", title || "", body || "");
    put.run(store, key, h, Number(r.lastInsertRowid));
    return true;
  };
}

function inTx(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try { const out = fn(); db.exec("COMMIT"); return out; } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
}

/** The settled index rows, by hash. Retired keys are removed. */
export function syncIndexStore(db, index) {
  const have = new Map(db.prepare("SELECT key, h, rid FROM meta WHERE store = 'index'").all().map((r) => [r.key, r]));
  const up = upserter(db);
  let n = 0;
  inTx(db, () => {
    for (const [key, row] of index) {
      if (have.get(key)?.h === row.h) continue;
      if (up("index", key, row.at, row.kind, clip(row.raised, 600), clip(row.settled, 400), row.h)) n++;
    }
    const del = db.prepare("DELETE FROM docs WHERE rowid = ?");
    const delMeta = db.prepare("DELETE FROM meta WHERE store = 'index' AND key = ?");
    for (const [key, r] of have) if (!index.has(key)) { del.run(r.rid); delMeta.run(key); n++; }
  });
  return n;
}

function openLedger(file) {
  if (!fs.existsSync(file)) return null;
  try { return new DatabaseSync(file, { readOnly: true }); } catch { return null; }
}

/** Every mail message the email-people ledger holds, past its rowid watermark. */
export function syncMailStore(db, dir = dataDir(), { file = path.join(dir, "email-people.db"), max = BATCH } = {}) {
  const src = openLedger(file);
  if (!src) return 0;
  try {
    const mark = Number(getMark(db, "mail") || 0);
    const rows = src.prepare("SELECT rowid AS rid, msg_id, thread_id, at, outbound, list, from_email, subject, snippet FROM messages WHERE rowid > ? ORDER BY rowid LIMIT ?").all(mark, max);
    if (!rows.length) return 0;
    const up = upserter(db);
    inTx(db, () => {
      for (const m of rows) {
        const at = Number.isFinite(m.at) ? new Date(m.at).toISOString() : "";
        const kind = m.outbound ? "emailed" : m.list ? "mail_list" : "mail_in";
        up("mail", String(m.msg_id), at, kind, clip(m.subject, 300), clip(`${m.outbound ? "" : `from ${m.from_email || "?"}: `}${m.snippet || ""}`, 600), null);
      }
      setMark(db, "mail", rows[rows.length - 1].rid);
    });
    return rows.length;
  } catch { return 0; } finally { try { src.close(); } catch {} }
}

/** Every calendar event the calendar-people ledger holds, past its rowid watermark. */
export function syncCalendarStore(db, dir = dataDir(), { file = path.join(dir, "calendar-people.db"), max = BATCH } = {}) {
  const src = openLedger(file);
  if (!src) return 0;
  try {
    // By synced_at, not rowid: the ledger updates an event in place.
    const mark = Number(getMark(db, "calendar") || 0);
    const rows = src.prepare("SELECT synced_at AS rid, event_id, start_ms, start_local, all_day, title, location, kind, status FROM events WHERE synced_at > ? ORDER BY synced_at LIMIT ?").all(mark, max);
    if (!rows.length) return 0;
    const up = upserter(db);
    inTx(db, () => {
      for (const e of rows) {
        const at = e.start_local || (Number.isFinite(e.start_ms) ? new Date(e.start_ms).toISOString() : "");
        up("calendar", String(e.event_id), at, "on_calendar", clip(e.title, 300), clip([e.location, e.status && e.status !== "confirmed" ? e.status : null, e.all_day ? "all day" : null].filter(Boolean).join(" · "), 300), null);
      }
      // A full batch may end inside a group of events synced at the same moment:
      // stop one below it, so the next sync copies the rest of the group again
      // (each copy replaces the earlier one).
      const last = rows[rows.length - 1].rid;
      setMark(db, "calendar", rows.length >= max && rows[0].rid < last ? last - 1 : last);
    });
    return rows.length;
  } catch { return 0; } finally { try { src.close(); } catch {} }
}

async function defaultFetchChat(sinceIso, { limit = CHAT_PAGE, timeoutMs = 6000 } = {}) {
  const { loadEnv } = require("./load-env.js");
  loadEnv();
  const base = process.env.JORI_SUPABASE_URL || require("./instance.cjs").supabaseUrl();
  const k = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;
  if (!k) throw new Error("no Supabase key");
  const qs = new URLSearchParams({ select: "id,role,content,created_at", order: "created_at.asc", limit: String(limit) });
  qs.append("role", "in.(user,assistant)");
  // The conversation only: system and improvements rows are not something the user was told.
  qs.append("or", "(channel.is.null,channel.in.(chat,questions))");
  if (sinceIso) qs.append("created_at", `gt.${sinceIso}`);
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`${base}/rest/v1/jori_messages?${qs}`, { headers: { apikey: k, Authorization: `Bearer ${k}`, Accept: "application/json" }, signal: ctl.signal });
    if (!res.ok) throw new Error(`jori_messages ${res.status}`);
    return await res.json();
  } finally { clearTimeout(t); }
}

/** The chat, oldest first, past its created_at watermark (`pages` REST pages per call). Throws only when the first page fails. */
export async function syncChatStore(db, { fetchChat = defaultFetchChat, pages = 1 } = {}) {
  let n = 0;
  for (let p = 0; p < pages; p++) {
    const mark = getMark(db, "chat");
    const rows = await fetchChat(mark, { limit: CHAT_PAGE });
    if (!Array.isArray(rows) || !rows.length) break;
    const up = upserter(db);
    inTx(db, () => {
      for (const m of rows) {
        if (typeof m.content !== "string" || !m.content.trim()) continue;
        up("chat", String(m.id), m.created_at, m.role === "user" ? "said" : "told", "", clip(m.content, 1500), null);
      }
      setMark(db, "chat", rows[rows.length - 1].created_at);
    });
    n += rows.length;
    if (rows.length < CHAT_PAGE) break;
  }
  return n;
}

/** Words of `text` for a MATCH, rare ones only (Intl.Segmenter; no pattern reads meaning). */
export function queryTokens(db, text, { maxShare = MAX_DF_SHARE, minDf = MIN_DF_TO_DROP } = {}) {
  const seg = new Intl.Segmenter("en", { granularity: "word" });
  const seen = new Set();
  const out = [];
  const total = Math.max(1, db.prepare("SELECT count(*) AS n FROM meta").get().n);
  const df = db.prepare("SELECT doc FROM docs_vocab WHERE term = ?");
  for (const s of seg.segment(String(text || ""))) {
    if (!s.isWordLike) continue;
    const w = s.segment.toLowerCase();
    if (w.length < 3 && !Number.isFinite(Number(w))) continue;
    if (seen.has(w)) continue;
    seen.add(w);
    const d = df.get(w)?.doc ?? 0;
    if (d >= minDf && d / total > maxShare) continue;
    out.push(w);
    if (out.length >= MAX_TOKENS) break;
  }
  return out;
}

const matchString = (tokens) => tokens.map((t) => `"${t.split('"').join('""')}"`).join(" OR ");

/**
 * BM25 search, per store. Returns {store: [{store, key, at, kind, title, body, bm25}]}, best first.
 * `k` is per store ({index: 10, mail: 8, …} or one number).
 */
export function searchFts(db, text, { stores = STORES, k = 8 } = {}) {
  const tokens = queryTokens(db, text);
  const out = Object.fromEntries(stores.map((s) => [s, []]));
  if (!tokens.length) return out;
  const q = db.prepare("SELECT store, key, at, kind, title, body, bm25(docs, 0, 0, 0, 0, 2.0, 1.0) AS score FROM docs WHERE docs MATCH ? AND store = ? ORDER BY score LIMIT ?");
  const m = matchString(tokens);
  for (const s of stores) {
    const lim = typeof k === "number" ? k : (k[s] ?? 8);
    try { out[s] = q.all(m, s, lim).map((r) => ({ ...r, bm25: Number((-r.score).toFixed(3)) })); } catch { out[s] = []; }
  }
  return out;
}

/** Sync every store (fail-soft per store) and return the open db. Never throws for a store's failure. */
export async function syncAll({ dir = dataDir(), index, fetchChat, chatPages = 1, skipChat = false, uncapped = false } = {}) {
  const db = openFts(dir);
  const counts = { index: 0, mail: 0, calendar: 0, chat: 0 };
  const errors = [];
  try { if (index) counts.index = syncIndexStore(db, index); } catch (e) { errors.push(`index: ${e.message}`); }
  const cap = uncapped ? { max: 10_000_000 } : {};
  try { counts.mail = syncMailStore(db, dir, cap); } catch (e) { errors.push(`mail: ${e.message}`); }
  try { counts.calendar = syncCalendarStore(db, dir, cap); } catch (e) { errors.push(`calendar: ${e.message}`); }
  if (!skipChat) { try { counts.chat = await syncChatStore(db, { fetchChat, pages: chatPages }); } catch (e) { errors.push(`chat: ${e.message}`); } }
  return { db, counts, errors };
}

/** Per-store coverage: documents and the oldest/newest date. */
export function ftsCoverage(dir = dataDir()) {
  if (!fs.existsSync(ftsFile(dir))) return {};
  const db = openFts(dir);
  try {
    const out = {};
    for (const s of STORES) {
      const r = db.prepare("SELECT count(*) AS n, min(nullif(at, '')) AS oldest, max(nullif(at, '')) AS newest FROM docs WHERE store = ?").get(s);
      out[s] = { docs: r.n, oldest: r.oldest ? String(r.oldest).slice(0, 10) : null, newest: r.newest ? String(r.newest).slice(0, 10) : null };
    }
    return out;
  } finally { db.close(); }
}

