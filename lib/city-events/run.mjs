// city-events/run.mjs — location-aware event discovery, one framework for
// every city the user stays in.
//
//   travel timeline → stays of a week or more (stays.mjs)
//     → a stay is ACTIVE from `lead_days` (default 35) before arrival to its
//       last day
//     → its city's directory is researched once (discover.mjs) and reused
//     → its sources are searched: the Ticketmaster region every run, the
//       guides' and venues' own pages and one capped web search every
//       `collect_every_days` (default 7) → the city-events database (db.mjs),
//       which keeps every event once
//     → a report of the stay's events not yet sent, every `report_every_days`
//       (default 7): the same picking and rendering as the weekly venue report
//       (venue-events/report.mjs), over the stay's dates only, after a model
//       leaves out the events whose venue or area is in another city
//       (elsewhereEvents: a city's guides list the cities around it too)
//     → events 90 days past are deleted
//
// A metro with its own hand-built weekly report (`delegate`: {metro: report
// name}, e.g. the home metro's) is left to that report: its directory can be
// seeded into the database, but this framework sends nothing for it.
//
// Config: agent/local/config/city-events.json (all optional; none = off)
//   enabled            false turns the tick off (default true once the file exists)
//   home_metro         the base (default venue-events home_metro)
//   min_stay_days 7 · lead_days 35 · horizon_days 180
//   collect_every_days 7 · report_every_days 7 · max_pages_per_collect 40
//   delegate           {metro: what covers it} — a metro with its own hand-built watches or report
//   profile_files[]    taste files for research and picking
//   system             the picking brief ({{profile}}, {{voice}}); a default is used
//   web_search         {max_searches} for the weekly search (default 10; 0 = none)
//   deliver            {subject, heading, pointer, push, also_to[]} — {city}, {from}, {to}, {date}
//   tm_countries[]     override the Ticketmaster country list
//   skip_metros[]      metros never worked on

import { createRequire } from "node:module";
import { addDays, todayLocal } from "../venue-events/normalize.mjs";
import { loadEnv } from "../tickets/config.mjs";
import { venueConfig } from "../venue-events/config.mjs";
import { judge, SONNET } from "../venue-events/watch.mjs";
import { fetchTm } from "../venue-events/fetchers.mjs";
import { runReport, readListingPage, pageText, EVENTS_SCHEMA, modelRows } from "../venue-events/report.mjs";
import * as DB from "./db.mjs";
import { stays as liveStays, isActive, collectFrom } from "./stays.mjs";
import { discoverCity } from "./discover.mjs";

const require = createRequire(import.meta.url);
const { localConfig } = require("../instance.cjs");
const { MODELS } = require("../models.cjs");

const DEFAULTS = {
  enabled: null, home_metro: null, min_stay_days: 7, lead_days: 35, horizon_days: 180,
  collect_every_days: 7, report_every_days: 7, max_pages_per_collect: 40, discover_refresh_days: 180,
  delegate: {}, skip_metros: [], profile_files: [], system: null, web_search: { max_searches: 10 }, deliver: {},
};

export function cityConfig() {
  const raw = localConfig("city-events", null);
  const cfg = { ...DEFAULTS, ...(raw || {}) };
  cfg.configured = !!raw;
  cfg.home_metro = cfg.home_metro || venueConfig().home_metro || null;
  return cfg;
}

