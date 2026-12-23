// stop-rests.test.mjs — a place is where the trace STOOD STILL, not where its
// averaged position landed (the requirement: check progress through the route,
// not single points). Fixtures use a trace's geometry around a fake origin.
//
// The case that showed it: resolve-day produced ONE stop covering
// a long window with a wide cluster radius, spanning three separate CLVisit rows
// far apart, and named it after a big-box store ("BigBox" below) because the
// blend's centroid sat inside the store's proximity radius. During
// the window that carried the store's name the user was far from it
// and walking. The real store visit was shorter, at a small distance.
//
// Run: node --test tests/stop-rests.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
// The fixtures' clock is UTC-4 in summer (their -03:53 offsets); resolve-day prints
// local times in the home zone, so the home zone is pinned to one on that clock.
process.env.JORI_TZ = "America/Toronto";
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { findRests, restAt, splitStopOnRests, haversineMeters, SPLIT_RADIUS_M } =
  require(path.join(ROOT, "lib/stop-rests.js"));
const { splitWideStopsOnRests } = require(path.join(ROOT, "lib/resolve-day.js"))._internal;

// Synthetic coordinates: metres east/north of an obviously fake origin, so the
// fixtures keep the real traces' geometry without pinning a real place.
const ORIGIN = [12.3456, -65.4321];
const M_PER_DEG = 6371000 * Math.PI / 180;
const fakePt = (e, n) => { const lat = ORIGIN[0] + n / M_PER_DEG; return [lat, ORIGIN[1] + e / (M_PER_DEG * Math.cos(lat * Math.PI / 180))]; };
const fakeAt = (e, n) => { const [lat, lon] = fakePt(e, n); return { lat, lon }; };
const fakeRow = (e, n) => { const [latitude, longitude] = fakePt(e, n); return { latitude, longitude }; };

const T = (hms) => Date.parse(`2023-09-04T${hms}-04:00`);
const TARGET = fakePt(108.99, 54.57);   // known-recurring entry, proximity 80 m

// Every raw fix that afternoon, as the table stores them.
const PINGS = [
  { ts: T("16:56:09"), ...fakeAt(0, 0), acc: 39, kind: "visit",   activity: "stationary high" },
  { ts: T("16:57:16"), ...fakeAt(-147.99, -30.39), acc: 9,  kind: "transit", activity: "walking" },
  { ts: T("16:59:28"), ...fakeAt(0, 0), acc: 32, kind: "transit", activity: "walking" },
  { ts: T("17:05:07"), ...fakeAt(176.31, 24.13), acc: 28, kind: "transit", activity: "walking" },
  { ts: T("17:07:13"), ...fakeAt(396.24, 80.09), acc: 48, kind: "visit",   activity: "stationary high" },
  { ts: T("17:11:45"), ...fakeAt(397.40, 78.71), acc: 48, kind: "transit", activity: "walking" },
  { ts: T("17:19:11"), ...fakeAt(179.48, 28.60), acc: 22, kind: "transit", activity: "walking" },
  { ts: T("17:19:55"), ...fakeAt(82.38, 27.69), acc: 32, kind: "visit",   activity: "stationary high" },
  { ts: T("17:24:49"), ...fakeAt(89.12, 28.64), acc: 14, kind: "transit", activity: "walking" },
  { ts: T("17:31:02"), ...fakeAt(-52.92, 2.50), acc: 14, kind: "transit", activity: "walking" },
  { ts: T("17:36:26"), ...fakeAt(-306.38, -55.79), acc: 41, kind: "transit", activity: "unknown" },
];

// The blend, exactly as resolve-day had it after widenToBackingVisits.
const BLEND = {
  id: "s-20230904-2", start: "16:56", end: "17:32",
  start_ts_ms: T("16:56:00"), end_ts_ms: T("17:32:00"),
  duration_min: 36, ...fakeAt(50.96, 11.61),
  cluster_radius_km: 0.2029, sample_count: 7,
  place: { name: "Example Store", source: "known_recurring", confidence: 0.92, distance_m: 72 },
};

