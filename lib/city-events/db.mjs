// city-events/db.mjs — the city-events database (SQLite, node:sqlite).
//
// One file, data/city-events.db ($CITY_EVENTS_DB in tests), holding what the
// location-aware event discovery has learned, so nothing is researched or
// collected twice:
//
//   cities   a metro the user stays in for a week or more: its name, country,
//            zone and centre, and when its directory was researched
//   sources  the city's researched directory: venues (with their own calendar
//            page), event guides and listing sites, a Ticketmaster region.
//            Researched once by a model with web search (discover.mjs) and
//            reused on every later stay; a source that keeps failing is
//            retired, never deleted, so the research does not find it again.
//   events   every event collected for a city, keyed like the venue store
//            (venue + date + title), with when it was first and last seen and
//            when (and in which report) it was sent. An event already reported
//            is never reported again; one whose date is 90 days past is deleted.
//   stays    each stay the framework has worked on: when collection began,
//            the last collect and the last report
//
// Zero dependencies (node:sqlite).

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export const DB_PATH = () => process.env.CITY_EVENTS_DB || path.join(REPO, "data", "city-events.db");
export const RETIRE_AFTER_DAYS = 90;

let _db = null;
let _dbPath = null;

export function db() {
  const p = DB_PATH();
  if (_db && _dbPath === p) return _db;
  if (p !== ":memory:") fs.mkdirSync(path.dirname(p), { recursive: true });
  _db = new DatabaseSync(p);
  _dbPath = p;
  _db.exec("PRAGMA journal_mode=WAL");
  _db.exec(`
    CREATE TABLE IF NOT EXISTS cities (
      metro TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      country TEXT NOT NULL DEFAULT '',
      tz TEXT,
      lat REAL, lng REAL,
      notes TEXT NOT NULL DEFAULT '',
      researched_at TEXT,
      research_note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      metro TEXT NOT NULL,
      kind TEXT NOT NULL,            -- venue | guide | tm_region | search
      name TEXT NOT NULL,
      url TEXT NOT NULL DEFAULT '',  -- the page that is read (a venue's calendar, a guide's listing)
      home_url TEXT NOT NULL DEFAULT '',
      area TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      follow TEXT,                   -- guide: open the first link carrying these words (a weekly article)
      config TEXT,                   -- JSON for kind-specific fields (tm_region: latlong, radius)
      status TEXT NOT NULL DEFAULT 'active', -- active | retired
      origin TEXT NOT NULL DEFAULT 'research', -- research | seed | manual
      added_at TEXT NOT NULL,
      last_read TEXT, last_ok TEXT, last_count INTEGER,
      fail_streak INTEGER NOT NULL DEFAULT 0,
      zero_streak INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      retired_at TEXT, retired_why TEXT,
      UNIQUE (metro, kind, url, name)
    );
    CREATE TABLE IF NOT EXISTS events (
      key TEXT NOT NULL,
      metro TEXT NOT NULL,
      title TEXT NOT NULL,
      date TEXT,
      time TEXT,
      venue TEXT,
      area TEXT,
      url TEXT,
      category TEXT,
      price_min REAL,
      price_text TEXT,
      status TEXT,
      description TEXT,
      source TEXT,
      first_seen TEXT NOT NULL,
      last_seen TEXT NOT NULL,
      reported_at TEXT,
      reported_in TEXT,
      PRIMARY KEY (metro, key)
    );
    CREATE INDEX IF NOT EXISTS events_metro_date ON events (metro, date);
    CREATE TABLE IF NOT EXISTS stays (
      id TEXT PRIMARY KEY,           -- <metro>:<arrive>
      metro TEXT NOT NULL,
      arrive TEXT NOT NULL,
      depart TEXT NOT NULL,
      first_active TEXT,
      last_collect TEXT,
      last_report TEXT,
      reports INTEGER NOT NULL DEFAULT 0
    );
  `);
  return _db;
}

/** Test hook: close and forget the open handle. */
export function closeDb() { try { _db?.close(); } catch {} _db = null; _dbPath = null; }

const nowIso = () => new Date().toISOString();

// ─── cities ────────────────────────────────────────────────────────────────

export function getCity(metro) {
  return db().prepare("SELECT * FROM cities WHERE metro = ?").get(metro) || null;
}

