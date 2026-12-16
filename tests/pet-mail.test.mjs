import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { parsePetMail, petMailQueries, isOwnPetRequestCandidate, mergePetSignals, petStatusByCode } from "../lib/flights-scan.mjs";
import { planPetPush, foldPet, DEFAULTS } from "../lib/reservations-push.mjs";

const DIR = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "pet-mail");
const fixtures = fs.readdirSync(DIR).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8")));
const opts = { senders: ["opendoorsnfp.com", "opendoorsnfp.org"], airlines: ["aa.com", "jetblue.com", "united.com"], animalIds: ["12345678"] };

// ── Parsing the real (redacted) mails ──

for (const f of fixtures) {
  test(`fixture ${f.id}: ${f.expect ? `${f.expect.status} ${f.expect.codes}` : "no signal"}`, () => {
    const s = parsePetMail({ id: f.id, from: f.from, subject: f.subject, body: f.body, at: f.date }, opts);
    if (!f.expect) return assert.equal(s, null);
    assert.equal(s.status, f.expect.status);
    assert.deepEqual(s.codes, f.expect.codes);
    assert.equal(s.carrier, f.expect.carrier);
    assert.equal(s.message_id, f.id);
  });
}

test("another animal's authorization at the airline is not the pet's", () => {
  const f = fixtures.find((x) => x.id === "aa-authorized");
  assert.equal(parsePetMail({ ...f, at: f.date }, { ...opts, animalIds: ["99999999"] }), null);
  assert.ok(parsePetMail({ ...f, at: f.date }, { ...opts, animalIds: [] }), "no ids configured → any id");
});

test("a reply or forward of a pet mail is not one, nor is the same template from another sender", () => {
  const f = fixtures.find((x) => x.id === "od-approved-2026");
  assert.equal(parsePetMail({ ...f, subject: `Re: ${f.subject}` }, opts), null);
  assert.equal(parsePetMail({ ...f, subject: `Fwd: ${f.subject}` }, opts), null);
  assert.equal(parsePetMail({ ...f, from: "Someone <someone@example.com>" }, opts), null);
});

test("queries: the service, airline authorizations, and the user's sent mail naming the pet", () => {
  const q = petMailQueries(1700000000, { petName: "Rex", airlines: ["aa.com", "jetblue.com"], senders: ["opendoorsnfp.com"] });
  assert.deepEqual(q, [
    "from:(opendoorsnfp.com) after:1700000000",
    'from:(aa.com OR jetblue.com) "service animal" after:1700000000',
    'in:sent to:(aa.com OR jetblue.com) "Rex" after:1700000000',
  ]);
  assert.equal(petMailQueries(1, { petName: "", airlines: ["aa.com"], senders: [] }).length, 1);
});

test("own request candidates: sent by the user to an airline only", () => {
  const airlines = ["jetblue.com", "etihad.ae"];
  assert.equal(isOwnPetRequestCandidate({ from: "Me <me@example.com>", to: "Pets <reservations@etihad.ae>", labels: ["SENT"] }, { airlines }), true);
  assert.equal(isOwnPetRequestCandidate({ from: "Me <me@example.com>", to: "noreply@opendoorsnfp.com", labels: ["SENT"] }, { airlines }), false);
  assert.equal(isOwnPetRequestCandidate({ from: "Me <me@example.com>", to: "assistant@example.net", labels: ["SENT"] }, { airlines }), false);
  assert.equal(isOwnPetRequestCandidate({ from: "Air <reservations@jetblue.com>", to: "me@example.com", labels: ["INBOX"] }, { airlines }), false);
});

test("signals: one per message, kept until stale; confirmed beats a later requested", () => {
  const now = Date.parse("2026-12-14T00:00:00Z");
  const a = { message_id: "m1", at: "2026-11-17T00:00:00Z", status: "requested", codes: ["QWERTY"], via: "notification_service" };
  const b = { message_id: "m2", at: "2026-11-24T00:00:00Z", status: "confirmed", codes: ["QWERTY"], via: "notification_service" };
  const c = { message_id: "m3", at: "2026-12-01T00:00:00Z", status: "requested", codes: ["QWERTY", "ASDFGH"], via: "own_request" };
  const old = { message_id: "m0", at: "2024-01-01T00:00:00Z", status: "confirmed", codes: ["OLDOLD"], via: "airline" };
  const kept = mergePetSignals([old, a], [b, c, { ...a }], { now });
  assert.deepEqual(kept.map((s) => s.message_id), ["m1", "m2", "m3"]);
  const by = petStatusByCode(kept);
  assert.equal(by.get("QWERTY").status, "confirmed");
  assert.equal(by.get("ASDFGH").status, "requested");
});

// ── Planning the app updates ──

