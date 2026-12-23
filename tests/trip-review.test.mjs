import test from "node:test";
import assert from "node:assert/strict";
import { plansFrom, reviewEmail, rowFromBooking, zonedToIso, reviewAfterPush, needsAttention, chatText, chatPlain, tripChangeLine } from "../lib/trip-review.mjs";

const now = Date.parse("2030-04-01T00:00:00Z");
const leg = (id, number, from, to, dep, arr) => ({ id, kind: "flight", title: number, provider: "Skyline", confirmation: "ABC123", status: "confirmed",
  starts_local: dep, start_tz: "America/New_York", ends_local: arr, end_tz: "America/New_York",
  start_place: { code: from }, end_place: { code: to }, travellers: [], details: { number, seats: { ann: "1A" } },
  source: { via: "email", message_id: "m1", subject: "Your booking ABC123" } });
const out = leg("f1", "XY 1", "AAA", "BBB", "2030-05-01 09:00", "2030-05-01 12:00");
const back = leg("f2", "XY 2", "BBB", "AAA", "2030-05-05 18:00", "2030-05-05 21:00");
const trip = { id: "t1", name: "Seaside", starts: "2030-05-01", ends: "2030-05-05", travellers: [{ id: "ann", name: "Ann" }] };

test("local times become instants in their zone", () => {
  assert.equal(zonedToIso("2030-05-01 09:00", "America/New_York"), "2030-05-01T13:00:00.000Z");
  assert.equal(rowFromBooking(out, { id: "f1", trip_id: "t1" }).starts_at, "2030-05-01T13:00:00.000Z");
});

test("bookings group by the email they came from; a booking the app already had is not news", () => {
  const plans = plansFrom([out, back, { ...back, id: "f3", source: { message_id: "m2" } }], [
    { ok: true, id: "f1", trip_id: "t1", action: "created" }, { ok: true, id: "f2", trip_id: "t1", action: "created" },
    { ok: true, id: "f3", trip_id: "t1", action: "unchanged" }]);
  assert.equal(plans.length, 1);
  assert.equal(plans[0].bookings.length, 2);
});

test("the email names the trip, a new trip, and the issues most serious first", () => {
  const [plan] = plansFrom([out, back], [{ ok: true, id: "f1", trip_id: "t1", action: "created" }, { ok: true, id: "f2", trip_id: "t1", action: "created" }]);
  const rows = [rowFromBooking(out, { id: "f1", trip_id: "t1" }), rowFromBooking(back, { id: "f2", trip_id: "t1" })];
  const mail = reviewEmail(plan, { trips: { t1: trip }, rowsByTrip: { t1: rows }, created: new Set(["t1"]), now });
  assert.match(mail.subject, /^Booking: Skyline ABC123 → Seaside \(1 issue\)$/);
  assert.match(mail.text, /Only you can see it/);
  assert.match(mail.text, /1\. Problem: Nowhere to stay/);
  assert.match(mail.text, /XY 1 AAA → BBB, Wed 1 May 09:00 \(added\)/);
});

test("a clean trip says no issues", () => {
  const stay = { id: "h1", kind: "hotel", title: "Inn", status: "confirmed", starts_at: "2030-05-01T15:00:00-04:00", ends_at: "2030-05-05T11:00:00-04:00",
    start_tz: "America/New_York", start_place: { city: "BBB" } };
  const [plan] = plansFrom([out], [{ ok: true, id: "f1", trip_id: "t1", action: "updated" }]);
  const rows = [rowFromBooking(out, { id: "f1", trip_id: "t1" }), rowFromBooking(back, { id: "f2", trip_id: "t1" }), stay];
  const mail = reviewEmail(plan, { trips: { t1: trip }, rowsByTrip: { t1: rows }, now });
  assert.match(mail.text, /No issues\./);
  assert.match(mail.subject, /\(no issues\)$/);
});

test("a dry run lays the planned bookings over the app and prints, never sends", async () => {
  let sent = 0;
  const logs = [];
  const mails = await reviewAfterPush({ plan: { send: [out] }, results: [{ ok: true, id: "f1", trip_id: "t1", action: "created" }], trips: [trip], existing: [] },
    { dryRun: true, now, log: (m) => logs.push(m), config: { review: true, review_via: "email" }, sendEmail: () => { sent++; return true; },
      fetchImpl: async (url) => ({ ok: true, json: async () => (String(url).includes("tc_trips") ? [trip] : []) }) });
  assert.equal(sent, 0);
  assert.equal(mails.length, 1);
  assert.ok(logs[0].startsWith("review (not sent)"));
});

