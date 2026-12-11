// guide-link — which guide entries a planned stop is, covers, or is the place to eat.
//
// A trip has two records that grew up apart: the PLAN (the trip database: days and
// stops, lib/trip-db.mjs) and the GUIDES (trip_reservoirs: researched places,
// dishes and experiences per area, with Done/Skip marks). The plan is what will
// happen; a guide is what could. Linking them lets every reader say "this stop is
// the guide's Man Mo Temple", "the guide's roast goose is eaten here", or "this
// guide pick is already planned Thursday" instead of treating them as strangers.
//
// Rule #0b split:
//   - code: which entries are close enough to be candidates (geometry), which stops
//     are transport (structure), what changed since the last link (a hash);
//   - a model: whether a candidate IS the stop, is COVERED by it (a walk through a
//     quarter covers its sights), or is a DISH to eat there. Names come in English
//     and Chinese and stop titles are prose, so no string rule decides this.
//
// Links are written to tc_guide_links (bin/trip-guide-link). "Nearby" is never
// stored: lib/trip-guide.mjs computes it from coordinates when read.
// Pure: no I/O here. Tested in tests/guide-link.test.mjs.

import crypto from "node:crypto";

/** Stops that are getting somewhere or sleeping, never a guide entry. */
export const TRANSPORT_KINDS = new Set(["flight", "train", "drive", "ferry", "hotel", "transfer", "bus", "car"]);

// Radii (metres). A stop and the entry it IS sit within a block of each other once
// both are geocoded; a "walk through X" stop covers sights a little further out; a
// dish counts only at the table itself.
export const SAME_RADIUS_M = 400;
export const COVER_RADIUS_M = 900;
export const DISH_RADIUS_M = 150;
export const MIN_CONFIDENCE = 0.6;
const MAX_CANDIDATES_PER_STOP = 12;

export const BUCKETS = ["must_see", "optional", "food_specialties", "unique_experiences", "time_sensitive"];

/** Metres between two points. */
export function haversineM(la1, lo1, la2, lo2) {
  const R = 6371000;
  const dLa = ((la2 - la1) * Math.PI) / 180;
  const dLo = ((lo2 - lo1) * Math.PI) / 180;
  const a = Math.sin(dLa / 2) ** 2 + Math.cos((la1 * Math.PI) / 180) * Math.cos((la2 * Math.PI) / 180) * Math.sin(dLo / 2) ** 2;
  return Math.round(R * 2 * Math.asin(Math.sqrt(a)));
}

/** The visible entries of one guide, each with its area and bucket. One record per id. */
export function guideEntries(area, structured) {
  const out = [];
  const seen = new Set();
  for (const bucket of BUCKETS) {
    for (const e of structured?.buckets?.[bucket] || []) {
      if (!e || e.state === "duplicate" || !e.id || seen.has(e.id)) continue;
      seen.add(e.id);
      const lat = Number(e.lat), lon = Number(e.lon);
      out.push({
        area, bucket, id: e.id,
        name: e.name || e.dish || e.best_place || e.id,
        dish: bucket === "food_specialties" ? e.dish || null : null,
        best_place: e.best_place || null,
        why: e.why || null,
        state: e.state || "open",
        lat: Number.isFinite(lat) ? lat : null,
        lon: Number.isFinite(lon) ? lon : null,
        days: Array.isArray(e.days) ? e.days : null,
        hours: e.hours || null,
        date: e.date || null,
        duration_minutes: e.duration_minutes ?? null,
        cluster: e.cluster?.label || null,
        star: !!(e.star || e.dont_miss),
      });
    }
  }
  return out;
}

/** Stops worth linking: not a leg, not transport, not lodging. */
export function linkableStops(day) {
  return (day.stops || []).filter((s) => !s.leg && !TRANSPORT_KINDS.has(String(s.kind || "").toLowerCase()));
}

/**
 * Candidate entries for each stop of a day, by distance only. A stop with no
 * coordinates gets none (nothing to measure); a dish only within DISH_RADIUS_M.
 */
