import test from "node:test";
import assert from "node:assert/strict";
import { mapEntry, planPush, deriveId, flightNumber } from "../lib/reservations-push.mjs";

const cfg = { travellers: { ann: "a", bob: "b" }, place_tz: { Lisbon: "Europe/Lisbon", Porto: "Europe/Lisbon" }, airline_codes: { "skyline air": "XY" } };
const zones = { AAA: "Asia/Tokyo", BBB: "Europe/Lisbon" };
const trips = [{ id: "t1", starts: "2030-05-01", ends: "2030-05-10", travellers: [{ id: "a" }, { id: "b" }] }];
const now = Date.parse("2030-04-01T00:00:00Z");
const flight = (o = {}) => ({ type: "flight", status: "confirmed", confirmation: "abc123", airline: "Skyline Air", number: "72",
  from: "AAA", to: "BBB", from_city: "Here", to_city: "Lisbon", depart: "2030-05-01T09:00:00+09:00", arrive: "2030-05-01T21:00:00+01:00",
  passengers: ["ANN X", "BOB X"], seats: ["1A", "1B"], source_message_id: "m1", ...o });
const stay = (o = {}) => ({ type: "accommodation", status: "confirmed", confirmation: "H1", name: "Casa Azul Lisbon", location: "Lisbon",
  checkin: "2030-05-02", checkout: "2030-05-05", depart: "2030-05-02T15:00:00+01:00", guests: 2, source_message_id: "m2", ...o });

test("flight numbers get the airline code", () => {
  assert.equal(flightNumber("72", "Skyline Air", cfg.airline_codes), "XY 72");
  assert.equal(flightNumber("XY735"), "XY 735");
  assert.equal(flightNumber("XY 1126"), "XY 1126");
});

test("a flight maps to the contract shape with seats by traveller and the ingest's id", () => {
  const r = mapEntry(flight(), { zones, cfg });
  assert.equal(r.kind, "flight");
  assert.equal(r.title, "XY 72");
  assert.equal(r.starts_local, "2030-05-01 09:00");
  assert.equal(r.start_tz, "Asia/Tokyo");
  assert.equal(r.end_tz, "Europe/Lisbon");
  assert.deepEqual(r.details.seats, { a: "1A", b: "1B" });
  assert.deepEqual(r.travellers, ["a", "b"]);
  assert.equal(r.source.message_id, "m1");
  assert.equal(deriveId(r), "flight-abc123-xy-72-20300501");
});

test("a new booking is created with everyone = []; a cancellation not in the app is skipped", () => {
  const { send, skipped } = planPush([flight(), stay({ status: "canceled", confirmation: "ZZ" })], { trips, zones, cfg, now });
  assert.equal(send.length, 1);
  assert.equal(send[0].id, "flight-abc123-xy-72-20300501");
  assert.deepEqual(send[0].travellers, []);
  assert.equal(send[0].trip_id, "t1");
  assert.match(skipped[0].reason, /not in the app/);
});

test("a flight already in the app under another id is updated there, keeping its title and places", () => {
  const existing = [{ id: "hand-made", trip_id: "t1", kind: "flight", title: "XY 72 to Lisbon", confirmation: null,
    starts_at: "2030-05-01T00:00:00Z", details: { number: "XY 72" }, travellers: [] }];
  const { send } = planPush([flight()], { existing, trips, zones, cfg, now });
  assert.equal(send.length, 1);
  assert.equal(send[0].id, "hand-made");
  assert.equal(send[0].trip_id, "t1");
  assert.equal(send[0].confirmation, "ABC123");
  assert.equal(send[0].title, undefined);
  assert.equal(send[0].start_place, undefined);
});

test("a stay that overlaps a same-named stay starting another day is held, not merged", () => {
  const existing = [{ id: "h-old", trip_id: "t1", kind: "hotel", title: "Casa Azul", confirmation: "OTHER",
    starts_at: "2030-05-03T14:00:00Z", ends_at: "2030-05-05T11:00:00Z", start_tz: "Europe/Lisbon", start_place: { city: "Lisbon" } }];
  const { send, held } = planPush([stay()], { existing, trips, zones, cfg, now });
  assert.equal(send.length, 0);
  assert.match(held[0].reason, /overlaps/);
});

test("two hotels in one city are not matched by the city's name", () => {
  const existing = [{ id: "h-other", trip_id: "t1", kind: "hotel", title: "Grand Lisbon", confirmation: "G1",
    starts_at: "2030-05-02T14:00:00Z", ends_at: "2030-05-05T11:00:00Z", start_tz: "Europe/Lisbon", start_place: { city: "Lisbon" } }];
  const { send, held } = planPush([stay()], { existing, trips, zones, cfg, now });
  assert.equal(held.length, 0);
  assert.equal(send[0].id, "hotel-h1-20300502");
});

