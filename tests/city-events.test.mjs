// city-events.test.mjs — location-aware event discovery (lib/city-events/*):
// stays from the timeline, lead time, the city database (dedup, reported,
// 90-day retirement, failing sources retired), research dedup, collection and
// the per-stay report, which leaves out what a model places in another city.
// All metros and venues are synthetic; no network, no model.
// Run: node --test tests/city-events.test.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

const LOCAL = fs.mkdtempSync(path.join(os.tmpdir(), "city-events-test-"));
fs.mkdirSync(path.join(LOCAL, "config"));
fs.writeFileSync(path.join(LOCAL, "config", "venue-events.json"), JSON.stringify({ home_metro: "metro_home", metros: ["metro_home"] }));
fs.writeFileSync(path.join(LOCAL, "config", "city-events.json"), JSON.stringify({ delegate: { metro_home: "home-report" }, web_search: { max_searches: 3 } }));
process.env.JORI_LOCAL_DIR = LOCAL;
process.env.JORI_TZ = "UTC";
process.env.CITY_EVENTS_DB = path.join(LOCAL, "city-events.db");

const S = await import("../lib/city-events/stays.mjs");
const DB = await import("../lib/city-events/db.mjs");
const D = await import("../lib/city-events/discover.mjs");
const R = await import("../lib/city-events/run.mjs");

const TODAY = "2023-12-06";
const between = (d, a, b) => d >= a && d <= b;
// Timeline: city_a for a stretch, a short hop, home (unrecorded gap), far_city for a longer stretch.
const resolver = (d) => {
  if (between(d, "2023-12-16", "2023-12-24")) return { metro: "city_a", label: "City A" };
  if (between(d, "2023-12-25", "2023-12-26")) return { metro: "transit" };
  if (between(d, "2023-12-27", "2024-01-18")) return { metro: "far_city", label: "Far City" };
  if (between(d, "2024-01-19", "2024-01-22")) return { metro: "transit" };
  if (between(d, "2024-02-05", "2024-02-08")) return { metro: "short_trip" };
  if (between(d, "2024-03-04", "2024-03-13")) return { metro: null, ambiguous: true };
  return { metro: null };
};

test("stays: runs of a week or more; short trips and ambiguous days are not stays; a long transit gap is home", () => {
  const st = S.computeStays(resolver, { today: TODAY, home: "metro_home", horizon_days: 120, lookback_days: 30 });
  const byMetro = Object.fromEntries(st.map((s) => [s.metro + ":" + s.arrive, s]));
  assert.ok(byMetro["city_a:2023-12-16"]);
  assert.equal(byMetro["city_a:2023-12-16"].depart, "2023-12-24");
  assert.equal(byMetro["far_city:2023-12-27"].days, 23);
  assert.ok(!st.some((s) => s.metro === "short_trip"));
  // Home before city_a (unknown days = home), and the 4-day transit gap after far_city counts as home.
  const homes = st.filter((s) => s.metro === "metro_home");
  assert.ok(homes.some((s) => s.arrive <= TODAY && s.depart === "2023-12-15"));
  assert.ok(homes.some((s) => s.arrive === "2024-01-19"));
});

test("a stay is active from lead_days before arrival", () => {
  const s = { metro: "far_city", arrive: "2023-12-27", depart: "2024-01-18" };
  assert.equal(S.isActive(s, { today: "2023-11-21", lead_days: 35 }), false);
  assert.equal(S.isActive(s, { today: "2023-11-22", lead_days: 35 }), true);
  assert.equal(S.isActive(s, { today: "2024-01-18" }), true);
  assert.equal(S.isActive(s, { today: "2024-01-19" }), false);
  assert.equal(S.collectFrom(s, 35), "2023-11-22");
});

test("plan: delegated home, active and waiting stays", async () => {
  const stays = [
    { metro: "metro_home", arrive: "2023-11-05", depart: "2023-12-15", days: 41 },
    { metro: "city_a", arrive: "2023-12-16", depart: "2023-12-24", days: 9 },
    { metro: "far_city", arrive: "2024-03-04", depart: "2024-03-23", days: 20 },
  ];
  const p = await R.plan({ today: TODAY, stays });
  assert.deepEqual(p.map((s) => s.action), ["delegated", "active", "waiting"]);
  assert.match(p[2].why, /2024-01-29/);
});

test("db: events are kept once, reported once, and deleted 90 days after they pass", () => {
  const ev = (title, date) => ({ key: `${title}|${date}`, title, date, venue: "Hall", category: "music" });
  assert.deepEqual(DB.upsertEvents("dbcity", [ev("A", "2023-12-14"), ev("B", "2023-08-05")]), { added: 2, updated: 0 });
  assert.deepEqual(DB.upsertEvents("dbcity", [ev("A", "2023-12-14")]), { added: 0, updated: 1 });
  assert.equal(DB.markReported("dbcity", ["A|2023-12-14"], "x"), 1);
  assert.equal(DB.markReported("dbcity", ["A|2023-12-14"], "y"), 0);
  assert.equal(DB.eventsBetween("dbcity", "2023-12-05", "2024-01-04")[0].reported_in, "x");
  assert.equal(DB.retireEvents("2023-11-02"), 0); // B is 89 days past
  assert.equal(DB.retireEvents("2023-11-05"), 1);
});

