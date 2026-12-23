// calendar-people.test.mjs — event geometry, the held filter, guest and title
// links to pages, qualification of unmatched guests, staleness, contact days
// and the wiki ## Meetings block.
// Run: node --test tests/calendar-people.test.mjs

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "calendar-people-"));
process.env.CALENDAR_PEOPLE_DB = path.join(dir, "cal.db");
process.env.EMAIL_PEOPLE_DB = path.join(dir, "ep.db");
process.env.JORI_OWNER_EMAIL = "me@example.com";

const { createRequire } = await import("node:module");
const req = createRequire(import.meta.url);
const cal = req(path.resolve("lib/calendar-people.js"));
const ep = req(path.resolve("lib/email-people.js"));

after(() => {
  cal.closeDb();
  ep.closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2026-11-14T12:00:00Z");
const self = new Set(["me@example.com"]);
const iso = (d, h = 12) => `${d}T${String(h).padStart(2, "0")}:00:00Z`;
function ev(id, date, extra = {}) {
  return { id, summary: `Event ${id}`, start: { dateTime: iso(date) }, end: { dateTime: iso(date, 13) }, status: "confirmed", ...extra };
}
const guest = (email, name, more = {}) => ({ email, displayName: name, responseStatus: "accepted", ...more });
const me = (resp = "accepted") => ({ email: "me@example.com", self: true, responseStatus: resp });

test("eventKind: street address → in person, link or conference → video, date-only → all day", () => {
  assert.equal(cal.eventKind({ start: { dateTime: "x" }, location: "12 Main St, Springfield" }), "in_person");
  assert.equal(cal.eventKind({ start: { dateTime: "x" }, location: "https://zoom.us/j/1" }), "video");
  assert.equal(cal.eventKind({ start: { dateTime: "x" }, hangoutLink: "https://meet.google.com/x" }), "video");
  assert.equal(cal.eventKind({ start: { date: "2026-01-01" } }), "all_day");
  assert.equal(cal.eventKind({ start: { dateTime: "x" } }), "unknown");
});

test("normalizeEvent drops the user, rooms and status blocks", () => {
  const r = cal.normalizeEvent(ev("a", "2026-10-01", { attendees: [me(), guest("dana@example.com", "Dana"), { email: "room-1@example.com", resource: true }] }), self);
  assert.deepEqual(r.guests.map((g) => g.email), ["dana@example.com"]);
  assert.equal(r.self_response, "accepted");
  assert.equal(cal.normalizeEvent({ id: "w", eventType: "workingLocation", start: { date: "2026-01-01" } }, self), null);
});

test("ingest, guest links through the email ledger, held filter and the facts line", () => {
  ep.link("dana@example.com", "user_dana_levi");
  const events = [
    ev("m1", "2026-09-01", { location: "Cafe, Springfield", attendees: [me(), guest("dana@example.com", "Dana Levi")] }),
    ev("m2", "2026-10-01", { hangoutLink: "https://meet.google.com/a", attendees: [me(), guest("dana@example.com", "Dana Levi")] }),
    ev("m3", "2026-10-15", { attendees: [me("declined"), guest("dana@example.com", "Dana Levi")] }),
    ev("m4", "2026-10-20", { status: "cancelled", attendees: [me(), guest("dana@example.com", "Dana Levi")] }),
    ev("m5", "2026-12-01", { attendees: [me(), guest("dana@example.com", "Dana Levi")] }),
  ];
  cal.ingestWindow(events, { fromMs: Date.parse("2026-08-01"), toMs: Date.parse("2027-01-01"), now: NOW, self });
  const [c] = cal.candidates({ now: NOW });
  assert.equal(c.wiki_id, "user_dana_levi");
  assert.equal(c.meetings, 2);
  assert.equal(c.in_person, 1);
  assert.equal(c.video, 1);
  assert.equal(new Date(c.next_at).toISOString().slice(0, 10), "2026-12-01");
  assert.equal(c.stale, true);
  assert.equal(
    cal.factsLine(c, { today: NOW }),
    "_From Google Calendar · 2 meetings (1 in person, 1 video) · first 2026-09-01 · last 2026-10-01 · next 2026-12-01 · updated 2026-11-14_",
  );
});

test("an event gone from its window is dropped", () => {
  cal.ingestWindow([ev("m1", "2026-09-01", { location: "Cafe, Springfield", attendees: [me(), guest("dana@example.com", "Dana Levi")] })], { fromMs: Date.parse("2026-09-15"), toMs: Date.parse("2026-10-10"), now: NOW, self });
  const [c] = cal.candidates({ now: NOW });
  assert.equal(c.meetings, 1, "m2 (in the window, not returned) is gone; m1 is outside it and stays");
});

test("titles: one reading per distinct title covers every event with it, later ones too", () => {
  const w = { fromMs: Date.parse("2026-10-31"), toMs: Date.parse("2026-11-04"), now: NOW, self };
  cal.ingestWindow([ev("t1", "2026-11-01", { summary: "Lunch with Robin" }), ev("t1b", "2026-11-03", { summary: "Lunch with Robin" }), ev("t2", "2026-11-02", { summary: "Dentist" })], w);
  const pending = cal.titlesPending({ now: NOW }).filter((r) => ["Lunch with Robin", "Dentist"].includes(r.title));
  assert.deepEqual(pending.map((r) => [r.title, r.events]), [["Lunch with Robin", 2], ["Dentist", 1]]);
  const key = (t) => cal.titleKey(t);
  const res = cal.review({ [key("Lunch with Robin")]: ["user_robin", "user_ghost"], [key("Dentist")]: [], nope: [] }, { pageExists: (id) => id !== "user_ghost" });
  assert.deepEqual([res.titles, res.events, res.mentions], [2, 3, 2]);
  assert.deepEqual(res.unknown_pages, ["user_ghost"]);
  assert.deepEqual(res.unknown_keys, ["nope"]);
  assert.equal(cal.titlesPending({ now: NOW }).filter((r) => ["Lunch with Robin", "Dentist"].includes(r.title)).length, 0);
  assert.equal(cal.candidates({ now: NOW }).find((c) => c.wiki_id === "user_robin").meetings, 2);
  // A later event with a title already read inherits its reading.
  cal.ingestWindow([ev("t3", "2026-11-05", { summary: "Lunch with Robin" })], { fromMs: Date.parse("2026-11-05"), toMs: Date.parse("2026-11-06"), now: NOW, self });
  assert.equal(cal.candidates({ now: NOW }).find((c) => c.wiki_id === "user_robin").meetings, 3);
  // A retitled event loses the old reading and its new title waits to be read.
  cal.ingestWindow([ev("t3", "2026-11-05", { summary: "Lunch with Robin and Gil" })], { fromMs: Date.parse("2026-11-05"), toMs: Date.parse("2026-11-06"), now: NOW, self });
  assert.equal(cal.candidates({ now: NOW }).find((c) => c.wiki_id === "user_robin").meetings, 2);
  assert.ok(cal.titlesPending({ now: NOW }).some((r) => r.title === "Lunch with Robin and Gil"));
});

test("unmatched: 2 small meetings qualify, 1 in Contacts, big invites don't, role addresses never", () => {
  const crowd = Array.from({ length: 12 }, (_, i) => guest(`p${i}@example.biz`, `P${i}`));
  ep.upsertContacts([{ email: "kim@example.net", name: "Kim Lee", resource: "people/c1" }]);
  cal.ingestWindow(
    [
      ev("u1", "2026-03-01", { attendees: [me(), guest("gil@example.org", "Gil"), guest("noreply@example.org", "Bot")] }),
      ev("u2", "2026-04-01", { attendees: [me(), guest("gil@example.org", "Gil"), guest("noreply@example.org", "Bot")] }),
      ev("u3", "2026-04-02", { attendees: [me(), guest("kim@example.net", "Kim")] }),
      ev("u4", "2026-04-03", { attendees: [me(), ...crowd] }),
      ev("u5", "2026-04-04", { attendees: [me(), ...crowd] }),
    ],
    { fromMs: Date.parse("2026-02-01"), toMs: Date.parse("2026-05-01"), now: NOW, self },
  );
  const emails = cal.unmatched({ now: NOW }).map((u) => u.email).sort();
  assert.deepEqual(emails, ["gil@example.org", "kim@example.net"]);
  cal.linkGuest("gil@example.org", "user_gil");
  cal.ignoreGuest("kim@example.net", "a shared inbox");
  assert.deepEqual(cal.unmatched({ now: NOW }), []);
  assert.equal(cal.candidates({ now: NOW }).find((c) => c.wiki_id === "user_gil").meetings, 2);
});

test("staleness: summarized is quiet until new meetings and time pass", () => {
  cal.markSummarized("user_gil", { now: NOW });
  assert.equal(cal.candidates({ now: NOW }).find((c) => c.wiki_id === "user_gil").stale, false);
  cal.ingestWindow([ev("u6", "2026-11-10", { attendees: [me(), guest("gil@example.org", "Gil")] })], { fromMs: Date.parse("2026-11-10"), toMs: Date.parse("2026-11-11"), now: NOW, self });
  assert.equal(cal.candidates({ now: NOW + 864e5 }).find((c) => c.wiki_id === "user_gil").stale, false, "one new meeting a day later");
  assert.equal(cal.candidates({ now: NOW + 15 * 864e5 }).find((c) => c.wiki_id === "user_gil").stale, true, "after RESUMMARY_DAYS");
});

test("contactDays counts held meetings only", () => {
  const days = cal.contactDays({ now: NOW }).get("user_dana_levi");
  assert.equal(days.size, 1);
  assert.ok(days.has(Math.floor(Date.parse("2026-09-01T12:00:00Z") / 864e5)));
});

test("renderSection appends ## Meetings once and replaces it after", () => {
  const a = cal.renderSection("# Dana\n\nbody\n", { facts: "_f1_", summary: "s1" });
  assert.match(a, /## Meetings\n<!-- calendar-people:start -->\n_f1_\n\ns1\n<!-- calendar-people:end -->/);
  const b = cal.renderSection(a, { facts: "_f2_", summary: "s2 $& literal" });
  assert.equal((b.match(/## Meetings/g) || []).length, 1);
  assert.ok(b.includes("s2 $& literal"));
});

test("eventPlatform reads Zoom, Meet and Teams from the conference fields or the link", () => {
  assert.equal(cal.eventPlatform({ location: "https://us02web.zoom.us/j/1" }), "Zoom");
  assert.equal(cal.eventPlatform({ hangoutLink: "https://meet.google.com/x" }), "Google Meet");
  assert.equal(cal.eventPlatform({ conferenceData: { conferenceSolution: { name: "Zoom Meeting" } } }), "Zoom");
  assert.equal(cal.eventPlatform({ location: "https://teams.microsoft.com/l/1" }), "Teams");
  assert.equal(cal.eventPlatform({ location: "Cafe, Springfield" }), null);
});

test("weekOf is the local Monday, as M/D/YY", () => {
  assert.deepEqual(cal.weekOf(Date.parse("2026-01-15T15:00:00Z"), "America/Los_Angeles"), { key: "2026-01-12", label: "1/12/26" });
  // Late Sunday on the west coast is Monday in UTC: still the week before, locally.
  assert.equal(cal.weekOf(Date.parse("2026-01-19T07:30:00Z"), "America/Los_Angeles").label, "1/12/26");
});

test("meetingLog: an almost-daily partner gets weekly counts; a rare one each meeting and how", () => {
  const now = Date.parse("2026-11-14T12:00:00Z");
  const mk = (iso, kind, platform = null) => ({ start_ms: Date.parse(iso), end_ms: Date.parse(iso) + 36e5, kind, platform });
  const daily = [];
  for (let d = 0; d < 200; d++) daily.push(mk(new Date(now - (d + 1) * 864e5).toISOString(), d % 5 ? "video" : "in_person", d % 5 ? "Zoom" : null));
  daily.push(mk("2024-03-01T15:00:00Z", "video", "Zoom"));
  const f = cal.meetingLog(daily, { now, tz: "America/Los_Angeles" });
  assert.equal(f.mode, "weekly");
  assert.match(f.lines[0], /^- Week of 11\/9\/26: (\d+ times|once) \(/);
  assert.ok(f.lines.some((l) => /Zoom/.test(l) && /in person/.test(l)));
  assert.equal(f.lines.at(-1), "- 2024: once (1 Zoom)");
  assert.ok(f.lines.length <= 53);
  const rare = [mk("2026-10-02T16:00:00Z", "in_person"), mk("2026-03-04T17:00:00Z", "video", "Google Meet"), mk("2026-03-04T19:00:00Z", "video", "Google Meet"), mk("2023-05-01T12:00:00Z", "unknown")];
  const r = cal.meetingLog(rare, { now, tz: "America/Los_Angeles" });
  assert.equal(r.mode, "dated");
  assert.deepEqual(r.lines, ["- 10/2/26: in person", "- 3/4/26: Google Meet (×2)", "- 2023: once (1 no place or link on the invite)"]);
  const md = cal.renderSection("# X\n", { facts: "_f_", summary: "s", log: r });
  assert.match(md, /s\n\n\*\*When and how they met\*\* [^\n]*\n- 10\/2\/26: in person\n/);
});

test("an event marked not held stops counting everywhere", () => {
  const before = cal.candidates({ now: NOW }).find((c) => c.wiki_id === "user_gil").meetings;
  cal.markNotHeld("u6", "the user: it did not happen", { userSaid: true });
  assert.equal(cal.candidates({ now: NOW }).find((c) => c.wiki_id === "user_gil").meetings, before - 1);
  assert.throws(() => cal.markNotHeld("no-such-event"));
});

test("verify lists unsettled in-person meetings on recorded days; confirm and not-held settle them", () => {
  cal.ingestWindow([ev("v1", "2026-10-22", { summary: "Lunch with Robin", location: "Cafe, Springfield", start: { dateTime: "2026-10-22T13:30:00+03:00" }, end: { dateTime: "2026-10-22T14:30:00+03:00" } })],
    { fromMs: Date.parse("2026-10-21"), toMs: Date.parse("2026-10-23"), now: NOW, self });
  cal.review({ [cal.titleKey("Lunch with Robin")]: ["user_robin"] }, { pageExists: () => true });
  const rows = cal.verifyPending({ now: NOW, dayExists: (d) => d === "2026-10-22" });
  const v1 = rows.find((r) => r.event_id === "v1");
  assert.equal(v1.date, "2026-10-22");
  assert.deepEqual(v1.people.map((p) => p.wiki_id), ["user_robin"]);
  assert.ok(!rows.some((r) => r.event_id === "m2"), "video calls are not checked here");
  cal.markSummarized("user_robin", { now: NOW });
  const r = cal.markNotHeld("v1", "the day record: lunch there with others");
  assert.deepEqual(r.pages, ["user_robin"]);
  assert.equal(cal.candidates({ now: NOW }).find((c) => c.wiki_id === "user_robin")?.stale ?? true, true, "re-summarised");
  assert.ok(!cal.verifyPending({ now: NOW, dayExists: () => true }).some((x) => x.event_id === "v1"));
  cal.markConfirmed("v1");
  assert.ok(cal.candidates({ now: NOW }).some((c) => c.wiki_id === "user_robin" && c.meetings >= 1));
});

test("not-held --same-title rules out a whole chore series", () => {
  const w = { fromMs: Date.parse("2026-06-01"), toMs: Date.parse("2026-06-30"), now: NOW, self };
  cal.ingestWindow([1, 8, 15].map((d) => ev(`c${d}`, `2026-06-${String(d).padStart(2, "0")}`, { summary: "Take out trash", attendees: [me(), guest("gil@example.org", "Gil")] })), w);
  const before = cal.candidates({ now: NOW }).find((c) => c.wiki_id === "user_gil").meetings;
  const r = cal.markTitleNotMeeting("c8", "not a meeting: a chore");
  assert.equal(r.events, 3);
  assert.equal(cal.candidates({ now: NOW }).find((c) => c.wiki_id === "user_gil").meetings, before - 3);
});

test("verify_from: before it the calendar stands and nothing is offered for checking", () => {
  const rows = cal.verifyPending({ now: NOW, dayExists: () => true, verifyFrom: "2026-10-23" });
  assert.ok(rows.every((r) => r.date >= "2026-10-23"));
  assert.ok(cal.verifyPending({ now: NOW, dayExists: () => true, verifyFrom: null }).some((r) => r.date < "2026-10-23"));
});

test("before verify_from a meeting is only ruled out on the user's word or as not a meeting", () => {
  cal.ingestWindow([ev("old1", "2026-03-10", { summary: "Dinner with Gil", attendees: [me(), guest("gil@example.org", "Gil")] })],
    { fromMs: Date.parse("2026-03-09"), toMs: Date.parse("2026-03-11"), now: NOW, self });
  assert.throws(() => cal.markNotHeld("old1", "day record", { verifyFrom: "2026-07-01" }), /calendar stands/);
  assert.doesNotThrow(() => cal.markNotHeld("old1", "the user: never happened", { verifyFrom: "2026-07-01", userSaid: true }));
});

test("absent and present adjust who an event counts for, not whether it happened", () => {
  cal.ingestWindow([ev("p1", "2026-08-01", { summary: "Comedy night", attendees: [me(), guest("dana@example.com", "Dana"), guest("gil@example.org", "Gil")] })],
    { fromMs: Date.parse("2026-07-31"), toMs: Date.parse("2026-08-02"), now: NOW, self });
  const count = (id) => cal.candidates({ now: NOW }).find((c) => c.wiki_id === id)?.meetings || 0;
  const [dana, gil, kim] = [count("user_dana_levi"), count("user_gil"), count("user_kim")];
  cal.markAbsent("p1", "user_gil", "the user: Gil didn't come");
  cal.markPresent("p1", "user_kim");
  assert.equal(count("user_gil"), gil - 1);
  assert.equal(count("user_dana_levi"), dana);
  assert.equal(count("user_kim"), kim + 1);
});

test("a meeting with a call link is never offered for checking and cannot be ruled out by where the user was", () => {
  // A hybrid meeting: a street address in the location field AND a Teams link.
  cal.ingestWindow([ev("h1", "2026-11-17", { summary: "School advisory meeting", location: "Example School, 100 Main St, Springfield",
    conferenceData: { conferenceSolution: { name: "Microsoft Teams" }, entryPoints: [{ entryPointType: "video", uri: "https://teams.microsoft.com/l/meetup-join/x" }] },
    attendees: [me(), guest("gil@example.org", "Gil")], start: { dateTime: "2026-11-17T15:00:00-05:00" }, end: { dateTime: "2026-11-17T17:00:00-05:00" } })],
    { fromMs: Date.parse("2026-11-16"), toMs: Date.parse("2026-11-18"), now: NOW, self });
  assert.ok(!cal.verifyPending({ now: NOW, dayExists: () => true, verifyFrom: null }).some((r) => r.event_id === "h1"), "not offered");
  assert.throws(() => cal.markNotHeld("h1", "day record: home all day", { verifyFrom: null }), /can be attended from anywhere/);
  assert.doesNotThrow(() => cal.markNotHeld("h1", "the user: it did not happen", { verifyFrom: null, userSaid: true }));
});

test("a meeting with no place cannot be ruled out by the user being home, only by positive evidence", () => {
  cal.ingestWindow([ev("n1", "2026-09-10", { summary: "Dinner with Sam and Alex", attendees: [me(), guest("gil@example.org", "Gil")], start: { dateTime: "2026-09-10T19:00:00-04:00" }, end: { dateTime: "2026-09-10T20:00:00-04:00" } })],
    { fromMs: Date.parse("2026-09-09"), toMs: Date.parse("2026-09-11"), now: NOW, self });
  const row = cal.verifyPending({ now: NOW, dayExists: () => true, verifyFrom: null }).find((r) => r.event_id === "n1");
  assert.equal(row.place_known, false);
  assert.throws(() => cal.markNotHeld("n1", "home all day", { verifyFrom: null }), /being home is not evidence/);
  assert.doesNotThrow(() => cal.markNotHeld("n1", "the record shows the user at the theatre 18:30-21:00", { verifyFrom: null, evidence: "stop at the theatre 18:30-21:00" }));
});