const dayDiff = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400e3);
const daysSince = (iso, today) => (iso ? dayDiff(String(iso).slice(0, 10), today) : Infinity);
const fmt = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** The plan: every stay with what the framework does for it today. */
export async function plan({ cfg = cityConfig(), today = todayLocal(), stays = null } = {}) {
  const list = stays || await liveStays({ today, home: cfg.home_metro, min_days: cfg.min_stay_days, horizon_days: cfg.horizon_days });
  return list.map((s) => {
    const city = DB.getCity(s.metro);
    const rec = DB.getStay(DB.stayId(s));
    const base = { ...s, id: DB.stayId(s), city: city?.name || s.label || s.metro, collect_from: collectFrom(s, cfg.lead_days), researched: !!city?.researched_at, last_collect: rec?.last_collect || null, last_report: rec?.last_report || null };
    if ((cfg.skip_metros || []).includes(s.metro)) return { ...base, action: "skip", why: "listed in skip_metros" };
    if (cfg.delegate?.[s.metro]) return { ...base, action: "delegated", why: `covered by ${cfg.delegate[s.metro]}` };
    if (!isActive(s, { today, lead_days: cfg.lead_days })) return { ...base, action: "waiting", why: `collection starts ${base.collect_from}` };
    return { ...base, action: "active" };
  });
}

// ─── collect ───────────────────────────────────────────────────────────────

/** Search one city's sources into the database. → {added, updated, read, failed, retired} */
export async function collectCity(metro, { stay, cfg = cityConfig(), today = todayLocal(), full = true, run = judge, read = pageText, tm = fetchTm, apiKey = null, log = console.error } = {}) {
  const until = addDays(today, Math.min(cfg.horizon_days, Math.max(dayDiff(today, stay?.depart || today) + 1, 30)));
  const sources = DB.sourcesFor(metro);
  const out = { added: 0, updated: 0, read: 0, failed: 0, retired: [] };
  const store = (rows) => { const r = DB.upsertEvents(metro, rows.filter((e) => e.date && e.date >= today && e.date <= until)); out.added += r.added; out.updated += r.updated; return r; };
  const note = (s, res) => { if (res?.retired) { out.retired.push(s.name); log(`[collect ${metro}] retired ${s.name}: it stopped working`); } };

  // Ticketmaster region: structured, cheap — every run.
  for (const s of sources.filter((x) => x.kind === "tm_region")) {
    if (!apiKey) { log(`[collect ${metro}] no Ticketmaster key; ${s.name} skipped`); continue; }
    try {
      const rows = (await tm({ key: `city-${metro}-tm`, ...s.config, city: metro, horizon_days: dayDiff(today, until) }, { ref: today, apiKey, days: dayDiff(today, until) }))
        .map((e) => ({ ...e, city: metro }));
      store(rows); out.read++;
      note(s, DB.recordSourceRead(s.id, { ok: true, count: rows.length }));
    } catch (e) { out.failed++; note(s, DB.recordSourceRead(s.id, { ok: false, error: e.message })); log(`[collect ${metro}] ${s.name} failed: ${e.message}`); }
  }
  if (!full) return out;

  // The guides' and venues' own pages: one model read per page.
  const pages = sources.filter((x) => (x.kind === "guide" || x.kind === "venue") && x.url).slice(0, cfg.max_pages_per_collect);
  const one = async (s) => {
    try {
      const rows = await readListingPage({ url: s.url, label: s.name, follow: s.follow, venue: s.kind === "venue" ? s.name : null }, { today, until, run, read, metro, key: `city-${metro}-${s.id}`, cityName: DB.getCity(metro)?.name || metro });
      if (rows === null) throw new Error(`no link with "${s.follow}"`);
      store(rows.map((e) => ({ ...e, area: e.area || s.area || null }))); out.read++;
      note(s, DB.recordSourceRead(s.id, { ok: true, count: rows.length }));
      log(`[collect ${metro}] ${s.name}: ${rows.length} events`);
    } catch (e) {
      if (e?.fatal) throw e;
      out.failed++;
      note(s, DB.recordSourceRead(s.id, { ok: false, error: e.message }));
      log(`[collect ${metro}] ${s.name} failed: ${e.message}`);
    }
  };
  for (let i = 0; i < pages.length; i += 3) await Promise.all(pages.slice(i, i + 3).map(one));

  // One capped web search over the venues with no readable calendar and the city at large.
  const max = cfg.web_search?.max_searches ?? 10;
  if (max > 0) {
    const city = DB.getCity(metro);
    const noPage = sources.filter((x) => x.kind === "venue" && !x.url).map((x) => `- ${x.name}${x.area ? ` (${x.area})` : ""}`);
    try {
      const res = await run({
        model: SONNET, effort: "low", webSearch: true, timeoutMs: 900000,
        system: `You look up announced upcoming events in one city. Use at most ${max} web searches in total. Report only events you saw on a page in this session with a specific date and venue: never a guess, an estimated or past date, or an undated rumour. Give the event's booking page (or its own page) as url, and the price as the page states it, or empty.`,
        prompt: `Today is ${today}. City: ${city?.name || metro}${city?.country ? `, ${city.country}` : ""}. Find concerts, jazz, classical, comedy, theater, dance, festivals and notable one-off events from ${stay ? (stay.arrive > today ? stay.arrive : today) : today} through ${until}. Only events in ${city?.name || metro} or its suburbs: leave out events in any other city, even one nearby.${noPage.length ? `\nThese venues have no calendar page we can read; check them first:\n${noPage.join("\n")}` : ""}`,
        schema: EVENTS_SCHEMA,
      });
      const rows = modelRows(res?.events, { key: `city-${metro}-web`, city: metro }, today);
      store(rows); out.read++;
      log(`[collect ${metro}] web search: ${rows.length} events`);
    } catch (e) { if (e?.fatal) throw e; out.failed++; log(`[collect ${metro}] web search failed: ${e.message}`); }
  }
  return out;
}

