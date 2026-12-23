import test from "node:test";
import assert from "node:assert/strict";
import { assembleDay, findInTrips, clean, tripsFor, tripNear, dayText, stopFrom } from "../lib/trip-db.mjs";

// Shaped like the trip companion's rows: the site writes data.plan (t1/t2, kv,
// HTML entities), the app writes the columns, a booking may or may not name its stop.
const day = {
  id: "2030-05-02", trip_id: "t1", date: "2030-05-02", updated_at: "2030-04-01T00:00:00Z",
  data: {
    tz: "Asia/Tokyo", city: "Harbour City", dayNumber: 2,
    title: "Gadget day: the market, lunch, the tour",
    intro: ["The market&#x27;s halls all morning, then lunch."],
    night: { name: "Hotel Example &amp; Suites", nightOf: "Night 1 of 2" },
    plan: { legs: [{ before: "2030-05-02-02", leg: "Metro, 10 min" }] },
  },
};
const items = [
  { id: "2030-05-02-03", trip_id: "t1", day_id: "2030-05-02", sort: 3, start_time: "14:30", end_time: "19:00", kind: "sight", firmness: "booked", deleted: false,
    data: { plan: { t1: "14:30", t2: "19:00", title: "Tech tour", prio: "must", kv: [["Booking", "Ref ABC"]] } } },
  { id: "2030-05-02-01", trip_id: "t1", day_id: "2030-05-02", sort: 1, start_time: "08:00", end_time: "09:00", kind: "coffee", deleted: false,
    data: { plan: { t1: "08:00", t2: "09:00", title: "Breakfast at the hotel" } } },
  { id: "2030-05-02-02", trip_id: "t1", day_id: "2030-05-02", sort: 2, start_time: "09:30", end_time: "12:00", kind: "sight", deleted: false,
    data: { plan: { t1: "09:30", t2: "12:00", title: "Électronics markets (示例街) in the morning", why: "The world&#x27;s biggest <b>electronics</b> market",
      kv: [["Hours", "09:30-18:30"], ["What to look for", "The tower at the south end"]] } } },
  { id: "2030-05-02-04", trip_id: "t1", day_id: "2030-05-02", sort: 4, start_time: "20:00", kind: "dinner", deleted: true, data: { plan: { t1: "20:00", title: "Deleted dinner" } } },
  { id: "2030-05-02-h1", trip_id: "t1", day_id: "2030-05-02", sort: 9, start_time: "23:00", end_time: "23:59", kind: "hotel", deleted: false,
    data: { hotel: { name: "Hotel Example" }, note: null } },
];
const reservations = [
  { id: "r1", trip_id: "t1", kind: "tour", status: "confirmed", title: "Tech tour", starts_at: "2030-05-02T05:30:00Z", start_tz: "Asia/Tokyo", item_id: "2030-05-02-03", deleted: false },
  { id: "r2", trip_id: "t1", kind: "train", status: "to_book", title: "Train to the next town", starts_at: "2030-05-02T10:00:00Z", start_tz: "Asia/Tokyo", item_id: null, deleted: false },
  { id: "r3", trip_id: "t1", kind: "train", status: "to_book", title: "Another day", starts_at: "2030-05-03T10:00:00Z", start_tz: "Asia/Tokyo", item_id: null, deleted: false },
];

test("clean strips tags and decodes entities", () => {
  assert.equal(clean("The world&#x27;s <b>biggest</b> &amp; best"), "The world's biggest & best");
  assert.equal(clean(["a", "b&#39;c"]), "a b'c");
  assert.equal(clean(null), "");
});

