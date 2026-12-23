// morning-digest.test.mjs — the code half of the morning brief.
//
// The calendar test is a real bug as a fixture: a late-night pickup event
// in the user's timezone came back from the API as 05:38+02:00 (the calendar's
// stale European default) and was read as a same-day 5:38 AM event.
// Converting the INSTANT into the user's timezone in code makes that impossible.
//
// Run: node --test tests/morning-digest.test.mjs

// A made-up installation (its agent address is the "own mail" left out).
import { SYNTHETIC } from "./synthetic-instance.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { calendarToday, extraCalendars, bucketTasks, render, ymdIn, overnightRows, mailText, senderName, briefMetro } from "../lib/morning-digest.mjs";
import { applyReportFixes } from "../lib/report-fixes.mjs";

test("calendar: instants are converted into the user's tz; a stale-offset event lands on the right day", () => {
  const items = [
    { summary: "Car pickup", start: { dateTime: "2023-08-17T05:38:00+02:00" } }, // = 23:38 ET Aug 16
    { summary: "Lunch", start: { dateTime: "2023-08-17T12:23:00-04:00" } },
    { summary: "Holiday", start: { date: "2023-08-17" }, end: { date: "2023-08-18" } },
    { summary: "Gone", status: "cancelled", start: { dateTime: "2023-08-17T09:00:00-04:00" } },
  ];
  const got = calendarToday(items, "America/New_York", "2023-08-17");
  assert.deepEqual(got.map((e) => e.title), ["Holiday", "Lunch"]);
  assert.equal(got[1].time, "12:23 PM");
  const prev = calendarToday(items, "America/New_York", "2023-08-16");
  assert.deepEqual(prev.map((e) => [e.title, e.time]), [["Car pickup", "11:38 PM"]]);
});

test("calendar: an event the owner declined is left out; one someone else declined stays", () => {
  const items = [
    { summary: "Declined by me", start: { dateTime: "2023-11-13T09:00:00-05:00" },
      attendees: [{ email: "me@x.com", self: true, responseStatus: "declined" }, { email: "org@x.com", responseStatus: "accepted" }] },
    { summary: "Someone else declined", start: { dateTime: "2023-11-13T10:00:00-05:00" },
      attendees: [{ email: "me@x.com", self: true, responseStatus: "accepted" }, { email: "other@x.com", responseStatus: "declined" }] },
    { summary: "Not answered yet", start: { dateTime: "2023-11-13T11:00:00-05:00" },
      attendees: [{ email: "me@x.com", self: true, responseStatus: "needsAction" }] },
  ];
  const got = calendarToday(items, "America/New_York", "2023-11-13");
  assert.deepEqual(got.map((e) => e.title), ["Someone else declined", "Not answered yet"]);
});

test("calendar: same instant, different tz → different local day", () => {
  const items = [{ summary: "Call", start: { dateTime: "2023-10-09T01:00:00Z" } }];
  assert.equal(calendarToday(items, "America/New_York", "2023-10-08").length, 1);
  assert.equal(calendarToday(items, "Europe/Athens", "2023-10-09").length, 1);
  assert.equal(ymdIn("Europe/Athens", new Date("2023-10-08T22:00:00Z")), "2023-10-09");
});

test("tasks bucket by due date; completed and undated ignored", () => {
  const b = bucketTasks([
    { title: "old", due: "2023-10-05T00:00:00.000Z" },
    { title: "now", due: "2023-10-08T00:00:00.000Z" },
    { title: "next", due: "2023-10-09T00:00:00.000Z" },
    { title: "later", due: "2023-10-13T00:00:00.000Z" },
    { title: "done", due: "2023-10-08T00:00:00.000Z", status: "completed" },
    { title: "nodue" },
  ], "2023-10-08");
  assert.deepEqual(b, { overdue: ["old"], today: ["now"], tomorrow: ["next"] });
});

test("render: fixed sections, unreadable inbox says so, picks resolve by index", () => {
  const packet = {
    today: "2023-10-08", city: "Springfield", metro: "springfield",
    calendar: [], tasks: { overdue: [], today: [], tomorrow: [] }, overnight_mail: null,
    news: { world: [{ i: 0, title: "W0", summary: "s", url: "https://x/0" }, { i: 1, title: "W1", summary: "", url: null }], business: [], local: [] },
    weather: "High 70", events: [],
  };
  const html = render(packet, { overnight: null, news: { world: [1] }, events: [] });
  for (const h of ["CALENDAR", "TASKS", "OVERNIGHT EMAIL", "NEWS", "WEATHER (Springfield)", "EVENTS &amp; FESTIVALS"]) assert.ok(html.includes(h), h);
  assert.ok(html.includes("No events today"));
  assert.ok(html.includes("couldn't reach your inbox"));
  assert.ok(html.includes("W1") && !html.includes("W0"));
  assert.ok(html.includes("No headlines available")); // business/local empty
  // A user requirement: the brief carries no HUM section at all.
  assert.ok(!html.toLowerCase().includes("hum"), "the brief must not carry any hum content");
});