// ─── another city ──────────────────────────────────────────────────────────
//
// A city's guides list the cities around it too, and a page read told to keep
// only the stay's city can still let one through: on 2026-12-05 a regional
// guide put a free concert in another city (its area named a district of that
// city, and the pick's own line said "check the location") into a stay's
// report. Whether an event's venue or area is in another city is a place
// judgment, so a model makes it (Rule #0b), never a pattern or a list of place
// names: one tool-less call per batch of the stay's unsent events, Haiku first
// and Sonnet when that answer fails (an error, or an id it was not given). It
// names only the events it is sure are elsewhere; one it cannot place is kept,
// and a batch no rung answers keeps every event (fail open).

const ELSEWHERE_BATCH = 120;
const ELSEWHERE_SCHEMA = { type: "object", additionalProperties: false, required: ["elsewhere"], properties: { elsewhere: { type: "array", items: {
  type: "object", additionalProperties: false, required: ["id", "city"],
  properties: { id: { type: "string", description: "the event's id exactly as given (e1, e2, ...)" }, city: { type: "string", description: "the city the event is in" } } } } } };

export function elsewhereSystem(cityName, country = "") {
  const where = country ? `${cityName}, ${country}` : cityName;
  return `You check the events collected for someone staying in ${where}. City guides and listing sites also list events in the cities around it. Name each event that takes place in a DIFFERENT city from ${cityName}: its venue, its area (a town, district or neighbourhood, in any language) or its title puts it in another city. A district, neighbourhood or suburb of ${cityName} is ${cityName}. Name an event only when you are sure it is elsewhere; one you cannot place is not named. An empty list is the usual answer.`;
}

/**
 * The events (store rows) a model is sure are in another city than the stay's.
 * → Map<event key, the city it named>; empty when it cannot tell (fail open).
 */