test("a day assembles in order, drops deleted stops, places legs and bookings", () => {
  const d = assembleDay(day, items, reservations);
  const stops = d.stops.filter((s) => !s.leg);
  assert.deepEqual(stops.map((s) => s.start), ["08:00", "09:30", "14:30", "23:00"]);
  assert.equal(stops[1].title, "Électronics markets (示例街) in the morning");
  assert.equal(stops[1].why, "The world's biggest electronics market");
  assert.equal(d.stops[1].leg, "Metro, 10 min", "the leg sits before the stop it leads to");
  assert.ok(!d.stops.some((s) => s.title === "Deleted dinner"));
  assert.equal(stops[2].bookings[0].status, "confirmed");
  assert.equal(stops[3].title, "Hotel Example", "a stop with no plan falls back to the app's columns");
  assert.deepEqual(d.bookings.map((b) => b.title), ["Train to the next town"], "a booking with no stop is placed by its local date");
  assert.equal(d.bookings[0].start, "19:00");
  assert.equal(d.night.name, "Hotel Example & Suites");
  assert.equal(d.intro, "The market's halls all morning, then lunch.");
});

test("find is accent- and case-blind and searches notes", () => {
  const data = { days: [assembleDay(day, items, reservations)] };
  const hits = findInTrips(data, "electronics MARKETS");
  assert.ok(hits.some((h) => h.where === "stop" && h.start === "09:30"));
  assert.ok(findInTrips(data, "tower south").some((h) => h.id === "2030-05-02-02"));
  assert.ok(findInTrips(data, "示例街").length >= 1);
  assert.deepEqual(findInTrips(data, "aquarium"), []);
  assert.deepEqual(findInTrips(data, "electronics", { from: "2030-05-03" }), []);
});

test("audience: the owner sees every trip, a person only theirs, an unknown person none", () => {
  const trips = [{ id: "a" }, { id: "b" }];
  const members = [{ trip_id: "a", person_id: "p1" }, { trip_id: "a", person_id: "p2" }, { trip_id: "b", person_id: "p1" }];
  const people = [{ id: "p1", emails: ["one@example.com"] }, { id: "p2", emails: ["two@example.com", "Two.Alt@example.com"] }];
  assert.deepEqual(tripsFor(trips, members, people, "owner").map((t) => t.id), ["a", "b"]);
  assert.deepEqual(tripsFor(trips, members, people, "p2").map((t) => t.id), ["a"]);
  assert.deepEqual(tripsFor(trips, members, people, "two.alt@example.com").map((t) => t.id), ["a"]);
  assert.deepEqual(tripsFor(trips, members, people, "stranger@example.com"), []);
  assert.deepEqual(tripsFor(trips, members, people, ""), []);
});

test("the app's time wins nothing silently: a disagreement is flagged", () => {
  const s = stopFrom({ id: "x", start_time: "10:00", data: { plan: { t1: "09:30", title: "Market" } } });
  assert.equal(s.start, "09:30");
  assert.deepEqual(s.time_conflict, { plan: "09:30", app: "10:00" });
});

test("tripNear: under way, upcoming within the window, or none", () => {
  const trips = [{ id: "a", starts: "2030-05-01", ends: "2030-05-10" }, { id: "b", starts: "2030-07-01", ends: "2030-07-05" }];
  assert.equal(tripNear(trips, "2030-05-03").trip.id, "a");
  assert.equal(tripNear(trips, "2030-04-20").under_way, false);
  assert.equal(tripNear(trips, "2030-06-01"), null);
});

test("dayText lists times and notes", () => {
  const t = dayText(assembleDay(day, items, reservations));
  assert.match(t, /09:30–12:00 {2}Électronics markets/);
  assert.match(t, /Hours: 09:30-18:30/);
  assert.match(t, /times are Asia\/Tokyo/);
});

import { tripPlanTurn, datesIn } from "../lib/trip-plan-turn.mjs";

test("datesIn reads written dates as structure", () => {
  assert.deepEqual(datesIn("what about Dec 29 morning?", [2030]), ["2030-12-29"]);
  assert.deepEqual(datesIn("on the 2nd of May", [2030]), ["2030-05-02"]);
  assert.deepEqual(datesIn("2030-05-02 and 5/3", [2030]).sort(), ["2030-05-02", "2030-05-03"]);
  assert.deepEqual(datesIn("may I ask something", [2030]), []);
});

