// daily-summary-review-facts.test.mjs — the reviewer is shown each fact the way
// the report prints it. 2023-10-24: the report's "· due 2023-10-26" on a closed
// task and "still pending" on a card charge were both in the records, but the
// fact sheet carried neither, so the reviewer called them invented.
//
// Run: node --test tests/daily-summary-review-facts.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const R = require(path.join(ROOT, "lib/daily-summary-review.js"));

const pack = (manifest) => R.factPack({ date: "2023-10-24", manifest: { stops: [], ...manifest },
  day: { path: { tz: "Europe/Athens" } }, statements: {}, corrections: [] });

test("a closed task carries its due date and list when the report prints them", () => {
  const text = pack({ tasks_completed: [
    { completed_at: "18:08", title: "review library card requirements", list: "My Tasks", due: "2023-10-24" },
    { completed_at: "19:38", title: "review policy jacket, decide on umbrella", list: "My Tasks", due: "2023-10-26" },
    { completed_at: "19:53", title: "Call the pool guy", list: "Villa Example" },
  ] });
  assert.ok(text.includes("18:08 review library card requirements;"), text);   // due on the day: not printed
  assert.ok(text.includes("19:38 review policy jacket, decide on umbrella · due 2023-10-26"), text);
  assert.ok(text.includes("19:53 Call the pool guy · Villa Example"), text);
});

test("a charge the bank still lists as pending says so", () => {
  const text = pack({ standout_transactions: [
    { merchant: "Example Pool Shop", amount_usd: "$214.50", pending: true, stop_id: null },
    { merchant: "Example Air", amount_usd: "$630", pending: false, stop_id: "s-1" },
  ] });
  assert.ok(text.includes("Example Pool Shop $214.50 (pending at the bank) (no stop)"), text);
  assert.ok(text.includes("Example Air $630") && !text.includes("Example Air $630 (pending"), text);
});

// 2023-10-27: the user's early-morning answer about a shop visit answered a question
// about the previous day's summary. Shown alone it read as a stop on the new day, and
// the review demanded a morning shop visit while the user's phone sat at home.
test("a message that opens an exchange shows what Jori had last said to the user", () => {
  const text = pack({ harvest: {
    window: { start: "2023-10-26T21:00:00.000Z", end: "2023-10-27T21:00:00.000Z" },
    orphan_facts: [
      { kind: "chat", role: "assistant", at: "2023-10-27T01:25:17Z", text: "Fixing your Thursday, October 26 summary: were you and Sam browsing in Brambles?" },
      { kind: "chat", role: "user", at: "2023-10-27T04:28:09Z", text: "At the Brambles shop to get cards" },
      { kind: "chat", role: "assistant", at: "2023-10-27T04:28:10Z", text: "Got it, Brambles it was." },
      { kind: "chat", role: "user", at: "2023-10-27T04:33:00Z", text: "Thanks" },
    ],
  } });
  assert.ok(text.includes('- 7:28am: "At the Brambles shop to get cards"\n    (Jori had said at 4:25am: "Fixing your Thursday, October 26 summary'), text);
  // Mid-exchange, the user's own previous line is the context: no Jori line under "Thanks".
  assert.ok(text.includes('- 7:33am: "Thanks"') && !text.includes('(Jori had said at 7:28am'), text);
});

// A reply made with the app's Reply action carries `reply_to`. Three other pings
// came between the question (sent between two stops) and the user's answer, so the last
// two Jori lines did not include it, and the user's answer about another day read as
// being about the stop the user sent it during.
test("a reply made with Reply shows the Jori message it answers, however much earlier", () => {
  const text = pack({ harvest: {
    window: { start: "2023-10-23T21:00:00.000Z", end: "2023-10-24T21:00:00.000Z" },
    facts_by_leg: [{ facts: [
      { kind: "chat", role: "assistant", id: "q1", at: "2023-10-24T15:58:00Z", text: "What drew you to the museum last week: the building or an exhibition?" },
    ] }],
    facts_by_stop: { "s-2": [
      { kind: "chat", role: "assistant", id: "g2", at: "2023-10-24T16:13:00Z", text: "Dinner is in about 25 minutes." },
      { kind: "chat", role: "assistant", id: "g3", at: "2023-10-24T16:24:00Z", text: "A history note about the street you are on." },
      { kind: "chat", role: "assistant", id: "g4", at: "2023-10-24T16:38:00Z", text: "Your call moved half an hour earlier." },
      { kind: "chat", role: "user", id: "u1", reply_to: "q1", at: "2023-10-24T16:46:00Z", text: "The building. We took a tour." },
    ] },
  } });
  assert.ok(text.includes('- 7:46pm [during s-2]: "The building. We took a tour."\n'
    + '    (the user sent this with Reply on Jori\'s message of 6:58pm: "What drew you to the museum last week'), text);
  // The time-gap context is still shown, after the message the user replied to.
  assert.ok(text.includes('    (Jori had said at 7:38pm: "Your call moved half an hour earlier.")'), text);
});