test("home: a trip between two home cities gets no 'nowhere to stay'", async () => {
  const { homeCheck } = await import("../lib/trip-review.mjs");
  const P = { HOME_METROS: new Set(["north", "south"]),
    metroFromAirport: (c) => ({ NNN: "north", SSS: "south" })[c] || null,
    normalizeMetro: (s) => (s ? ({ "north city": "north", "south town": "south" })[String(s).toLowerCase()] || String(s).toLowerCase() : null) };
  const isHome = homeCheck(P);
  assert.equal(isHome({ code: "SSS" }), true);
  assert.equal(isHome({ city: "North City" }), true);
  assert.equal(isHome({ city: "Elsewhere" }), false);
  assert.equal(homeCheck({ HOME_METROS: new Set() }), null);

  const go = leg("g1", "XY 7", "SSS", "NNN", "2030-05-01 09:00", "2030-05-01 12:00");
  const home = leg("g2", "XY 8", "NNN", "SSS", "2030-05-08 20:00", "2030-05-08 23:00");
  const car = { id: "c1", kind: "car", title: "Rentco car", status: "confirmed", starts_local: "2030-05-09 15:45", start_tz: "America/New_York",
    ends_local: "2030-05-19 03:30", end_tz: "America/New_York", start_place: { code: "SSS" }, travellers: [], source: { via: "email", message_id: "m9" } };
  const t = { id: "t2", name: "North (May)", starts: "2030-05-01", ends: "2030-05-19", travellers: [{ id: "ann", name: "Ann" }] };
  const rows = [rowFromBooking(go, { id: "g1", trip_id: "t2" }), rowFromBooking(home, { id: "g2", trip_id: "t2" }), rowFromBooking(car, { id: "c1", trip_id: "t2" })];
  const [plan] = plansFrom([car], [{ ok: true, id: "c1", trip_id: "t2", action: "created" }]);
  const without = reviewEmail(plan, { trips: { t2: t }, rowsByTrip: { t2: rows }, now });
  assert.match(without.text, /Nowhere to stay/);
  const withHome = reviewEmail(plan, { trips: { t2: t }, rowsByTrip: { t2: rows }, now, isHome });
  assert.doesNotMatch(withHome.text, /Nowhere to stay/);
});

const stayRow = { id: "h1", trip_id: "t1", kind: "hotel", title: "Inn", status: "confirmed", starts_at: "2030-05-01T15:00:00-04:00", ends_at: "2030-05-05T11:00:00-04:00",
  start_tz: "America/New_York", start_place: { city: "BBB" } };
const reviewRun = (rows, extra = {}) => {
  const counts = { email: 0, chat: 0 };
  const logs = [];
  const run = reviewAfterPush({ plan: { send: [out, back] }, results: [{ ok: true, id: "f1", trip_id: "t1", action: "created" }, { ok: true, id: "f2", trip_id: "t1", action: "created" }], trips: [trip], existing: [] },
    { now, log: (m) => logs.push(m), config: { review: true, review_via: "chat" }, writeReceipt: async () => ({ text: null, errors: ["no model in tests"] }),
      sendEmail: () => { counts.email++; return true; }, sendChat: () => { counts.chat++; return true; },
      fetchImpl: async (url) => ({ ok: true, json: async () => (String(url).includes("tc_trips") ? [trip] : rows) }), ...extra });
  return run.then((mails) => ({ mails, counts, logs }));
};

test("chat mode: a clean review still sends a receipt that says no issues", async () => {
  const rows = [rowFromBooking(out, { id: "f1", trip_id: "t1" }), rowFromBooking(back, { id: "f2", trip_id: "t1" }), stayRow];
  const texts = [];
  const { mails, counts } = await reviewRun(rows, { sendChat: (m) => { texts.push(chatText(m)); return true; } });
  assert.equal(mails.length, 1);
  assert.equal(mails[0].sent, true);
  assert.deepEqual(counts, { email: 0, chat: 0 }); // the override counted instead
  assert.match(texts[0], /^Booking received, read and filed\. No issues\./);
  assert.match(texts[0], /XY 1 AAA → BBB, Wed 1 May 09:00 \(added\)/);
});

