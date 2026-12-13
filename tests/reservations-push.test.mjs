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
    to_name: "Porto Campanha", to_city: "Porto", depart: "2030-05-03T09:00:00+01:00", arrive: "2030-05-03T12:00:00+01:00", seats: ["7A", "7B"], passengers: ["Ann X", "Bob X"],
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
    hours: "Daily 5 AM - 11 PM", instructions: "Shuttle from arrivals", cost_amount: 239.87, currency: "usd", paid: "paid",
    cost_note: "Prepaid", cancellation: "Free until 48 hours before pickup; then 3 days' rental.", notes: "Print the voucher.", source_message_id: "m9" };
  const r = mapEntry(car, { cfg });
  assert.equal(r.booked_via, "CarSite.com");
  assert.deepEqual(r.cost, { amount: 239.87, currency: "USD", usd: 239.87, paid: "paid", note: "Prepaid" });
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
