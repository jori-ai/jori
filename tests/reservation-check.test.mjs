// Mirrors the trip app's ReservationCheckTests, on tc_reservations rows.
import test from "node:test";
import assert from "node:assert/strict";
import { checkReservations, SEVERITY, pretty, startOfDay } from "../lib/reservation-check.mjs";

const now = Date.parse("2031-05-17T12:00:00Z");
const people = [{ id: "ann", name: "Ann" }, { id: "bob", name: "Bob" }];

const flight = (id, dep, arr, { from = "AAA", to = "BBB", conf = "ABC123", seats = { ann: "1A", bob: "1B" }, who } = {}) => ({
  id, trip_id: "t", kind: "flight", status: "confirmed", title: id, confirmation: conf,
  starts_at: dep, start_tz: "America/Chicago", ends_at: arr, end_tz: "Europe/Athens",
  start_place: { code: from, country: "US" }, end_place: { code: to, country: "GR" },
  travellers: who, details: { number: id, ...(seats ? { seats } : {}) },
});
const stay = (id, inAt, outAt, city, who) => ({
  id, trip_id: "t", kind: "hotel", status: "confirmed", title: id, starts_at: inAt, start_tz: "Europe/Athens",
  ends_at: outAt, end_tz: "Europe/Athens", start_place: { name: id, city }, travellers: who,
});
const check = (rs, starts = "2031-06-10", ends = "2031-06-17") => checkReservations(rs, { starts, ends, travellers: people, now, petName: "Pet" });
const tripOK = () => [
  flight("ZZ 10", "2031-06-09T19:04:00-05:00", "2031-06-10T12:39:00+03:00"),
  stay("Garden flat", "2031-06-10T16:00:00+03:00", "2031-06-17T10:00:00+03:00", "Baytown"),
  flight("ZZ 11", "2031-06-17T17:09:00+03:00", "2031-06-17T20:59:00-05:00", { from: "BBB", to: "AAA" }),
];

test("a clean trip has no problems", () => {
  assert.deepEqual(check(tripOK()).filter((i) => i.severity > SEVERITY.info).map((i) => i.title), []);
});

test("a run of nights with no bed is one issue", () => {
  const rs = tripOK();
  rs[1] = stay("Garden flat", "2031-06-10T16:00:00+03:00", "2031-06-15T10:00:00+03:00", "Baytown");
  const gaps = check(rs).filter((i) => i.kind === "night_gap");
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].date, "2031-06-15");
  assert.match(gaps[0].detail, /2 nights/);
  assert.equal(gaps[0].severity, SEVERITY.problem);
});

test("two stays on one night are flagged for the traveller on both", () => {
  const rs = [...tripOK(), stay("Second hotel", "2031-06-12T16:00:00+03:00", "2031-06-13T10:00:00+03:00", "Baytown", ["bob"])];
  const overlaps = check(rs).filter((i) => i.kind === "overlap");
  assert.equal(overlaps.length, 1);
  assert.match(overlaps[0].title, /Bob/);
  assert.deepEqual(overlaps[0].reservation_ids, ["Garden flat", "Second hotel"]);
});

test("an overnight flight covers its night", () => {
  assert.ok(!check(tripOK(), "2031-06-09").some((i) => i.kind === "night_gap"));
});

test("a rental car is not a bed", () => {
  const rs = tripOK();
  rs[1] = stay("Garden flat", "2031-06-10T16:00:00+03:00", "2031-06-15T10:00:00+03:00", "Baytown");
  rs.push({ id: "car", kind: "car", status: "confirmed", title: "Car", starts_at: "2031-06-10T10:00:00+03:00", ends_at: "2031-06-17T10:00:00+03:00", start_tz: "Europe/Athens" });
  assert.equal(check(rs).filter((i) => i.kind === "night_gap").length, 1);
});

test("a car kept across a flight is not a clash", () => {
  const car = { id: "car", kind: "car", status: "confirmed", title: "Car", starts_at: "2031-06-09T08:00:00-05:00", ends_at: "2031-06-11T10:00:00+03:00" };
  assert.ok(!check([...tripOK(), car]).some((i) => i.kind === "clash"));
});

test("a missing leg between two cities, filled by a train; cancelled does not count; to book does", () => {
  const rs = tripOK();
  rs[1] = stay("Garden flat", "2031-06-10T16:00:00+03:00", "2031-06-13T10:00:00+03:00", "Baytown");
  rs.push(stay("Hill hotel", "2031-06-13T16:00:00+02:00", "2031-06-17T10:00:00+02:00", "Hilltown"));
  assert.equal(check(rs).filter((i) => i.kind === "missing_leg").length, 1);
  const train = { id: "express", kind: "train", status: "confirmed", title: "Express 40", starts_at: "2031-06-13T08:55:00+03:00",
    start_tz: "Europe/Athens", ends_at: "2031-06-13T12:11:00+02:00", end_tz: "Europe/Vienna" };
  assert.equal(check([...rs, train]).filter((i) => i.kind === "missing_leg").length, 0);
  assert.equal(check([...rs, { ...train, status: "cancelled" }]).filter((i) => i.kind === "missing_leg").length, 1);
  const later = { ...train, status: "to_book", starts_at: "2031-06-13T16:24:00+03:00", ends_at: "2031-06-13T19:41:00+02:00" };
  const issues = check([...rs, later]);
  assert.equal(issues.filter((i) => i.kind === "missing_leg").length, 0);
  assert.ok(issues.some((i) => i.kind === "not_booked" && i.title === "To book: Express 40" && i.severity === SEVERITY.warning));
});