test("a reply whose question is also the last Jori line is shown once, as the reply", () => {
  const text = pack({ harvest: {
    window: { start: "2023-10-23T21:00:00.000Z", end: "2023-10-24T21:00:00.000Z" },
    orphan_facts: [
      { kind: "chat", role: "assistant", id: "q1", at: "2023-10-24T15:58:00Z", text: "Was that the bakery?" },
      { kind: "chat", role: "user", id: "u1", reply_to: "q1", at: "2023-10-24T16:46:00Z", text: "Yes" },
      { kind: "chat", role: "user", id: "u2", reply_to: "gone", at: "2023-10-24T17:46:00Z", text: "No, the day before" },
    ],
  } });
  assert.ok(text.includes("(the user sent this with Reply on Jori's message of 6:58pm: \"Was that the bakery?\")"), text);
  assert.ok(!text.includes('(Jori had said at 6:58pm: "Was that the bakery?")'), text);
  assert.ok(text.includes('- 8:46pm: "No, the day before"\n    (the user sent this with Reply on a Jori message from outside this day)'), text);
});

test("a message sent between two stops is in the user's words, and Jori's lines are never the user's", () => {
  const text = pack({ harvest: {
    window: { start: "2023-10-26T21:00:00.000Z", end: "2023-10-27T21:00:00.000Z" },
    facts_by_leg: [{ from: "s-1", to: "s-2", facts: [
      { kind: "chat", role: "user", at: "2023-10-27T05:40:57Z", text: "Now going to Falafel Example to get bourekas" },
    ] }],
    facts_by_stop: { "s-2": [{ kind: "chat", role: "assistant", at: "2023-10-27T05:42:00Z", text: "Lovely start to the day" }] },
  } });
  assert.ok(text.includes('- 8:40am: "Now going to Falafel Example to get bourekas"'), text);
  assert.ok(!text.includes('- 8:42am: "Lovely start'), text);
});

// 2023-10-28: the fix loop recorded the user's threaded short reply (to a question
// about a drop-off) as a correction with a window and a reading. The review was shown
// the bare words only, so its repair cut the drop-off from the prose as unsupported.
test("a correction shows the stretch it is about and the reading recorded with it", () => {
  const text = R.factPack({ date: "2023-10-27", manifest: { stops: [] }, day: { path: { tz: "Europe/Athens" } },
    statements: {}, corrections: [
      { said_at: "2023-10-28T04:20:00.624Z", channel: "chat", text: "Just Alex",
        applies_from: "2023-10-27T22:04:00+03:00", applies_to: "2023-10-27T23:01:00+03:00",
        reading: "The user's threaded reply to 'Were you dropping Alex and Noa off at Mabel's?': they dropped only Alex at Mabel's." },
      { said_at: "2023-10-15T08:00:00Z", text: "The 7am also had a coffee stop" },
    ] });
  assert.ok(text.includes(`- chat, about 10:04pm-11:01pm: "Just Alex" Jori's reading: The user's threaded reply to 'Were you dropping Alex and Noa off at Mabel's?'`), text);
  // An emailed correction with no window or reading still reads as before, in the user's words.
  assert.ok(text.includes(`- email: "The 7am also had a coffee stop"`) && !text.includes(`coffee stop" Jori's reading`), text);
});