test("db: a source that keeps failing, or keeps finding nothing, is retired and never re-added", () => {
  DB.upsertCity("srccity", { name: "Src" });
  DB.addSource("srccity", { kind: "guide", name: "G", url: "https://g.example/events" });
  const id = DB.sourcesFor("srccity")[0].id;
  DB.recordSourceRead(id, { ok: false, error: "HTTP 500" });
  DB.recordSourceRead(id, { ok: false, error: "HTTP 500" });
  assert.equal(DB.recordSourceRead(id, { ok: false, error: "HTTP 500" }).retired, true);
  assert.equal(DB.sourcesFor("srccity").length, 0);
  assert.equal(DB.addSource("srccity", { kind: "guide", name: "G", url: "https://g.example/events" }), false);
  assert.ok(DB.knownSourceKeys("srccity").has("g.example/events"));
});

test("discover: stores the city, dedups known pages, adds a Ticketmaster region only where it has listings", async () => {
  DB.addSource("far_city", { kind: "guide", name: "Old guide", url: "https://www.guide.example/listings/" }, { origin: "manual" });
  let asked = null;
  const run = async (o) => { asked = o; return {
    city: { name: "Far City", country: "CN", tz: "Asia/Shanghai", lat: 31.2, lng: 121.5 },
    guides: [{ name: "Guide again", url: "https://guide.example/listings", follow: "", language: "en" }, { name: "Expat guide", url: "https://expat.example/events", follow: "", language: "en" }],
    venues: [{ name: "Jazz Club", area: "Old Town", category: "jazz", home_url: "https://jazz.example", calendar_url: "https://jazz.example/schedule" },
      { name: "Opera House", area: "Centre", category: "classical", home_url: "https://opera.example", calendar_url: "" }],
    note: "Most listings are in Chinese.",
  }; };
  const res = await D.discoverCity("far_city", { label: "Far City", run, log: () => {} });
  assert.equal(res.added, 3);
  assert.equal(asked.webSearch, true);
  assert.match(asked.prompt, /Old guide/);
  const src = DB.sourcesFor("far_city");
  assert.ok(!src.some((s) => s.kind === "tm_region"));
  assert.equal(DB.getCity("far_city").tz, "Asia/Shanghai");
  const us = await D.discoverCity("city_a", { run: async () => ({ city: { name: "City A", country: "US", tz: "America/New_York", lat: 40.7, lng: -74 }, guides: [], venues: [], note: "" }), log: () => {} });
  assert.equal(us.added, 1);
  assert.equal(DB.sourcesFor("city_a")[0].config.latlong, "40.7000,-74.0000");
});

test("collect: reads the region feed, every page and one web search into the database; repeats stay one row", async () => {
  const stay = { metro: "far_city", arrive: "2023-12-27", depart: "2024-01-18" };
  const run = async (o) => o.webSearch
    ? { events: [{ title: "Opera Gala", date: "2024-01-04", time: "19:30", venue: "Opera House", area: "Centre", price: "¥380", url: "https://opera.example/gala", category: "classical" }] }
    : { events: [{ title: "Quartet Night", date: "2023-12-31", time: "21:00", venue: "", area: "", price: "", url: "", category: "music" },
      { title: "Past show", date: "2023-11-05", time: "", venue: "X", area: "", price: "", url: "", category: "music" }] };
  const read = async (url) => ({ text: `page ${url}`, links: [] });
  const res = await R.collectCity("far_city", { stay, today: TODAY, run, read, log: () => {}, apiKey: null });
  assert.equal(res.failed, 0);
  const evs = DB.eventsBetween("far_city", TODAY, "2024-01-18");
  assert.ok(evs.some((e) => e.title === "Opera Gala" && e.price_text === "¥380"));
  // A venue page's row with no venue takes the venue's name.
  assert.ok(evs.some((e) => e.title === "Quartet Night" && e.venue === "Jazz Club"));
  assert.ok(!evs.some((e) => e.title === "Past show"));
  const again = await R.collectCity("far_city", { stay, today: TODAY, run, read, log: () => {}, apiKey: null });
  assert.equal(again.added, 0);
});