// A user requirement: the overnight email section simply recounts and summarizes the
// important emails that arrived overnight. An earlier version printed rows like
// "P1: <address> — (subject not in log) message <id> (p1 → p1-resolved (p3), …)" and
// "+ 14 P3 emails processed", which is filing detail, not news.
const FILING_WORDS = ["P1", "P2", "P3", "p1-resolved", "triage", "processed", "subject not in log", "messageId", "msg-1388", "label"];
const basePacket = (overnight_mail) => ({
  today: "2023-10-18", city: "Athens", metro: "athens",
  calendar: [], tasks: { overdue: [], today: [], tomorrow: [] }, news: {}, weather: null, events: [], overnight_mail,
});
const overnightOf = (html) => html.slice(html.indexOf("OVERNIGHT EMAIL"), html.indexOf(">NEWS<"));
const MAIL = [
  { from: "Dana Levi <dana@advisory.example>", subject: "Invitation: Support for client AI Program Advisory", received: "6:43 AM", hint: { flagged: "urgent", starred: true, category: "personal" }, text: "Wednesday Oct 18, 2026 10pm – 10:23pm local time" },
  { from: "StartupList <team@startups.example>", subject: "Appone, Apptwo and more", received: "6:03 AM", hint: { flagged: "routine", starred: false, category: "promotions" }, text: "Your digest of new startups" },
];

test("overnight: the write-up is who wrote and what it means, with nothing about how the agent filed it", () => {
  const picks = { overnight: { items: [{ who: "Dana Levi (Advisory Co)", summary: "Sent the invite for tonight's advisory call, 10 to 10:23pm local time. It's already on your calendar.}" }], rest: "The rest was a startup newsletter." }, news: {}, events: [] };
  const sec = overnightOf(render(basePacket(MAIL), picks));
  assert.ok(sec.includes("<b>Dana Levi (Advisory Co)</b>"));
  assert.ok(sec.includes("already on your calendar.</p>"), "a stray trailing brace from the model is tidied away");
  assert.ok(sec.includes("The rest was a startup newsletter."));
  for (const w of FILING_WORDS) assert.ok(!sec.includes(w), `overnight section must not mention "${w}"`);
});

test("overnight: a failed write-up names who wrote the flagged emails, still in plain words", () => {
  const sec = overnightOf(render(basePacket(MAIL), { overnight: null, news: {}, events: [] }));
  assert.ok(sec.includes("couldn't write up last night's email"));
  assert.ok(sec.includes("<b>Dana Levi</b>: Invitation: Support for client AI Program Advisory"));
  assert.ok(!sec.includes("StartupList"), "routine mail is not listed in the fallback");
  for (const w of FILING_WORDS) assert.ok(!sec.includes(w), `fallback must not mention "${w}"`);
  const quiet = overnightOf(render(basePacket([MAIL[1]]), { overnight: null, news: {}, events: [] }));
  assert.ok(quiet.includes("waiting in your inbox") && !quiet.includes("StartupList"));
});

test("overnight: an empty night and an empty write-up both read as plain sentences", () => {
  assert.ok(overnightOf(render(basePacket([]), { overnight: null, news: {}, events: [] })).includes("Nothing new came in overnight."));
  assert.ok(overnightOf(render(basePacket(MAIL), { overnight: { items: [], rest: "" }, news: {}, events: [] })).includes("Nothing in last night's email needs you."));
});