export function upsertCity(metro, f = {}) {
  const cur = getCity(metro);
  if (!cur) {
    db().prepare("INSERT INTO cities (metro, name, country, tz, lat, lng, notes, researched_at, research_note, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(metro, f.name || "", f.country || "", f.tz ?? null, f.lat ?? null, f.lng ?? null, f.notes || "", f.researched_at ?? null, f.research_note || "", nowIso());
  } else {
    const m = { ...cur, ...Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined)) };
    db().prepare("UPDATE cities SET name=?, country=?, tz=?, lat=?, lng=?, notes=?, researched_at=?, research_note=? WHERE metro=?")
      .run(m.name || "", m.country || "", m.tz ?? null, m.lat ?? null, m.lng ?? null, m.notes || "", m.researched_at ?? null, m.research_note || "", metro);
  }
  return getCity(metro);
}

export function listCities() {
  return db().prepare(`SELECT c.*,
      (SELECT COUNT(*) FROM sources s WHERE s.metro = c.metro AND s.status = 'active') AS active_sources,
      (SELECT COUNT(*) FROM events e WHERE e.metro = c.metro) AS events
    FROM cities c ORDER BY c.metro`).all();
}

// ─── sources ───────────────────────────────────────────────────────────────

export function addSource(metro, s, { origin = "research" } = {}) {
  const r = db().prepare(`INSERT OR IGNORE INTO sources (metro, kind, name, url, home_url, area, category, follow, config, origin, added_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(metro, s.kind, String(s.name || s.url || "").trim(), s.url || "", s.home_url || "", s.area || "", s.category || "",
    s.follow || null, s.config ? JSON.stringify(s.config) : null, s.origin || origin, nowIso());
  return r.changes > 0;
}

const parseSource = (r) => (r ? { ...r, config: r.config ? JSON.parse(r.config) : null } : r);

export function sourcesFor(metro, { all = false } = {}) {
  const q = all ? "SELECT * FROM sources WHERE metro = ? ORDER BY kind, name" : "SELECT * FROM sources WHERE metro = ? AND status = 'active' ORDER BY kind, name";
  return db().prepare(q).all(metro).map(parseSource);
}

/** A source is known by its url (or its name when it has none), retired ones included: research never re-adds them. */
export function knownSourceKeys(metro) {
  const keys = new Set();
  for (const s of sourcesFor(metro, { all: true })) {
    if (s.url) keys.add(normUrl(s.url));
    keys.add(`${s.kind}|${String(s.name).toLowerCase()}`);
  }
  return keys;
}

export function normUrl(u) {
  try {
    const x = new URL(u);
    return `${x.hostname.replace(/^www\./, "")}${x.pathname.replace(/\/+$/, "")}`.toLowerCase(); // lang-regex-ok: URL normalisation for a dedup key
  } catch { return String(u || "").toLowerCase(); }
}

/**
 * Record one read of a source. Three failed reads in a row, or six reads in a
 * row that found nothing, retire it (kept in the table so research skips it).
 */
export function recordSourceRead(id, { ok, count = 0, error = null, failLimit = 3, zeroLimit = 6 } = {}) {
  const s = db().prepare("SELECT * FROM sources WHERE id = ?").get(id);
  if (!s) return null;
  const now = nowIso();
  const fail = ok ? 0 : s.fail_streak + 1;
  const zero = ok ? (count ? 0 : s.zero_streak + 1) : s.zero_streak;
  let status = s.status, why = s.retired_why, at = s.retired_at;
  if (status === "active" && fail >= failLimit) { status = "retired"; why = `failed ${fail} reads in a row: ${error || "error"}`; at = now; }
  else if (status === "active" && zero >= zeroLimit) { status = "retired"; why = `no events on ${zero} reads in a row`; at = now; }
  db().prepare(`UPDATE sources SET last_read=?, last_ok=?, last_count=?, fail_streak=?, zero_streak=?, last_error=?, status=?, retired_at=?, retired_why=? WHERE id=?`)
    .run(now, ok ? now : s.last_ok, ok ? count : s.last_count, fail, zero, ok ? null : String(error || "error").slice(0, 300), status, at, why, id);
  return { status, retired: status === "retired" && s.status !== "retired" };
}

export function setSourceStatus(id, status, why = null) {
  db().prepare("UPDATE sources SET status=?, retired_at=?, retired_why=?, fail_streak=0, zero_streak=0 WHERE id=?")
    .run(status, status === "retired" ? nowIso() : null, status === "retired" ? why : null, id);
}

// ─── events ────────────────────────────────────────────────────────────────

/** Insert or refresh collected events (store-shaped rows). → {added, updated} */
export function upsertEvents(metro, rows, { now = nowIso() } = {}) {
  const get = db().prepare("SELECT first_seen FROM events WHERE metro = ? AND key = ?");
  const ins = db().prepare(`INSERT INTO events (key, metro, title, date, time, venue, area, url, category, price_min, price_text, status, description, source, first_seen, last_seen)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const upd = db().prepare(`UPDATE events SET title=?, time=COALESCE(?, time), venue=COALESCE(?, venue), area=COALESCE(?, area), url=COALESCE(?, url),
    category=COALESCE(?, category), price_min=COALESCE(?, price_min), price_text=COALESCE(?, price_text), status=COALESCE(?, status),
    description=COALESCE(?, description), last_seen=? WHERE metro=? AND key=?`);
  let added = 0, updated = 0;
  db().exec("BEGIN");
  try {
    for (const ev of rows) {
      if (!ev?.key || !ev.title) continue;
      if (get.get(metro, ev.key)) {
        upd.run(ev.title, ev.time ?? null, ev.venue ?? null, ev.area ?? null, ev.url ?? null, ev.category ?? null, ev.price_min ?? null, ev.price_text ?? null, ev.status ?? null, ev.description ?? null, now, metro, ev.key);
        updated++;
      } else {
        ins.run(ev.key, metro, ev.title, ev.date ?? null, ev.time ?? null, ev.venue ?? null, ev.area ?? null, ev.url ?? null, ev.category ?? null,
          ev.price_min ?? null, ev.price_text ?? null, ev.status ?? null, ev.description ?? null, ev.source ?? null, now, now);
        added++;
      }
    }
    db().exec("COMMIT");
  } catch (e) { db().exec("ROLLBACK"); throw e; }
  return { added, updated };
}

/** Events of a metro dated from..to (inclusive), as store-shaped rows. */
export function eventsBetween(metro, from, to) {
  return db().prepare("SELECT * FROM events WHERE metro = ? AND date >= ? AND date <= ? ORDER BY date, time").all(metro, from, to)
    .map((r) => ({ ...r, city: metro, performers: [], groups: [`city:${metro}`] }));
}

export function markReported(metro, keys, label, { now = nowIso() } = {}) {
  const st = db().prepare("UPDATE events SET reported_at = ?, reported_in = ? WHERE metro = ? AND key = ? AND reported_at IS NULL");
  let n = 0;
  for (const k of keys) n += st.run(now, label, metro, k).changes;
  return n;
}

/** Delete events whose date is more than `days` past (default 90). → rows deleted */
export function retireEvents(today, days = RETIRE_AFTER_DAYS) {
  const d = new Date(`${today}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return db().prepare("DELETE FROM events WHERE date IS NOT NULL AND date < ?").run(d.toISOString().slice(0, 10)).changes;
}

// ─── stays ─────────────────────────────────────────────────────────────────

export const stayId = (s) => `${s.metro}:${s.arrive}`;

export function getStay(id) {
  return db().prepare("SELECT * FROM stays WHERE id = ?").get(id) || null;
}

export function touchStay(stay, fields = {}) {
  const id = stayId(stay);
  const cur = getStay(id);
  if (!cur) {
    db().prepare("INSERT INTO stays (id, metro, arrive, depart, first_active, last_collect, last_report, reports) VALUES (?,?,?,?,?,?,?,?)")
      .run(id, stay.metro, stay.arrive, stay.depart, fields.first_active ?? null, fields.last_collect ?? null, fields.last_report ?? null, fields.reports ?? 0);
  } else {
    const m = { ...cur, depart: stay.depart, ...fields };
    db().prepare("UPDATE stays SET depart=?, first_active=?, last_collect=?, last_report=?, reports=? WHERE id=?")
      .run(m.depart, m.first_active, m.last_collect, m.last_report, m.reports, id);
  }
  return getStay(id);
}
