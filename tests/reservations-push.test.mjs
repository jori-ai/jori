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