const cfg = { ...DEFAULTS, pet_mail: true, pet_name: "Rex", pet_skip_trips: ["far26"], pet_hold_trips: [] };
const now = Date.parse("2027-01-01T00:00:00Z");
const row = (o = {}) => ({ id: "flight-qwerty-b6-1-20270301", trip_id: "home27", kind: "flight", status: "confirmed", title: "B6 1",
  confirmation: "QWERTY", starts_at: "2027-03-01T12:00:00Z", ends_at: "2027-03-01T15:00:00Z", details: { number: "B6 1" }, ...o });
const sig = (status, code = "QWERTY") => new Map([[code, { message_id: "m", status, codes: [code], code }]]);

test("approved fills the pet on every leg with the code: joining, cabin, confirmed, the code as reference", () => {
  const back = row({ id: "flight-qwerty-b6-2-20270308", starts_at: "2027-03-08T12:00:00Z", ends_at: "2027-03-08T15:00:00Z" });
  const p = planPetPush(sig("confirmed"), { existing: [row(), back], cfg, now });
  assert.equal(p.send.length, 2);
  assert.deepEqual(p.send[0], { id: "flight-qwerty-b6-1-20270301", trip_id: "home27", kind: "flight",
    pet: { joining: true, carrier_status: "confirmed", method: "cabin", carrier_ref: "QWERTY" }, pet_source: "m" });
});

test("in progress → requested; a code in the row's references matches too", () => {
  const p = planPetPush(sig("requested", "ASDFGH"), { existing: [row({ details: { references: "ASDFGH (email); Ticket 279-1" } })], cfg, now });
  assert.equal(p.send[0].pet.carrier_status, "requested");
});

test("no flight with the code yet → held, nothing created", () => {
  const p = planPetPush(sig("confirmed", "NOSUCH"), { existing: [row()], cfg, now });
  assert.equal(p.send.length, 0);
  assert.match(p.held[0].reason, /no flight with this code/);
});

test("never joins the pet on a skipped trip, nor on a row the user marked not joining", () => {
  let p = planPetPush(sig("confirmed"), { existing: [row({ trip_id: "far26" })], cfg, now });
  assert.equal(p.send.length, 0);
  assert.match(p.skipped[0].reason, /not travelling on far26/);
  p = planPetPush(sig("confirmed"), { existing: [row({ pet: { joining: false } })], cfg, now });
  assert.equal(p.send.length, 0);
  assert.match(p.skipped[0].reason, /not joining/);
});

test("held trips are reported, not sent", () => {
  const p = planPetPush(sig("confirmed"), { existing: [row()], cfg: { ...cfg, pet_hold_trips: ["home27"] }, now });
  assert.equal(p.send.length, 0);
  assert.match(p.held[0].reason, /pet_hold_trips/);
});

test("confirmed is never moved back to requested; method and reference already set are kept", () => {
  let p = planPetPush(sig("requested"), { existing: [row({ pet: { joining: true, carrier_status: "confirmed" } })], cfg, now });
  assert.equal(p.send.length, 0);
  assert.match(p.skipped[0].reason, /already confirmed/);
  p = planPetPush(sig("confirmed"), { existing: [row({ pet: { joining: true, method: "seat", carrier_status: "requested", carrier_ref: "X1" } })], cfg, now });
  assert.deepEqual(p.send[0].pet, { joining: true, carrier_status: "confirmed" });
});

test("flights already over, cancelled rows, hotels and a disabled config are left alone", () => {
  assert.match(planPetPush(sig("confirmed"), { existing: [row()], cfg, now: Date.parse("2027-04-01T00:00:00Z") }).skipped[0].reason, /already over/);
  assert.equal(planPetPush(sig("confirmed"), { existing: [row({ status: "cancelled" })], cfg, now }).held.length, 1);
  assert.equal(planPetPush(sig("confirmed"), { existing: [row({ kind: "hotel" })], cfg, now }).held.length, 1);
  assert.deepEqual(planPetPush(sig("confirmed"), { existing: [row()], cfg: { ...cfg, pet_mail: false }, now }), { send: [], held: [], skipped: [] });
});

test("a pet update rides on the same row's booking update, or goes on its own", () => {
  const pets = planPetPush(sig("confirmed"), { existing: [row()], cfg, now });
  const withBooking = foldPet({ send: [{ id: row().id, trip_id: "home27", kind: "flight", status: "confirmed" }], held: [], skipped: [] }, pets);
  assert.equal(withBooking.send.length, 1);
  assert.equal(withBooking.send[0].pet.carrier_status, "confirmed");
  const alone = foldPet({ send: [], held: [], skipped: [] }, pets);
  assert.deepEqual(Object.keys(alone.send[0]).sort(), ["id", "kind", "pet", "trip_id"]);
});