test("a call's printed points are in the fact sheet, and an in-stop call drops its place", () => {
  // A call printed six points from Zoom's summary; the sheet
  // carried only the paragraph, so the reviewer called four of them invented.
  const text = pack({ calls: [{
    who: "Avery Lane", local_time: "5:24pm-6:09pm", minutes: 45, status: "held", source: "zoom",
    line: "5:24pm-6:09pm · Call with Avery Lane · ran 45 min · at The Harbor Hotel · from Zoom's AI summary",
    talk: "The user showed Ezra the assistant.", talk_source: "zoom-ai-summary",
    talk_points: ["Local versus cloud agent costs", "", "Semantic search"],
  }, { who: "Quinn", local_time: "10:53pm-11:23pm", status: "held", source: "zoom", line: "10:53pm-11:23pm · Call with Quinn", talk: "You talked." }] });
  assert.ok(text.includes("POINTS (same record): Local versus cloud agent costs | Semantic search"), text);
  assert.ok(text.includes("listed under that stop without its 'at <place>'"), text);
  assert.ok(text.includes("prints those as sub-bullets instead of the paragraph"), text);
  assert.equal((text.match(/POINTS \(same record\)/g) || []).length, 1, text);   // lang-regex-ok: counts our own fact label
});

// A place-less calendar block a stop held from start to end is printed under the
// stop as "on your calendar" (manifest `calendar_held`). The fact sheet left it
// out, so the reviewer saw the line with no event behind it and called it invented.
test("a calendar block held inside a stop is on the stop's fact line", () => {
  const text = pack({ stops: [
    { id: "s-1", start: "19:00", end: "20:50", title: "The Flat", companions: ["Sam"],
      calendar_event: null, calendar_held: { summary: "Pack", start: "2023-10-24T19:23:00+03:00", end: "2023-10-24T20:23:00+03:00" } },
    { id: "s-2", start: "20:53", end: "21:53", title: "Elsewhere", companions: [], calendar_event: null, calendar_held: null },
  ] });
  const line1 = text.split("\n").find((l) => l.startsWith("- s-1:"));
  const line2 = text.split("\n").find((l) => l.startsWith("- s-2:"));
  assert.ok(line1.includes('calendar block held inside this stop') && line1.includes('"Pack" 2023-10-24T19:23:00+03:00 to 2023-10-24T20:23:00+03:00'), line1);
  assert.ok(!line2.includes("calendar block held"), line2);
});

// 2023-11-11: the movement totals said "walked 4.2 mi" against "all travel 6.6 km" and
// nothing about the walk lines printed under stops, whose distance is the step counter's
// estimate and which the travel totals do not hold. The reviewer called it impossible.
test("the reviewer's movement totals say the walk lines under stops are step estimates", () => {
  const at = (min) => Date.parse("2023-11-11T13:00:00Z") + min * 60000;
  const stops = [
    { id: "s-a", start: "09:00", end: "10:00", start_ts_ms: at(0), end_ts_ms: at(60), duration_min: 60,
      place: { name: "A", source: "user_confirmed" }, tz: "UTC" },
    { id: "s-b", start: "10:20", end: "11:50", start_ts_ms: at(80), end_ts_ms: at(170), duration_min: 90,
      place: { name: "B", source: "user_confirmed" }, tz: "UTC" },
  ];
  const legs = [{ type: "leg", id: "l0", mode: "walking", start_ms: at(60), end_ms: at(80), walked_m: 1000, routed_m: 1000, steps: 1500 }];
  const day = {
    date: "2023-11-11", tz: "UTC", stops,
    path: { tz: "UTC", spine: legs, stats: { observed_km: 1.0, inferred_km: 0, matched_km: 1.0 } },
    steps: { walks: [{ kind: "in_stop", stop_id: "s-b", start_ms: at(100), end_ms: at(120), mins: 20, steps: 2000 }] },
  };
  const text = R.factPack({ date: "2023-11-11", manifest: { stops: [] }, day, statements: {}, corrections: [] });
  assert.match(text, /also includes about 1\.3 km estimated from step counts/, text);
  const none = R.factPack({ date: "2023-11-11", manifest: { stops: [] },
    day: { ...day, steps: { walks: [] } }, statements: {}, corrections: [] });
  assert.doesNotMatch(none, /estimated from step counts/, none);
});

