// trip-guide — the trip's guides read against its plan, for the chat agent and the trip CLI.
//
// lib/trip-db.mjs says what is PLANNED. The guides (trip_reservoirs, linked to a
// trip by tc_trip_guides) say what COULD be done, and tc_guide_links (written by
// bin/trip-guide-link) says which guide entries a planned stop is, covers, or is the
// place to eat. This module answers three questions from those:
//   - around a stop or a point: what the guide has there that isn't planned, and
//     which of its picks ARE planned (and when);
//   - a day: each stop with its guide entries and what's near it;
//   - gaps: free windows in a day and guide picks that fit between the stops.
//
// Everything here is a suggestion, never the plan. Output says "the guide has",
// and keeps guide material in its own labelled block (see agent/chat-agent/CLAUDE.md).
//
// Audience: the same rule as trip-db. A person sees only trips they are on, and,
// for anyone but the owner, never an area listed as owner-only in
// agent/local/config/trip-planning.json `owner_only_guide_areas` (prefixes; mirrors
// the database's own rule for those guides).
// Pure helpers (aroundPoint, dayGuide, findGaps) are tested in tests/guide-link.test.mjs.

import { createRequire } from "node:module";
import * as db from "./trip-db.mjs";
import { guideEntries, placeDistanceM, linkableStops } from "./guide-link.mjs";

const require = createRequire(import.meta.url);

export const NEAR_RADIUS_M = 600;
export const MIN_GAP_MIN = 45;

const toMin = (hm) => (hm ? Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5)) : null);
const fromMin = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

// Assumed length of a stop that has no end time, by kind (minutes). A gap built on
// one of these is marked soft.
const DEFAULT_MIN = { coffee: 30, breakfast: 45, lunch: 75, dinner: 90, drink: 60, sight: 90 };

/**
 * Guide entries around a point: linked ones excluded unless asked, done/skipped
 * excluded, nearest first, each saying whether (and when) it is planned.
 */
export function aroundPoint(ctx, lat, lon, { radiusM = NEAR_RADIUS_M, limit = 8, exclude = new Set() } = {}) {
  const out = [];
  for (const e of ctx.entries) {
    if (e.lat == null || exclude.has(`${e.area}/${e.id}`)) continue;
    if (e.state === "done" || e.state === "skipped") continue;
    const d = placeDistanceM(lat, lon, e.lat, e.lon);
    if (d > radiusM) continue;
    out.push({ ...e, distance_m: d, planned: ctx.byEntry.get(`${e.area}/${e.id}`) || null });
  }
  return out.sort((a, b) => a.distance_m - b.distance_m).slice(0, limit);
}

/** A day with, for each stop, its linked guide entries and what's near it. */
export function dayGuide(day, ctx, { nearLimit = 3 } = {}) {
  const stops = [];
  for (const s of linkableStops(day)) {
    const links = (ctx.byItem.get(s.id) || []).map((l) => ({ ...l, entry: ctx.entryByKey.get(`${l.area}/${l.entry_id}`) || null }));
    const exclude = new Set(links.map((l) => `${l.area}/${l.entry_id}`));
    const near = Array.isArray(s.latlng) ? aroundPoint(ctx, s.latlng[0], s.latlng[1], { limit: nearLimit, exclude }).filter((e) => !e.planned) : [];
    stops.push({ stop: s, links, near });
  }
  return { date: day.date, trip: day.trip, city: day.city, stops };
}

/**
 * Free windows of a day and the guide picks that fit them. A window is the time
 * between one stop's end and the next stop's start, at least MIN_GAP_MIN long
 * (stops with no end time get a default length by kind, and the window is soft).
 * A pick fits when the detour from the stop before to the stop after stays under a
 * budget that grows with the window. Unplanned, open picks only.
 */