test("overnightRows: the agent's own mail left out, duplicates dropped, local time, hints, oldest first", () => {
  const rows = overnightRows([
    { id: "b", from: "Dana Levi <dana@advisory.example>", subject: "Invite", date: "2023-10-18 03:43", labels: ["p3", "p1-resolved", "CATEGORY_PERSONAL", "INBOX"], body: "Call tonight at 10pm" },
    { id: "a", from: "Fund Vault <funds@fund.example>", subject: "New deal", date: "2023-10-17 21:01", labels: ["Personal", "STARRED", "CATEGORY_UPDATES"], body: "<html><body><p>Wires due Friday</p></body></html>" }, // a P2: starred, no priority label
    { id: "a", from: "Fund Vault <funds@fund.example>", subject: "New deal", date: "2023-10-17 21:01", labels: [], body: "dup" },
    { id: "g", from: `Agent <${SYNTHETIC.agent_email}>`, subject: "Day of Tuesday", date: "2023-10-18 01:00", labels: ["jori-out"], body: "x" },
    { id: "h", from: "Someone <x@y.example>", subject: "Fwd", date: "2023-10-18 01:53", labels: ["jori-out"], body: "x" },
    { id: "u", from: "Pension Co <noreply@pension.example>", subject: "Documents missing", date: "2023-10-18 05:03", labels: ["p1", "STARRED"], body: "Upload them" },
    { id: "r", from: "StartupList <team@startups.example>", subject: "Digest", date: "2023-10-18 03:03", labels: ["p3", "CATEGORY_PROMOTIONS"], body: "startups" },
  ], "Europe/Athens");
  assert.deepEqual(rows.map((r) => r.subject), ["New deal", "Digest", "Invite", "Documents missing"]);
  assert.equal(rows[0].received, "12:01 AM"); // 21:01Z = 00:01 in Athens (UTC+3 in October)
  assert.equal(rows[2].received, "6:43 AM");
  assert.deepEqual(rows[0].hint, { flagged: "worth a look", starred: true, category: "updates" });
  assert.deepEqual(rows.map((r) => r.hint.flagged), ["worth a look", "routine", "was urgent, since handled", "urgent"]);
  assert.equal(rows[0].text, "Wires due Friday");
  assert.ok(!("id" in rows[0]), "no message ids reach the model");
});

test("mailText: HTML flattened, entities decoded, links and invisible padding dropped, capped", () => {
  assert.equal(mailText("<html><head><style>p{}</style></head><body><p>Hi Dana,</p><a href='https://t.co/x'>Track</a></body></html>"), "Hi Dana, Track");
  assert.equal(mailText("Savings &#847; &#847;&shy; up to 40% [ https://click.example.com/abc ] off &rsquo;n more"), "Savings up to 40% off ’n more");
  assert.equal(mailText("a".repeat(5000), 100).length, 100);
});

test("senderName: display name without the address or quotes", () => {
  assert.equal(senderName("Dana Levi <dana@advisory.example>"), "Dana Levi");
  assert.equal(senderName('"Card Co | Travel" <cardco@notification.cardco.example>'), "Card Co | Travel");
  assert.equal(senderName("no-reply@mailbox.example"), "no-reply@mailbox.example");
});

test("briefMetro: a real metro stays; between places it is the place being left; none is empty, never \"Transit\"", () => {
  assert.equal(briefMetro({ metro: "springfield", label: "1 Main St" }, "shelbyville"), "springfield");
  assert.equal(briefMetro({ metro: "transit", label: "springfield\u2192transit" }, "shelbyville"), "springfield");
  assert.equal(briefMetro({ metro: "elsewhere", label: "san_diego\u2192elsewhere" }, "shelbyville"), "san_diego");
  assert.equal(briefMetro({ metro: "transit", label: "AAA\u2192BBB (flight 72)" }, "shelbyville"), "");
  assert.equal(briefMetro({ metro: "transit", label: "transit\u2192transit" }, "shelbyville"), "");
  assert.equal(briefMetro({}, "shelbyville"), "shelbyville");
  assert.equal(briefMetro(undefined, ""), "");
});

test("render: on a travel day the events section says so instead of naming a city with no venue calendars", () => {
  const html = render({ ...basePacket([]), travelling: true, city: "Springfield", metro: "springfield" }, { overnight: { items: [], rest: "" }, news: {}, events: [] });
  assert.ok(html.includes("You're travelling today, so I left out local events."));
  assert.ok(!html.includes("No venue calendars tracked"));
});

