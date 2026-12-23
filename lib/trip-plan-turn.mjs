// trip-plan-turn — the <trip-plan> block prepended to a chat turn.
//
// Puts the trip companion's plan (lib/trip-db.mjs) in front of the chat agent
// when it matters, so a trip question starts from the plan and not from the
// wiki, the travel timeline or the calendar:
//   - a trip under way or starting within 14 days: one line naming it;
//   - during a trip: today's and tomorrow's stops (times + titles) and bookings
//     still to book in the next 3 days;
//   - flights in the next 3 days, and on a named date: terminals, connection,
//     lounge and card, car return (lib/trip-flights.mjs; left out when unreadable);
//   - a day the message names by date ("Dec 29", "29/12", "2026-12-29") that
//     falls on a trip: that day's stops with their notes.
// Dates are read as structure (month names and numbers), never meaning. Nothing
// near and no trip date named → "" (no block). Fail-soft: a read error gives a
// one-line block saying the trip database didn't answer, so the agent knows to
// say so instead of reading absence as "not planned".
//
// The chat conversation is the owner's, so the audience is the owner.

import * as db from "./trip-db.mjs";
import { readFact, refreshSoon } from "./ready-facts.mjs";
import { PLAN, FLIGHTS, flightsNow } from "./trip-ready.mjs";
import { loadFlights, flightsText, departureDate, AHEAD_DAYS } from "./trip-flights.mjs";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const CAP = 2400;