// 2023-11-15: the report's prose and Messages lines are written from the day's phone
// chats and the digest that summarises every conversation, but the fact sheet held only
// the user's own chat with the assistant. A line restating what a relative sent (photos
// in the family chat, a comment on one) had nothing to be checked against, and the
// reviewer called it invented on one pass and passed it on the next.
const phoneDay = (extra = {}) => ({ harvest: {
  window: { start: "2023-10-23T21:00:00.000Z", end: "2023-10-24T21:00:00.000Z" },
  facts_by_stop: { "s-1": [
    { kind: "message", channel: "imessage", at: "2023-10-24T10:00:00Z", chat: "Family chat", is_group: true, from_me: false, who: "Sam", text: "[image] [image] [image]" },
    { kind: "message", channel: "imessage", at: "2023-10-24T10:04:00Z", chat: "Family chat", is_group: true, from_me: false, who: "Alex", text: "That's a funny slide :)" },
    { kind: "message", channel: "slack", at: "2023-10-24T10:05:00Z", chat: "#ops-alerts", is_group: true, from_me: false, who: "Bot", text: "disk usage warning" },
  ] },
  facts_by_leg: [{ facts: [
    { kind: "message", channel: "imessage", at: "2023-10-24T10:09:00Z", chat: "Family chat", is_group: true, from_me: true, who: "me", text: "I see the joke worked" },
  ] }],
  orphan_facts: [
    // the same message twice (a stop and the orphan list): shown once
    { kind: "message", channel: "imessage", at: "2023-10-24T10:04:00Z", chat: "Family chat", is_group: true, from_me: false, who: "Alex", text: "That's a funny slide :)" },
    { kind: "message", channel: "whatsapp", at: "2023-10-24T11:00:00Z", chat: "Book club", is_group: true, from_me: false, who: "Dana", text: "Meeting moved to Thursday" },
    // another day
    { kind: "message", channel: "imessage", at: "2023-10-25T10:00:00Z", chat: "Family chat", is_group: true, from_me: false, who: "Sam", text: "tomorrow's message" },
  ],
  ...extra } });

test("the day's iMessage and WhatsApp messages are in the fact sheet, from both sides, once each, and Slack is not listed", () => {
  const text = pack(phoneDay());
  assert.ok(text.includes("MESSAGES IN THE USER'S PHONE CHATS THAT DAY"), text);
  assert.ok(text.includes('- 1:00pm Family chat (group), Sam: "[image] [image] [image]"'), text);
  assert.ok(text.includes('- 1:04pm Family chat (group), Alex: "That\'s a funny slide :)"'), text);
  assert.ok(text.includes('- 1:09pm Family chat (group), sent from the user\'s account: "I see the joke worked"'), text);
  assert.ok(text.includes('- 2:00pm Book club (group), Dana: "Meeting moved to Thursday"'), text);
  assert.equal(text.split("That's a funny slide").length - 1, 1, "the repeated message is shown once");
  assert.ok(!text.includes("disk usage warning"), "a work channel is not listed message by message");
  assert.ok(!text.includes("tomorrow's message"), "another day's message is left out");
});

test("a long day of phone messages is capped and says how many are not shown", () => {
  const many = Array.from({ length: 95 }, (_, i) => ({ kind: "message", channel: "imessage",
    at: new Date(Date.parse("2023-10-24T06:00:00Z") + i * 60000).toISOString(), chat: "Pal", is_group: false, from_me: false, who: "Pal", text: `note ${i}` }));
  const text = pack({ harvest: { window: { start: "2023-10-23T21:00:00.000Z", end: "2023-10-24T21:00:00.000Z" }, orphan_facts: many } });
  assert.ok(text.includes('"note 79"') && !text.includes('"note 80"'), text);
  assert.ok(text.includes("(15 more not shown)"), text);
});

test("the conversation summaries list phone chats first, then work channels that wanted the user, and skip empty ones", () => {
  const text = pack({ harvest: { message_digest: { conversations: [
    { channel: "slack", chat: "#general", is_group: true, messages: 90, summary: "Company news.", needs_you: false },
    { channel: "slack", chat: "#deals", is_group: true, messages: 5, summary: "A deal closed; kickoff tomorrow.", needs_you: true },
    { channel: "imessage", chat: "Family chat", is_group: true, messages: 12, summary: "Sam shared photos of the talk; Alex liked one slide.", needs_you: false },
    { channel: "whatsapp", chat: "Quiet group", is_group: true, messages: 3, summary: "   ", needs_you: false },
  ] } } });
  const at = (s) => text.indexOf(s);
  assert.ok(at("THE DAY'S CONVERSATIONS, SUMMARISED") > 0, text);
  assert.ok(at("- imessage Family chat (group): Sam shared photos") < at("- slack #deals (group) [open for the user]: A deal closed"), text);
  assert.ok(at("- slack #deals") < at("- slack #general (group): Company news."), text);
  assert.ok(!text.includes("Quiet group"), "a conversation with no summary is skipped");
});

