// A pickup stop: the user drove from the overnight place to a terminal
// to pick someone up and was back soon after. The phone, in driving mode,
// saw the drive only every few minutes; one fix stood close to the terminal.
// The user's correction: the day was missing the pickup. Two defects kept it out of the day:
//   1. the base-to-base excursion pass titled the long drive "Walk to ..."
//      whenever the map-matcher answered (it had a floor on pace, no ceiling);
//   2. a place saved with the user's window (`location-confirm save-at`) never
//      became a stop where no visit row or dwell existed for it to name.
// Places are synthetic (tests/fixtures/fake-geo.mjs) with a similar geometry.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { detectExcursions } = require(path.join(ROOT, "lib/day-excursions.js"));
const { addSavedAtStops } = require(path.join(ROOT, "lib/resolve-day.js"))._internal;
const { at: fakeAt } = await import(path.join(ROOT, "tests/fixtures/fake-geo.mjs"));
const LL = (e, n) => { const p = fakeAt(e, n); return { lat: p.lat, lon: p.lon }; };
const PT = (e, n) => { const p = fakeAt(e, n); return [p.lat, p.lon]; };

const U = (hms) => Date.parse(`2023-10-20T${hms}Z`);   // local = UTC+3
const FLAT = { ...LL(0, 0) };
const T3 = { ...LL(4125.23, 10742.70) };

function flat(id, from, to, source = "user_confirmed") {
  return { id, start: from, end: to, start_ts_ms: U(from), end_ts_ms: U(to),
           duration_min: Math.round((U(to) - U(from)) / 60000), ...FLAT,
           place: { name: "The rented flat", source, confidence: 1 }, companions: [], photos: [] };
}

const DRIVE_PATH = { segments: [{ kind: "observed", start_ms: U("01:54:00"), end_ms: U("02:50:00"), legs: [
  { t0: U("01:54:00"), t1: U("02:24:47"), lat0: FLAT.lat, lon0: FLAT.lon, lat1: T3.lat, lon1: T3.lon, m: 17400 },
  { t0: U("02:24:47"), t1: U("02:50:00"), lat0: T3.lat, lon0: T3.lon, lat1: FLAT.lat, lon1: FLAT.lon, m: 17500 },
] }] };
const OPTS = { resolvePoint: () => ({ neighborhood: "Airport City" }), features: async () => [] };

test("a driven base-to-base stretch is not a walk block", async () => {
  const stops = [flat("s-1", "00:00:00", "01:54:00", "confirmed_stop"), flat("s-2", "02:50:00", "07:30:00")];
  const { stops: out, excursions } = await detectExcursions(stops, DRIVE_PATH, OPTS);
  assert.equal(out.filter(s => s.excursion).length, 0);
  assert.equal(excursions[0].emitted, false);
  assert.match(excursions[0].reason, /^driven at 37\.\d km\/h/);
});

test("JORI_EXCURSION_DRIVES=1 restores the block", async () => {
  const stops = [flat("s-1", "00:00:00", "01:54:00", "confirmed_stop"), flat("s-2", "02:50:00", "07:30:00")];
  process.env.JORI_EXCURSION_DRIVES = "1";
  try {
    const { stops: out } = await detectExcursions(stops, DRIVE_PATH, OPTS);
    assert.equal(out.filter(s => s.excursion).length, 1);
  } finally { delete process.env.JORI_EXCURSION_DRIVES; }
});

const DAY_FROM = Date.parse("2023-10-19T21:00:00Z"), DAY_TO = Date.parse("2023-10-20T21:00:00Z");
const entry = (ask_id, name, from, to, at = T3) => ({ ask_id, name, centroid: { ...at },
  source: "user_stated_at", stop_window: { start: `2023-10-20T${from}+00:00`, end: `2023-10-20T${to}+00:00` } });

test("a place the user named for a window the phone never paused in becomes a stop", () => {
  const stops = [flat("s-1", "01:39:36", "01:54:10"), flat("s-2", "02:50:30", "07:30:00")];
  const added = addSavedAtStops(stops, [entry("lc-at-20231021-090000", "Example Airport", "02:13:16", "02:29:48")], DAY_FROM, DAY_TO);
  assert.equal(added.length, 1);
  assert.deepEqual(stops.map(s => s.place.name), ["The rented flat", "Example Airport", "The rented flat"]);
  const a = stops[1];
  assert.equal(a.place.source, "user_confirmed");
  assert.equal(a.from_confirmed_visit, true, "photos taken there can be reclaimed onto it");
  assert.equal(a.from_saved_at, "lc-at-20231021-090000");
  assert.equal(a.duration_min, 17);
});