test("report: only the stay's unsent events, marked sent afterwards; nothing twice", async () => {
  const stay = { metro: "far_city", arrive: "2023-12-27", depart: "2024-01-18" };
  let sent = null, seen = null;
  const judge = async (o) => {
    if (o.schema?.properties?.elsewhere) return { elsewhere: [] };
    seen = JSON.parse(o.prompt.split("Candidates:\n")[1]);
    return { picks: seen.map((c) => ({ id: c.id, section: c.allowed[0], why: "Good." })) };
  };
  const deps = { judge, availability: async () => new Map(), send: { email: (m) => { sent = m; }, label: async () => {}, pointer: () => {} } };
  const res = await R.reportStay(stay, { today: TODAY, log: () => {}, deps });
  assert.equal(res.sent, true);
  assert.match(sent.subject, /Far City, Dec 27 – Jan 18/);
  assert.match(sent.html, /You're in Far City/);
  assert.ok(seen.every((c) => c.date >= "2023-12-27"));
  const again = await R.reportStay(stay, { today: TODAY, log: () => {}, deps });
  assert.equal(again.picks, 0);
  assert.equal(again.reason, "no unsent events for the stay");
});

test("another city: what the model is sure is elsewhere is left out; an id it was not given climbs to the next rung; no answer keeps all", async () => {
  const rows = [
    { key: "k1", title: "Harbour Jazz", venue: "Pier Hall", area: "Old Town", url: "https://example.com/1" },
    { key: "k2", title: "Free Concert", venue: null, area: "District of Other City", url: "https://example.com/2" },
  ];
  const asked = [];
  const run = async (o) => {
    asked.push(o.model);
    assert.ok(o.system.includes("A district, neighbourhood or suburb of Far City is Far City"));
    const ids = o.prompt.split("\n").slice(1).map((l) => JSON.parse(l).id);
    assert.deepEqual(ids, ["e1", "e2"]);
    // The cheap rung cites an id it was not given; the next rung answers.
    return asked.length === 1 ? { elsewhere: [{ id: "e9", city: "?" }] } : { elsewhere: [{ id: "e2", city: "Other City" }] };
  };
  const away = await R.elsewhereEvents(rows, { cityName: "Far City", run, log: () => {} });
  assert.equal(asked.length, 2);
  assert.deepEqual([...away], [["k2", "Other City"]]);
  const none = await R.elsewhereEvents(rows, { cityName: "Far City", run: async () => { throw new Error("no model"); }, log: () => {} });
  assert.equal(none.size, 0, "fail open: kept");
});

test("report: an event in another city is not picked and stays unsent; the rest go out", async () => {
  const stay = { metro: "city_b", arrive: "2023-12-14", depart: "2023-12-24" };
  DB.upsertCity("city_b", { name: "City B" });
  DB.upsertEvents("city_b", [
    { key: "b1", title: "City B Strings", date: "2023-12-16", venue: "Hall B", url: "https://example.com/b1" },
    { key: "b2", title: "Neighbour Town Festival", date: "2023-12-17", venue: "", area: "Neighbour Town", url: "https://example.com/b2" },
  ]);
  let seen = null, sent = null;
  const judge = async (o) => {
    if (o.schema?.properties?.elsewhere) {
      const items = o.prompt.split("\n").slice(1).map((l) => JSON.parse(l));
      return { elsewhere: items.filter((x) => x.area === "Neighbour Town").map((x) => ({ id: x.id, city: "Neighbour Town" })) };
    }
    seen = JSON.parse(o.prompt.split("Candidates:\n")[1]);
    return { picks: seen.map((c) => ({ id: c.id, section: c.allowed[0], why: "Good." })) };
  };
  const logs = [];
  const deps = { judge, availability: async () => new Map(), send: { email: (m) => { sent = m; }, label: async () => {}, pointer: () => {} } };
  const res = await R.reportStay(stay, { today: TODAY, log: (l) => logs.push(l), deps });
  assert.equal(res.sent, true);
  assert.deepEqual(seen.map((c) => c.title), ["City B Strings"]);
  assert.ok(!sent.html.includes("Neighbour Town"));
  assert.ok(logs.some((l) => l.includes("left out 1 event(s) in another city: Neighbour Town Festival (Neighbour Town)")));
  assert.equal(DB.eventsBetween("city_b", "2023-12-14", "2023-12-24").find((e) => e.key === "b2").reported_at, null, "not marked sent");
});

test("tick: researches a new city, collects and reports an active stay; leaves the delegated one alone", async () => {
  const calls = [];
  const stays = [
    { metro: "metro_home", arrive: "2023-11-05", depart: "2023-12-15", days: 41 },
    { metro: "new_city", arrive: "2023-12-24", depart: "2024-01-03", days: 11 },
  ];
  const deps = {
    plan: (o) => R.plan({ ...o, stays }),
    discover: async (m) => { calls.push(`discover ${m}`); DB.upsertCity(m, { name: "New City", researched_at: new Date().toISOString() }); return { added: 0 }; },
    collect: async (m, o) => { calls.push(`collect ${m} ${o.full}`); return {}; },
    report: async (s) => { calls.push(`report ${s.metro}`); return { sent: true, picks: 1 }; },
    apiKey: null,
  };
  const res = await R.tick({ today: TODAY, log: () => {}, deps });
  assert.deepEqual(calls, ["discover new_city", "collect new_city true", "report new_city"]);
  assert.equal(res.results[0].action, "delegated");
  calls.length = 0;
  await R.tick({ today: "2023-12-08", log: () => {}, deps });
  // Two days later: no new research, only the Ticketmaster refresh, no report.
  assert.deepEqual(calls, ["collect new_city false"]);
  calls.length = 0;
  await R.tick({ today: "2023-12-13", log: () => {}, deps });
  assert.deepEqual(calls, ["collect new_city true", "report new_city"]);
});
