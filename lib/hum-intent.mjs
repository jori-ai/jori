// hum-intent — what the user is trying to DO, assembled for the harvest.
//
// Hum's sensors are all state-change detectors: they answer "did X move?" very
// well and "what is the user up to?" not at all. That gap is why an arrival could
// only ever produce a retrospective question — "you were near <café> for an
// hour, did you stop?" — instead of something useful on the way in. Knowing the user
// is walking toward a place they already told Jori about is the difference
// between logging the route and being any help on it.
//
// Three sources, all already maintained by the rest of Jori:
//
//   plan          today's trip day from the trip database (bin/trip), else the
//                 older `trip_day_plans` row — the stops the user agreed to. This
//                 is intent already committed to, in structured form.
//   flights       the user's own flights in the next 3 days with terminals,
//                 connection, lounge and card, car return (bin/trip flights;
//                 lib/trip-flights.mjs). null when they can't be read.
//   recent_chat   the last stretch of the user's own messages. This is intent stated
//                 in passing (a plan to go somewhere after a meal) that
//                 exists nowhere else.
//
// This module deliberately does NOT interpret any of them. Per Rule #0b, code
// owns geometry and a model owns language: what the user MEANT by a loose
// phrase like "we'll go there after" is decided inside the harvester's own model call, which is reading
// this text anyway. Extracting intent here with string matching would be the
// exact failure that rule exists to prevent.
//
// Fail-open everywhere: any source that errors contributes nothing, and a
// missing intent block simply means the harvest behaves as it did before.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

import { installTools } from "./root.cjs";
const HOME = os.homedir();
const ENV_FILE = installTools(".env");
const SUPABASE_URL = `https://${createRequire(import.meta.url)("./instance.cjs").instance().supabase_project}.supabase.co`;

function serviceKey() {
  if (process.env.SUPABASE_SERVICE_ROLE_KEY) return process.env.SUPABASE_SERVICE_ROLE_KEY;
  try {
    for (const line of fs.readFileSync(ENV_FILE, "utf8").split("\n")) {
      // Structure, not language — a KEY=value line in a machine-written env
      // file. lang-regex-ok: parsing a .env line, not deciding what the user meant.
      const m = line.match(/^SUPABASE_SERVICE_ROLE_KEY=(.+)$/);
      if (m) return m[1].trim();
    }
  } catch {}
  return "";
}

function rest(table, params, { timeout = 6000 } = {}) {
  const key = serviceKey();
  if (!key) return [];
  const url = `${SUPABASE_URL}/rest/v1/${table}?${new URLSearchParams(params)}`;
  try {
    const raw = execFileSync("curl", [
      "-s", "-H", `apikey: ${key}`, "-H", `Authorization: Bearer ${key}`, url,
    ], { encoding: "utf8", timeout });
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

/**
 * Today's plan from the trip database (bin/trip, lib/trip-db.mjs): the stops of
 * the trip day, with their times and places. Run as a child because this module
 * is synchronous. null when no trip covers the date or the read failed (the
 * error is recorded).
 */
function tripDbPlan(localDate, errors) {
  let out;
  try {
    out = JSON.parse(execFileSync(process.execPath, [installTools("bin", "trip"), "day", localDate, "--json"], { encoding: "utf8", timeout: 20000 }));
  } catch (e) {
    errors.push(`trip-db: ${String(e.stdout || e.message).slice(0, 200)}`);
    return null;
  }
  const day = (out.days || [])[0];
  if (!day) return null;
  return {
    date: day.date,
    area: day.city ?? null,
    title: day.title ?? null,
    source: "trip_db",
    tz: day.tz ?? null,
    stops: day.stops.filter((s) => !s.leg).slice(0, 12).map((s) => ({
      name: s.title,
      when: s.start ? `${s.start}${s.end ? `-${s.end}` : ""}` : null,
      kind: s.kind ?? null,
      note: s.why ? s.why.slice(0, 200) : null,
      lat: Array.isArray(s.latlng) ? Number(s.latlng[0]) : null,
      lon: Array.isArray(s.latlng) ? Number(s.latlng[1]) : null,
    })).filter((s) => s.name),
  };
}

/**
 * The user's own flights in the next days, with the airport side of each
 * ({ items, lines }). null when the trip database has no flight details or
 * can't be read: hum then has flights.json, as before.
 */
export function flightBrief(errors, run = (args) => execFileSync(process.execPath, args, { encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "pipe"] })) {
  try {
    const out = JSON.parse(run([installTools("bin", "trip"), "flights", "--days", "3", "--json"]));
    const mine = (out.flights || []).map((f, i) => ({ f, line: out.text?.[i] || "" })).filter((x) => x.f.travelling === true);
    return { items: mine.map((x) => x.f), lines: mine.map((x) => x.line) };
  } catch (e) {
    errors.push(`trip-flights: ${String(e.stdout || e.message).slice(0, 200)}`);
    return null;
  }
}

/** Today's agreed plan from trip_day_plans (trips planned before the trip database). */
function todaysPlan(localDate) {
  const rows = rest("trip_day_plans", { date: `eq.${localDate}`, limit: "1" });
  const row = rows[0];
  if (!row) return null;
  // The manifest carries the rendered stops; shapes have varied across
  // versions of the renderer, so take what is there and never assume.
  const m = row.manifest || {};
  const stops = Array.isArray(m.stops) ? m.stops
    : Array.isArray(m.blocks) ? m.blocks
    : Array.isArray(m) ? m : [];
  return {
    date: row.date,
    area: row.area ?? null,
    title: row.title ?? null,
    stops: stops.slice(0, 12).map((s) => ({
      name: s.name ?? s.title ?? s.place ?? null,
      when: s.when ?? s.time ?? s.start ?? null,
      kind: s.kind ?? s.type ?? null,
      note: typeof s.note === "string" ? s.note.slice(0, 200) : null,
      lat: Number.isFinite(Number(s.lat)) ? Number(s.lat) : null,
      lon: Number.isFinite(Number(s.lon ?? s.lng)) ? Number(s.lon ?? s.lng) : null,
    })).filter((s) => s.name),
  };
}

/**
 * The user's own recent messages, verbatim. Handed to the harvester's model as
 * raw text — this is the "mentioned it in passing" channel, and the whole
 * point is that no code here decides what any of it means.
 */
function recentChat(windowMin) {
  const since = new Date(Date.now() - windowMin * 60000).toISOString();
  const rows = rest("jori_messages", {
    role: "eq.user",
    created_at: `gte.${since}`,
    order: "created_at.desc",
    limit: "25",
    select: "created_at,content",
  });
  return rows
    .map((r) => ({ at: r.created_at, text: String(r.content || "").slice(0, 400) }))
    .filter((r) => r.text)
    .reverse();
}

/**
 * @param {object} opts
 *   @param {string} opts.localDate  YYYY-MM-DD in the user's current local tz
 *   @param {number} [opts.chatWindowMin]  how far back to read the user's messages
 */
export function buildIntent({ localDate, chatWindowMin = 240 } = {}) {
  const intent = { plan: null, flights: null, recent_chat: [], errors: [] };
  // The trip database first: it is the plan. trip_day_plans only for a date
  // no trip there covers.
  try { intent.plan = tripDbPlan(localDate, intent.errors) || todaysPlan(localDate); }
  catch (e) { intent.errors.push(`plan: ${e.message}`); }
  intent.flights = flightBrief(intent.errors);
  try { intent.recent_chat = recentChat(chatWindowMin); }
  catch (e) { intent.errors.push(`chat: ${e.message}`); }
  return intent;
}

export default { buildIntent };