test("the receipt says how the trip's dates moved, and a locked trip's flag", () => {
  const [plan] = plansFrom([out], [{ ok: true, id: "f1", trip_id: "t1", action: "created" }]);
  const rows = [rowFromBooking(out, { id: "f1", trip_id: "t1" })];
  const mail = reviewEmail(plan, { trips: { t1: trip }, rowsByTrip: { t1: rows }, now, changes: [
    { trip_id: "t1", change: "stretched", booking: "f1", from: ["2030-05-02", "2030-05-05"], to: ["2030-05-01", "2030-05-05"] },
    { trip_id: "t1", change: "stretched", booking: "other", from: ["2030-05-01", "2030-05-05"], to: ["2030-05-01", "2030-05-09"] },
    { trip_id: "t1", change: "flagged", booking: "f1", note: "XY 1 falls outside Seaside, which is locked." }] });
  assert.match(mail.text, /Seaside now runs 1 May to 5 May \(was 2 May to 5 May\), to hold this booking\./);
  assert.doesNotMatch(mail.text, /9 May/); // another booking's change is not this receipt's
  assert.match(mail.text, /Not moved: XY 1 falls outside Seaside/);
  assert.equal(tripChangeLine({ trip_id: "t1", change: "shrunk", from: ["2030-05-01", "2030-05-09"], to: ["2030-05-01", "2030-05-05"] }, { t1: trip }),
    "Seaside now runs 1 May to 5 May (was 1 May to 9 May).");
});

test("the plain receipt's first line: filed with no issues, worth a look, or no trip", () => {
  assert.match(chatPlain({ trips: ["t1"], issues: 0, subject: "s", text: "t" }), /^Booking received, read and filed\. No issues\./);
  assert.match(chatPlain({ trips: ["t1"], issues: 2, subject: "s", text: "t" }), /Worth a look:/);
  assert.match(chatPlain({ trips: [], issues: 0, subject: "s", text: "t" }), /no trip holds its dates/);
});

test("chat mode: a problem goes to chat, never to email", async () => {
  const rows = [rowFromBooking(out, { id: "f1", trip_id: "t1" }), rowFromBooking(back, { id: "f2", trip_id: "t1" })];
  const { mails, counts } = await reviewRun(rows);
  assert.equal(mails[0].sent, true);
  assert.deepEqual(counts, { email: 0, chat: 1 });
  assert.ok(needsAttention(mails[0]));
});

test("email mode (the default) still emails every review", async () => {
  const rows = [rowFromBooking(out, { id: "f1", trip_id: "t1" }), rowFromBooking(back, { id: "f2", trip_id: "t1" }), stayRow];
  const { counts } = await reviewRun(rows, { config: { review: true } });
  assert.deepEqual(counts, { email: 1, chat: 0 });
});

test("chat mode: the travel role writes the receipt from the facts, and the gate gets them", async () => {
  const rows = [rowFromBooking(out, { id: "f1", trip_id: "t1" }), rowFromBooking(back, { id: "f2", trip_id: "t1" })];
  let facts = null;
  const texts = [];
  const { mails } = await reviewRun(rows, {
    writeReceipt: async (f) => { facts = f; return { text: "Got your Skyline ABC123 flights, filed in Seaside. You have no hotel yet.", issues: [{ id: 1, verdict: "raised" }], rung: "test" }; },
    sendChat: (m) => { texts.push(chatText(m)); return true; } });
  assert.equal(texts[0], "Got your Skyline ABC123 flights, filed in Seaside. You have no hotel yet.");
  assert.equal(facts.trips[0].name, "Seaside");
  assert.equal(facts.bookings[0].confirmation, "ABC123");
  assert.equal(facts.bookings[0].what_the_app_did, "added");
  assert.ok(facts.app_checks.some((c) => c.severity === "Problem"));
  assert.ok(mails[0].facts);
});