test("a confirmation another leg disputes is not written into the app", () => {
  const existing = [
    { id: "f1", trip_id: "t1", kind: "flight", confirmation: "XYZ999", starts_at: "2030-05-01T00:00:00Z", details: { number: "XY 72" } },
    { id: "f2", trip_id: "t1", kind: "flight", confirmation: null, starts_at: "2030-05-03T00:00:00Z", details: { number: "XY 80" } },
  ];
  const second = flight({ number: "80", depart: "2030-05-03T09:00:00+09:00", arrive: "2030-05-03T21:00:00+01:00" });
  const { send, held } = planPush([flight(), second], { existing, trips, zones, cfg, now });
  const f2 = send.find((b) => b.id === "f2");
  assert.equal(f2.confirmation, undefined);
  assert.ok(held.some((h) => /another leg/.test(h.reason)));
});

test("a train, a tour and a pending ticket map to the ingest's kinds; a cancel-by deadline goes along", () => {
  const train = mapEntry({ type: "train", status: "pending", confirmation: "T9", operator: "Railco", number: "G101", from_name: "Lisbon Oriente", from_city: "Lisbon",
    to_name: "Example Central", to_city: "Porto", depart: "2030-05-03T09:00:00+01:00", arrive: "2030-05-03T12:00:00+01:00", seats: ["7A", "7B"], passengers: ["Ann X", "Bob X"],
    cancel_by: "2030-05-02T09:00:00+01:00" }, { zones, cfg });
  assert.equal(train.kind, "train");
  assert.equal(train.status, "pending");
  assert.equal(train.title, "Railco G101");
  assert.equal(train.start_tz, "Europe/Lisbon");
  assert.equal(train.starts_local, "2030-05-03 09:00");
  assert.deepEqual(train.details.seats, { a: "7A", b: "7B" });
  assert.equal(train.cancel_by, "2030-05-02T08:00:00.000Z");
  const tour = mapEntry({ type: "tour", status: "confirmed", confirmation: "K1", name: "Old town walk", provider: "ToursCo", location: "Lisbon",
    depart: "2030-05-04T10:00:00+01:00", party_size: 2 }, { zones, cfg });
  assert.equal(tour.kind, "tour");
  assert.equal(tour.details.party_size, "2");
});

test("a booking no trip holds goes without a trip_id, flagged as an orphan; two trips holding it leave the choice to the ingest", () => {
  const far = flight({ depart: "2031-01-01T09:00:00+09:00", arrive: "2031-01-01T21:00:00+00:00" });
  const { send, orphans } = planPush([far], { trips, zones, cfg, now });
  assert.equal(send.length, 1);
  assert.equal(send[0].trip_id, undefined);
  assert.deepEqual(orphans, [send[0].id]);
  const two = [...trips, { id: "t2", starts: "2030-05-02", ends: "2030-05-08", travellers: [] }];
  const r = planPush([flight()], { trips: two, zones, cfg, now });
  assert.equal(r.send[0].trip_id, undefined);
  assert.deepEqual(r.orphans, []);
});

test("a car picked up two days after a trip ends is not that trip's, and is not sent", () => {
  const car = { type: "car_rental", status: "confirmed", confirmation: "C1", provider: "Carco", pickup_location: "Lisbon airport",
    depart: "2030-05-12T14:00:00+01:00", return: "2030-05-14T10:00:00+01:00", source_message_id: "m3" };
  const { send, skipped } = planPush([car], { trips, zones, cfg, now });
  assert.equal(send.length, 0);
  assert.equal(skipped[0].reason, "no trip holds its dates");
  assert.equal(planPush([{ ...car, depart: "2030-05-03T10:00:00+01:00" }], { trips, zones, cfg, now }).send[0].trip_id, "t1");
});

