// Mirrors the trip app's ReservationCheckTests, on tc_reservations rows.
import test from "node:test";
import assert from "node:assert/strict";
import { checkReservations, SEVERITY, pretty, startOfDay } from "../lib/reservation-check.mjs";

const now = Date.parse("2027-03-01T12:00:00Z");
const people = [{ id: "ann", name: "Ann" }, { id: "bob", name: "Bob" }];

const flight = (id, dep, arr, { from = "MIA", to = "LHR", conf = "ABC123", seats = { ann: "1A", bob: "1B" }, who } = {}) => ({
  id, trip_id: "t", kind: "flight", status: "confirmed", title: id, confirmation: conf,
  starts_at: dep, start_tz: "America/New_York", ends_at: arr, end_tz: "Europe/London",
  start_place: { code: from, country: "US" }, end_place: { code: to, country: "GB" },
  travellers: who, details: { number: id, ...(seats ? { seats } : {}) },
});
const stay = (id, inAt, outAt, city, who) => ({
  id, trip_id: "t", kind: "hotel", status: "confirmed", title: id, starts_at: inAt, start_tz: "Europe/London",
  ends_at: outAt, end_tz: "Europe/London", start_place: { name: id, city }, travellers: who,
});
const check = (rs, starts = "2027-03-25", ends = "2027-03-31") => checkReservations(rs, { starts, ends, travellers: people, now, petName: "Pet" });
const londonOK = () => [
  flight("BA 208", "2027-03-24T20:20:00-04:00", "2027-03-25T09:35:00+00:00"),
  stay("Pimlico flat", "2027-03-25T15:00:00+00:00", "2027-03-31T11:00:00+01:00", "London"),
  flight("BA 209", "2027-03-31T18:00:00+01:00", "2027-03-31T21:30:00-04:00", { from: "LHR", to: "MIA" }),
];

test("a clean trip has no problems", () => {
  assert.deepEqual(check(londonOK()).filter((i) => i.severity > SEVERITY.info).map((i) => i.title), []);
});

test("a run of nights with no bed is one issue", () => {
  const rs = londonOK();
  rs[1] = stay("Pimlico flat", "2027-03-25T15:00:00+00:00", "2027-03-29T11:00:00+01:00", "London");
  const gaps = check(rs).filter((i) => i.kind === "night_gap");
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].date, "2027-03-29");
  assert.match(gaps[0].detail, /2 nights/);
  assert.equal(gaps[0].severity, SEVERITY.problem);
});

test("two stays on one night are flagged for the traveller on both", () => {
  const rs = [...londonOK(), stay("Second hotel", "2027-03-27T15:00:00+00:00", "2027-03-28T11:00:00+01:00", "London", ["bob"])];
  const overlaps = check(rs).filter((i) => i.kind === "overlap");
  assert.equal(overlaps.length, 1);
  assert.match(overlaps[0].title, /Bob/);
  assert.deepEqual(overlaps[0].reservation_ids, ["Pimlico flat", "Second hotel"]);
});

test("an overnight flight covers its night", () => {
  assert.ok(!check(londonOK(), "2027-03-24").some((i) => i.kind === "night_gap"));
});

test("a rental car is not a bed", () => {
  const rs = londonOK();
  rs[1] = stay("Pimlico flat", "2027-03-25T15:00:00+00:00", "2027-03-29T11:00:00+01:00", "London");
  rs.push({ id: "car", kind: "car", status: "confirmed", title: "Car", starts_at: "2027-03-25T10:00:00+00:00", ends_at: "2027-03-31T10:00:00+01:00", start_tz: "Europe/London" });
  assert.equal(check(rs).filter((i) => i.kind === "night_gap").length, 1);
});

test("a car kept across a flight is not a clash", () => {
  const car = { id: "car", kind: "car", status: "confirmed", title: "Car", starts_at: "2027-03-24T08:00:00-04:00", ends_at: "2027-03-26T10:00:00+00:00" };
  assert.ok(!check([...londonOK(), car]).some((i) => i.kind === "clash"));
});