test("the afternoon holds exactly ONE rest: BigBox", () => {
  const rests = findRests(PINGS, BLEND.start_ts_ms, BLEND.end_ts_ms);
  assert.equal(rests.length, 1);
  assert.equal(rests[0].minutes, 11);
  assert.ok(haversineMeters(rests[0].lat, rests[0].lon, ...TARGET) < 45);
});

// The requirement: no stops made up while passing through, not even an
// unlabeled one at a favorited place. The 17:00
// turnaround reads exactly like standing still — two fixes 0.8 m apart over
// 4½ minutes — until you look at the accuracy on both: 48 m. At that precision
// the reading cannot tell standing from walking a block.
test("two loose fixes sitting on top of each other are not a rest", () => {
  const pair = PINGS.filter(p => p.ts === T("17:07:13") || p.ts === T("17:11:45"));
  assert.ok(haversineMeters(pair[0].lat, pair[0].lon, pair[1].lat, pair[1].lon) < 2,
    "precondition: they look motionless");
  assert.ok(pair.every(p => p.acc > 35), "precondition: and neither can prove it");
  assert.ok(pair.some(p => p.kind === "visit"),
    "precondition: iOS's own visit detector DID fire here");
  assert.deepEqual(findRests(pair, T("17:07:00"), T("17:19:30")), [],
    "corroboration cannot rescue fixes too loose to locate the user — the accuracy "
    + "gate runs first, and a 0.8 m spread inside a 48 m error bar is nothing");
});

// Same shape, 12 minutes later, at a precision that resolves the question.
test("the same shape at 14-32 m accuracy IS a rest", () => {
  const pair = PINGS.filter(p => p.ts === T("17:19:55") || p.ts === T("17:24:49"));
  const rests = findRests(pair, T("17:19:30"), T("17:31:10"));
  assert.equal(rests.length, 1);
  assert.equal(rests[0].minutes, 11);
});

// Silence is stillness: the rest runs to the fix that proves the user left, not to
// its own last ping.
test("a rest ends when the user turns up elsewhere, not at its own last fix", () => {
  const [rest] = findRests(PINGS, BLEND.start_ts_ms, BLEND.end_ts_ms);
  assert.equal(rest.start_ms, T("17:19:55"), "starts at the first fix of the group");
  assert.equal(rest.end_ms, T("17:31:02"), "ends at the first fix that proves the user was elsewhere");
  assert.ok(rest.end_ms > T("17:24:49"),
    "measuring to the group's own last fix would report 5 min instead of 11");
});

test("walking past a place is not a visit to it", () => {
  // The window that actually shipped under the store's name.
  const passing = restAt(PINGS, T("16:52:00"), T("17:07:00"), TARGET, 80);
  assert.equal(passing, null, "the user was 75-288 m away and moving the whole time");
  // Its centroid, meanwhile, matched comfortably — which is the bug.
  assert.ok(haversineMeters(...fakePt(52.10, -0.43), ...TARGET) < 80,
    "precondition: the blended centroid is inside BigBox's proximity radius");
});

test("the real BigBox visit is found, and it is later and closer", () => {
  const rest = restAt(PINGS, BLEND.start_ts_ms, BLEND.end_ts_ms, TARGET, 80);
  assert.ok(rest, "the trace did rest at BigBox");
  assert.equal(rest.start_ms, T("17:19:55"));
  assert.equal(rest.minutes, 11);
  assert.ok(rest.distance_m <= 40, `rest sat ${rest.distance_m} m out, vs 72 m for the blend`);
});

test("a 36-minute blend holding one 11-minute rest is tightened onto it", () => {
  const pieces = splitStopOnRests(BLEND, PINGS);
  assert.equal(pieces.length, 1);
  assert.equal(pieces[0].minutes, 11);
  assert.equal(pieces[0].start_ms, T("17:19:55"));
  // The 33 minutes of walking either side are dropped, not folded in.
  assert.ok(pieces[0].start_ms > BLEND.start_ts_ms);
  assert.ok(pieces[0].end_ms < BLEND.end_ts_ms);
});