test("a car carries its price, policy, agency, supplier ref and desk details", () => {
  const car = { type: "car_rental", status: "confirmed", confirmation: "900100", provider: "Rentco", booked_via: "CarSite.com",
    references: "Supplier ref X12", vehicle: "Compact Car or similar", vehicle_class: "Compact", mileage: "Unlimited",
    pickup_location: "Airport Rental Center, 1 Main St", dropoff_location: "Airport Rental Center, 1 Main St",
    depart: "2030-05-02T15:45:00+01:00", return: "2030-05-09T10:00:00+01:00", phone: "+1 555 0100",
    hours: "Daily 5 AM - 11 PM", instructions: "Shuttle from arrivals", cost_amount: 200.50, currency: "usd", paid: "paid",
    cost_note: "Prepaid", cancellation: "Free until 48 hours before pickup; then 3 days' rental.", notes: "Print the voucher.", source_message_id: "m9" };
  const r = mapEntry(car, { cfg });
  assert.equal(r.booked_via, "CarSite.com");
  assert.deepEqual(r.cost, { amount: 200.50, currency: "USD", usd: 200.50, paid: "paid", note: "Prepaid" });
  assert.equal(r.cancellation, "Free until 48 hours before pickup; then 3 days' rental.");
  assert.equal(r.notes, "Print the voucher.");
  assert.deepEqual(r.details, { company: "Rentco", car: "Compact Car or similar", class: "Compact", mileage: "Unlimited",
    contact: "+1 555 0100", pickup_desk: "Daily 5 AM - 11 PM. Shuttle from arrivals", references: "Supplier ref X12" });
});

test("a car within a day of a trip's last day joins it; two days out it does not", () => {
  const t = [{ id: "t1", starts: "2030-05-01", ends: "2030-05-10", travellers: [] }];
  const car = (d) => ({ type: "car_rental", status: "confirmed", confirmation: "C1", provider: "Rentco", pickup_location: "Airport",
    depart: `${d}T23:30:00+01:00`, return: "2030-05-20T10:00:00+01:00", source_message_id: "m1" });
  assert.equal(planPush([car("2030-05-11")], { trips: t, cfg, now }).send[0]?.trip_id, "t1");
  assert.equal(planPush([car("2030-05-12")], { trips: t, cfg, now }).send.length, 0);
});

test("carPlace splits a pickup line into the place's name and its address", async () => {
  const { carPlace } = await import("../lib/reservations-push.mjs");
  assert.deepEqual(carPlace("1 Main St, Town, ST 00000 (Town Airport)"), { name: "Town Airport", address: "1 Main St, Town, ST 00000" });
  assert.deepEqual(carPlace("Town Airport, 1 Main St, Town"), { name: "Town Airport", address: "1 Main St, Town" });
  assert.deepEqual(carPlace("Town Airport"), { name: "Town Airport" });
  assert.equal(carPlace(""), undefined);
});

test("changedTrips: started trips and trips with created/updated/cancelled bookings, once each", async () => {
  const { changedTrips } = await import("../lib/reservations-push.mjs");
  const out = {
    trips_created: [{ id: "t-new" }, { id: "x", error: "nope" }],
    results: [
      { ok: true, action: "created", trip_id: "t-new" },
      { ok: true, action: "updated", trip_id: "t-two" },
      { ok: true, action: "unchanged", trip_id: "t-three" },
      { ok: false, action: "created", trip_id: "t-four" },
      { ok: true, action: "cancelled", trip_id: "t-two" },
      { ok: true, action: "created" },
    ],
  };
  assert.deepEqual(changedTrips(out), ["t-new", "t-two"]);
  assert.deepEqual(changedTrips({}), []);
});

// ── Mail never writes over what is better known (the reminder that moved a corrected flight back) ──
// A flight whose real time was filled in by a person; the airline's later reminder prints the day and nothing else.

const REAL_START = "2030-05-01T02:45:00.000Z"; // 11:45 on the departure airport's wall (Asia/Tokyo is +9)
const rowFor = (o = {}) => ({ id: "flight-abc123-xy-72-20300501", trip_id: "t1", kind: "flight", status: "confirmed", title: "XY 72", provider: "Skyline Air",
  confirmation: "ABC123", starts_at: REAL_START, start_tz: "Asia/Tokyo", ends_at: "2030-05-01T20:00:00.000Z", end_tz: "Europe/Lisbon",
  details: { number: "XY 72", airline: "Skyline Air" }, travellers: [], deleted: false, updated_by: "assistant", source: { via: "email" }, ...o });
const reminder = (o = {}) => flight({ depart: "2030-05-01", arrive: "2030-05-01T21:00:00+01:00", seats: undefined,
  notes: "Airline reminder; it prints only the flight number and date, not the route or times.", source_message_id: "m-rem", ...o });
const timeKeys = ["starts_local", "start_tz", "starts_at"];

test("a date-only reminder re-sent over a corrected flight leaves its start, notes and seats alone", () => {
  const existing = [rowFor({ notes: "Departs 11:45", details: { number: "XY 72", seats: { a: "50A", b: "50C" } } })];
  const { send, held } = planPush([reminder()], { existing, trips, zones, cfg, now });
  assert.equal(send.length, 1);
  const b = send[0];
  assert.equal(b.id, "flight-abc123-xy-72-20300501");
  for (const k of timeKeys) assert.equal(b[k], undefined, `${k} must not be sent`);
  assert.equal(b.notes, undefined);
  assert.equal(b.details?.seats, undefined);
  assert.equal(held.length, 0);
});

