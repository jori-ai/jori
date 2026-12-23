// day-statements-chat-window.test.mjs — day-statements reads the day's own chat,
// not the previous day's, and never Jori's own notices.
//
// One day: the chat window began at 00:00 UTC the day before, so the read
// included all of the previous day from 02:53 local. The user's answer from
// the previous day, naming a hotel for a conference, came back as a place for
// the next day, and the review flagged "<Hotel>, which you mentioned, is not in
// the summary" for a day the user never went there. The improvements-channel
// notices of the fix loop, which quote that answer, were read as the user's
// conversation too.
//
// Run: node --test tests/day-statements-chat-window.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { chatWindow, chatText } = require(path.join(ROOT, "bin/day-statements"));

test("an away day is read from its own midnight to the end of the next day", () => {
  const w = chatWindow("2023-10-26", "Europe/Athens");
  assert.equal(w.start, "2023-10-25T21:00:00.000Z");   // local midnight at the start of the next day
  assert.equal(w.end, "2023-10-27T21:00:00.000Z");     // 24:00 Oct 27 in North Harbor
  // the user's answer, given later in the day, is outside it
  assert.ok("2023-10-25T08:27:50Z" < w.start);
});

test("a home day starts at its own midnight, not the previous UTC day", () => {
  const w = chatWindow("2023-10-26", "America/New_York");
  assert.equal(w.start, "2023-10-26T04:00:00.000Z");
  assert.equal(w.end, "2023-10-28T04:00:00.000Z");
});

const rows = [
  { role: "assistant", channel: "improvements", created_at: "2023-10-26T01:38:01Z",
    content: "🔧 [dsfix-2023-10-25] On Oct 25 you answered the 10:23 question with 'merrow hotel for the ports conference'" },
  { role: "assistant", channel: "system", created_at: "2023-10-26T02:00:00Z", content: "⚠️ something" },
  { role: "assistant", channel: "chat", created_at: "2023-10-26T03:00:00Z",
    metadata: { question_id: "dsf:2023-10-25:2" }, content: "📝 Fixing your Wednesday summary: were you at the Merrow?" },
  { role: "user", channel: "chat", created_at: "2023-10-26T02:58:00Z", content: "yes, for the conference" },
  { role: "assistant", channel: "chat", created_at: "2023-10-26T04:00:00Z",
    metadata: { question_id: "dsf:2023-10-26:1" }, content: "📝 Fixing your Thursday summary: was Dana at Cafe One?" },
  { role: "user", channel: "chat", created_at: "2023-10-26T15:02:00Z",
    content: "Picking up Alex at the station now (all of us incl. Rover) then driving to the park" },
  { role: "assistant", created_at: "2023-10-26T15:03:00Z", content: "Safe travels" },
];

test("only chat-channel rows reach the model", () => {
  const text = chatText(rows, "2023-10-26", "Europe/Athens");
  assert.ok(!text.includes("dsfix-2023-10-25"));
  assert.ok(!text.includes("something"));
  assert.ok(text.includes("Picking up Alex at the station now"));
  assert.ok(text.includes("Safe travels"), "a row with no channel is kept");
  assert.equal(text.split("\n").length, 5);
});

test("a fix-loop question about another day says which day", () => {
  const lines = chatText(rows, "2023-10-26", "Europe/Athens").split("\n");
  assert.ok(lines[0].includes("jori (asking about 2023-10-25): 📝 Fixing your Wednesday summary"));
  assert.ok(lines[1].includes("USER: yes, for the conference"));
  // a question about this day is an ordinary jori line
  assert.ok(lines[2].includes("] jori: 📝 Fixing your Thursday summary"));
});

test("times are shown in the day's own zone", () => {
  const lines = chatText(rows, "2023-10-26", "Europe/Athens").split("\n");
  assert.ok(lines[3].startsWith("[26/10, 18:02] USER:"));
});