test("the conversation summaries stop at a fixed length", () => {
  const conversations = Array.from({ length: 200 }, (_, i) => ({ channel: "imessage", chat: `Chat ${i}`, is_group: false, messages: 200 - i,
    summary: "x".repeat(600) }));
  const text = pack({ harvest: { message_digest: { conversations } } });
  const shown = text.split("\n").filter((l) => /^- imessage Chat \d+:/.test(l)); // lang-regex-ok: our own fixed line prefix
  assert.ok(shown.length > 40 && shown.length < 200, `shown ${shown.length}`);
  assert.ok(shown.reduce((n, l) => n + l.length, 0) < 30500);
  assert.ok(text.includes("- imessage Chat 0:") && !text.includes("- imessage Chat 199:"));
});

test("on a busy day a quiet work channel's summary still reaches the reviewer, whole", () => {
  const busy = Array.from({ length: 53 }, (_, i) => ({ channel: "slack", chat: `#busy-${i}`, is_group: true, messages: 100 - i,
    summary: "A routine day of orders and pricing questions, with a few follow-ups left for tomorrow. ".repeat(3), needs_you: false }));
  const quiet = { channel: "slack", chat: "#quiet-channel", is_group: true, messages: 3, needs_you: false,
    summary: `A customer's security team sent back questions. ${"Detail. ".repeat(60)}The last words matter.` };
  const text = pack({ harvest: { message_digest: { conversations: [...busy, quiet] } } });
  assert.ok(text.includes("- slack #quiet-channel (group): A customer's security team sent back questions."), "listed");
  assert.ok(text.includes("The last words matter."), "not cut short");
});

test("JORI_REVIEW_PHONE_MESSAGES=0 leaves the phone chats and the summaries out", () => {
  const old = process.env.JORI_REVIEW_PHONE_MESSAGES;
  process.env.JORI_REVIEW_PHONE_MESSAGES = "0";
  try {
    const text = pack(phoneDay({ message_digest: { conversations: [{ channel: "imessage", chat: "Family chat", summary: "Photos shared." }] } }));
    assert.ok(!text.includes("PHONE CHATS") && !text.includes("SUMMARISED") && !text.includes("funny slide"), text);
  } finally {
    if (old == null) delete process.env.JORI_REVIEW_PHONE_MESSAGES; else process.env.JORI_REVIEW_PHONE_MESSAGES = old;
  }
});