export function candidatesForDay(day, entries) {
  const out = [];
  for (const s of linkableStops(day)) {
    if (!Array.isArray(s.latlng)) continue;
    const [la, lo] = s.latlng;
    const near = [];
    for (const e of entries) {
      if (e.lat == null || e.lon == null) continue;
      const d = haversineM(la, lo, e.lat, e.lon);
      const limit = e.bucket === "food_specialties" ? DISH_RADIUS_M : COVER_RADIUS_M;
      if (d <= limit) near.push({ entry: e, distance_m: d });
    }
    near.sort((a, b) => a.distance_m - b.distance_m);
    if (near.length) out.push({ stop: s, near: near.slice(0, MAX_CANDIDATES_PER_STOP) });
  }
  return out;
}

/** What a day's links depend on. Equal hash, nothing to re-link. */
export function dayHash(day, candidates, version = 1) {
  const stops = linkableStops(day).map((s) => [s.id, s.title, s.latlng, s.place_id, s.why, s.notes]);
  const cands = candidates.map((c) => [c.stop.id, c.near.map((n) => [n.entry.area, n.entry.id, n.entry.name, n.entry.lat, n.entry.lon])]);
  return crypto.createHash("sha256").update(JSON.stringify([version, stops, cands])).digest("hex").slice(0, 32);
}

/** The model's question for one day. */
export function linkPrompt(day, candidates) {
  const lines = [];
  lines.push(`A trip day (${day.date}${day.city ? `, ${day.city}` : ""}). Each planned stop below is listed with the travel-guide entries that are geographically close to it.`);
  lines.push(`For each stop, say which of ITS listed entries it is linked to, and how:`);
  lines.push(`- "same": the stop is that very place (same venue, temple, market, restaurant; English and Chinese names of one place count).`);
  lines.push(`- "covers": the stop visibly includes it (a walk, tour or area visit that passes through or contains that sight or experience).`);
  lines.push(`- "dish_here": the entry is a dish and this stop is a meal at the place the guide recommends for it, or the stop's notes say to order it.`);
  lines.push(`Nearness alone is NOT a link: two neighbouring shops, or a sight across the street from a restaurant, are not linked. When unsure, leave it out.`);
  lines.push("");
  for (const c of candidates) {
    const s = c.stop;
    lines.push(`STOP ${s.id}: ${s.title}${s.start ? ` (${s.start}${s.end ? `-${s.end}` : ""})` : ""}${s.kind ? ` [${s.kind}]` : ""}`);
    if (s.why) lines.push(`  why: ${s.why}`);
    for (const [k, v] of s.notes || []) lines.push(`  ${k}: ${String(v).slice(0, 240)}`);
    for (const n of c.near) {
      const e = n.entry;
      const what = e.dish ? `dish "${e.dish}"${e.best_place ? ` best at ${e.best_place}` : ""}` : `"${e.name}"`;
      lines.push(`  - entry ${e.area}/${e.id} [${e.bucket}] ${what}, ${n.distance_m} m away${e.why ? `. ${String(e.why).slice(0, 160)}` : ""}`);
    }
    lines.push("");
  }
  lines.push(`Answer with one JSON object and nothing else: {"links":[{"item_id":"<stop id>","entry":"<area>/<entry id>","relation":"same|covers|dish_here","confidence":0.0-1.0}]}. Use only stop ids and entries listed under that stop. An empty list is a fine answer.`);
  return lines.join("\n");
}

/**
 * The model's answer, checked against what was asked: only listed stop/entry
 * pairs, known relations, confidence at or above MIN_CONFIDENCE, one row per pair.
 */
export function parseLinks(answer, candidates) {
  const allowed = new Map();
  for (const c of candidates) for (const n of c.near) allowed.set(`${c.stop.id}|${n.entry.area}/${n.entry.id}`, { stop: c.stop, ...n });
  const rows = new Map();
  for (const l of answer?.links || []) {
    const key = `${l?.item_id}|${l?.entry}`;
    const hit = allowed.get(key);
    if (!hit) continue;
    const relation = String(l.relation || "");
    if (!["same", "covers", "dish_here"].includes(relation)) continue;
    if (relation === "dish_here" && hit.entry.bucket !== "food_specialties") continue;
    const confidence = Number(l.confidence);
    if (!(confidence >= MIN_CONFIDENCE)) continue;
    const prev = rows.get(key);
    if (prev && prev.confidence >= confidence) continue;
    rows.set(key, {
      item_id: hit.stop.id, area: hit.entry.area, entry_id: hit.entry.id, relation,
      confidence: Math.round(confidence * 100) / 100, distance_m: hit.distance_m, entry_name: hit.entry.name,
    });
  }
  return [...rows.values()];
}