test("a missing leg between two cities, filled by a train; cancelled does not count; to book does", () => {
  const rs = londonOK();
  rs[1] = stay("Pimlico flat", "2027-03-25T15:00:00+00:00", "2027-03-28T11:00:00+01:00", "London");
  rs.push(stay("Paris hotel", "2027-03-28T15:00:00+02:00", "2027-03-31T11:00:00+02:00", "Paris"));
  assert.equal(check(rs).filter((i) => i.kind === "missing_leg").length, 1);
  const train = { id: "eurostar", kind: "train", status: "confirmed", title: "Eurostar 9014", starts_at: "2027-03-28T09:01:00+01:00",
    start_tz: "Europe/London", ends_at: "2027-03-28T12:17:00+02:00", end_tz: "Europe/Paris" };
  assert.equal(check([...rs, train]).filter((i) => i.kind === "missing_leg").length, 0);
  assert.equal(check([...rs, { ...train, status: "cancelled" }]).filter((i) => i.kind === "missing_leg").length, 1);
  const later = { ...train, status: "to_book", starts_at: "2027-03-28T16:30:00+01:00", ends_at: "2027-03-28T19:47:00+02:00" };
  const issues = check([...rs, later]);
  assert.equal(issues.filter((i) => i.kind === "missing_leg").length, 0);
  assert.ok(issues.some((i) => i.kind === "not_booked" && i.title === "To book: Eurostar 9014" && i.severity === SEVERITY.warning));
});

test("no way home", () => {
  assert.equal(check(londonOK().slice(0, 2)).filter((i) => i.kind === "missing_departure").length, 1);
});

test("no way there", () => {
  assert.equal(check(londonOK().slice(1)).filter((i) => i.kind === "missing_arrival").length, 1);
});

test("a missing seat names the traveller", () => {
  const rs = londonOK();
  rs[0] = flight("BA 208", "2027-03-24T20:20:00-04:00", "2027-03-25T09:35:00+00:00", { seats: { ann: "1A" } });
  const seat = check(rs).filter((i) => i.kind === "no_seat");
  assert.equal(seat.length, 1);
  assert.match(seat[0].title, /Bob/);
});

test("a tight connection on separate bookings needs 120 min", () => {
  const a = flight("AA 1", "2027-03-24T10:00:00-04:00", "2027-03-24T12:00:00-04:00", { to: "JFK", conf: "AAA111" });
  const b = flight("BA 2", "2027-03-24T13:00:00-04:00", "2027-03-25T01:00:00+00:00", { from: "JFK", conf: "BBB222" });
  const tight = check([a, b]).filter((i) => i.kind === "tight_connection");
  assert.equal(tight.length, 1);
  assert.match(tight[0].title, /JFK: 60 min/);
  assert.match(tight[0].detail, /Separate bookings/);
});

test("a leg that leaves before the last one lands is a clash", () => {
  const a = flight("AA 1", "2027-03-24T10:00:00-04:00", "2027-03-24T12:00:00-04:00", { to: "JFK" });
  const b = flight("BA 2", "2027-03-24T11:30:00-04:00", "2027-03-25T01:00:00+00:00", { from: "JFK" });
  assert.ok(check([a, b]).some((i) => i.kind === "clash" && i.severity === SEVERITY.problem));
});

test("pending and waitlisted are info; a free-cancellation deadline inside a week is info", () => {
  const rs = londonOK();
  rs[1] = { ...rs[1], status: "pending" };
  rs.push({ ...stay("Spare", "2027-03-25T15:00:00+00:00", "2027-03-26T11:00:00+00:00", "London"), status: "confirmed", cancel_by: "2027-03-04T23:59:00+00:00" });
  const issues = check(rs);
  assert.ok(issues.some((i) => i.kind === "not_booked" && i.title === "Pending: Pimlico flat" && i.severity === SEVERITY.info));
  const c = issues.find((i) => i.kind === "cancel_soon");
  assert.match(c.title, /Free cancellation ends Thu 4 Mar 23:59/);
});

