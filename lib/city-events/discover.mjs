// city-events/discover.mjs — research a city's event directory, once.
//
// The first time the user is going to stay somewhere, ONE model call with web
// search finds where that city's events are published: the event guides and
// listing sites (Time Out, the alt-weekly, the tourism board's calendar, the
// expat guide), and the venues that matter for the user's taste, each with the
// page that lists its upcoming shows. The answer goes into the city-events
// database (db.mjs) and is reused by every later stay; a refresh (every
// `refresh_days`, default 180) only ADDS what is new — a source already known,
// or one retired because it stopped working, is never added again.
//
// A Ticketmaster region feed is added when the country is one Ticketmaster's
// Discovery API covers (structured dates and prices, no model needed).
//
// Code decides nothing about meaning here: the model names the sources, code
// dedups them by URL and stores them.

import fs from "node:fs";
import path from "node:path";
import { judge, SONNET } from "../venue-events/watch.mjs";
import { REPO } from "../venue-events/fetchers.mjs";
import { addSource, getCity, knownSourceKeys, normUrl, upsertCity, sourcesFor } from "./db.mjs";

/** Countries Ticketmaster's Discovery API lists events for. */
export const TM_COUNTRIES = new Set(["US", "CA", "MX", "GB", "IE", "AU", "NZ", "DE", "NL", "BE", "ES", "AT", "CH", "DK", "NO", "SE", "FI", "PL", "CZ", "FR", "IT", "TR", "AE", "ZA"]);

const SCHEMA = {
  type: "object", additionalProperties: false, required: ["city", "guides", "venues", "note"],
  properties: {
    city: { type: "object", additionalProperties: false, required: ["name", "country", "tz", "lat", "lng"], properties: {
      name: { type: "string", description: "the city as people call it in English" },
      country: { type: "string", description: "ISO 3166-1 alpha-2 code" },
      tz: { type: "string", description: "IANA time zone" },
      lat: { type: "number" }, lng: { type: "number" },
    } },
    guides: { type: "array", description: "event guides and listing pages that list dated events for the whole city", items: {
      type: "object", additionalProperties: false, required: ["name", "url", "follow", "language"], properties: {
        name: { type: "string" },
        url: { type: "string", description: "the page that lists the dated events (not the site's home page)" },
        follow: { type: "string", description: "only for a weekly article whose URL changes each week: words that are always in the link to the current one, from the page at url; else empty" },
        language: { type: "string" },
      } } },
    venues: { type: "array", items: {
      type: "object", additionalProperties: false, required: ["name", "area", "category", "home_url", "calendar_url"], properties: {
        name: { type: "string" },
        area: { type: "string", description: "neighbourhood or district" },
        category: { type: "string", enum: ["music", "jazz", "classical", "comedy", "theater", "dance", "sports", "arts", "mixed"] },
        home_url: { type: "string" },
        calendar_url: { type: "string", description: "the venue's own page listing its upcoming events with dates; empty when it has none you saw" },
      } } },
    note: { type: "string", description: "one or two sentences on what you could not find, or what to know about this city's listings" },
  },
};

function readText(file) {
  if (!file) return "";
  try { return fs.readFileSync(path.isAbsolute(file) ? file : path.join(REPO, file), "utf8"); } catch { return ""; }
}

/**
 * Research (or refresh) one city's directory.
 *   metro   the travel timeline's metro key
 *   label   how the timeline names the place (a hint for the search)
 * → {added, known, city}
 */
