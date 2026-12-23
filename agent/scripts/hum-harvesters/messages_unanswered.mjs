#!/usr/bin/env node
// messages_unanswered — a text the user has not answered yet that the
// message-alert judge (lib/message-alert.mjs) rated `important` or `urgent`,
// offered to hum so it can bring it up quietly with one helpful action.
//
// The user (2026-11-30) wants to be made aware of such a message even if it
// isn't urgent and they haven't responded right away, with a helpful action
// suggested (via the hum). No realtime ping: hum's own gates (asleep, in a
// meeting, mid-conversation, the daily budget) decide whether and when it is said.
//
// Code decides only the structure (lib/messages-unanswered.mjs): the judge's
// level, the message's age, and whether anything the user sent in that chat
// came after it. What the message means and what would help is the hum
// model's reading (jobs/hum.md § Lane note — messages_unanswered).
import { readStdinJson, emit, emitNull, stampRun } from "./_common.mjs";
import { pickUnanswered } from "../../../lib/messages-unanswered.mjs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { installTools } = require("../../../lib/root.cjs");

const TOPIC = "messages_unanswered";
await readStdinJson();

try {
  const pick = pickUnanswered({ tools: installTools("") });
  if (!pick) {
    stampRun(TOPIC, false);
    emitNull("no judged message waiting on the user");
    process.exit(0);
  }
  stampRun(TOPIC, true);
  emit(pick);
} catch (e) {
  emitNull(`messages_unanswered failed: ${e?.message || e}`);
}
