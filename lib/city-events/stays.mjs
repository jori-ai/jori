// city-events/stays.mjs — where the user will be, as STAYS: runs of days in
// one metro, from the travel timeline (bin/travel's table + flights, resolved
// day by day through lib/presence.js — the same reading every travel gate uses).
//
// A stay of `min_days` or more (default 7) is one the framework works on. It is
// ACTIVE from `lead_days` before arrival (default 35: collection starts at
// least a month ahead) until its last day. Days the timeline does not know are
// the home metro (the user's base), so the time at home between trips is a
// stay like any other.
//
// Pure apart from the presence read; computeStays takes a resolver for tests.

import { createRequire } from "node:module";
import { addDays, todayLocal } from "../venue-events/normalize.mjs";

const require = createRequire(import.meta.url);

/** Metros that are never a place to look for events (a flight, a cruise at sea). */
export const NOT_A_PLACE = new Set(["transit", "at_sea", "in_flight", "unknown"]);

const dayDiff = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400e3);

/**
 * Day-by-day metros → stays.
 *   resolve(ymd) → {metro, label, ambiguous}
 * Returns [{metro, label, arrive, depart, days}] for every run of `min_days`+
 * days that ends on or after `today` and starts before `today + horizon_days`.
 * An ambiguous day ("a|b") or a non-place breaks a run and belongs to no stay.
 */
export function computeStays(resolve, { today = todayLocal(), home = null, min_days = 7, horizon_days = 180, lookback_days = 60 } = {}) {
  const days = [];
  for (let i = -lookback_days; i <= horizon_days; i++) {
    const d = addDays(today, i);
    let r;
    try { r = resolve(d) || {}; } catch { r = {}; }
    days.push({ d, metro: r.ambiguous ? null : (r.metro || home || null), label: r.label || null });
  }
  // The timeline reads a gap between two recorded stays as "transit". A real
  // travel day is one or two days; a longer gap is time at home that nobody
  // wrote down, so it is the home metro.
  for (let i = 0; i < days.length;) {
    if (days[i].metro !== "transit") { i++; continue; }
    let j = i;
    while (j < days.length && days[j].metro === "transit") j++;
    if (home && j - i >= 3) for (let k = i; k < j; k++) days[k] = { ...days[k], metro: home, label: null };
    i = j;
  }
  const runs = [];
  let cur = null;
  for (const { d, metro: m, label } of days) {
    const metro = m && !NOT_A_PLACE.has(m) ? m : null;
    if (cur && metro === cur.metro) { cur.depart = d; cur.days++; if (!cur.label && label) cur.label = label; continue; }
    if (cur) runs.push(cur);
    cur = metro ? { metro, label, arrive: d, depart: d, days: 1 } : null;
  }
  if (cur) runs.push(cur);
  // A run cut by the end of the horizon is still a stay when it reaches min_days.
  return runs.filter((s) => s.days >= min_days && s.depart >= today);
}

/** Is a stay active today: within `lead_days` of arrival, or under way? */
export function isActive(stay, { today = todayLocal(), lead_days = 35 } = {}) {
  return stay.depart >= today && dayDiff(today, stay.arrive) <= lead_days;
}

/** When collection for a stay starts (arrive − lead_days). */
export const collectFrom = (stay, lead_days = 35) => addDays(stay.arrive, -lead_days);

/** The travel timeline, read once: a resolver over it. */
export async function timelineResolver({ presence = null } = {}) {
  const P = presence || require("../presence.js");
  const segments = await P.fetchSegmentsStrict();
  const flights = P.loadFlights();
  return (ymd) => {
    // Mid-afternoon home time: a travel day counts for where the user sleeps
    // that night only when the flight has landed by then — 15:00 keeps a
    // morning departure day in the new city and an evening one in the old.
    const res = P.resolvePresenceAt(P.parseWhen(`${ymd}T15:00`), segments, flights);
    return { metro: res.metro || null, label: res.label || null, ambiguous: !!res.ambiguous };
  };
}

/** Stays from the live timeline. */
export async function stays(opts = {}) {
  const resolve = opts.resolve || await timelineResolver(opts);
  return computeStays(resolve, opts);
}