test("a tight cluster is never re-cut", () => {
  const tight = { ...BLEND, cluster_radius_km: 0.03 };
  assert.ok(0.03 * 1000 < SPLIT_RADIUS_M);
  assert.equal(splitStopOnRests(tight, PINGS), null);
});

test("a wide cluster whose trace shows one long rest is left alone", () => {
  const sitting = [
    { ts: T("16:46:00"), ...fakeAt(113.17, 45.50), acc: 20 },
    { ts: T("17:01:00"), ...fakeAt(116.54, 35.30), acc: 20 },
    { ts: T("17:15:00"), ...fakeAt(106.45, 39.89), acc: 20 },
  ];   // three precise fixes: stands without corroboration
  const wide = { ...BLEND, start_ts_ms: T("16:46:00"), end_ts_ms: T("17:16:00") };
  assert.equal(splitStopOnRests(wide, sitting), null,
    "a wide radius from indoor drift is not a walk with a mean");
});

test("a fix with no usable position never anchors a rest", () => {
  const noisy = [
    { ts: T("16:46:00"), ...fakeAt(69.23, -84.85), acc: 20, kind: "visit" },
    { ts: T("16:51:00"), ...fakeAt(6692.63, -7299.45), acc: 1414 },  // cell-tower fix
    { ts: T("17:06:00"), ...fakeAt(56.40, -88.22), acc: 20 },
  ];
  const rests = findRests(noisy, T("16:46:00"), T("17:16:00"));
  assert.equal(rests.length, 1, "the 1414 m fix is dropped, so the rest stays whole");
  assert.equal(rests[0].minutes, 30);
});

// ---------------------------------------------------------------------------
// The guard: a split has to change the answer.
// ---------------------------------------------------------------------------

// Naming a piece normally shells out to location-segment; stub it so these test
// the DECISION, not the resolver.
const nameBy = (fn) => (piece) => { piece.place = { name: fn(piece), address: null, source: "neighborhood", confidence: 0.6, distance_m: null }; };

test("the 203 m blend is retimed onto the one rest it actually holds", () => {
  const ctx = { date: "2023-09-04", knownStopsEntries: [], nameRest: nameBy(() => "Example Store") };
  const { stops, splits } = splitWideStopsOnRests([BLEND], PINGS, ctx);
  assert.equal(stops.length, 1);
  assert.equal(stops[0].start, "17:19");
  assert.equal(stops[0].end, "17:31");
  assert.equal(splits[0].retimed_to, "17:19-17:31");
});

test("a blend holding two rests at two different places IS cut in two", () => {
  const twoPlaces = [
    { ts: T("16:46:00"), ...fakeAt(8.53, -99.67), acc: 12, kind: "visit" },
    { ts: T("16:55:00"), ...fakeAt(3.74, -97.86), acc: 12 },
    { ts: T("16:58:00"), ...fakeAt(-209.85, 241.42), acc: 12, kind: "visit" },
    { ts: T("17:08:00"), ...fakeAt(-223.57, 242.66), acc: 12 },
    { ts: T("17:16:00"), ...fakeAt(217.85, -359.96), acc: 12 },
  ];
  const blend = { ...BLEND, start_ts_ms: T("16:46:00"), end_ts_ms: T("17:16:00"),
                  place: { name: null, source: "unknown", confidence: 0 } };
  const ctx = { date: "2023-09-04", knownStopsEntries: [],
    nameRest: nameBy(p => (p.lat > fakePt(-7.81, 98.34)[0] ? "North place" : "South place")) };
  const { stops, splits } = splitWideStopsOnRests([blend], twoPlaces, ctx);
  assert.equal(stops.length, 2);
  assert.ok(splits[0].apart_m > 150, `rests ${splits[0].apart_m} m apart`);
  assert.deepEqual(splits[0].into.map(p => p.name), ["South place", "North place"]);
});

