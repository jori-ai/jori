// guide-link.test.mjs — linking planned stops to guide entries (lib/guide-link.mjs)
// and reading the guide against the plan (lib/trip-guide.mjs pure half).
// Synthetic fixtures only. Run: node --test tests/guide-link.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { guideEntries, candidatesForDay, dayHash, linkPrompt, parseLinks, linkableStops, haversineM } from "../lib/guide-link.mjs";
import { aroundPoint, dayGuide, findGaps, gapsText, dayGuideText } from "../lib/trip-guide.mjs";

// A grid near 0,0: 0.001 deg of latitude is ~111 m.
const at = (dy, dx = 0) => [10 + dy * 0.001, 20 + dx * 0.001];
const E = (id, bucket, dy, extra = {}) => { const [lat, lon] = at(dy); return { id, name: id, lat, lon, why: `why ${id}`, ...extra, _b: bucket }; };
const structured = (list) => {
  const buckets = {};
  for (const e of list) { const { _b, ...rest } = e; (buckets[_b] ||= []).push(rest); }
  return { buckets };
};

const guide = guideEntries("town", structured([
  E("ms_temple", "must_see", 0),
  E("op_lane", "optional", 6),            // ~670 m from the temple stop
  E("op_far", "optional", 30),            // ~3.3 km
  E("fs_goose", "food_specialties", 20.5, { dish: "Roast goose", best_place: "Goose House" }),
  E("fs_far_dish", "food_specialties", 3, { dish: "Noodles" }), // 333 m from the temple: too far for a dish
  E("ms_done", "must_see", 1, { state: "done" }),
  E("ms_dup", "must_see", 2, { state: "duplicate" }),
]));

const day = {
  trip: "t1", date: "2027-01-02", city: "Town",
  stops: [
    { id: "2027-01-02-01", title: "Temple visit", kind: "sight", start: "09:00", end: "10:00", latlng: at(0), notes: [] },
    { leg: "walk 10 min" },
    { id: "2027-01-02-02", title: "Lunch at Goose House", kind: "lunch", start: "12:30", end: null, latlng: at(20.5), notes: [["Order", "roast goose"]] },
    { id: "2027-01-02-03", title: "Hotel check-in", kind: "hotel", start: "15:00", latlng: at(0), notes: [] },
    { id: "2027-01-02-04", title: "Night market", kind: "sight", start: "19:00", end: "21:00", latlng: at(21), notes: [] },
    { id: "2027-01-02-05", title: "Somewhere unpinned", kind: "sight", start: "22:00", notes: [] },
  ],
};

test("guide entries: one per id, duplicates dropped, dish fields kept", () => {
  const ids = guide.map((e) => e.id);
  assert.ok(!ids.includes("ms_dup"));
  assert.equal(new Set(ids).size, ids.length);
  const goose = guide.find((e) => e.id === "fs_goose");
  assert.equal(goose.dish, "Roast goose");
  assert.equal(goose.bucket, "food_specialties");
});

test("linkable stops skip legs and transport/lodging", () => {
  assert.deepEqual(linkableStops(day).map((s) => s.id), ["2027-01-02-01", "2027-01-02-02", "2027-01-02-04", "2027-01-02-05"]);
});

test("candidates by distance: dishes only at the table, nothing for a stop with no coordinates", () => {
  const c = candidatesForDay(day, guide);
  const by = Object.fromEntries(c.map((x) => [x.stop.id, x.near.map((n) => n.entry.id)]));
  assert.ok(by["2027-01-02-01"].includes("ms_temple"));
  assert.ok(by["2027-01-02-01"].includes("op_lane"));
  assert.ok(!by["2027-01-02-01"].includes("fs_far_dish"), "a dish 333 m away is not this stop's dish");
  assert.ok(!by["2027-01-02-01"].includes("op_far"));
  assert.ok(by["2027-01-02-02"].includes("fs_goose"));
  assert.equal(by["2027-01-02-05"], undefined);
});

test("hash changes when a stop or a candidate changes, not otherwise", () => {
  const c = candidatesForDay(day, guide);
  const h = dayHash(day, c);
  assert.equal(dayHash(structuredClone(day), candidatesForDay(day, guide)), h);
  const moved = structuredClone(day);
  moved.stops[0].title = "Temple and lane walk";
  assert.notEqual(dayHash(moved, candidatesForDay(moved, guide)), h);
  const g2 = guide.map((e) => (e.id === "op_lane" ? { ...e, name: "Renamed lane" } : e));
  assert.notEqual(dayHash(day, candidatesForDay(day, g2)), h);
});

test("prompt lists only each stop's own candidates; answer is checked against them", () => {
  const c = candidatesForDay(day, guide);
  const p = linkPrompt(day, c);
  assert.match(p, /STOP 2027-01-02-01: Temple visit/);
  assert.match(p, /entry town\/ms_temple/);
  const rows = parseLinks({ links: [
    { item_id: "2027-01-02-01", entry: "town/ms_temple", relation: "same", confidence: 0.95 },
    { item_id: "2027-01-02-01", entry: "town/fs_goose", relation: "dish_here", confidence: 0.9 }, // not this stop's candidate
    { item_id: "2027-01-02-02", entry: "town/fs_goose", relation: "dish_here", confidence: 0.85 },
    { item_id: "2027-01-02-01", entry: "town/op_lane", relation: "covers", confidence: 0.4 }, // below the floor
    { item_id: "2027-01-02-01", entry: "town/op_lane", relation: "dish_here", confidence: 0.9 }, // not a dish
    { item_id: "2027-01-02-01", entry: "town/ms_temple", relation: "bogus", confidence: 0.9 },
  ] }, c);
  assert.deepEqual(rows.map((r) => `${r.item_id} ${r.relation} ${r.entry_id}`).sort(), [
    "2027-01-02-01 same ms_temple",
    "2027-01-02-02 dish_here fs_goose",
  ]);
  assert.equal(parseLinks(null, c).length, 0);
});

