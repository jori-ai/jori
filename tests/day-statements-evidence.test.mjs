// day-statements-evidence.test.mjs — the provenance check on day-statements'
// quotes accepts the user's words when they came from more than one message.
//
// One day: the user wrote one message about where the morning was spent and,
// sixteen seconds later, another giving the working hours there. The model
// quoted both as one evidence string joined with " / ", which is no contiguous
// span of the chat, so validate rejected every tier and the day was built with
// none of the user's words. Each piece must still be the user's.
//
// Run: node --test tests/day-statements-evidence.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { validate, evidencePieces } = require(path.join(ROOT, "bin/day-statements"));

const CHAT = [
  "[15/10, 18:27] USER: Why Al-Example? We had lunch at Alder… then on the way back stopped to buy Rover dog food at https://maps.app.goo.gl/EXAMPLEexample0002.",
  "[15/10, 18:37] USER: I was at Café Example most of this morning...",
  "[15/10, 18:37] USER: I was working there from before 9:23 until around 12:23pm",
  "[15/10, 18:38] USER: after 2:19p I was at the airbnb. still here but will leave to pick mabel soon",
].join("\n");

const day = (places) => ({ places, all_stops_declared: { value: false, evidence: null } });
const place = (name, evidence) => ({ name, venue: name, evidence });

test("a quote stitched from two of his messages with ' / ' passes", () => {
  const ev = "I was at Café Example most of this morning... / I was working there from before 9:23 until around 12:23pm";
  assert.equal(validate(day([place("Café Example", ev)]), CHAT), null);
});

test("the stitch the model used on 2023-10-19, with the accent dropped, passes", () => {
  const ev = "I was at Cafe Example most of this morning... / I was working there from before 9:23";
  assert.equal(validate(day([place("Café Example", ev)]), CHAT), null);
});

test("pieces joined by an ellipsis character pass", () => {
  const ev = "I was at Café Example most of this morning… I was working there from before 9:23";
  assert.equal(validate(day([place("Café Example", ev)]), CHAT), null);
});

test("a single contiguous quote still passes, curly or straight", () => {
  assert.equal(validate(day([place("Alder", "We had lunch at Alder...")]), CHAT), null);
  assert.equal(validate(day([place("Alder", "We had lunch at Alder…")]), CHAT), null);
});

test("a stitched quote with one invented piece is still rejected", () => {
  const ev = "I was at Café Example most of this morning... / then we had dinner at Example Kitchen";
  assert.ok(String(validate(day([place("Example Kitchen", ev)]), CHAT)).startsWith("evidence for \"Example Kitchen\" is not in"));
});

test("a short invented piece is rejected too, whatever joins it", () => {
  for (const ev of ["We had lunch at Alder / Larkspur", "We had lunch at Alder... then Larkspur",
                    "We had lunch at Alder / Example Kitchen", "We had lunch at Alder\u2026 Larkspur"]) {
    assert.ok(String(validate(day([place("Larkspur", ev)]), CHAT)).startsWith("evidence for \"Larkspur\" is not in"), ev);
  }
});

test("an invented single quote is still rejected", () => {
  assert.ok(String(validate(day([place("Larkspur", "we had coffee at Larkspur in the flea market")]), CHAT)).startsWith("evidence for \"Larkspur\" is not in"));
});

test("evidencePieces splits only on the joins, keeping each piece whole", () => {
  assert.deepEqual(evidencePieces("a b c / d e f… g h\ni j"), ["a b c", "d e f", "g h", "i j"]);
  assert.deepEqual(evidencePieces("one piece"), ["one piece"]);
});