test("only save-at entries with a window, never over a stop", () => {
  const stops = [flat("s-1", "01:39:36", "01:54:10"), flat("s-2", "02:50:30", "07:30:00")];
  const added = addSavedAtStops(stops, [
    entry("lc-direct-20231020-150311", "Example Airport", "02:13:16", "02:29:48"),   // a card / live answer
    entry("lc-at-20231021-090002", "Café", "02:41:00", "03:01:00", FLAT),                // overlaps the flat
    { ask_id: "lc-at-20231021-090003", name: "No window", centroid: { ...T3 } },
  ], DAY_FROM, DAY_TO);
  assert.equal(added.length, 0);
  assert.equal(stops.length, 2);
});

test("a short stop the user named is a stop; a sliver the day's edge cut off is not", () => {
  // A gas stop the user described and saved for an 8-minute window was dropped
  // for being short, after the user had said the gas stop was part of the drive.
  const stops = [flat("s-1", "01:39:36", "01:54:10"), flat("s-2", "02:50:30", "07:30:00")];
  const added = addSavedAtStops(stops, [
    entry("lc-at-20231021-090001", "Gas station", "02:31:00", "02:36:00"),
    entry("lc-at-20231021-090008", "Late snack", "21:06:00", "21:16:00"),   // 5 of its 10 minutes are this day's
  ], DAY_FROM, DAY_TO);
  assert.deepEqual(added.map(a => a.name), ["Gas station"]);
  assert.deepEqual(stops.map(s => s.place.name), ["The rented flat", "Gas station", "The rented flat"]);
  assert.equal(stops[1].duration_min, 5);
});

test("a window running past the day is cut at the day's edge", () => {
  const stops = [flat("s-1", "01:39:36", "01:54:10")];
  const added = addSavedAtStops(stops, [entry("lc-at-20231021-090004", "Late place", "20:41:00", "22:41:00")], DAY_FROM, DAY_TO);
  assert.equal(added.length, 1);
  assert.equal(stops[1].end_ts_ms, DAY_TO);
});

test("JORI_SAVED_AT_STOPS=0 adds nothing", () => {
  const stops = [flat("s-1", "01:39:36", "01:54:10")];
  process.env.JORI_SAVED_AT_STOPS = "0";
  try {
    assert.equal(addSavedAtStops(stops, [entry("lc-at-20231021-090005", "Example Airport", "02:13:16", "02:29:48")], DAY_FROM, DAY_TO).length, 0);
  } finally { delete process.env.JORI_SAVED_AT_STOPS; }
});

test("the people the user's words put there ride onto the stop", () => {
  const stops = [flat("s-1", "01:39:36", "01:54:10"), flat("s-2", "02:50:30", "07:30:00")];
  addSavedAtStops(stops, [{ ...entry("lc-at-20231021-090006", "Example Airport", "02:13:16", "02:29:48"), companions: ["Alex"] }], DAY_FROM, DAY_TO);
  assert.deepEqual(stops[1].companions, ["Alex"]);
  assert.equal(stops[1].id, "s-20231020-a1");
});

test("a stop for the same visit is the user's answer about it, never overwritten by another place", () => {
  // A dinner: the spine's stop, named by the 30 m rung from the
  // entry the user's Maps link made; it read as a past-day match.
  const GRILL = { ...LL(220.30, -89.71) };
  const dinner = { id: "s-p1", start: "20:38", end: "21:53", start_ts_ms: U("17:38:00"), end_ts_ms: U("18:53:40"),
    duration_min: 76, ...LL(216.39, -84.51), place: { name: "Example Grill", source: "confirmed_stop", confidence: 0.95 }, companions: [] };
  const morning = flat("s-2", "02:50:30", "11:31:00");
  const stops = [morning, dinner];
  const added = addSavedAtStops(stops, [
    entry("lc-at-20231021-072855", "Example Grill", "17:49:25", "18:53:40", GRILL),
    entry("lc-at-20231021-090007", "Café Example", "07:29:57", "08:08:21", { ...LL(55.59, 57.77) }),  // inside the flat's long stay
  ], DAY_FROM, DAY_TO);
  assert.equal(stops.length, 2, "nothing added");
  assert.equal(dinner.place.source, "user_confirmed");
  assert.equal(morning.place.name, "The rented flat", "a short entry inside a long stay elsewhere does not rename it");
  assert.deepEqual(added.map(a => [a.id, a.same_visit]), [["s-p1", true]]);
});