export async function elsewhereEvents(rows, { cityName, country = "", run = judge, log = console.error } = {}) {
  const out = new Map();
  if (!rows?.length || !cityName) return out;
  for (let i = 0; i < rows.length; i += ELSEWHERE_BATCH) {
    const batch = rows.slice(i, i + ELSEWHERE_BATCH);
    const items = batch.map((e, k) => ({ id: `e${k + 1}`, title: String(e.title || "").slice(0, 160), venue: e.venue || "", area: e.area || "", url: e.url || "",
      ...(e.description ? { about: String(e.description).slice(0, 200) } : {}) }));
    const byId = new Map(items.map((x, k) => [x.id, batch[k]]));
    let list = null;
    const errors = [];
    for (const model of [MODELS.haiku, SONNET]) {
      try {
        const res = await run({ model, effort: "low", timeoutMs: 180000, system: elsewhereSystem(cityName, country), schema: ELSEWHERE_SCHEMA,
          prompt: `Events:\n${items.map((x) => JSON.stringify(x)).join("\n")}` });
        const got = Array.isArray(res?.elsewhere) ? res.elsewhere : null;
        const bad = got ? got.find((x) => !x || !byId.has(x.id)) : null;
        if (!got || bad !== undefined) { errors.push(`${model}: ${got ? `an id it was not given (${bad?.id})` : "no list"}`); continue; }
        list = got;
        break;
      } catch (e) { errors.push(`${model}: ${String(e?.message || e).slice(0, 120)}`); }
    }
    if (!list) { log(`[elsewhere ${cityName}] could not tell which events are in another city; kept all ${batch.length} (${errors.join("; ")})`); continue; }
    for (const x of list) out.set(byId.get(x.id).key, String(x.city || "").trim().slice(0, 80) || "another city");
  }
  return out;
}

// ─── report ────────────────────────────────────────────────────────────────

const DEFAULT_SYSTEM = `You pick, for someone spending a stretch of days in a city, the events during their stay they would most want to know about, from a list collected from the city's venues and event guides.

{{profile}}

{{voice}}`;

/** The report config for one stay (venue-events/report.mjs shape). */
export function stayReportConfig(stay, cityName, cfg = cityConfig(), today = todayLocal()) {
  const d = cfg.deliver || {};
  const from = stay.arrive > today ? stay.arrive : today;
  const vars = { city: cityName, from: fmt(from), to: fmt(stay.depart) };
  const sub = (t) => String(t).replace(/\{(city|from|to)\}/g, (m, k) => vars[k]); // lang-regex-ok: our own template placeholders
  const home = stay.metro === cfg.home_metro;
  return {
    name: `city-${stay.metro}`,
    metro: stay.metro,
    groups: [`city:${stay.metro}`],
    profile_files: cfg.profile_files || [],
    system: cfg.system || DEFAULT_SYSTEM,
    windows: { week: 7, month: 30, ahead_from: 31, ahead_to: cfg.horizon_days, free_to: 60, new_since_days: 3650 },
    max_per_section: { week: 10, month: 12, ahead: 12, free: 8, ...(cfg.max_per_section || {}) },
    max_candidates: cfg.max_candidates || 600,
    sections: home ? {} : { week: "This week", month: `Coming up in ${cityName}`, ahead: `Later in your stay`, free: "Free events and festivals" },
    away_note: false,
    intro: home ? "" : `You're in ${cityName} ${vars.from} – ${vars.to}. These are picked from its venues and event guides; each event is listed once.`,
    state_file: `data/city-events/${stay.metro}-report.json`,
    deliver: {
      subject: sub(d.subject || (home ? "What's on in {city} — {date}" : "{city}, {from} – {to}: events during your stay")),
      heading: sub(d.heading || (home ? "What's on in {city}" : "{city}: events during your stay, {from} – {to}")),
      pointer: d.pointer === false ? null : sub(d.pointer || "Your {city} events email is in: {summary}."),
      push: sub(d.push || ""),
      intent: `city-events-${stay.metro}`,
      also_to: d.also_to || [],
    },
  };
}