// 2023-12-10: the final check found a venue line that gave two different times and its correction
// headed the brief as a note, with the wrong line still in it. The brief marks its events and its
// overnight lines so a correction lands inside them and a removal takes the whole thing out.
test("render: a correction to an event lands in the event, and a removal takes the whole event out", () => {
  const events = [
    { id: "e1", title: "The Hall Choir", venue: "Springfield Hall", time: "19:23", url: null },
    { id: "e2", title: "The Pier Brothers", venue: "Pier Theatre", time: "17:53", url: null },
  ];
  const picks = { overnight: null, news: {}, events: [{ id: "e1", why: "A winter concert." }, { id: "e2", why: "A holiday comedy show, 6:53 PM." }] };
  const html = render({ ...basePacket([]), events, events_tracked: true }, picks);
  const fix = applyReportFixes(html, "The Pier Brothers — Pier Theatre, 17:53. A holiday comedy show, 6:53 PM. → The Pier Brothers — Pier Theatre. A holiday comedy show.", { html: true });
  assert.equal(fix.applied.length, 1);
  assert.deepEqual(fix.noted, []);
  assert.ok(fix.body.includes("<b>The Pier Brothers</b> — Pier Theatre. A holiday comedy show.</div>"));
  const gone = applyReportFixes(html, "The Pier Brothers — Pier Theatre, 17:53. A holiday comedy show, 6:53 PM. →\nThe Hall Choir — Springfield Hall, 19:23. A winter concert. →", { html: true });
  assert.equal(gone.removed, 2);
  assert.ok(!gone.body.includes("Pier Brothers") && !gone.body.includes("Hall Choir"));
  assert.ok(!gone.body.includes("EVENTS &amp; FESTIVALS"), "a section with every event removed goes with its heading");
});

test("render: an overnight line is a marked item that a removal takes out whole", () => {
  const picks = { overnight: { items: [{ who: "Dana Levi", summary: "Sent the invite for tonight's call." }, { who: "Sam Park", summary: "Wants a reply about the quote." }], rest: "" }, news: {}, events: [] };
  const html = render(basePacket(MAIL), picks);
  const gone = applyReportFixes(html, "Dana Levi — Sent the invite for tonight's call. →", { html: true });
  assert.equal(gone.removed, 1);
  assert.ok(!gone.body.includes("Dana Levi") && gone.body.includes("Sam Park"));
});

test("calendar: events from several calendars merge, a booking on two of them is listed once, and the owner's own decline counts without a self flag", () => {
  const rows = [
    // primary calendar
    { summary: "Walkthrough — Acme (1D)", start: { dateTime: "2023-12-12T11:30:00-05:00" }, attendees: [{ email: "me@x.com", self: true, responseStatus: "accepted" }] },
    // the property-work calendar: the same booking, and two that exist only there
    { summary: "walkthrough — acme (1D) ", start: { dateTime: "2023-12-12T11:30:00-05:00" } },
    { summary: "Bid walkthrough — Beta", start: { dateTime: "2023-12-12T14:00:00-05:00" } },
    { summary: "Lock installation", start: { dateTime: "2023-12-12T10:00:00-05:00" },
      attendees: [{ email: "tech@x.com", responseStatus: "needsAction" }, { email: "Me@X.com", responseStatus: "declined" }] },
    // same title at another time is a different event
    { summary: "Walkthrough — Acme (1D)", start: { dateTime: "2023-12-12T16:00:00-05:00" } },
  ];
  const got = calendarToday(rows, "America/New_York", "2023-12-12", { selfEmails: ["me@x.com"] });
  assert.deepEqual(got.map((e) => [e.time, e.title]), [
    ["11:30 AM", "Walkthrough — Acme (1D)"], ["2:00 PM", "Bid walkthrough — Beta"], ["4:00 PM", "Walkthrough — Acme (1D)"],
  ]);
  // without the owner's address the decline is not recognised (the old behaviour for a secondary calendar)
  assert.ok(calendarToday(rows, "America/New_York", "2023-12-12").some((e) => e.title === "Lock installation"));
});

test("calendar: extraCalendars reads ids or {id,name}, skips primary and repeats, and tolerates a missing config", () => {
  assert.deepEqual(extraCalendars({ conflict_calendars: [{ id: "a@g", name: "Work" }, "b@g", "primary", { id: "a@g" }, "", null] }),
    [{ id: "a@g", name: "Work" }, { id: "b@g", name: "b@g" }]);
  assert.deepEqual(extraCalendars(undefined), []);
  assert.deepEqual(extraCalendars({ conflict_calendars: "nope" }), []);
});

test("render: a calendar that could not be read is named under CALENDAR; none unreadable adds nothing", () => {
  const base = { today: "2023-12-12", calendar: [{ time: "8:53 AM", title: "Standup" }], tasks: null, overnight_mail: null, news: {}, events: [], city: "X", events_tracked: false };
  const html = render({ ...base, calendars_unavailable: ["Property Work"] }, { news: {}, events: [], overnight: { items: [], rest: "" } });
  assert.match(html, /Could not read the Property Work calendar this morning/);
  assert.doesNotMatch(render({ ...base, calendars_unavailable: [] }, { news: {}, events: [], overnight: { items: [], rest: "" } }), /Could not read the/);
});