// A morning coffee with companions, then a long walk along the shore. Every fix
// during the coffee sat within 4 m of the café, but the overnight row,
// confirmed by the user as the night's stay, ran past it and the café had no
// stop of its own.
const D18_FROM = Date.parse("2023-10-21T21:00:00Z"), D18_TO = Date.parse("2023-10-22T21:00:00Z");
const U18 = (hms) => Date.parse(`2023-10-22T${hms}Z`);
const CAFE_AT = { ...LL(47.58, 48.63) };
const cafeEntry = { ask_id: "lc-at-20231023-011500", name: "Café Example", centroid: { ...CAFE_AT },
  source: "user_stated_at", companions: ["Sam", "Max"],
  stop_window: { start: "2023-10-22T06:11:33+00:00", end: "2023-10-22T07:07:00+00:00" } };
function morning() {
  const night = { id: "s-20231022-1", start: "00:00", end: "10:07", start_ts_ms: D18_FROM, end_ts_ms: U18("07:07:46"),
    duration_min: 597, ...LL(21.69, -3.25),
    place: { name: "The rented flat", source: "user_confirmed", confidence: 1 }, companions: [],
    photos: [{ uuid: "p-night", ts: "2023-10-22T03:00:00Z" }, { uuid: "p-cafe", ts: "2023-10-22T06:41:00Z" }] };
  const walk = { id: "s-20231022-1-loop", start_ts_ms: U18("07:07:46"), end_ts_ms: U18("07:48:00"), ...LL(531.69, -291.39),
    place: { name: "Walk along the beach", source: "excursion" }, excursion: { away_m: 651 }, companions: [], photos: [] };
  return [night, walk];
}
const cafeFixes = ["06:11:33", "06:35:47", "06:42:10", "06:49:03", "06:58:38", "07:00:53"]
  .map(t => ({ ts: U18(t), ...LL(53.82, 42.80), acc: 8 }));

test("the user's café inside the flat's overnight stay is cut out of it when the fixes sit at the café", () => {
  const stops = morning();
  const added = addSavedAtStops(stops, [cafeEntry], D18_FROM, D18_TO,
    [{ ts: U18("05:02:49"), ...LL(7.77, -2.68), acc: 14 }, ...cafeFixes]);
  assert.equal(added.length, 1);
  assert.deepEqual(added[0].cut_from && added[0].cut_from.id, "s-20231022-1");
  assert.deepEqual(stops.map(s => [s.id, s.place.name, s.start_ts_ms, s.end_ts_ms]), [
    ["s-20231022-1", "The rented flat", D18_FROM, U18("06:11:33")],
    ["s-20231022-a1", "Café Example", U18("06:11:33"), U18("07:07:00")],
    ["s-20231022-1-loop", "Walk along the beach", U18("07:07:46"), U18("07:48:00")],
  ], "the 46-second tail at the flat is a moment at the door and goes");
  assert.deepEqual(stops[1].companions, ["Sam", "Max"]);
  assert.equal(stops[1].place.source, "user_confirmed");
  assert.deepEqual(stops[0].photos.map(p => p.uuid), ["p-night"]);
  assert.deepEqual(stops[1].photos.map(p => p.uuid), ["p-cafe"], "a photo taken in the user's window goes with it");
});

test("without fixes at the user's place, the stop that claims the window keeps it", () => {
  for (const pings of [null, [], [{ ts: U18("06:21:00"), ...LL(7.77, -2.68), acc: 10 },
                                  { ts: U18("06:51:00"), ...LL(7.43, -2.72), acc: 10 }]]) {
    const stops = morning();
    assert.equal(addSavedAtStops(stops, [cafeEntry], D18_FROM, D18_TO, pings).length, 0);
    assert.deepEqual(stops.map(s => s.id), ["s-20231022-1", "s-20231022-1-loop"]);
  }
});