// A wide cluster at a public landmark held two rests of similar length,
// close together, both resolving to the same neighbourhood — because they ARE the
// same place. Cutting it produced two identical halves and lost the landmark name.
test("a walk around inside one place is not two places", () => {
  const inside = [
    { ts: T("10:04:00"), ...fakeAt(-892.06, 286.08), acc: 20, kind: "visit" },
    { ts: T("10:12:00"), ...fakeAt(-883.40, 275.30), acc: 20 },
    { ts: T("10:16:00"), ...fakeAt(-894.02, 147.23), acc: 20, kind: "visit" },
    { ts: T("10:24:00"), ...fakeAt(-903.25, 137.49), acc: 20 },
    { ts: T("10:26:00"), ...fakeAt(-735.14, 5.87), acc: 20 },
  ];
  const park = { id: "s-1", start: "10:04", end: "10:26",
    start_ts_ms: T("10:04:00"), end_ts_ms: T("10:26:00"), duration_min: 22,
    ...fakeAt(-906.62, 277.27), cluster_radius_km: 0.173,
    place: { name: "Example Pier", source: "osm_overpass", confidence: 0.5 } };
  const ctx = { date: "2023-09-02", knownStopsEntries: [], nameRest: nameBy(() => "Example Quarter") };
  const { stops, splits } = splitWideStopsOnRests([park], inside, ctx);
  assert.equal(stops.length, 1, "the stop survives whole");
  assert.equal(stops[0].place.name, "Example Pier", "and keeps its name");
  assert.equal(splits[0].kept_whole, true);
  assert.match(splits[0].reason, /same place/);
});

test("a stop the user confirmed is never re-cut", () => {
  const his = { ...BLEND, place: { name: "Example Dim Sum", source: "user_confirmed", confidence: 1 } };
  const ctx = { date: "2023-09-04", knownStopsEntries: [], nameRest: nameBy(() => "somewhere") };
  const { stops, splits } = splitWideStopsOnRests([his], PINGS, ctx);
  assert.equal(stops.length, 1);
  assert.equal(stops[0].place.name, "Example Dim Sum");
  assert.equal(splits.length, 0);
});

// An appointment was followed by a meal at a restaurant a short walk away
// on the same block. The raw trace shows it plainly -- a long rest at
// the office, a silence, then a real rest of about the user's stated minimum
// duration a short distance away -- but the blend's own cluster radius
// sat just under the old SPLIT_RADIUS_M bar, and even had
// it cleared that bar, the two rests' separation sat just under the old
// SPLIT_SEPARATION_M bar. Two distinct storefronts a block
// apart on a dense urban avenue are closer together than either bar had ever
// been tested against.
//
// In production this specific stop is ALSO protected by a
// `place.source === "user_confirmed"` write from an automated calendar match
// (never an actual answer from the user) — a separate, deeper conflation that
// skips splitWideStopsOnRests outright regardless of geometry, tracked on its
// own. This test covers the geometric half: the same raw trace, if it ever
// reaches splitStopOnRests, now correctly reads as two places instead of one.
const T29 = (hms) => Date.parse(`2023-10-03T${hms}-04:00`);

