// trip-ready — the owner's trip plan and flights as ready facts (lib/ready-facts.mjs),
// for the chat turn's <trip-plan> block (lib/trip-plan-turn.mjs).
//
// Two facts, built and read apart, so one that fails never costs the other. They exist
// for the owner only, because only the owner's chat reads them; tripFacts() takes any
// person, and each person's copy is built from that person's own trips.

import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import * as db from "./trip-db.mjs";
import { loadFlights } from "./trip-flights.mjs";

const require = createRequire(import.meta.url);

export const PLAN = "trip-plan";
export const FLIGHTS = "trip-flights";
const FLIGHT_DAYS = 60;

/**
 * Changes when the plan does. The database stamps updated_at on every edit; the count
 * catches a removed row. Members and people are few and carry who may see what, so
 * they are compared whole: someone taken off a trip changes this at the next check.
 */
export async function planVersion({ rest = require("./supabase-rest.js"), timeoutMs = 10000 } = {}) {
  const newest = ["tc_trips", "tc_days", "tc_items", "tc_reservations", "tc_places"].map((t) =>
    rest.requestCounted(`/rest/v1/${t}?select=updated_at&order=updated_at.desc.nullslast&limit=1`, { timeoutMs }).then(({ rows, count }) => [t, count, rows?.[0]?.updated_at]));
  const whole = ["tc_trip_members?select=trip_id,person_id&order=trip_id,person_id", "tc_people?select=id,name,emails&order=id"].map((q) => rest.requestAll(`/rest/v1/${q}`, { timeoutMs }));
  return createHash("sha256").update(JSON.stringify(await Promise.all([...newest, ...whole]))).digest("hex").slice(0, 32);
}

export function tripFacts(person, { version = planVersion, load = db.load, flights = loadFlights } = {}) {
  return [
    {
      name: PLAN, person, check: version,
      build: async () => {
        const d = await load({ audience: person, fresh: true });
        if (d.stale) throw new Error(d.stale); // the old copy on disk is not a new read
        return d;
      },
    },
    // No cheaper question than the answer itself (a small read), so it is built every time.
    {
      name: FLIGHTS, person,
      build: async () => {
        const r = await flights({ audience: person, days: FLIGHT_DAYS, timeoutMs: 10000 });
        if (!r.ok) throw new Error(r.error);
        return r.flights;
      },
    },
  ];
}

const LANDED_MS = 6 * 3600e3;
const WAIT_MS = 20 * 60e3;

/** Kept flights as they stand now: none that landed over 6 h ago, no security minutes older than 20 min (the database's own limits). */
export function flightsNow(flights, now = Date.now()) {
  return (flights || []).filter((f) => !(Date.parse(f.arr || f.dep) < now - LANDED_MS)).map((f) => {
    const s = f.security;
    if (!s?.read_at || now - Date.parse(s.read_at) <= WAIT_MS) return f;
    const { general, precheck, read_at, ...page } = s;
    return { ...f, security: page };
  });
}