// A coffee with no fix inside it at all, a still phone; the only
// fixes were two at its end, 36-46 m from the café on the way out.
test("a silent window is carved when the first fixes after it sit at the user's place", () => {
  const stops = morning();
  const leaving = [{ ts: U18("07:07:06"), ...LL(81.78, 9.32), acc: 10 },
                   { ts: U18("07:07:11"), ...LL(72.54, 32.42), acc: 10 }];
  const added = addSavedAtStops(stops, [cafeEntry], D18_FROM, D18_TO,
    [{ ts: U18("05:02:49"), ...LL(7.77, -2.68), acc: 14 }, ...leaving]);
  assert.equal(added.length, 1);
  assert.equal(added[0].cut_from && added[0].cut_from.id, "s-20231022-1");
  assert.deepEqual(stops.map(s => s.place.name).slice(0, 2), ["The rented flat", "Café Example"]);
});

test("a silent window stays with the stop that claims it when the next fixes are elsewhere or late", () => {
  for (const after of [
    [{ ts: U18("07:07:06"), ...LL(7.77, -2.68), acc: 10 }, { ts: U18("07:07:30"), ...LL(7.43, -2.72), acc: 10 }],
    [{ ts: U18("07:16:00"), ...LL(53.82, 42.80), acc: 8 }, { ts: U18("07:17:00"), ...LL(53.82, 42.80), acc: 8 }],
  ]) {
    const stops = morning();
    assert.equal(addSavedAtStops(stops, [cafeEntry], D18_FROM, D18_TO, after).length, 0);
  }
});

test("JORI_SAVED_AT_CARVE=0 leaves a claimed window alone", () => {
  const stops = morning();
  process.env.JORI_SAVED_AT_CARVE = "0";
  try {
    assert.equal(addSavedAtStops(stops, [cafeEntry], D18_FROM, D18_TO, cafeFixes).length, 0);
    assert.equal(stops.length, 2);
  } finally { delete process.env.JORI_SAVED_AT_CARVE; }
});

test("a piece left after the cut whose own fixes are all elsewhere is not time at the flat", () => {
  // The flat's row really ran to 10:17; its last ten minutes were the walk out
  // (every fix 200-420 m off), and a "flat" stop there made the walk read as an arrival.
  const [night] = morning();
  night.end_ts_ms = U18("07:17:00");
  night.photos.push({ uuid: "p-beach", ts: "2023-10-22T07:24:03Z" });
  const stops = [night];
  const walkingOut = [["07:08:00", ...PT(268.18, -175.65)], ["07:12:19", ...PT(328.39, -182.22)], ["07:15:16", ...PT(422.40, -254.97)]]
    .map(([t, lat, lon]) => ({ ts: U18(t), lat, lon, acc: 20 }));
  addSavedAtStops(stops, [cafeEntry], D18_FROM, D18_TO,
    [{ ts: U18("05:02:49"), ...LL(7.77, -2.68), acc: 14 }, ...cafeFixes, ...walkingOut]);
  assert.deepEqual(stops.map(s => [s.place.name, s.start_ts_ms, s.end_ts_ms]), [
    ["The rented flat", D18_FROM, U18("06:11:33")],
    ["Café Example", U18("06:11:33"), U18("07:07:00")],
  ]);
  assert.deepEqual(stops[1].photos.map(p => p.uuid), ["p-cafe", "p-beach"],
    "a photo after the window goes to the nearest stop, so the walk built later can take it");
});