export function findGaps(day, ctx, { minGap = MIN_GAP_MIN } = {}) {
  const stops = linkableStops(day).filter((s) => s.start).sort((a, b) => a.start.localeCompare(b.start));
  const endOf = (s) => (s.end ? toMin(s.end) : toMin(s.start) + (DEFAULT_MIN[String(s.kind || "").toLowerCase()] ?? 60));
  const gaps = [];
  // A stop inside another's time (a shop within a market morning) doesn't end the
  // block: the window opens when the latest-ending stop so far is over.
  let a = stops[0];
  let endA = stops.length ? endOf(a) : 0;
  for (let i = 0; i < stops.length - 1; i++) {
    const b = stops[i + 1];
    const startB = toMin(b.start);
    const len = startB - endA;
    const prevA = a, prevEnd = endA;
    if (endOf(b) > endA) { a = b; endA = endOf(b); }
    if (len < minGap) continue;
    const gapFrom = prevA;
    if (!gapFrom) continue;
    const budget = len >= 180 ? 2000 : len >= 120 ? 1400 : 800;
    const picks = [];
    const from = Array.isArray(gapFrom.latlng) ? gapFrom.latlng : null;
    if (from && Array.isArray(b.latlng)) {
      const direct = placeDistanceM(from[0], from[1], b.latlng[0], b.latlng[1]);
      for (const e of ctx.entries) {
        if (e.lat == null || e.state === "done" || e.state === "skipped" || ctx.byEntry.has(`${e.area}/${e.id}`)) continue;
        if (e.duration_minutes && e.duration_minutes > len) continue;
        const detour = placeDistanceM(from[0], from[1], e.lat, e.lon) + placeDistanceM(b.latlng[0], b.latlng[1], e.lat, e.lon) - direct;
        if (detour <= budget) picks.push({ ...e, detour_m: Math.max(0, Math.round(detour)) });
      }
      picks.sort((x, y) => x.detour_m - y.detour_m);
    }
    gaps.push({ after: gapFrom, before: b, from: fromMin(prevEnd), to: b.start, minutes: len, soft: !gapFrom.end, picks: picks.slice(0, 5) });
  }
  return gaps;
}

// ── I/O ──────────────────────────────────────────────────────────────────────

function ownerOnlyPrefixes() {
  try { return require("./instance.cjs").localConfig("trip-planning")?.owner_only_guide_areas || []; } catch { return []; }
}

/**
 * The plan (for an audience) with its trips' guides and links:
 *   { data (trip-db load), entries, entryByKey, byItem: item_id -> links, byEntry: "area/id" -> [{date,start,title,item_id}] }
 */
export async function loadGuideContext({ audience = "owner", trip } = {}) {
  const { requestAll } = require("./supabase-rest.js");
  const { pullReservoir } = require("./reservoir-store.js");
  const data = await db.load({ audience });
  const tripIds = data.trips.map((t) => t.id).filter((id) => !trip || id === trip);
  if (!tripIds.length) return { data, entries: [], entryByKey: new Map(), byItem: new Map(), byEntry: new Map(), areas: [] };
  const inList = `in.(${tripIds.map((t) => `"${t}"`).join(",")})`;
  const [links, guideRows] = await Promise.all([
    requestAll(`/rest/v1/tc_guide_links?trip_id=${encodeURIComponent(inList)}&status=neq.rejected&select=trip_id,item_id,day_id,area,entry_id,relation,confidence,status`),
    requestAll(`/rest/v1/tc_trip_guides?trip_id=${encodeURIComponent(inList)}&select=trip_id,area,sort&order=sort`),
  ]);
  const blocked = audience === "owner" ? [] : ownerOnlyPrefixes();
  const areas = [...new Set(guideRows.map((g) => g.area))].filter((a) => !blocked.some((p) => a.startsWith(p)));
  const entries = [];
  for (const a of areas) {
    const s = await pullReservoir(a);
    if (s) entries.push(...guideEntries(a, s));
  }
  const entryByKey = new Map(entries.map((e) => [`${e.area}/${e.id}`, e]));
  const stopById = new Map();
  for (const d of data.days) for (const s of d.stops) if (!s.leg) stopById.set(s.id, { ...s, date: d.date, trip: d.trip });
  const byItem = new Map();
  const byEntry = new Map();
  for (const l of links) {
    if (!areas.includes(l.area)) continue;
    byItem.set(l.item_id, [...(byItem.get(l.item_id) || []), l]);
    const s = stopById.get(l.item_id);
    if (s) byEntry.set(`${l.area}/${l.entry_id}`, [...(byEntry.get(`${l.area}/${l.entry_id}`) || []), { trip: s.trip, date: s.date, start: s.start, title: s.title, item_id: s.id, relation: l.relation }]);
  }
  return { data, entries, entryByKey, byItem, byEntry, areas };
}

