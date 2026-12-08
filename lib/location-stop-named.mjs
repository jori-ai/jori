// location-stop-named.mjs — is the stop a location question asks about already
// NAMED in the location store?
//
// Used by the hum resolve-first gate (lib/hum-resolve-first.mjs): for a
// "where were you / which place was this" question, the model's "the records
// answer it, drop it" stands only when this says the stop is named. A model
// once dropped two such questions about one stop because an errand on file
// (an open task, drop-off emails) explained WHY the user went out; neither
// record named a place, so nothing was ever written back and the stop stayed
// unnamed all day. A dropped location question writes nothing: only the store
// can say the answer is already there.
//
// Named means, all of it code over our own stores (no reading of words):
//   - the asked visit row is `user-confirmed` or `named` with a place_name
//     (an `address` is the phone's geocode, not a name);
//   - another visit row overlapping the stop's window within OVERLAP_NEAR_M is
//     (the twin the answer landed on);
//   - a confirmed-stops.json entry was saved for this ask, or its stop_window
//     overlaps the stop's window and it lies within CONFIRMED_NEAR_M.
// Anything this cannot read is "not named": the question is sent.

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { installTools } from "./root.cjs";

const require = createRequire(import.meta.url);
const { instance } = require("./instance.cjs");

const ROOT = installTools();
const DATA = path.join(ROOT, "data");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i; // lang-regex-ok: a row id, machine structure
export const NAMED_TYPES = new Set(["user-confirmed", "named"]);
export const OVERLAP_NEAR_M = 60;
export const CONFIRMED_NEAR_M = 60;
// A record covers the asked stop only when it overlaps at least this share of
// its window: a neighbour in the same plaza whose departure was stretched over
// the asked stop must not count as its name.
export const MIN_COVER = 0.5;
// Our own dedup token for a queued location question (location_context harvester).
export const ASK_KEY_PREFIX = "location_ask:";

/** The stop a hum message is about, from its own context (ids we generated). */
export function stopRef(context) {
  if (!context || typeof context !== "object") return null;
  const sd = context.finding?.supporting_data || {};
  const id = sd.visit_id || (typeof context.dedup_key === "string" && context.dedup_key.startsWith(ASK_KEY_PREFIX)
    ? context.dedup_key.slice(ASK_KEY_PREFIX.length) : null);
  return id ? { id: String(id), uuid: UUID_RE.test(String(id)) } : null;
}

function haversineM(a, b) {
  const R = 6371000, r = (d) => (d * Math.PI) / 180;
  const dLat = r(b.lat - a.lat), dLon = r(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

function readKey() {
  if (process.env.SUPABASE_SERVICE_ROLE_KEY) return process.env.SUPABASE_SERVICE_ROLE_KEY;
  try {
    for (const line of fs.readFileSync(path.join(ROOT, ".env"), "utf8").split("\n")) {
      if (line.startsWith("SUPABASE_SERVICE_ROLE_KEY=")) return line.slice("SUPABASE_SERVICE_ROLE_KEY=".length).trim();
    }
  } catch {}
  return null;
}

async function sbGet(qs, fetchFn) {
  const key = readKey();
  if (!key) throw new Error("no supabase key");
  const url = `https://${instance().supabase_project}.supabase.co/rest/v1/location_history?${qs}`;
  const r = await fetchFn(url, { headers: { apikey: key, Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`location_history ${r.status}`);
  return r.json();
}

function covers(s, e, w) {
  if (!Number.isFinite(s) || !Number.isFinite(e)) return false;
  const span = Math.max(w.end - w.start, 60_000);
  return Math.min(e, w.end) - Math.max(s, w.start) >= MIN_COVER * span;
}

const named = (row) => row && NAMED_TYPES.has(row.place_type) && String(row.place_name || "").trim();

/**
 * {named: bool, by?: string, name?: string, window?, error?}. Never throws.
 * deps: fetchFn, confirmedFile, recentFile (tests and replays).
 */
export async function stopNamedInStore(ref, deps = {}) {
  if (!ref || !ref.id) return { named: false, error: "no stop to check" };
  const fetchFn = deps.fetchFn || fetch;
  const confirmed = readJson(deps.confirmedFile || process.env.JORI_CONFIRMED_STOPS_FILE || path.join(DATA, "confirmed-stops.json"), []);
  const entries = Array.isArray(confirmed) ? confirmed : (confirmed?.entries || []);
  try {
    let window = null, point = null;
    if (ref.uuid) {
      const rows = await sbGet(new URLSearchParams({
        id: `eq.${ref.id}`, select: "id,place_name,place_type,arrived_at,departed_at,latitude,longitude", limit: "1",
      }).toString(), fetchFn);
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row) return { named: false, error: "the asked row is gone" };
      if (named(row)) return { named: true, by: `row ${row.place_type}`, name: row.place_name };
      window = { start: Date.parse(row.arrived_at), end: Date.parse(row.departed_at || row.arrived_at) };
      if (typeof row.latitude === "number") point = { lat: row.latitude, lon: row.longitude };
    } else {
      const saved = entries.find((e) => e && e.ask_id === ref.id && String(e.name || "").trim());
      if (saved) return { named: true, by: "confirmed-stops (this ask)", name: saved.name };
      const recent = readJson(deps.recentFile || path.join(DATA, "location-confirm-recent.json"), []);
      const ask = (Array.isArray(recent) ? recent : []).find((a) => a && a.ask_id === ref.id);
      if (!ask) return { named: false, error: "the ask is not on file" };
      window = { start: Date.parse(ask.first_sample_ts), end: Date.parse(ask.last_sample_ts || ask.first_sample_ts) };
      if (ask.centroid && typeof ask.centroid.lat === "number") point = { lat: ask.centroid.lat, lon: ask.centroid.lon };
    }
    if (!Number.isFinite(window.start) || !Number.isFinite(window.end)) return { named: false, error: "no window" };

    for (const e of entries) {
      const sw = e?.stop_window;
      const s = Date.parse(sw?.start), en = Date.parse(sw?.end);
      if (!Number.isFinite(s) || !Number.isFinite(en) || !covers(s, en, window)) continue;
      const c = e.centroid;
      if (point && c && typeof c.lat === "number" && haversineM(point, c) > CONFIRMED_NEAR_M) continue;
      if (String(e.name || "").trim()) return { named: true, by: "confirmed-stops (overlapping)", name: e.name, window };
    }
    if (point) {
      const twins = await sbGet(new URLSearchParams([
        ["segment_type", "eq.visit"], ["place_type", "in.(user-confirmed,named)"],
        ["arrived_at", `lt.${new Date(window.end).toISOString()}`],
        ["departed_at", `gt.${new Date(window.start).toISOString()}`],
        ["select", "id,place_name,place_type,latitude,longitude,arrived_at,departed_at"], ["limit", "20"],
      ]).toString(), fetchFn);
      for (const t of Array.isArray(twins) ? twins : []) {
        if (named(t) && typeof t.latitude === "number" && haversineM(point, { lat: t.latitude, lon: t.longitude }) <= OVERLAP_NEAR_M
            && covers(Date.parse(t.arrived_at), Date.parse(t.departed_at), window)) {
          return { named: true, by: `overlapping row ${t.place_type}`, name: t.place_name, window };
        }
      }
    }
    return { named: false, window };
  } catch (e) {
    return { named: false, error: String(e?.message || e).slice(0, 160) };
  }
}