const ctxFor = (links = []) => {
  const byItem = new Map(), byEntry = new Map();
  for (const l of links) {
    byItem.set(l.item_id, [...(byItem.get(l.item_id) || []), l]);
    byEntry.set(`${l.area}/${l.entry_id}`, [{ date: "2027-01-03", start: "10:00", title: "Planned later", item_id: l.item_id }]);
  }
  return { entries: guide, entryByKey: new Map(guide.map((e) => [`${e.area}/${e.id}`, e])), byItem, byEntry };
};

test("around a point: nearest first, done entries left out, planned ones say when", () => {
  const ctx = ctxFor([{ item_id: "x", area: "town", entry_id: "op_lane", relation: "same" }]);
  const list = aroundPoint(ctx, ...at(0), { radiusM: 800 });
  assert.deepEqual(list.map((e) => e.id), ["ms_temple", "fs_far_dish", "op_lane"]);
  assert.ok(!list.some((e) => e.id === "ms_done"));
  assert.equal(list.find((e) => e.id === "op_lane").planned[0].date, "2027-01-03");
});

test("day guide: linked entries per stop, near picks exclude linked and planned ones", () => {
  const ctx = ctxFor([{ item_id: "2027-01-02-01", area: "town", entry_id: "ms_temple", relation: "same" }]);
  const g = dayGuide(day, ctx);
  const temple = g.stops.find((s) => s.stop.id === "2027-01-02-01");
  assert.equal(temple.links[0].entry.id, "ms_temple");
  assert.ok(!temple.near.some((e) => e.id === "ms_temple"));
  const text = dayGuideText(g);
  assert.match(text, /FROM THE GUIDE \(suggestions, not planned\)/);
  assert.match(text, /is the guide's ms_temple/);
});

test("gaps: windows of 45+ min, soft when the stop before has no end, picks by detour", () => {
  const g = findGaps(day, ctxFor());
  // 10:00 → 12:30 (150 min) between temple and lunch; lunch has no end (75 min default) → 13:45 → 19:00.
  assert.equal(g[0].from, "10:00");
  assert.equal(g[0].to, "12:30");
  assert.equal(g[0].soft, false);
  assert.equal(g[1].from, "13:45");
  assert.equal(g[1].soft, true);
  // op_lane sits on the way from the temple (0) to lunch (20.5): no detour.
  assert.ok(g[0].picks.some((e) => e.id === "op_lane"));
  assert.ok(!g[0].picks.some((e) => e.id === "ms_done"));
  assert.match(gapsText("2027-01-02", g), /10:00-12:30 \(150 min\)/);
});

test("haversine sanity", () => {
  assert.ok(Math.abs(haversineM(...at(0), ...at(1)) - 111) <= 1);
});

test("a stop inside another's time doesn't open a false gap", () => {
  const d = {
    trip: "t1", date: "2027-01-04",
    stops: [
      { id: "a", title: "Market morning", kind: "sight", start: "09:30", end: "12:00", latlng: at(0), notes: [] },
      { id: "b", title: "One shop in the market", kind: "sight", start: "10:30", end: "11:15", notes: [] },
      { id: "c", title: "Lunch", kind: "lunch", start: "12:30", end: "13:30", latlng: at(1), notes: [] },
      { id: "d", title: "Tour", kind: "sight", start: "15:00", end: "17:00", latlng: at(2), notes: [] },
    ],
  };
  const g = findGaps(d, ctxFor());
  assert.deepEqual(g.map((x) => `${x.from}-${x.to}`), ["13:30-15:00"]);
  assert.equal(g[0].after.id, "c");
});

test("mainland map shift: a GPS stop matches its shifted guide place; Hong Kong stays plain", async () => {
  const { placeDistanceM, wgsToGcj, onMainland } = await import("../lib/guide-link.mjs");
  const gps = [22.5479, 114.0915]; // Shenzhen, plain GPS
  const shifted = wgsToGcj(...gps);
  assert.ok(haversineM(...gps, ...shifted) > 300, "the shift is several hundred metres");
  assert.ok(placeDistanceM(...gps, ...shifted) < 5);
  assert.ok(placeDistanceM(...shifted, ...shifted) < 5, "a stop already on the guide's datum still matches");
  assert.equal(onMainland(22.2848, 114.1503), false, "Hong Kong");
  assert.equal(onMainland(22.1987, 113.5439), false, "Macau");
  assert.equal(onMainland(48.85, 2.35), false, "Paris");
});

test("the Hong Kong / Shenzhen line", async () => {
  const { onMainland } = await import("../lib/guide-link.mjs");
  for (const [name, ll, main] of [
    ["Huaqiangbei", [22.5479, 114.0915], true], ["Shekou", [22.483, 113.912], true], ["Nanshan", [22.523, 113.918], true],
    ["Dapeng", [22.594, 114.514], true], ["Sham Shui Po", [22.330, 114.162], false], ["Sheung Wan", [22.286, 114.150], false],
    ["Tuen Mun", [22.391, 113.977], false], ["Sheung Shui", [22.501, 114.128], false], ["Lantau", [22.25, 113.90], false],
  ]) assert.equal(onMainland(...ll), main, name);
});