// As the table stores them, duplicates and all -- the table holds some
// of these rows twice or three times (two writers; see mergeDuplicateStops'
// own comment above), and that duplication is load-bearing here: it is what
// gives the restaurant-adjacent rest enough INDEPENDENT precise fixes to stand
// without a corroborating CLVisit/stationary tag (REST_UNCORROBORATED_PRECISE).
// A cleaned-up, de-duplicated version of this same trace has only 2 precise
// fixes there and correctly does NOT qualify as a rest on its own — de-duping
// before testing would have hidden the real shape of the evidence.
const CLOSING_LUNCH_PINGS = [
  { ts: T29("11:26:55"), ...fakeAt(-12333.46, -1726.23), acc: 46.5, activity: "stationary", kind: "visit" },
  { ts: T29("11:26:55"), ...fakeAt(-12333.46, -1726.23), acc: 46.5, activity: "stationary", kind: "visit" },
  { ts: T29("11:28:08"), ...fakeAt(-12339.67, -1694.01), acc: 14, kind: "transit", activity: "driving" },
  { ts: T29("11:28:08"), ...fakeAt(-12339.67, -1694.01), acc: 14, kind: "transit", activity: "driving" },
  { ts: T29("11:35:59"), ...fakeAt(-12329.37, -1731.89), acc: 16.5, kind: "transit", activity: "unknown" },
  { ts: T29("11:36:08"), ...fakeAt(-12333.82, -1728.79), acc: 19.9, kind: "transit", activity: "unknown" },
  { ts: T29("11:36:11"), ...fakeAt(-12333.81, -1728.78), acc: 19.9, kind: "transit", activity: "unknown" },
  { ts: T29("12:19:16"), ...fakeAt(-12289.39, -1564.76), acc: 8.6, kind: "transit", activity: "unknown" },
  { ts: T29("12:19:16"), ...fakeAt(-12289.39, -1564.76), acc: 8.6, kind: "transit", activity: "unknown" },
  { ts: T29("12:19:16"), ...fakeAt(-12289.39, -1564.76), acc: 8.6, kind: "transit", activity: "unknown" },
  { ts: T29("12:32:08"), ...fakeAt(-12309.14, -1620.08), acc: 14.25, kind: "transit", activity: "walking" },
  { ts: T29("12:39:06"), ...fakeAt(-12214.39, -1494.32), acc: 30.8, kind: "transit", activity: "unknown" },
];

// The blend exactly as location-segment's anchor-walk produced it (radius
// widened to the backing visit row's own span, name not
// yet resolved).
const CLOSING_BLEND = {
  id: "s-20231003-2", start: "11:26", end: "12:39",
  start_ts_ms: T29("11:26:55"), end_ts_ms: T29("12:39:06"),
  duration_min: 72, ...fakeAt(-12333.46, -1726.23),
  cluster_radius_km: 0.1074, sample_count: 11,
  place: { name: null, source: "reverse_geocode", confidence: 0.4 },
};

test("the closing and the lunch after it are two rests, not one", () => {
  const rests = findRests(CLOSING_LUNCH_PINGS, CLOSING_BLEND.start_ts_ms, CLOSING_BLEND.end_ts_ms);
  assert.equal(rests.length, 2);
  assert.equal(rests[0].minutes, 52);
  assert.equal(rests[1].minutes, 20);
  const apartM = haversineMeters(rests[0].lat, rests[0].lon, rests[1].lat, rests[1].lon);
  // 130 mirrors resolve-day.js's SPLIT_SEPARATION_M (not imported here to avoid
  // a cross-file constant coupling in a stop-rests-focused test).
  assert.ok(apartM > 130 && apartM < 150,
    `${apartM} m apart -- clears the new bar, still under the retired 150 m one`);
});

test("107.4 m sat under the retired 120 m radius bar", () => {
  const radiusM = CLOSING_BLEND.cluster_radius_km * 1000;
  assert.ok(radiusM < 120 && radiusM > SPLIT_RADIUS_M - 20,
    "under the old bar, comfortably above a single-building drift");
});

test("splitStopOnRests now finds both rests in the trace", () => {
  const pieces = splitStopOnRests(CLOSING_BLEND, CLOSING_LUNCH_PINGS);
  assert.equal(pieces.length, 2);
  assert.equal(pieces[0].minutes, 52);
  assert.equal(pieces[1].minutes, 20);
});

test("splitWideStopsOnRests keeps the two apart once they resolve to different venues", () => {
  const ctx = { date: "2023-10-03", knownStopsEntries: [],
    nameRest: nameBy(p => (p.lon < fakePt(-12333.05, -1619.87)[1] ? "Example Law Office" : "Example Restaurant")) };
  const { stops, splits } = splitWideStopsOnRests([{ ...CLOSING_BLEND }], CLOSING_LUNCH_PINGS, ctx);
  assert.equal(stops.length, 2);
  assert.deepEqual(splits[0].into.map(p => p.name), ["Example Law Office", "Example Restaurant"]);
});