test("receipt facts drop card, passport and account numbers; the writer must name the trip and cover every problem", async () => {
  const { clean, validateReceipt, mustCover } = await import("../lib/trip-receipt.mjs");
  assert.deepEqual(clean({ details: { card_last4: "1234", passport_number: "X1", seat: "1A" }, notes: "" }), { details: { seat: "1A" } });
  const facts = { trips: [{ name: "Seaside" }], app_checks: [{ id: 1, severity: "Problem" }, { id: 2, severity: "Note" }] };
  assert.deepEqual(mustCover(facts), [1]);
  assert.match(validateReceipt({ message: "Filed your flights. All good here.", issues: [{ id: 1 }] }, facts), /does not name the trip/);
  assert.match(validateReceipt({ message: "Filed your flights in Seaside. All good.", issues: [] }, facts), /not accounted for: 1/);
  assert.equal(validateReceipt({ message: "Filed your flights in Seaside. All good.", issues: [{ id: 1, verdict: "false" }] }, facts), null);
});

test("chat mode: when the gate's judge objects, the writer gets the objection and that redraft is sent", async () => {
  const rows = [rowFromBooking(out, { id: "f1", trip_id: "t1" }), rowFromBooking(back, { id: "f2", trip_id: "t1" })];
  const calls = [];
  const texts = [];
  await reviewRun(rows, {
    writeReceipt: async (f, o = {}) => { calls.push(o); return { text: o.objection ? "Filed in Seaside. Redrafted." : "Filed in Seaside. First draft.", issues: [{ id: 1, verdict: "raised" }], rung: "test" }; },
    judge: async (m) => (m.message.includes("First") ? { verdict: "drop", reason: "The user settled this already." } : { verdict: "send" }),
    sendChat: (m) => { texts.push(chatText(m)); return true; } });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].objection, "The user settled this already.");
  assert.equal(calls[1].draft, "Filed in Seaside. First draft.");
  assert.equal(texts[0], "Filed in Seaside. Redrafted.");
});

test("review rows: the app's list is what the writer kept; a check judged false is set aside", async () => {
  const { keptIssues, reviewRows } = await import("../lib/trip-review.mjs");
  const [plan] = plansFrom([out], [{ ok: true, id: "f1", trip_id: "t1", action: "created" }]);
  const rows = [rowFromBooking(out, { id: "f1", trip_id: "t1" })];
  const mail = reviewEmail(plan, { trips: { t1: trip }, rowsByTrip: { t1: rows }, now });
  assert.ok(mail.findings.length >= 1);
  const gap = mail.findings.find((f) => f.kind === "night_gap");
  assert.ok(gap);

  // No writer: the checks as they are, in the app's shape.
  const [plain] = reviewRows(mail, plan, { now });
  assert.equal(plain.trip_id, "t1");
  assert.equal(plain.reservation_id, "f1");
  assert.equal(plain.type, "review");
  assert.equal(plain.source, "review");
  const item = plain.changes[0].to.find((x) => x.kind === "nightGap");
  assert.equal(plain.changes[0].field, "issues");
  assert.equal(item.severity, "problem");
  assert.equal(item.date, gap.date);
  assert.ok(item.key.startsWith("night_gap:"));

  // The writer judged the gap false (a night at home): it leaves the app's list too.
  const judged = { ...mail, receiptIssues: [{ id: gap.id, verdict: "false", why: "home" }] };
  assert.equal(keptIssues(judged).t1.kept.some((x) => x.kind === "nightGap"), false);
  const [row] = reviewRows(judged, plan, { now });
  assert.equal(row.changes[0].to.some((x) => x.kind === "nightGap"), false);
  assert.match(row.summary, /set aside .*\(home\)/);
});

test("review rows: a clean review writes an empty list, which clears the app's", async () => {
  const { reviewRows } = await import("../lib/trip-review.mjs");
  const stay = { id: "h1", kind: "hotel", title: "Inn", status: "confirmed", starts_at: "2030-05-01T15:00:00-04:00", ends_at: "2030-05-05T11:00:00-04:00",
    start_tz: "America/New_York", start_place: { city: "BBB" } };
  const [plan] = plansFrom([out], [{ ok: true, id: "f1", trip_id: "t1", action: "updated" }]);
  const rows = [rowFromBooking(out, { id: "f1", trip_id: "t1" }), rowFromBooking(back, { id: "f2", trip_id: "t1" }), stay];
  const [row] = reviewRows(reviewEmail(plan, { trips: { t1: trip }, rowsByTrip: { t1: rows }, now }), plan, { now });
  assert.deepEqual(row.changes, [{ field: "issues", to: [] }]);
  assert.equal(row.summary, "Reviewed: no issues");
});