// A header named a partner for a very long stay at home, and two of their texts
// read as if they were somewhere else. The location-sharing service, which put them on the stay in the first
// place, had them out for exactly those two stretches; the reviewer was shown the header
// and the texts and not the readings, and held the day.
import fs from "node:fs";
import os from "node:os";
test("the reviewer sees Find My's together and apart stretches for each person on record at a long stay", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "presence-"));
  const at = (h, m = 0) => Date.parse("2023-11-11T00:00:00Z") + (h * 60 + m) * 60000;
  const rows = [];
  for (let t = at(8, 56); t <= at(16, 46); t += 10 * 60000) {
    rows.push({ person: "Sam", t: new Date(t).toISOString(), verdict: t >= at(11, 53) && t < at(12, 53) ? "apart" : "together" });
    rows.push({ person: "Alex", t: new Date(t).toISOString(), verdict: "together" });
    rows.push({ person: "Quinn", t: new Date(t).toISOString(), verdict: "apart" });   // not on record: left out
  }
  fs.writeFileSync(path.join(dir, "readings-2023-11-11.json"), JSON.stringify(rows));
  const old = process.env.COMPANION_PRESENCE_DIR;
  process.env.COMPANION_PRESENCE_DIR = dir;
  try {
    const stop = { id: "s-a", start: "08:53", end: "16:53", start_ts_ms: at(8, 53), end_ts_ms: at(16, 53), duration_min: 480, tz: "UTC",
      place: { name: "Home", source: "named_location" }, companions: ["Sam", "Alex", "Pat"] };
    const day = { date: "2023-11-11", tz: "UTC", stops: [stop], path: { tz: "UTC", spine: [] } };
    const manifest = { stops: [{ id: "s-a", start: "08:53", end: "16:53", title: "Home", companions: ["Sam", "Alex", "Pat"] }] };
    const text = R.factPack({ date: "2023-11-11", manifest, day, statements: {}, corrections: [] });
    const line = text.split("\n").find((l) => l.startsWith("- s-a: Sam"));
    assert.ok(line, text);
    assert.match(line, /Sam together 8:53am-11:51am, apart 11:51am-12:51pm, together 12:51pm-4:51pm/);
    assert.match(line, /Alex together 8:53am-4:51pm/);
    assert.doesNotMatch(line, /Pat|Quinn/);                  // a phone Find My does not follow, and someone not on record
    assert.match(text, /FIND MY \(code;/);
    // a short stay, or the switch off, adds nothing
    const short = { ...stop, end_ts_ms: at(9, 13) };
    assert.doesNotMatch(R.factPack({ date: "2023-11-11", manifest, day: { ...day, stops: [short] }, statements: {}, corrections: [] }), /FIND MY/);
    process.env.JORI_REVIEW_FINDMY = "0";
    assert.doesNotMatch(R.factPack({ date: "2023-11-11", manifest, day, statements: {}, corrections: [] }), /FIND MY/);
  } finally {
    delete process.env.JORI_REVIEW_FINDMY;
    if (old == null) delete process.env.COMPANION_PRESENCE_DIR; else process.env.COMPANION_PRESENCE_DIR = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("no readings file means no Find My line", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "presence-"));
  const old = process.env.COMPANION_PRESENCE_DIR;
  process.env.COMPANION_PRESENCE_DIR = dir;
  try {
    const at = (h) => Date.parse("2023-11-11T00:00:00Z") + h * 3600000;
    const stop = { id: "s-a", start: "08:53", end: "16:53", start_ts_ms: at(8, 53), end_ts_ms: at(16, 53), duration_min: 480, tz: "UTC", place: { name: "Home" }, companions: ["Sam"] };
    const text = R.factPack({ date: "2023-11-11", manifest: { stops: [{ id: "s-a", companions: ["Sam"] }] },
      day: { date: "2023-11-11", tz: "UTC", stops: [stop], path: { tz: "UTC", spine: [] } }, statements: {}, corrections: [] });
    assert.doesNotMatch(text, /FIND MY/);
  } finally {
    if (old == null) delete process.env.COMPANION_PRESENCE_DIR; else process.env.COMPANION_PRESENCE_DIR = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A one-stop day's header is the legs' sum, floored when the stop prints a step-only walk line
// (daily-summary-render oneStopWalkMeters); the facts must say the same or the reviewer calls
// the line and the figure impossible together.
test("a one-stop day's movement totals say the walked figure is a floor beside a step-only walk line", () => {
  const T0 = Date.parse("2023-03-06T00:00:00Z"), at = (h, m = 0) => T0 + (h * 60 + m) * 60000;
  const stop = { id: "home", start: "00:00", end: "22:53", start_ts_ms: at(0), end_ts_ms: at(22, 53), duration_min: 1380, place: { name: "Home", source: "named_location" } };
  const day = { date: "2023-03-06", tz: "UTC", stops: [stop],
    path: { tz: "UTC", stats: { observed_km: 0.4, inferred_km: 0, matched_km: 0.4 },
      spine: [{ type: "leg", id: "l0", mode: "walking", start_ms: at(7, 56), end_ms: at(8, 4), mins: 8, routed_m: 350, walked_m: 350, steps: 616 }] },
    steps: { total: 3462, walks: [{ kind: "in_stop", stop_id: "home", leg_id: null, start_ms: at(7, 48), end_ms: at(8, 8), mins: 20, steps: 1420 }] } };
  const text = R.factPack({ date: "2023-03-06", manifest: { stops: [{ id: "home", title: "Home", companions: [] }] }, day, statements: {}, corrections: [] });
  assert.match(text, /walked 0\.2 miles/, text);
  assert.match(text, /step-only walk lines under a stop[^\n]*the figure is a floor/, text);
});

// A step-counter walk inside a stop is code's measurement, and the report prints it as a line
// under that stop. The fact sheet did not list the readings, so the reviewer judged such a line
// in the middle of a meeting impossible against a trace that shows one place.
test("the fact sheet lists the step counter's walks inside a stop as the support for the walk lines", () => {
  const T0 = Date.parse("2023-03-06T00:00:00Z"), at = (h, m = 0) => T0 + (h * 60 + m) * 60000;
  const stop = { id: "home", start: "18:53", end: "22:53", start_ts_ms: at(18, 53), end_ts_ms: at(22, 53), duration_min: 240, place: { name: "Home", source: "named_location" } };
  const day = { date: "2023-03-06", tz: "UTC", stops: [stop], path: { tz: "UTC", stats: {}, spine: [] },
    steps: { total: 900, walks: [
      { kind: "in_stop", stop_id: "home", leg_id: null, start_ms: at(20, 51), end_ms: at(21, 1), mins: 10, steps: 500 },
      { kind: "between", stop_id: null, leg_id: null, start_ms: at(18, 50), end_ms: at(19, 13), mins: 23, steps: 1344 } ] } };
  const pack = (steps) => R.factPack({ date: "2023-03-06", manifest: { stops: [{ id: "home", title: "Home", companions: [] }] }, day: { ...day, steps }, statements: {}, corrections: [] });
  const text = pack(day.steps);
  assert.match(text, /STEP-COUNTER WALKS INSIDE A STOP \(code[^\n]*not GPS[^\n]*\): 8:51pm to 9:01pm, 10 min, 500 steps\./, text);
  const inside = text.split("\n").find((l) => l.startsWith("STEP-COUNTER WALKS INSIDE A STOP"));
  assert.doesNotMatch(inside, /6:50pm|7:13pm|1344/, "a walk between stops is not listed on the inside-a-stop line");
  // ...it has its own line, the support for the "Walked about N miles" line the report prints for a gap no route covers
  assert.match(text, /STEP-COUNTER WALKS BETWEEN STOPS \(code[^\n]*not GPS[^\n]*\): 6:50pm to 7:13pm, 23 min, 1344 steps\./, text);
  assert.doesNotMatch(pack({ total: 900, walks: [] }), /STEP-COUNTER WALKS/);
  process.env.JORI_REVIEW_STEP_WALKS = "0";
  try { assert.doesNotMatch(pack(day.steps), /STEP-COUNTER WALKS/); } finally { delete process.env.JORI_REVIEW_STEP_WALKS; }
});

// Every walk line the report prints needs its source in the fact sheet: a list cut short left the
// seventh line of a long day with nothing behind it, and the reviewer called it invented.
test("the fact sheet lists every step-counter walk the report prints, not only the first six", () => {
  const T0 = Date.parse("2023-03-06T00:00:00Z"), at = (h, m = 0) => T0 + (h * 60 + m) * 60000;
  const stop = { id: "ship", start: "07:53", end: "22:53", start_ts_ms: at(7, 53), end_ts_ms: at(22, 53), duration_min: 900, place: { name: "Ship", source: "user_confirmed" } };
  const walks = [8, 9, 10, 11, 12, 13, 14, 15].map((h) => ({ kind: "in_stop", stop_id: "ship", leg_id: null, start_ms: at(h, 10), end_ms: at(h, 22), mins: 12, steps: 600 + h }));
  const day = { date: "2023-03-06", tz: "UTC", stops: [stop], path: { tz: "UTC", stats: {}, spine: [] }, steps: { total: 9000, walks } };
  const text = R.factPack({ date: "2023-03-06", manifest: { stops: [{ id: "ship", title: "Ship", companions: [] }] }, day, statements: {}, corrections: [] });
  const line = text.split("\n").find((l) => l.startsWith("STEP-COUNTER WALKS INSIDE A STOP"));
  assert.ok(line, text);
  for (const h of [8, 9, 10, 11, 12, 13, 14, 15]) {
    const clock = `${h > 12 ? h - 12 : h}:10${h >= 12 ? "pm" : "am"} to ${h > 12 ? h - 12 : h}:22${h >= 12 ? "pm" : "am"}, 12 min, ${600 + h} steps`;
    assert.ok(line.includes(clock), `missing ${clock}: ${line}`);
  }
});