// ---------------------------------------------------------------------------
// Two points is a weak sample.
// ---------------------------------------------------------------------------
//
// Two points might be just a random pause. The count can't simply be raised —
// a still phone stops emitting, so a 40-minute dinner routinely lands two fixes
// — so the bar scales with what else vouches for the window.

const at = (hms, lat, lon, extra = {}) => ({ ts: T(hms), lat, lon, acc: 12, ...extra });

test("two precise fixes alone are a pause, not a rest", () => {
  const pause = [
    at("12:00:00", ...fakePt(-36.95, -69.12)),
    at("11:51:00", ...fakePt(-36.95, -69.12)),
    at("12:06:00", ...fakePt(-422.58, 709.62)),
  ];
  assert.deepEqual(findRests(pause, T("12:00:00"), T("12:16:00")), [],
    "nothing but the GPS positions agrees of a stop");
});

test("a third precise fix makes it a sample", () => {
  const sampled = [
    at("12:00:00", ...fakePt(-60.19, -54.10)),
    at("12:09:00", ...fakePt(-60.19, -54.10)),
    at("12:15:00", ...fakePt(-60.19, -54.10)),
    at("12:24:00", ...fakePt(-176.25, 994.84)),
  ];
  const rests = findRests(sampled, T("12:00:00"), T("12:34:00"));
  assert.equal(rests.length, 1);
  assert.equal(rests[0].precise_count, 3);
  assert.deepEqual(rests[0].corroborated_by, []);
});

test("two fixes stand when a different instrument agrees of a stop", () => {
  const withVisit = [
    at("12:00:00", ...fakePt(7.10, -76.26), { kind: "visit", activity: "stationary high" }),
    at("12:09:00", ...fakePt(7.10, -76.26)),
    at("12:24:00", ...fakePt(-736.33, 424.72)),
  ];
  const rests = findRests(withVisit, T("12:00:00"), T("12:34:00"));
  assert.equal(rests.length, 1, "iOS's own visit detector is not a third GPS sample");
  assert.deepEqual(rests[0].corroborated_by, ["clvisit", "stationary"]);
});

test("the accelerometer alone is enough corroboration", () => {
  const withMotion = [
    at("12:00:00", ...fakePt(1.51, -72.31), { activity: "stationary" }),
    at("12:09:00", ...fakePt(1.51, -72.31)),
    at("12:24:00", ...fakePt(-679.20, 602.24)),
  ];
  assert.deepEqual(findRests(withMotion, T("12:00:00"), T("12:34:00"))[0].corroborated_by,
    ["stationary"]);
});

// BigBox survives on exactly this: two precise fixes, plus a CLVisit row and a
// stationary tag. It is the case the rule had to keep.
test("BigBox's rest is a two-fix rest that corroboration saves", () => {
  const [rest] = findRests(PINGS, BLEND.start_ts_ms, BLEND.end_ts_ms);
  assert.equal(rest.precise_count, 2);
  assert.deepEqual(rest.corroborated_by, ["clvisit", "stationary"]);
});

// Carried, not gated: a still phone witnessing 5 of 11 minutes is normal.
test("a rest reports how much of itself its fixes actually saw", () => {
  const [rest] = findRests(PINGS, BLEND.start_ts_ms, BLEND.end_ts_ms);
  assert.equal(rest.minutes, 11);
  assert.equal(rest.witnessed_min, 5, "the other 6 minutes are inferred from silence");
});

// ---------------------------------------------------------------------------
// Passing through is not a stop, however the phone labelled it.
// ---------------------------------------------------------------------------

const { dropUnrestedStops } = require(path.join(ROOT, "lib/resolve-day.js"))._internal;

const turnaround = {
  id: "s-2", start: "17:00", end: "17:12",
  start_ts_ms: T("17:00:00"), end_ts_ms: T("17:12:30"), duration_min: 13,
  ...fakeAt(397.49, 29.84), photos: [],
  place: { name: "340 Example Ave", source: "address", confidence: 0.4 },
};

