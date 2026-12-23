// trip-flights.test.mjs — flights with terminals, connections, lounges and cards
// (lib/trip-flights.mjs) and every place that uses them. The database's answer is
// stubbed: made-up people, flights, lounges and cards.
//
// Run: node --test tests/trip-flights.test.mjs
import "./synthetic-instance.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { personFor, loadFlights, flightText, flightsText, matchFlight, departureDate, SECURITY_LINE } from "../lib/trip-flights.mjs";
import { tripPlanTurn } from "../lib/trip-plan-turn.mjs";
import { flightBrief } from "../lib/hum-intent.mjs";
import { readFlights, TIMELINE_RULE } from "../lib/claim-freshness.mjs";
import { render } from "../lib/morning-digest.mjs";

const PEOPLE = [{ id: "one", emails: ["one@example.com"] }, { id: "two", emails: ["two@example.com"] }];
const inHours = (h) => new Date(Date.now() + h * 3600e3).toISOString();
const flight = (over = {}) => ({
  trip_id: "t1", trip: "Test trip", reservation_id: "r1", number: "XX 12", title: "Flight to Harbour City", confirmation: "SECRET1",
  travelling: true, people: ["one", "two"], dep: inHours(20), arr: inHours(30), dep_tz: "UTC", arr_tz: "Asia/Tokyo",
  dep_local: "Thu 2 May 06:00", arr_local: "Fri 3 May 01:00",
  from: "AAA", from_city: "Home City", from_terminal: "2", from_terminal_usual: true, from_gate: null,
  to: "BBB", to_city: "Harbour City", to_terminal: "International", to_terminal_usual: false, to_gate: "41",
  baggage: null, status: "scheduled", delay_minutes: 0, checked_at: null, checked_bags: 0,
  connection: { airport: "AAA", city: "Home City", minutes: 95, needed: 60, state: "tight", note: "Change of terminal", tip: null, from_number: "XX 11" },
  lounge: { name: "Quiet Lounge", place: "Terminal 2, level 3", enter_local: "04:00", leave_local: "05:20", reason: "Closest to the gates", use: "your Sample Card", maybe: false, others: ["Other Lounge"] },
  car_return: { title: "Sample Cars", confirmation: "SECRET2", return_by_local: "03:15", due_local: "03:30", where: "Lot 4", note: null, returned: false },
  ...over,
});

test("the person is matched exactly; an unknown one is never the owner", () => {
  assert.equal(personFor(PEOPLE, "owner", { owner_email: "ONE@example.com" }), "one");
  assert.equal(personFor(PEOPLE, "owner", { owner_email: "x@example.com", owner_id: "two" }), "two");
  assert.equal(personFor(PEOPLE, "two@example.com", { owner_email: "one@example.com" }), "two");
  for (const who of ["three@example.com", "", null, undefined, "on"]) assert.equal(personFor(PEOPLE, who, { owner_email: "one@example.com" }), null);
});

test("loadFlights asks for that person only, and never for an unknown one", async () => {
  const asked = [];
  const call = async (person, days) => { asked.push([person, days]); return { flights: [flight()] }; };
  const opts = { call, peopleOf: async () => PEOPLE, owner: { owner_email: "one@example.com" } };
  assert.equal((await loadFlights({ ...opts, audience: "two@example.com", days: 5 })).ok, true);
  assert.deepEqual(asked, [["two", 5]]);
  const unknown = await loadFlights({ ...opts, audience: "three@example.com" });
  assert.equal(unknown.ok, false);
  assert.deepEqual(unknown.flights, []);
  assert.equal(asked.length, 1, "the database is not asked at all");
});

test("a missing function, a failure or an odd answer is an error, not 'no flights'", async () => {
  const opts = { peopleOf: async () => PEOPLE, owner: { owner_email: "one@example.com" } };
  const missing = await loadFlights({ ...opts, call: async () => { throw Object.assign(new Error("HTTP 404"), { status: 404 }); } });
  assert.deepEqual([missing.ok, missing.missing], [false, true]);
  for (const call of [async () => { throw new Error("timeout"); }, async () => null, async () => ({}), async () => ({ flights: null })]) {
    const r = await loadFlights({ ...opts, call });
    assert.equal(r.ok, false);
    assert.ok(r.error);
  }
  assert.equal((await loadFlights({ ...opts, call: async () => ({ flights: [] }) })).ok, true);
  assert.equal((await loadFlights({ ...opts, peopleOf: async () => { throw new Error("down"); }, call: async () => ({ flights: [] }) })).ok, false);
});

test("the text says usually, names the card, and leaves out booking codes", () => {
  const t = flightText(flight());
  assert.match(t, /Home City \(AAA\), usually Terminal 2 \(not assigned yet\)/);
  assert.match(t, /Harbour City \(BBB\), International, gate 41/);
  assert.match(t, /Connection from XX 11 at Home City: 1h 35m, about 1h needed, tight/);
  assert.match(t, /Lounge: Quiet Lounge.*04:00 to 05:20.*To get in: your Sample Card/);
  assert.match(t, /Rental car to return first: Sample Cars, be there by 03:15/);
  assert.match(t, /no checked bags/);
  assert.ok(!t.includes("SECRET"));
});