// ── Text ─────────────────────────────────────────────────────────────────────

const plannedText = (p) => (p?.length ? p.map((x) => `${x.date}${x.start ? ` ${x.start}` : ""} "${x.title}"`).join("; ") : "");

export function entryLine(e, { distance = true } = {}) {
  const bits = [];
  if (distance && e.distance_m != null) bits.push(`${e.distance_m} m`);
  if (e.detour_m != null) bits.push(`${e.detour_m} m detour`);
  if (e.days) bits.push(e.days.join("/"));
  if (e.hours) bits.push(e.hours);
  if (e.date) bits.push(`date ${e.date}`);
  if (e.duration_minutes) bits.push(`~${e.duration_minutes} min`);
  const name = e.dish ? `${e.dish}${e.best_place ? ` (best at ${e.best_place})` : ""}` : e.name;
  return `${name} [${e.bucket}${e.state !== "open" ? `, ${e.state}` : ""}]${bits.length ? ` · ${bits.join(", ")}` : ""}${e.why ? `\n        ${e.why}` : ""}`;
}

export function dayGuideText(g) {
  const lines = [`FROM THE GUIDE (suggestions, not planned) for ${g.date}${g.city ? ` · ${g.city}` : ""}:`];
  let any = false;
  for (const s of g.stops) {
    if (!s.links.length && !s.near.length) continue;
    any = true;
    lines.push(`  ${s.stop.start || "--:--"} ${s.stop.title}`);
    for (const l of s.links) if (l.entry) lines.push(`      ${l.relation === "same" ? "is the guide's" : l.relation === "covers" ? "covers the guide's" : "eat here:"} ${entryLine(l.entry, { distance: false })}`);
    for (const e of s.near) lines.push(`      near, not planned: ${entryLine(e)}`);
  }
  if (!any) lines.push("  (no guide entries linked to or near this day's stops)");
  return lines.join("\n");
}

export function gapsText(date, gaps) {
  if (!gaps.length) return `No free window of ${MIN_GAP_MIN}+ minutes between timed stops on ${date}.`;
  const lines = [`Free windows on ${date} and guide picks that fit (suggestions, not planned):`];
  for (const g of gaps) {
    lines.push(`  ${g.from}-${g.to} (${g.minutes} min${g.soft ? ", estimated: the stop before has no end time" : ""}) between "${g.after.title}" and "${g.before.title}"`);
    if (!g.picks.length) lines.push("      nothing from the guide fits between these two stops");
    for (const e of g.picks) lines.push(`      ${entryLine(e)}`);
  }
  return lines.join("\n");
}

export function aroundText(label, list, linked = []) {
  const lines = [`FROM THE GUIDE around ${label} (suggestions, not planned unless it says so):`];
  for (const l of linked) if (l.entry) lines.push(`  this stop ${l.relation === "same" ? "is" : l.relation === "covers" ? "covers" : "is where to eat"}: ${entryLine(l.entry, { distance: false })}`);
  if (!list.length) lines.push("  nothing else from the guide within reach");
  for (const e of list) lines.push(`  ${entryLine(e)}${e.planned ? `\n        ALREADY PLANNED: ${plannedText(e.planned)}` : ""}`);
  return lines.join("\n");
}