function localDate(tz, offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400e3);
  try { return new Intl.DateTimeFormat("en-CA", { timeZone: tz || "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(d); }
  catch { return d.toISOString().slice(0, 10); }
}

const pad = (n) => String(n).padStart(2, "0");

/**
 * Calendar dates written in the text, as YYYY-MM-DD candidates. A date with no
 * year gets every year in `years` (the caller keeps the ones on a trip).
 */
export function datesIn(text, years) {
  const out = new Set();
  const s = String(text || "").toLowerCase();
  const add = (y, m, d) => { if (m >= 1 && m <= 12 && d >= 1 && d <= 31) out.add(`${y}-${pad(m)}-${pad(d)}`); };
  for (const m of s.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) add(+m[1], +m[2], +m[3]); // lang-regex-ok: ISO date structure
  const mon = "(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?";
  for (const m of s.matchAll(new RegExp(`\\b${mon}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(\\d{4}))?`, "g"))) { // lang-regex-ok: month-name date structure
    const mi = MONTHS.indexOf(m[1].slice(0, 3)) + 1;
    for (const y of m[3] ? [+m[3]] : years) add(y, mi, +m[2]);
  }
  for (const m of s.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${mon}(?:\\s+(\\d{4}))?`, "g"))) { // lang-regex-ok: day-month date structure
    const mi = MONTHS.indexOf(m[2].slice(0, 3)) + 1;
    for (const y of m[3] ? [+m[3]] : years) add(y, mi, +m[1]);
  }
  for (const m of s.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g)) { // lang-regex-ok: numeric date structure (US m/d)
    const y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : null;
    for (const yy of y ? [y] : years) add(yy, +m[1], +m[2]);
  }
  return [...out];
}

function brief(day) {
  const stops = day.stops.filter((s) => !s.leg).map((s) => `${s.start || "--:--"} ${s.title}`);
  return `${day.date} (${day.city || day.trip}): ${stops.join(" · ") || "no stops"}`;
}

// The turn reads ready copies of both (lib/trip-ready.mjs) and waits for no network. What
// follows applies to a part that has no ready copy yet.
// Chat waits 4 s for the whole block (TRIP_PLAN_CAP_MS in phone-channel). The plan and the
// flights are read at the same time, each with its own limit under that, so a slow one never
// costs the other. A plan that is late comes from the last copy on disk, marked with its age.
const READ_MS = 3000;

/** Flights text from an answer: the next few days, plus any named date. "" when there are none or the read failed. */
function flightLines(r, named) {
  if (!r?.ok) return "";
  const soon = Date.now() + AHEAD_DAYS * 86400e3;
  const text = flightsText(r.flights.filter((f) => Date.parse(f.dep) <= soon || named.includes(departureDate(f))));
  return text ? `\nFlights (times are local to each airport; "usually Terminal X" is where the flight normally goes, so say "usually"; trip_flights has later ones):\n${text}` : "";
}

/** The flights read, started before the plan is known: far enough ahead for any date the message names. */
function readFlights({ text, today, flightLoader, waitMs }) {
  const year = +today.slice(0, 4);
  const ahead = datesIn(text, [year, year + 1]).map((d) => Math.round((Date.parse(d) - Date.parse(today)) / 86400e3)).filter((n) => n >= 0 && n <= 60);
  // Two spare days: `today` is the phone's date and the trip can be a day ahead of it.
  const read = Promise.resolve().then(() => flightLoader({ audience: "owner", days: Math.max(AHEAD_DAYS - 2, ...ahead) + 2, timeoutMs: waitMs })).catch(() => null);
  let timer;
  return Promise.race([read, new Promise((resolve) => { timer = setTimeout(() => resolve(null), waitMs); })]).finally(() => clearTimeout(timer));
}

/**
 * The block for one turn. `tz` is the phone's zone (falls back to UTC);
 * `loader`, `flightLoader` and `waitMs` are injectable for tests.
 */
export async function tripPlanTurn({ text, tz, loader = db.load, flightLoader = loadFlights, waitMs = READ_MS } = {}) {
  const today = localDate(tz);
  const flightsP = readFlights({ text, today, flightLoader, waitMs });
  let data;
  try { data = await loader({ audience: "owner", maxWaitMs: waitMs }); }
  catch (e) {
    return `<trip-plan>\nThe trip database didn't answer this turn (${e.message}). For any trip question call trip_day / trip_find; if they fail too, say the trip plan couldn't be read. Never answer "not planned" from the wiki, the travel timeline or the calendar.${flightLines(await flightsP, datesIn(text, [+today.slice(0, 4), +today.slice(0, 4) + 1]))}\n</trip-plan>\n\n`;
  }
  const near = db.tripNear(data.trips, today, 14);
  const years = [...new Set(data.trips.flatMap((t) => [+t.starts.slice(0, 4), +t.ends.slice(0, 4)]))];
  const named = datesIn(text, years).filter((d) => data.trips.some((t) => t.starts <= d && d <= t.ends)).slice(0, 2);
  if (!near && !named.length) return "";

  const lines = [];
  if (near) {
    const t = near.trip;
    lines.push(`${near.under_way ? "Trip under way" : "Next trip"}: ${t.name} (${t.id}), ${t.starts} to ${t.ends}.`);
    if (near.under_way) {
      for (const d of [today, localDate(tz, 1)]) {
        const day = data.days.find((x) => x.trip === t.id && x.date === d);
        if (day) lines.push(`${d === today ? "Today" : "Tomorrow"} ${brief(day)}`);
      }
      const soon = localDate(tz, 3);
      const toBook = data.bookings.filter((b) => b.trip === t.id && b.status === "to_book" && b.date && b.date >= today && b.date <= soon);
      if (toBook.length) lines.push(`Still to book in the next 3 days: ${toBook.map((b) => `${b.date} ${b.title}`).join("; ")}.`);
    }
  }
  for (const d of named) {
    for (const day of data.days.filter((x) => x.date === d)) lines.push(`The message names ${d}:\n${db.dayText(day, { full: true })}`);
  }
  if (data.stale) lines.push(`WARNING: ${data.stale}`);
  let body = lines.join("\n");
  if (body.length > CAP) body = `${body.slice(0, CAP)}… (cut; trip_day has the whole day)`;
  body += flightLines(await flightsP, named);
  return `<trip-plan>\nFrom the trip database (the trip companion app and the trip website read the same rows; read ${data.read_at}). It is the plan: what's planned, when, and the notes. The wiki, the travel timeline and the calendar are copies. Before saying anything is or isn't planned, check trip_day / trip_find and say you did.\n${body}\n</trip-plan>\n\n`;
}

export const OLD_MS = 15 * 60_000;

/**
 * The block for one chat turn, from the ready copies: { block, reason }. `reason` says why
 * the plan isn't in it ("" when it is). A part with no ready copy is read the slow way
 * above, on its own. Copies past OLD_MS are still used, and the block says how old they are.
 */
export async function tripTurn({ text, tz, now = Date.now(), read = readFact, refresh = refreshSoon, slow = {} } = {}) {
  const plan = read(PLAN, "owner", { now });
  const flights = read(FLIGHTS, "owner", { now });
  const clock = (iso) => db.localParts(iso, tz)?.time;
  const old = [plan && ["trip plan", plan], flights && ["flight details", flights]].filter((x) => x && x[1].age_ms > OLD_MS);
  if (!plan || !flights || old.length) refresh();
  let failed = null;
  const block = await tripPlanTurn({
    text, tz, ...slow,
    loader: (o) => (slow.loader || db.load)(o).catch((e) => { failed = e; throw e; }),
    ...(plan ? { loader: async () => ({ ...plan.data, read_at: `${clock(plan.current_at)} local time` }) } : {}),
    ...(flights ? { flightLoader: async () => ({ ok: true, flights: flightsNow(flights.data, now) }) } : {}),
  });
  if (failed) return { block, reason: `no ready copy, and the trip database didn't answer: ${failed.message}` };
  if (!block) return { block, reason: "no trip near and no trip date named" };
  const day = (iso) => (db.localParts(iso, tz)?.date === db.localParts(new Date(now).toISOString(), tz)?.date ? "" : `${db.localParts(iso, tz)?.date} `);
  const note = old.map(([what, f]) => `The ${what} below ${what === "trip plan" ? "is" : "are"} as of ${day(f.current_at)}${clock(f.current_at)}, not newer.`).join(" ");
  return { block: note ? block.replace("<trip-plan>\n", () => `<trip-plan>\n${note} Check trip_flights before giving a gate, delay or terminal${old[0][0] === "trip plan" ? ", and trip_day before giving a plan" : ""}.\n`) : block, reason: "" };
}