test("no way home", () => {
  assert.equal(check(tripOK().slice(0, 2)).filter((i) => i.kind === "missing_departure").length, 1);
});

test("no way there", () => {
  assert.equal(check(tripOK().slice(1)).filter((i) => i.kind === "missing_arrival").length, 1);
});

test("a missing seat names the traveller", () => {
  const rs = tripOK();
  rs[0] = flight("ZZ 10", "2031-06-09T19:04:00-05:00", "2031-06-10T12:39:00+03:00", { seats: { ann: "1A" } });
  const seat = check(rs).filter((i) => i.kind === "no_seat");
  assert.equal(seat.length, 1);
  assert.match(seat[0].title, /Bob/);
});

test("a tight connection on separate bookings needs 120 min", () => {
  const a = flight("YY 1", "2031-06-09T10:00:00-05:00", "2031-06-09T12:00:00-05:00", { to: "HUB", conf: "AAA111" });
  const b = flight("YY 2", "2031-06-09T13:00:00-05:00", "2031-06-10T01:00:00+03:00", { from: "HUB", conf: "BBB222" });
  const tight = check([a, b]).filter((i) => i.kind === "tight_connection");
  assert.equal(tight.length, 1);
  assert.match(tight[0].title, /HUB: 60 min/);
  assert.match(tight[0].detail, /Separate bookings/);
});

test("a leg that leaves before the last one lands is a clash", () => {
  const a = flight("YY 1", "2031-06-09T10:00:00-05:00", "2031-06-09T12:00:00-05:00", { to: "HUB" });
  const b = flight("YY 2", "2031-06-09T11:24:00-05:00", "2031-06-10T01:00:00+03:00", { from: "HUB" });
  assert.ok(check([a, b]).some((i) => i.kind === "clash" && i.severity === SEVERITY.problem));
});

test("pending and waitlisted are info; a free-cancellation deadline inside a week is info", () => {
  const rs = tripOK();
  rs[1] = { ...rs[1], status: "pending" };
  rs.push({ ...stay("Spare", "2031-06-10T16:00:00+03:00", "2031-06-11T10:00:00+03:00", "Baytown"), status: "confirmed", cancel_by: "2031-05-20T23:59:00+03:00" });
  const issues = check(rs);
  assert.ok(issues.some((i) => i.kind === "not_booked" && i.title === "Pending: Garden flat" && i.severity === SEVERITY.info));
  const c = issues.find((i) => i.kind === "cancel_soon");
  assert.match(c.title, /Free cancellation ends Tue 20 May 23:59/);
});

test("the pet: not confirmed with the carrier, not cleared to enter, a task past due", () => {
  const f = { ...tripOK()[0], pet: { name: "Rex", joining: true, method: "cargo", carrier_status: "requested", entry_status: "in_progress",
    entry_country: "GR", requirements: [{ name: "Animal Health Certificate", done: false, due_by: "2031-05-08" }] } };
  const issues = check([f, ...tripOK().slice(1)]);
  assert.ok(issues.some((i) => i.kind === "pet_carrier" && i.title === "Rex not confirmed on ZZ 10"));
  assert.ok(issues.some((i) => i.kind === "pet_entry" && /GR/.test(i.title)));
  assert.equal(issues.find((i) => i.kind === "pet_task").severity, SEVERITY.problem);
  // Most serious first.
  assert.equal(issues[0].severity, SEVERITY.problem);
});

test("date helpers", () => {
  assert.equal(pretty("2031-06-10"), "Tue 10 Jun");
  assert.equal(new Date(startOfDay(Date.parse("2031-10-26T08:55:00+02:00"), "Europe/Athens")).toISOString(), "2031-10-25T21:00:00.000Z");
  assert.equal(new Date(startOfDay(Date.parse("2031-06-09T22:00:00-05:00"), "America/Chicago")).toISOString(), "2031-06-09T05:00:00.000Z");
});