// A second place the user named inside a longer stop confirmed at another place
// (a store across the street, "after the market"). The cut needs the fixes of the
// user's window at the named place; a still phone inside a store left one, a photo
// the user took, 30 m from the place and 43 m from the stop's own point. One
// camera fix at the user's place is enough; one GPS fix is not.
const UPC = (hms) => Date.parse(`2023-11-17T${hms}Z`);
const PC_FROM = UPC("00:00:00"), PC_TO = UPC("23:59:59");
const PC_MARKET = { ...LL(0, 0) };
const PC_SHOP = { ...LL(-33.46, 29.64) };
const PC_SHOP_PHOTO = LL(-37.83, 1.73);     // nearer the shop than the market
const PC_MARKET_PHOTO = LL(8.68, 0.24);       // nearer the market than the shop
function pcMarket() {
  return { id: "s-20231117-5", start: "18:37", end: "19:28", start_ts_ms: UPC("18:37:34"), end_ts_ms: UPC("19:28:00"),
    duration_min: 50, ...PC_MARKET, place: { name: "Holiday Market", source: "user_confirmed", confidence: 1 },
    companions: ["Pat"], photos: [{ uuid: "p-market", ts: "2023-11-17T18:55:15Z" }, { uuid: "p-shop", ts: "2023-11-17T19:09:49Z" }] };
}
const pcShopEntry = {
  ask_id: "lc-at-20231118-094857", name: "Grocery Example", source: "user_stated_at", companions: ["Pat"],
  centroid: PC_SHOP, stop_window: { start: "2023-11-17T19:09:00Z", end: "2023-11-17T19:24:00Z", duration_min: 15 },
};
const pcMarketPings = [
  { ts: UPC("18:37:34"), ...PC_MARKET, acc: 39, kind: "visit" },
  { ts: UPC("18:42:11"), ...LL(6.12, -1.54), acc: 5, kind: "visit" },
  { ts: UPC("18:55:15"), ...LL(68.03, -67.42), acc: null, kind: "photo" },
];
const pcPhoto = (where = PC_SHOP_PHOTO) => ({ ts: UPC("19:09:49"), ...where, acc: null, kind: "photo" });

test("a single camera fix at the user's place cuts the long stop around the user's window", () => {
  const stops = [pcMarket()];
  const added = addSavedAtStops(stops, [pcShopEntry], PC_FROM, PC_TO, [...pcMarketPings, pcPhoto()]);
  assert.equal(added.length, 1);
  assert.equal(added[0].cut_from && added[0].cut_from.id, "s-20231117-5");
  assert.deepEqual(stops.map(s => [s.place.name, s.start_ts_ms, s.end_ts_ms]), [
    ["Holiday Market", UPC("18:37:34"), UPC("19:09:00")],
    ["Grocery Example", UPC("19:09:00"), UPC("19:24:00")],
  ], "the tail under ten minutes is a moment at the door and goes");
  assert.equal(stops[1].place.source, "user_confirmed");
  assert.deepEqual(stops[1].companions, ["Pat"]);
  assert.deepEqual(stops[0].photos.map(p => p.uuid), ["p-market"]);
  assert.deepEqual(stops[1].photos.map(p => p.uuid), ["p-shop"], "the photo taken in the user's window goes with it");
});

test("a lone GPS fix at the user's place is not enough to cut", () => {
  const stops = [pcMarket()];
  const gps = { ...pcPhoto(), kind: "visit", acc: 12 };
  assert.equal(addSavedAtStops(stops, [pcShopEntry], PC_FROM, PC_TO, [...pcMarketPings, gps]).length, 0);
  assert.deepEqual(stops.map(s => s.place.name), ["Holiday Market"]);
});

test("a single camera fix nearer the stop's own point than the user's place, or far from it, does not cut", () => {
  for (const where of [PC_MARKET_PHOTO, LL(-372.03, 117.78)]) {
    const stops = [pcMarket()];
    assert.equal(addSavedAtStops(stops, [pcShopEntry], PC_FROM, PC_TO, [...pcMarketPings, pcPhoto(where)]).length, 0);
    assert.deepEqual(stops.map(s => s.place.name), ["Holiday Market"]);
  }
});

test("with a second fix inside the window the two-fix rule decides, as before", () => {
  const stops = [pcMarket()];
  const away = { ts: UPC("19:16:00"), ...LL(3.48, -0.01), acc: 8, kind: "visit" };
  assert.equal(addSavedAtStops(stops, [pcShopEntry], PC_FROM, PC_TO, [...pcMarketPings, pcPhoto(), away]).length, 0,
    "one of two fixes at the user's place is not most of them");
  assert.equal(stops.length, 1);
});

test("JORI_SAVED_AT_PHOTO_CARVE=0 restores the two-fix floor, and JORI_SAVED_AT_CARVE=0 still turns every cut off", () => {
  for (const flag of ["JORI_SAVED_AT_PHOTO_CARVE", "JORI_SAVED_AT_CARVE"]) {
    const stops = [pcMarket()];
    process.env[flag] = "0";
    try {
      assert.equal(addSavedAtStops(stops, [pcShopEntry], PC_FROM, PC_TO, [...pcMarketPings, pcPhoto()]).length, 0);
      assert.equal(stops.length, 1);
    } finally { delete process.env[flag]; }
  }
});