test("an unnamed window the fixes cannot support is not a stop", () => {
  const { stops, dropped } = dropUnrestedStops([turnaround], PINGS);
  assert.equal(stops.length, 0);
  assert.match(dropped[0].reason, /passing through/);
  assert.equal(dropped[0].precise_fixes, 1, "one precise fix is not two");
});

test("a resolver guess does not protect a window from that test", () => {
  // "340 Example Ave" is the nearest address to a window whose existence is the
  // question; keeping the stop because the guesser filled it in is circular.
  assert.equal(turnaround.place.name, "340 Example Ave");
  assert.equal(dropUnrestedStops([turnaround], PINGS).stops.length, 0);
});

test("a stop the user named is never dropped, rest or no rest", () => {
  const his = { ...turnaround, place: { name: "the beach", source: "user_confirmed", confidence: 1 } };
  assert.equal(dropUnrestedStops([his], PINGS).stops.length, 1);
});

test("a window with photos is never dropped", () => {
  const shot = { ...turnaround, photos: [{ uuid: "x", taken_at: "2023-09-04T21:02:00Z" }] };
  assert.equal(dropUnrestedStops([shot], PINGS).stops.length, 1);
});

// Silence is evidence of stillness, not of absence: a phone that went quiet
// indoors must never cost the user a real stop.
test("a window we cannot see at all is left alone", () => {
  const unseen = { ...turnaround, start_ts_ms: T("18:46:00"), end_ts_ms: T("19:26:00") };
  assert.equal(dropUnrestedStops([unseen], PINGS).stops.length, 1);
});

// ---------------------------------------------------------------------------
// A substantial no-rest window is a question, not a hole in the day.
// ---------------------------------------------------------------------------
//
// The user spent 38 minutes at a large site before a later event. Six fixes
// drifted ~250m across the campus with a 26-minute silent gap in the
// middle, every one tagged `transit` by iOS's own CLVisit — so no group ever
// reached a 75m rest, same evidential conclusion as the turnaround case
// above. But 38 minutes is not a sliver: deleting it left the daily summary
// describing "walked 2.0 miles ... about 1h19m" straight through a real
// visit with no trace anywhere, not even a correction question.

const T14 = (hms) => Date.parse(`2023-09-18T${hms}-04:00`);

const CAMPUS_PINGS = [
  { ts: T14("18:14:47"), ...fakeAt(-1275.65, -1051.73), acc: 22, kind: "transit", activity: "unknown" },
  { ts: T14("18:16:02"), ...fakeAt(-1232.97, -1324.32), acc: 45, kind: "transit", activity: "unknown" },
  { ts: T14("18:19:07"), ...fakeAt(-1296.31, -1286.23), acc: 30, kind: "transit", activity: "unknown" },
  { ts: T14("18:23:32"), ...fakeAt(-1476.21, -1539.51), acc: 20, kind: "transit", activity: "unknown" },
  { ts: T14("18:26:03"), ...fakeAt(-1357.29, -1206.03), acc: 50, kind: "transit", activity: "unknown" },
  { ts: T14("18:52:21"), ...fakeAt(-1556.98, -1343.50), acc: 25, kind: "transit", activity: "unknown" },
];

const campusStop = {
  id: "s-20230918-4", start: "18:14", end: "18:52",
  start_ts_ms: T14("18:14:47"), end_ts_ms: T14("18:52:21"), duration_min: 38,
  ...fakeAt(-1240.17, -1392.99), photos: [],
  place: { name: "Sample Coffee Roasters", source: "osm_overpass", confidence: 0.83 },
};

test("precondition: the campus window really has no rest", () => {
  assert.equal(findRests(CAMPUS_PINGS, campusStop.start_ts_ms, campusStop.end_ts_ms).length, 0);
});

test("a substantial no-rest window survives unnamed instead of vanishing", () => {
  const { stops, dropped } = dropUnrestedStops([campusStop], CAMPUS_PINGS);
  assert.equal(stops.length, 1, "38 minutes is too much to just delete");
  assert.equal(stops[0].place.name, null);
  assert.equal(stops[0].unnamed, true);
  assert.equal(stops[0].unrested, true);
  assert.equal(dropped[0].kept_as_unknown, true);
});