test("home: nights at home need no bed; a trip between two homes has no 'nowhere to stay'", () => {
  // Fly from one home city to another home city and back: no hotel anywhere.
  const out = { ...flight("H1", "2031-06-10T14:00:00Z", "2031-06-10T17:00:00Z", { from: "AAA", to: "BBB", seats: null }), end_tz: "America/Chicago" };
  out.end_place = { code: "BBB", city: "Home Two" };
  const back = { ...flight("H2", "2031-06-16T02:00:00Z", "2031-06-16T05:00:00Z", { from: "BBB", to: "AAA", seats: null }), end_tz: "America/Chicago" };
  back.end_place = { code: "AAA", city: "Home One" };
  const homes = new Set(["AAA", "BBB"]);
  const isHome = (p) => homes.has(p.code);
  const gaps = (rs, o = {}) => checkReservations(rs, { starts: "2031-06-10", ends: "2031-06-22", travellers: people, now, ...o }).filter((i) => i.kind === "night_gap");
  assert.ok(gaps([out, back]).length, "without a home every night is a gap");
  assert.equal(gaps([out, back], { isHome }).length, 0);
  // Only the far end is home: the nights there are fine, the nights back at a non-home place are not.
  const onlyB = (p) => p.code === "BBB";
  const g = gaps([out, back], { isHome: onlyB });
  assert.equal(g.length, 1);
  assert.equal(g[0].date, "2031-06-16"); // the night of the 15th is spent flying home
});

test("one booking read twice is one booking: no two-places-to-stay, no clash with itself", () => {
  const ok = tripOK();
  const twice = [...ok, { ...ok[1], id: "Garden flat again", confirmation: "P1" }].map((r) => (r.kind === "hotel" ? { ...r, confirmation: "P1" } : r));
  assert.deepEqual(check(twice).filter((i) => i.kind === "overlap"), []);
  const dup = [...ok, { ...ok[0], id: "ZZ 10 copy" }];
  assert.deepEqual(check(dup).filter((i) => i.kind === "clash" || i.kind === "tight_connection"), []);
});

test("a cancelled stay never counts, neither as a bed nor as a second one", () => {
  const ok = tripOK();
  const extra = { ...stay("Old flat", "2031-06-10T16:00:00+03:00", "2031-06-17T10:00:00+03:00", "Baytown"), status: "cancelled" };
  assert.deepEqual(check([...ok, extra]).filter((i) => i.kind === "overlap"), []);
  const onlyCancelled = [ok[0], { ...ok[1], status: "cancelled" }, ok[2]];
  assert.ok(check(onlyCancelled).some((i) => i.kind === "night_gap"));
});

// ── A date with no time is not a time (an airline reminder read as 00:00) ──
const inbound = () => flight("XY 1", "2031-06-09T06:00:00-05:00", "2031-06-09T09:09:00-07:00", { from: "AAA", to: "BBB", conf: "AAA111" });
const onward = (startsAt, o = {}) => ({ ...flight("XY 57", startsAt, "2031-06-10T07:00:00+00:00", { from: "BBB", to: "CCC", conf: "BBB222" }), start_tz: "America/Los_Angeles", end_tz: "Asia/Tokyo", ...o });

test("a flight known only by its date is no clash with the leg before it; a note says why", () => {
  // read as 00:00 UTC it would leave the evening before, in Los Angeles, before XY 1 lands
  const issues = check([inbound(), onward("2031-06-09T00:00:00+00:00")]);
  assert.equal(issues.some((i) => i.kind === "clash"), false);
  const note = issues.find((i) => i.kind === "time_unknown");
  assert.ok(note, "says the time is not known");
  assert.equal(note.severity, SEVERITY.info);
  assert.equal(note.date, "2031-06-09", "the day the mail gave, not the evening before");
  assert.match(note.title, /XY 57: departure time not known yet/);
  assert.deepEqual(note.reservation_ids, ["XY 57"]);
  assert.equal(issues.some((i) => i.kind === "check_in" && i.reservation_ids.includes("XY 57")), false);
});

test("the same flight with its real time is checked as usual: no clash, no note", () => {
  const issues = check([inbound(), onward("2031-06-09T11:39:00-07:00")]);
  assert.equal(issues.some((i) => i.kind === "clash" || i.kind === "time_unknown"), false);
  // and a real clash is still a clash
  assert.ok(check([inbound(), onward("2031-06-09T08:00:00-07:00")]).some((i) => i.kind === "clash"));
});

test("midnight on the traveller's own wall is a placeholder too", () => {
  const issues = check([inbound(), onward("2031-06-09T07:00:00+00:00", { start_tz: "America/Los_Angeles" })]); // 00:00 in Los Angeles (UTC-7)
  assert.ok(issues.some((i) => i.kind === "time_unknown"));
  assert.equal(issues.some((i) => i.kind === "clash"), false);
});

test("seats typed as text on the row count as seats; a flight with none at all is still flagged", () => {
  const text = { ...onward("2031-06-09T11:39:00-07:00"), details: { number: "XY 57", Seats: "50A Ann, 50C Bob (together)" } };
  assert.equal(check([inbound(), text]).some((i) => i.kind === "no_seat" && i.reservation_ids.includes("XY 57")), false);
  const none = { ...onward("2031-06-09T11:39:00-07:00"), details: { number: "XY 57" } };
  assert.ok(check([inbound(), none]).some((i) => i.kind === "no_seat" && i.reservation_ids.includes("XY 57")));
  const one = { ...onward("2031-06-09T11:39:00-07:00"), details: { number: "XY 57", seats: { ann: "50A" } } };
  assert.match(check([inbound(), one]).find((i) => i.kind === "no_seat").title, /No seat on XY 57 \(Bob\)/);
});