test("a live review writes the row; a dry run only logs it", async () => {
  const posts = [];
  const fetchImpl = async (url, opts = {}) => {
    if (opts.method === "POST") { posts.push({ url: String(url), body: JSON.parse(opts.body) }); return { ok: true, text: async () => "" }; }
    return { ok: true, json: async () => (String(url).includes("tc_trips") ? [trip] : []) };
  };
  const input = () => ({ plan: { send: [out] }, results: [{ ok: true, id: "f1", trip_id: "t1", action: "created" }], trips: [trip], existing: [] });
  const logs = [];
  await reviewAfterPush(input(), { dryRun: true, now, fetchImpl, log: (m) => logs.push(m), config: { review: true, review_via: "email" }, sendEmail: () => true });
  assert.equal(posts.length, 0);
  assert.ok(logs.some((l) => l.startsWith("review row (not written): t1")));
  await reviewAfterPush(input(), { now, fetchImpl, log: () => {}, config: { review: true, review_via: "email" }, sendEmail: () => true });
  assert.equal(posts.length, 1);
  assert.ok(posts[0].url.endsWith("/rest/v1/tc_reservation_events"));
  assert.equal(posts[0].body[0].type, "review");
  assert.equal(posts[0].body[0].trip_id, "t1");
});

test("a note the app has no kind for stays out of the app's list, and in the receipt's findings", async () => {
  const { keptIssues } = await import("../lib/trip-review.mjs");
  const mail = { trips: ["t1"], findings: [
    { id: 1, trip_id: "t1", kind: "time_unknown", sev: 0, title: "XY 9: departure time not known yet", date: "2030-05-01", reservation_ids: ["f1"] },
    { id: 2, trip_id: "t1", kind: "no_seat", sev: 1, title: "No seat on XY 9", date: "2030-05-01", reservation_ids: ["f1"] },
  ] };
  assert.deepEqual(keptIssues(mail).t1.kept.map((x) => x.kind), ["noSeat"]);
});

test("reviewTrips with requireWriter writes the trip's list only when a model read the checks", async () => {
  const { reviewTrips } = await import("../lib/trip-review.mjs");
  const posts = [];
  const fetchImpl = async (url, opts = {}) => {
    if (opts.method === "POST") { posts.push(JSON.parse(opts.body)); return { ok: true, text: async () => "" }; }
    return { ok: true, json: async () => (String(url).includes("tc_trips") ? [trip] : [out].map((b) => rowFromBooking(b, { id: "f1", trip_id: "t1" }))) };
  };
  const logs = [];
  const none = await reviewTrips(["t1"], { dryRun: false, judge: false, now, fetchImpl, log: (m) => logs.push(m), writeReceipt: async () => ({ text: null, errors: ["no model"] }), requireWriter: true });
  assert.equal(posts.length, 0);
  assert.equal(none[0].written, false);
  assert.ok(logs.some((l) => /NOT written: no model read the checks/.test(l)));
  const read = await reviewTrips(["t1"], { dryRun: false, judge: false, now, fetchImpl, log: () => {}, writeReceipt: async () => ({ text: "All read.", issues: [] }), requireWriter: true });
  assert.equal(posts.length, 1);
  assert.equal(read[0].written, true);
});

test("the receipt's facts never show a free-text Seats line beside a flight's structured seats", async () => {
  const { receiptFacts } = await import("../lib/trip-receipt.mjs");
  const row = { id: "f1", kind: "flight", title: "XY 57", details: { Seats: "50A Ana", seats: { ana: "50C" } } };
  const plan = { subject: "s", bookings: [{ booking: {}, result: { id: "f1", trip_id: "t", action: "unchanged" } }] };
  assert.deepEqual(receiptFacts(plan, { rowsByTrip: { t: [row] } }).bookings[0].details, { seats: { ana: "50C" } });
  // with no structured seats the line is all there is
  const typed = { ...row, details: { Seats: "50A Ana" } };
  assert.deepEqual(receiptFacts(plan, { rowsByTrip: { t: [typed] } }).bookings[0].details, { Seats: "50A Ana" });
});