// The 13-minute turnaround above still drops silently — this isn't a blanket
// reprieve, only substantial windows earn the question.
test("a short no-rest window still drops with no trace", () => {
  const { stops, dropped } = dropUnrestedStops([turnaround], PINGS);
  assert.equal(stops.length, 0);
  assert.equal(dropped[0].kept_as_unknown, undefined);
});

// ---------------------------------------------------------------------------
// A path when the map-matcher is down.
// ---------------------------------------------------------------------------
//
// 2023-09-05: the public Valhalla instance day-path snaps fixes to streets with
// timed out (`curl 28` after 30 s) and the OSRM fallback returned nothing —
// `matched_km: 0`, `match_pct: 0`, zero legs — while the day's raw fixes sat in
// the database as usual. Everything that asks "how far, and which direction"
// reads those legs, so a third-party outage silently deleted the walk block and
// every distance from the day.

const { ensurePathGeometry, straightLineLegs, pathHasLegs, GEOMETRY_STRAIGHT, GEOMETRY_MATCHED } =
  require(path.join(ROOT, "lib/resolve-day.js"))._internal;
const { geometryEstimated } = require(path.join(ROOT, "lib/daily-summary-render.js"))._internal;

const DEAD_MATCHER = {
  segments: [{ kind: "observed", start_ms: T("00:00:00"), end_ms: T("20:58:00"),
               matched_m: 0, streets: [], legs: [] }],
  stats: { matched_km: 0, match_pct: 0 },
};

test("straight lines stand in when the matcher returns nothing", () => {
  const out = ensurePathGeometry(structuredClone(DEAD_MATCHER), PINGS);
  assert.equal(out.stats.geometry_source, GEOMETRY_STRAIGHT);
  assert.ok(pathHasLegs(out));
  assert.equal(out.segments.length, 1, "the empty matched segment is replaced, not joined");
});

test("the stand-in is a floor on the real distance, never an inflation", () => {
  const straight = straightLineLegs(PINGS).reduce((t, l) => t + l.m, 0);
  const MATCHED_M = 2590;   // what Valhalla returned for the same day when it was up
  assert.ok(straight > 0);
  assert.ok(straight < MATCHED_M,
    `straight lines cut corners: ${straight} m vs ${MATCHED_M} m matched`);
});

// Direction is what the guards actually test — displacement from base, the
// turnaround — and straight lines preserve it exactly.
test("direction survives the outage intact", () => {
  const legs = straightLineLegs(PINGS);
  const first = legs[0], last = legs[legs.length - 1];
  assert.equal(first.lat0, PINGS[0].lat);
  assert.equal(last.lat1, PINGS[PINGS.length - 1].lat);
});

test("a working matcher is left completely alone", () => {
  const good = { segments: [{ legs: [{ t0: 1, t1: 2, lat0: 1, lon0: 1, lat1: 1, lon1: 1, m: 5 }],
                              matched_m: 5 }], stats: {} };
  const out = ensurePathGeometry(good, PINGS);
  assert.equal(out.stats.geometry_source, GEOMETRY_MATCHED);
  assert.equal(out.segments[0].matched_m, 5, "matched geometry is not overwritten");
});

test("too few fixes to draw anything leaves the path as it was", () => {
  const out = ensurePathGeometry(structuredClone(DEAD_MATCHER), PINGS.slice(0, 1));
  assert.equal(pathHasLegs(out), false);
  assert.equal(out.stats.geometry_source, undefined);
});

test("an estimated day says 'at least', a matched day states the figure", () => {
  assert.equal(geometryEstimated({ path: { stats: { geometry_source: GEOMETRY_STRAIGHT } } }), true);
  assert.equal(geometryEstimated({ path: { stats: { geometry_source: GEOMETRY_MATCHED } } }), false);
  assert.equal(geometryEstimated({}), false);
});