test("what isn't known is said or left out, never guessed", () => {
  const t = flightText(flight({ from_terminal: null, to_terminal: null, to_gate: null, connection: null, lounge: null, car_return: null, checked_bags: null }));
  assert.match(t, /terminal not known yet/);
  for (const w of ["Lounge", "Connection", "Rental", "bags", "null", "undefined"]) assert.ok(!t.includes(w), w);
  assert.ok(!flightText(flight({ lounge: { ...flight().lounge, use: null } })).includes("To get in"));
  assert.ok(!flightText(flight({ car_return: { ...flight().car_return, returned: true } })).includes("Rental"));
});

test("long lists are cut between flights and say so", () => {
  const t = flightsText([flight(), flight({ number: "XX 13" }), flight({ number: "XX 14" })], { cap: 700 });
  assert.match(t, /XX 12/);
  assert.match(t, /\(\d more; trip_flights has them all\)$/);
  assert.equal(flightsText([]), "");
});

test("a flight known from elsewhere matches on number and time", () => {
  const f = flight();
  assert.equal(matchFlight([f], "xx12", Date.parse(f.dep)), f);
  assert.equal(matchFlight([f], "XX12", Date.parse(f.dep) + 72 * 3600e3), null);
  assert.equal(matchFlight([flight({ number: null })], undefined, Date.parse(f.dep)), null);
  assert.equal(departureDate({ dep: "2030-05-02T23:30:00Z", dep_tz: "Asia/Tokyo" }), "2030-05-03");
});

const today = new Date().toISOString().slice(0, 10);
const plus = (n) => new Date(Date.now() + n * 86400e3).toISOString().slice(0, 10);
const trip = { trips: [{ id: "t1", name: "Test trip", starts: today, ends: plus(9) }], days: [], bookings: [], read_at: "x" };