test("the turn block: a named trip date brings that day; nothing near and no date gives nothing; a failed read says so", async () => {
  const data = { trips: [{ id: "t1", name: "Test trip", starts: "2030-05-01", ends: "2030-05-10" }], days: [assembleDay(day, items, reservations)], bookings: [], read_at: "x" };
  const block = await tripPlanTurn({ text: "is the market on May 2?", tz: "UTC", loader: async () => data });
  assert.match(block, /<trip-plan>/);
  assert.match(block, /09:30–12:00 {2}Électronics markets/);
  assert.equal(await tripPlanTurn({ text: "hello", tz: "UTC", loader: async () => data }), "");
  const failed = await tripPlanTurn({ text: "hello", tz: "UTC", loader: async () => { throw new Error("down"); } });
  assert.ok(failed.includes("didn't answer"));
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { forAudience, loadRaw, localParts } from "../lib/trip-db.mjs";

const otherDay = { ...day, id: "2030-06-01", trip_id: "t2", date: "2030-06-01", data: { ...day.data, title: "Other day" } };
const rawRows = {
  trips: [{ id: "t1", name: "Test trip", starts: "2030-05-01", ends: "2030-05-10" }, { id: "t2", name: "Other trip", starts: "2030-06-01", ends: "2030-06-02" }],
  days: [day, otherDay], items: [...items, { ...items[1], id: "2030-06-01-01", trip_id: "t2", day_id: "2030-06-01" }], places: [],
  reservations: [...reservations, { id: "r9", trip_id: "t2", kind: "hotel", title: "Other hotel", starts_at: "2030-06-01T05:30:00Z", start_tz: "Asia/Tokyo", deleted: false }],
  people: [{ id: "one", name: "One", emails: ["one@example.com"] }, { id: "two", name: "Two", emails: ["two@example.com"] }],
  members: [{ trip_id: "t1", person_id: "one" }, { trip_id: "t1", person_id: "two" }, { trip_id: "t2", person_id: "one" }], read_at: "x",
};

test("the same rows give each audience only its own trips, in any order of asking", () => {
  const all = forAudience(rawRows, "owner");
  const two = forAudience(rawRows, "two@example.com");
  assert.deepEqual(all.trips.map((t) => t.id), ["t1", "t2"]);
  assert.deepEqual(two.trips.map((t) => t.id), ["t1"]);
  assert.ok(!JSON.stringify(two).includes("Other "));
  assert.deepEqual(forAudience(rawRows, "nobody@example.com").trips, []);
  assert.deepEqual(forAudience(rawRows, "owner"), all);
});

test("days from a full load are the same as one day assembled on its own", () => {
  const own = (d) => assembleDay(d, rawRows.items.filter((i) => i.trip_id === d.trip_id), rawRows.reservations.filter((r) => r.trip_id === d.trip_id));
  assert.deepEqual(forAudience(rawRows, "owner").days, rawRows.days.map(own));
  assert.deepEqual(localParts("2030-05-02T23:30:00Z", "Asia/Tokyo"), { date: "2030-05-03", time: "08:30" });
  assert.deepEqual(localParts("2030-05-02T23:30:00Z", null), { date: "2030-05-02", time: "23:30" });
});

test("a read past maxWaitMs gives the copy on disk, marked stale; without a copy it fails", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trip-db-"));
  const before = process.env.JORI_TRIP_DB_CACHE;
  process.env.JORI_TRIP_DB_CACHE = path.join(dir, "copy.json");
  const never = () => new Promise(() => {});
  try {
    await assert.rejects(loadRaw({ fresh: true, maxWaitMs: 20, fetcher: never }), /no answer in/);
    fs.writeFileSync(process.env.JORI_TRIP_DB_CACHE, JSON.stringify(rawRows));
    const raw = await loadRaw({ fresh: true, maxWaitMs: 20, fetcher: never });
    assert.equal(raw.trips.length, 2);
    assert.match(raw.stale, /this is the copy read at x/);
  } finally {
    if (before === undefined) delete process.env.JORI_TRIP_DB_CACHE; else process.env.JORI_TRIP_DB_CACHE = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