export async function discoverCity(metro, { label = null, cfg = {}, run = judge, log = console.error, dryRun = false } = {}) {
  const known = sourcesFor(metro, { all: true });
  const taste = (cfg.profile_files || []).map(readText).filter(Boolean).join("\n\n---\n\n").slice(0, 12000);
  const max = cfg.discover_max_searches || 20;
  const already = known.length
    ? `\n\nAlready in the directory (do not list these again; look for what is missing):\n${known.map((s) => `- ${s.name} ${s.url}${s.status === "retired" ? " (stopped working)" : ""}`).join("\n")}`
    : "";
  const place = [label, metro].filter(Boolean).join(" / ");
  log(`[discover ${metro}] researching ${place}${known.length ? ` (refresh; ${known.length} known)` : ""}`);
  const res = await run({
    model: cfg.discover_model || SONNET, effort: "medium", webSearch: true, timeoutMs: 1200000,
    system: `You build a directory of where a city's upcoming events are published, for someone who will spend a week or more there and wants concerts, jazz, classical, comedy, theater, dance, festivals and the occasional big game or one-off. Use at most ${max} web searches. List only pages you saw in this session; never guess a URL. Prefer pages that list events with specific dates. Include sources in the local language when that is where the city's listings really are (for example a Chinese city's own ticketing or listings site next to its English-language expat guide).`,
    prompt: `City: ${place}.

Find:
1. guides: up to ${cfg.max_guides || 12} event guides, listing sites and calendars that cover the whole city (the local Time Out or equivalent, the alt-weekly or expat guide's "things to do this week", the tourism board's event calendar, a ticketing site's city page). Give the page that lists the events.
2. venues: up to ${cfg.max_venues || 30} venues that suit the taste below: concert halls, jazz and live-music clubs, comedy clubs, theaters and opera houses, the main arena. For each, the venue's own page listing its upcoming events (calendar_url), or empty when it has none.

The user's taste:
${taste || "(no profile: cover a broad mix of music, comedy, theater and classical)"}${already}`,
    schema: SCHEMA,
  });
  const c = res?.city || {};
  const keys = knownSourceKeys(metro);
  const fresh = [];
  const want = (kind, name, url) => {
    const k = url ? normUrl(url) : `${kind}|${String(name).toLowerCase()}`;
    if (!url || !/^https?:\/\//.test(url) || keys.has(k)) return false; // lang-regex-ok: URL scheme check
    keys.add(k);
    return true;
  };
  for (const g of res?.guides || []) {
    if (want("guide", g.name, g.url)) fresh.push({ kind: "guide", name: g.name, url: g.url, follow: g.follow || null, category: "mixed" });
  }
  for (const v of res?.venues || []) {
    if (v.calendar_url && want("venue", v.name, v.calendar_url)) fresh.push({ kind: "venue", name: v.name, url: v.calendar_url, home_url: v.home_url, area: v.area, category: v.category });
    // A venue with no calendar page is still worth knowing: the weekly web search covers it.
    else if (!v.calendar_url && !keys.has(`venue|${String(v.name).toLowerCase()}`)) {
      keys.add(`venue|${String(v.name).toLowerCase()}`);
      fresh.push({ kind: "venue", name: v.name, url: "", home_url: v.home_url, area: v.area, category: v.category });
    }
  }
  const country = String(c.country || "").toUpperCase();
  const tmCountries = new Set([...(cfg.tm_countries || TM_COUNTRIES)]);
  const hasTm = known.some((s) => s.kind === "tm_region");
  if (!hasTm && tmCountries.has(country) && Number.isFinite(c.lat) && Number.isFinite(c.lng)) {
    fresh.push({ kind: "tm_region", name: `Ticketmaster ${c.name || metro}`, url: `tm:${c.lat.toFixed(3)},${c.lng.toFixed(3)}`,
      config: { latlong: `${c.lat.toFixed(4)},${c.lng.toFixed(4)}`, radius: cfg.tm_radius_miles || 25 } });
  }
  if (dryRun) return { added: fresh.length, known: known.length, city: c, sources: fresh, note: res?.note || "" };

  const cur = getCity(metro);
  upsertCity(metro, {
    name: c.name || cur?.name || label || metro, country: country || cur?.country || "", tz: c.tz || cur?.tz || null,
    lat: Number.isFinite(c.lat) ? c.lat : cur?.lat ?? null, lng: Number.isFinite(c.lng) ? c.lng : cur?.lng ?? null,
    researched_at: new Date().toISOString(), research_note: res?.note || "",
  });
  let added = 0;
  for (const s of fresh) if (addSource(metro, s, { origin: "research" })) added++;
  log(`[discover ${metro}] ${added} new sources (${fresh.filter((s) => s.kind === "guide").length} guides, ${fresh.filter((s) => s.kind === "venue").length} venues${fresh.some((s) => s.kind === "tm_region") ? ", Ticketmaster region" : ""})`);
  return { added, known: known.length, city: getCity(metro), note: res?.note || "" };
}

/**
 * Seed a city's directory from an existing venue report (the South Florida
 * report's guides and venue calendars), so a city that already has a
 * hand-built directory is not researched from scratch.
 */
export function seedFromReport(metro, rc, { sourcesFiles = [], city = {} } = {}) {
  if (city && Object.keys(city).length) upsertCity(metro, { ...city });
  else if (!getCity(metro)) upsertCity(metro, { name: metro });
  let added = 0;
  for (const pg of rc.listing_pages || []) {
    if (addSource(metro, { kind: "guide", name: pg.label || pg.url, url: pg.url, follow: pg.follow || null, category: "mixed" }, { origin: "seed" })) added++;
  }
  const groups = new Set(rc.groups || []);
  for (const cat of sourcesFiles) {
    for (const s of cat.sources || []) {
      if (groups.size && !(s.groups || []).some((g) => groups.has(g))) continue;
      const url = s.url || s.page_url || (s.latlong ? `tm:${s.latlong}` : s.tm_venue_id ? `tm-venue:${s.tm_venue_id}` : "");
      // Kept for the record only (origin "seed"): venue-ingest keeps fetching
      // these for the report; the city-events collector reads only guides,
      // venues with a page and its own Ticketmaster region.
      if (addSource(metro, { kind: "feed", name: s.venue || s.key, url, category: s.category || "", config: { venue_events_key: s.key, kind: s.kind } }, { origin: "seed" })) added++;
    }
  }
  if (!getCity(metro)?.researched_at) upsertCity(metro, { researched_at: new Date().toISOString(), research_note: `seeded from report ${rc.name || ""}`.trim() });
  return added;
}