/** Report one stay's unsent events. → runReport's result */
export async function reportStay(stay, { cfg = cityConfig(), today = todayLocal(), dryRun = false, log = console.error, deps = {} } = {}) {
  const city = DB.getCity(stay.metro);
  const name = city?.name || stay.label || stay.metro;
  const from = stay.arrive > today ? stay.arrive : today;
  let rows = DB.eventsBetween(stay.metro, from, stay.depart).filter((e) => !e.reported_at);
  if (!rows.length) return { picks: 0, reason: "no unsent events for the stay" };
  // An event in another city is not the stay's, whichever guide listed it.
  const away = await (deps.elsewhere || elsewhereEvents)(rows, { cityName: name, country: city?.country || "", run: deps.judge || judge, log });
  if (away.size) {
    log(`[report ${stay.metro}] left out ${away.size} event(s) in another city: ${rows.filter((e) => away.has(e.key)).map((e) => `${e.title} (${away.get(e.key)})`).join("; ").slice(0, 600)}`);
    rows = rows.filter((e) => !away.has(e.key));
    if (!rows.length) return { picks: 0, reason: "every unsent event is in another city", elsewhere: away.size };
  }
  const store = { updated_at: new Date().toISOString(), sources: {}, events: Object.fromEntries(rows.map((e) => [e.key, e])) };
  const inStay = async (dates) => new Map(dates.map((d) => [d, d >= from && d <= stay.depart]));
  const rc = stayReportConfig(stay, name, cfg, today);
  const res = await runReport(rc.name, rc, { dryRun, log, deps: { store, presence: inStay, today, ...deps } });
  if (res.sent && res.keys?.length) DB.markReported(stay.metro, res.keys, `${DB.stayId(stay)}@${today}`);
  return res;
}

// ─── tick ──────────────────────────────────────────────────────────────────

/**
 * The daily run: for every active stay, research its city if needed, collect,
 * and report when due. Then retire past events. → [{stay, ...what happened}]
 */
export async function tick({ cfg = cityConfig(), today = todayLocal(), dryRun = false, log = console.error, only = null, deps = {} } = {}) {
  if (cfg.enabled === false) return { off: true, reason: "city-events.json enabled: false" };
  if (!cfg.configured) return { off: true, reason: "no agent/local/config/city-events.json" };
  const p = await (deps.plan || plan)({ cfg, today });
  const results = [];
  for (const s of p) {
    if (only && s.metro !== only) continue;
    if (s.action !== "active") { results.push({ stay: s.id, action: s.action, why: s.why }); continue; }
    const r = { stay: s.id, city: s.city, action: "active" };
    const rec = DB.getStay(s.id) || DB.touchStay(s, { first_active: today });
    if (!rec.first_active) DB.touchStay(s, { first_active: today });
    try {
      const city = DB.getCity(s.metro);
      if (!city?.researched_at || daysSince(city.researched_at, today) >= cfg.discover_refresh_days) {
        if (dryRun) r.discover = "would research the city's venues and guides";
        else r.discover = await (deps.discover || discoverCity)(s.metro, { label: s.label, cfg, log });
      }
      const full = daysSince(rec.last_collect, today) >= cfg.collect_every_days;
      if (!dryRun || deps.allowCollectInDryRun) {
        r.collect = await (deps.collect || collectCity)(s.metro, { stay: s, cfg, today, full, log, apiKey: deps.apiKey ?? tmKey() });
        if (full && !dryRun) DB.touchStay(s, { last_collect: today });
      } else r.collect = full ? "would read every source" : "would read the Ticketmaster region";
      if (daysSince(rec.last_report, today) >= cfg.report_every_days) {
        r.report = await (deps.report || reportStay)(s, { cfg, today, dryRun, log });
        if (r.report?.sent) DB.touchStay(s, { last_report: today, reports: (DB.getStay(s.id)?.reports || 0) + 1 });
        if (r.report?.html) delete r.report.html;
      }
    } catch (e) {
      r.error = e.message;
      log(`[city-events ${s.metro}] FAILED: ${e.stack || e}`);
      if (e.fatal) { results.push(r); throw Object.assign(e, { results }); }
    }
    results.push(r);
  }
  if (!dryRun) {
    const gone = DB.retireEvents(today);
    if (gone) log(`[city-events] retired ${gone} events more than ${DB.RETIRE_AFTER_DAYS} days past`);
  }
  return { results };
}

export function tmKey() {
  loadEnv();
  return process.env.TICKETMASTER_CONSUMER_KEY || process.env.TICKETMASTER_API_KEY || null;
}