test("the same reminder is sent whole only when the row is not there at all, and then without the internal markers", () => {
  const { send, creates } = planPush([reminder()], { existing: [], trips, zones, cfg, now });
  assert.equal(send.length, 1);
  assert.deepEqual(creates, [send[0].id]);
  assert.equal("starts_placeholder" in send[0], false);
  assert.equal("ends_placeholder" in send[0], false);
});

test("a date that disagrees with a real time is held and reported, never applied", () => {
  const { send, held } = planPush([reminder({ depart: "2030-05-02" })], { existing: [rowFor()], trips, zones, cfg, now });
  for (const k of timeKeys) assert.equal(send[0]?.[k], undefined);
  assert.ok(held.some((h) => /gives only the day 2030-05-02/.test(h.reason) && h.reason.includes("flight-abc123-xy-72-20300501")), JSON.stringify(held));
});

test("a date-only start fills a row that has none, and a real time replaces a placeholder", () => {
  const blank = rowFor({ starts_at: null, start_tz: null });
  assert.equal(planPush([reminder()], { existing: [blank], trips, zones, cfg, now }).send[0].starts_at, "2030-05-01");
  const placeholder = rowFor({ starts_at: "2030-05-01T00:00:00.000Z", start_tz: "America/Los_Angeles" });
  const b = planPush([flight()], { existing: [placeholder], trips, zones, cfg, now }).send[0];
  assert.equal(b.starts_local, "2030-05-01 09:00");
});

test("a different real time replaces the app's, unless a person set the app's: that is held", () => {
  const moved = flight({ depart: "2030-05-01T13:15:00+09:00" });
  const open = planPush([moved], { existing: [rowFor()], trips, zones, cfg, now });
  assert.equal(open.send[0].starts_local, "2030-05-01 13:15");
  assert.equal(open.held.length, 0);
  const edits = new Map([["flight-abc123-xy-72-20300501", new Set(["starts"])]]);
  const locked = planPush([moved], { existing: [rowFor()], trips, zones, cfg, now, edits });
  for (const k of timeKeys) assert.equal(locked.send[0][k], undefined);
  assert.match(locked.held[0].reason, /set by hand through the trip tools/);
});

test("a booking made by hand, or last changed in the app, keeps its time against mail that differs", () => {
  const moved = flight({ depart: "2030-05-01T13:15:00+09:00" });
  const hand = planPush([moved], { existing: [rowFor({ source: { via: "agent" } })], trips, zones, cfg, now });
  assert.equal(hand.send[0].starts_local, undefined);
  assert.match(hand.held[0].reason, /made by hand/);
  const app = planPush([moved], { existing: [rowFor({ updated_by: "ann" })], trips, zones, cfg, now });
  assert.equal(app.send[0].starts_local, undefined);
  assert.match(app.held[0].reason, /changed by a person in the app/);
});

test("seats and cabin only fill what the row lacks", () => {
  const e = flight({ cabin: "Main" });
  const existing = [rowFor({ details: { number: "XY 72", seats: { a: "9A" }, cabin: "Business" } })];
  const b = planPush([e], { existing, trips, zones, cfg, now }).send[0];
  assert.deepEqual(b.details.seats, { a: "9A", b: "1B" }); // Ann's own seat stays, Bob's is filled
  assert.equal(b.details.cabin, undefined);
  const typed = planPush([e], { existing: [rowFor({ details: { number: "XY 72", Seats: "1C Ann, 1D Bob (together)" } })], trips, zones, cfg, now }).send[0];
  assert.equal(typed.details?.seats, undefined);
});

test("a cancelled row stays cancelled when a person cancelled it; an unedited one follows the mail", () => {
  const edits = new Map([["flight-abc123-xy-72-20300501", new Set(["status"])]]);
  const gone = rowFor({ status: "cancelled" });
  const kept = planPush([flight()], { existing: [gone], trips, zones, cfg, now, edits });
  assert.equal(kept.send[0].status, "cancelled");
  assert.match(kept.held[0].reason, /the email says confirmed, the app has cancelled/);
  assert.equal(planPush([flight()], { existing: [gone], trips, zones, cfg, now }).send[0].status, "confirmed");
  // a to-book row is exactly what a confirmation is for
  assert.equal(planPush([flight()], { existing: [rowFor({ status: "to_book" })], trips, zones, cfg, now, edits }).send[0].status, "confirmed");
});