test("the pet: not confirmed with the carrier, not cleared to enter, a task past due", () => {
  const f = { ...londonOK()[0], pet: { name: "Rex", joining: true, method: "cargo", carrier_status: "requested", entry_status: "in_progress",
    entry_country: "GB", requirements: [{ name: "Animal Health Certificate", done: false, due_by: "2027-02-20" }] } };
  const issues = check([f, ...londonOK().slice(1)]);
  assert.ok(issues.some((i) => i.kind === "pet_carrier" && i.title === "Rex not confirmed on BA 208"));
  assert.ok(issues.some((i) => i.kind === "pet_entry" && /GB/.test(i.title)));
  assert.equal(issues.find((i) => i.kind === "pet_task").severity, SEVERITY.problem);
  // Most serious first.
  assert.equal(issues[0].severity, SEVERITY.problem);
});

test("date helpers", () => {
  assert.equal(pretty("2027-03-25"), "Thu 25 Mar");
  assert.equal(new Date(startOfDay(Date.parse("2027-03-28T09:01:00+01:00"), "Europe/London")).toISOString(), "2027-03-28T00:00:00.000Z");
  assert.equal(new Date(startOfDay(Date.parse("2027-03-24T22:00:00-04:00"), "America/New_York")).toISOString(), "2027-03-24T04:00:00.000Z");
});

test("home: nights at home need no bed; a trip between two homes has no 'nowhere to stay'", () => {
  // Fly from one home city to another home city and back: no hotel anywhere.
  const out = { ...flight("H1", "2027-03-25T14:00:00Z", "2027-03-25T17:00:00Z", { from: "AAA", to: "BBB", seats: null }), end_tz: "America/New_York" };
  out.end_place = { code: "BBB", city: "Home Two" };
  const back = { ...flight("H2", "2027-03-30T01:00:00Z", "2027-03-30T04:00:00Z", { from: "BBB", to: "AAA", seats: null }), end_tz: "America/New_York" };
  back.end_place = { code: "AAA", city: "Home One" };
  const homes = new Set(["AAA", "BBB"]);
  const isHome = (p) => homes.has(p.code);
  const gaps = (rs, o = {}) => checkReservations(rs, { starts: "2027-03-25", ends: "2027-04-05", travellers: people, now, ...o }).filter((i) => i.kind === "night_gap");
  assert.ok(gaps([out, back]).length, "without a home every night is a gap");
  assert.equal(gaps([out, back], { isHome }).length, 0);
  // Only the far end is home: the nights there are fine, the nights back at a non-home place are not.
  const onlyB = (p) => p.code === "BBB";
  const g = gaps([out, back], { isHome: onlyB });
  assert.equal(g.length, 1);
  assert.equal(g[0].date, "2027-03-30"); // the night of the 29th is spent flying home
});

test("one booking read twice is one booking: no two-places-to-stay, no clash with itself", () => {
  const ok = londonOK();
  const twice = [...ok, { ...ok[1], id: "Pimlico flat again", confirmation: "P1" }].map((r) => (r.kind === "hotel" ? { ...r, confirmation: "P1" } : r));
  assert.deepEqual(check(twice).filter((i) => i.kind === "overlap"), []);
  const dup = [...ok, { ...ok[0], id: "BA 208 copy" }];
  assert.deepEqual(check(dup).filter((i) => i.kind === "clash" || i.kind === "tight_connection"), []);
});

test("a cancelled stay never counts, neither as a bed nor as a second one", () => {
  const ok = londonOK();
  const extra = { ...stay("Old flat", "2027-03-25T15:00:00+00:00", "2027-03-31T11:00:00+01:00", "London"), status: "cancelled" };
  assert.deepEqual(check([...ok, extra]).filter((i) => i.kind === "overlap"), []);
  const onlyCancelled = [ok[0], { ...ok[1], status: "cancelled" }, ok[2]];
  assert.ok(check(onlyCancelled).some((i) => i.kind === "night_gap"));
});