test("the chat block carries the flights on a trip; a failed read leaves the block as it was", async () => {
  const seen = [];
  const block = await tripPlanTurn({ text: "hello", tz: "UTC", loader: async () => trip, flightLoader: async (o) => { seen.push(o.audience); return { ok: true, flights: [flight(), flight({ number: "XX 99", dep: inHours(200) })] }; } });
  assert.match(block, /Flights \(times are local/);
  assert.match(block, /your Sample Card/);
  assert.ok(!block.includes("XX 99"), "a flight beyond the next days stays out");
  assert.deepEqual(seen, ["owner"]);
  const plain = await tripPlanTurn({ text: "hello", tz: "UTC", loader: async () => trip, flightLoader: async () => ({ ok: false, flights: [], error: "no" }) });
  assert.match(plain, /<trip-plan>/);
  assert.ok(!plain.includes("Flights ("));
  assert.equal(await tripPlanTurn({ text: "hello", tz: "UTC", loader: async () => trip, flightLoader: async () => { throw new Error("down"); } }), plain);
});

test("hum's intent takes only the user's own flights, and null when unreadable", () => {
  const errors = [];
  const mine = flight(), theirs = flight({ number: "XX 50", travelling: false });
  const got = flightBrief(errors, () => JSON.stringify({ flights: [theirs, mine], text: ["theirs", "mine"] }));
  assert.deepEqual([got.items.map((f) => f.number), got.lines], [["XX 12"], ["mine"]]);
  assert.equal(flightBrief(errors, () => { throw new Error("exit 2"); }), null);
  assert.equal(errors.length, 1);
});

function travelLane(intent, flightsJson) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "travel-lane-"));
  try {
    fs.mkdirSync(path.join(home, "Dev/jori/data"), { recursive: true });
    if (flightsJson) fs.writeFileSync(path.join(home, "Dev/jori/data/flights.json"), JSON.stringify(flightsJson));
    const env = { ...process.env, HOME: home };
    delete env.JORI_HOME;
    const lane = fileURLToPath(new URL("../agent/scripts/hum-harvesters/travel.mjs", import.meta.url));
    return JSON.parse(execFileSync(process.execPath, [lane], { input: JSON.stringify({ situation: {}, context: {}, intent }), env, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

test("the travel lane adds the airport side, and works from flights.json alone", () => {
  const f = flight();
  const row = { number: "XX12", to: "BBB", depart: f.dep, status: "confirmed" };
  const intent = { flights: { items: [f], lines: ["the lines"] } };
  const both = travelLane(intent, [row]);
  assert.equal(both.supporting_data.count, 1, "one flight, not two");
  assert.equal(both.supporting_data.airport_text, "the lines");
  const alone = travelLane(null, [row]);
  assert.equal(alone.dedup_key, both.dedup_key);
  assert.ok(!("airport" in alone.supporting_data));
  const fromTrip = travelLane(intent, null);
  assert.equal(fromTrip.supporting_data.airport_text, "the lines");
  assert.equal(fromTrip.dedup_key, `travel:XX 12:${departureDate(f)}`);
  assert.equal(travelLane(intent, [{ ...row, status: "refunded" }]), null, "a booking cancelled in flights.json stays quiet");
  assert.equal(travelLane({ flights: { items: [flight({ status: "cancelled" })], lines: ["x"] } }, null), null);
});

test("the fact check sees the flight details, and nothing when they can't be read", async () => {
  const block = await readFlights(async () => ({ ok: true, flights: [flight()] }));
  assert.match(block, /FLIGHT DETAILS/);
  assert.match(block, /your Sample Card/);
  assert.ok(!block.includes("SECRET"));
  assert.equal(await readFlights(async () => ({ ok: false, flights: [] })), "");
  assert.equal(await readFlights(async () => { throw new Error("down"); }), "");
  assert.match(TIMELINE_RULE, /FLIGHT DETAILS/);
});

test("the morning brief shows the flights, escaped, and no section without them", () => {
  const packet = { today: "2030-05-02", calendar: [], tasks: null, overnight_mail: [], news: {}, news_errors: [], events: [], weather: null, trip_day: null, city: "Home City" };
  const html = render({ ...packet, flights: [flightText(flight({ lounge: { ...flight().lounge, name: "A <b> Lounge" } }))] }, { overnight: null, news: {}, events: [] });
  assert.match(html, />FLIGHTS</);
  assert.match(html, /A &lt;b&gt; Lounge/);
  assert.ok(!render(packet, { overnight: null, news: {}, events: [] }).includes(">FLIGHTS<"));
});

test("bin/trip starts and refuses cleanly without a database or the write module", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "trip-cli-"));
  const env = { ...process.env, HOME: home, SUPABASE_SERVICE_ROLE_KEY: "" };
  delete env.JORI_HOME;
  const cli = fileURLToPath(new URL("../bin/trip", import.meta.url));
  try {
    execFileSync(process.execPath, [cli, "flights", "--json"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    assert.fail("no database must not read as no flights");
  } catch (e) {
    assert.equal(e.status, 2, e.stderr);
    assert.match(`${e.stdout}${e.stderr}`, /couldn't be read|trip database/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("each backup lounge has its own card, or says none is listed", () => {
  const lounge = { name: "Lounge One", use: "Show Card A", others: ["Lounge Two", "Lounge Three"] };
  const t = flightText(flight({ lounge: { ...lounge, other_lounges: [{ name: "Lounge Two", place: "Gate 5", use: "Show Card B" }, { name: "Lounge Three", use: null }] } }));
  assert.match(t, /Other lounge they can use: Lounge Two, Gate 5\. To get in: Show Card B/);
  assert.match(t, /Lounge Three\. Which card is not listed here/);
  assert.match(flightText(flight({ lounge })), /Lounge Two\. Which card is not listed here/, "an older database gives names only");
});

test("security minutes only when measured, with the time read; otherwise just the page", () => {
  const security = { feed: true, source: "Sample Waits", source_url: "https://example.com/waits" };
  const read_at = "2030-05-02T09:07:00Z";
  assert.match(flightText(flight({ security: { ...security, general: 18, precheck: 0, read_at } })), /Security line at Home City: PreCheck 0 min, regular 18 min, measured at 09:07 local time/);
  assert.match(flightText(flight({ security: { ...security, general: 18, precheck: null, read_at } })), /Home City: regular 18 min, measured/);
  for (const s of [security, { ...security, precheck: null, general: null, read_at }, { ...security, precheck: 5 }]) {
    const line = flightText(flight({ security: s })).split("\n").find((l) => l.startsWith(SECURITY_LINE));
    assert.match(line, /no live figure here.*https:\/\/example\.com\/waits/);
    assert.ok(!/\d+ min/.test(line)); // lang-regex-ok: our own fixed wording
  }
  assert.ok(!flightText(flight({ security: null })).includes(SECURITY_LINE));
});

test("in the turn block a slow plan never costs the flights, nor slow flights the plan", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const trip = { trips: [{ id: "t1", name: "Test trip", starts: today, ends: "2099-01-01" }], days: [], bookings: [], read_at: "x" };
  const never = () => new Promise(() => {});
  const ok = async () => ({ ok: true, flights: [flight()] });
  const failed = await tripPlanTurn({ text: "hello", tz: "UTC", waitMs: 40, loader: async () => { throw new Error("no answer"); }, flightLoader: ok });
  for (const part of ["didn't answer", "XX 12", "your Sample Card"]) assert.ok(failed.includes(part), part);
  const plan = await tripPlanTurn({ text: "hello", tz: "UTC", waitMs: 40, loader: async () => trip, flightLoader: never });
  assert.match(plan, /Trip under way: Test trip/);
  assert.ok(!plan.includes("Flights ("));
  let started = false;
  await tripPlanTurn({ text: "hello", tz: "UTC", waitMs: 40, flightLoader: async () => { started = true; return ok(); },
    loader: async (o) => { assert.equal(o.audience, "owner"); assert.equal(o.maxWaitMs, 40); await new Promise((r) => setTimeout(r, 5)); assert.ok(started, "read at the same time"); return trip; } });
});