test("a booking removed in the app is not created again from mail", () => {
  const { send, held } = planPush([flight()], { existing: [rowFor({ deleted: true })], trips, zones, cfg, now });
  assert.equal(send.length, 0);
  assert.match(held[0].reason, /was removed in the app/);
});

// ── The I/O half against a fake REST API that caps a read at 1000 rows, as the real one does ──

function fakeApi({ trips: tripRows, reservations, hideFromLists = [], cap = 1000 }) {
  const posted = [], urls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    urls.push(`${init.method || "GET"} ${u.pathname}${u.search}`);
    if (u.pathname.startsWith("/functions/")) {
      const body = JSON.parse(init.body);
      posted.push(body);
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ok: true, results: body.reservations.map((r) => ({ ok: true, id: r.id, trip_id: r.trip_id || "t1", action: "updated" })) }) };
    }
    const table = u.pathname.split("/").pop();
    const q = u.searchParams;
    let rows = table === "tc_trips" ? tripRows : reservations;
    const ids = (q.get("id") || "").startsWith("in.(") ? q.get("id").slice(4, -1).split(",") : null;
    if (ids) rows = rows.filter((r) => ids.includes(r.id));
    else if (table === "tc_reservations") rows = rows.filter((r) => !hideFromLists.includes(r.id));
    rows = [...rows].sort((a, b) => a.id.localeCompare(b.id));
    const off = Number(q.get("offset") || 0), lim = Math.min(Number(q.get("limit") || cap), cap);
    return { ok: true, status: 200, headers: { get: (h) => (h.toLowerCase() === "content-range" ? `${off}-${off + lim - 1}/${rows.length}` : null) }, json: async () => rows.slice(off, off + lim) };
  };
  return { fetchImpl, posted, urls };
}
const pushOpts = (api, extra = {}) => ({ fetchImpl: api.fetchImpl, config: { ...cfg, enabled: true }, credentials: { base: "http://api.test", key: "k" }, edits: new Map(), zones, ...extra });
const tripRow = { id: "t1", name: "Trip", starts: "2030-05-01", ends: "2030-05-10", travellers: [{ id: "a" }, { id: "b" }] };
const filler = (n) => Array.from({ length: n }, (_, i) => ({ id: `aaa-filler-${String(i).padStart(5, "0")}`, trip_id: "t1", kind: "other", status: "confirmed", title: `x${i}`, details: {}, travellers: [] }));

test("the app's rows are read past the 1000-row cap, so a row on the second page is updated, never re-created", async () => {
  const { pushReservations } = await import("../lib/reservations-push.mjs");
  const api = fakeApi({ trips: [tripRow], reservations: [...filler(1200), rowFor({ notes: "Departs 11:45" })] });
  const out = await pushReservations([reminder()], pushOpts(api));
  assert.equal(out.ok, true, out.error);
  const sent = api.posted.flatMap((p) => p.reservations).find((r) => r.id === "flight-abc123-xy-72-20300501");
  assert.ok(sent, "the flight was sent");
  for (const k of [...timeKeys, "notes"]) assert.equal(sent[k], undefined, `${k} must not be sent over the corrected row`);
  assert.ok(api.urls.some((u) => /tc_reservations.*offset=1000/.test(u)), "a second page was asked for");
});

test("a booking about to be created is looked up by id first: a row the list read missed is updated, not overwritten", async () => {
  const { pushReservations } = await import("../lib/reservations-push.mjs");
  const target = rowFor({ notes: "Departs 11:45" });
  const api = fakeApi({ trips: [tripRow], reservations: [target], hideFromLists: [target.id] });
  const logs = [];
  const out = await pushReservations([reminder()], pushOpts(api, { log: (m) => logs.push(m) }));
  assert.equal(out.ok, true, out.error);
  const sent = api.posted.flatMap((p) => p.reservations).find((r) => r.id === target.id);
  for (const k of [...timeKeys, "notes"]) assert.equal(sent[k], undefined, `${k} must not be sent over the corrected row`);
  assert.ok(logs.some((l) => /already in the app that the first read did not return/.test(l)), logs.join("\n"));
});

test("a removed row found by the id lookup is held, not brought back", async () => {
  const { pushReservations } = await import("../lib/reservations-push.mjs");
  const target = rowFor({ deleted: true });
  const api = fakeApi({ trips: [tripRow], reservations: [target], hideFromLists: [target.id] });
  const out = await pushReservations([reminder()], pushOpts(api));
  assert.equal(api.posted.flatMap((p) => p.reservations).some((r) => r.id === target.id), false);
  assert.ok(out.plan.held.some((h) => /was removed in the app/.test(h.reason)));
});
