// The freshness gate reads the travel timeline as the authority for travel
// dates: a stale date in memory rewrote a true flight date after the
// airline moved it. These pin the rendering the adjudicators see
// and that the rule actually reaches the prompt.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { renderTimeline, ADJUDICATE_PROMPT, REWRITE_CHECK_PROMPT, TIMELINE_RULE, localClock } from "../lib/claim-freshness.mjs";

const NOW = Date.parse("2026-02-14T08:00:00Z");
const SEGS = [
  { metro: "northport", place_label: "Northport", arrive_at: "2026-03-01T06:15:00+00:00", depart_at: "2026-03-12T19:30:00+00:00", source: "flights" },
  { metro: "home_city", place_label: "Home City", arrive_at: "2026-02-01T07:10:00+00:00", depart_at: "2026-02-28T17:40:00+00:00", source: "flights", note: "refunded $100.00" },
  { metro: "transit", place_label: "AAA→BBB (Example Air)", arrive_at: "2026-02-28T17:40:00+00:00", depart_at: "2026-03-01T06:15:00+00:00", source: "flights" },
  { metro: "oldtown", place_label: "Old stay", arrive_at: "2025-11-01T00:00:00+00:00", depart_at: "2025-11-30T00:00:00+00:00", source: "manual" },
];

test("segments render start→end in order, flight legs named, old stays and notes left out", () => {
  const out = renderTimeline(SEGS, NOW).split("\n");
  assert.equal(out.length, 3);
  assert.match(out[0], /2026-02-01 07:10Z → 2026-02-28 17:40Z  home_city/);
  assert.match(out[1], /IN TRANSIT \(flight\)  "AAA→BBB \(Example Air\)"/);
  assert.match(out[2], /2026-03-01 06:15Z → 2026-03-12 19:30Z  northport/);
  assert.ok(!out.join("\n").includes("100.00"), "booking notes never reach the gate");
});

test("an empty window says so rather than reading as no travel", () => {
  assert.match(renderTimeline([], NOW), /no segments/);
});

test("the timeline and its rule reach the adjudicator only when read", () => {
  const withT = ADJUDICATE_PROMPT("msg", null, "2026-02-14", "claims", false, "  - x");
  assert.ok(withT.includes("TRAVEL TIMELINE (live, authoritative") && withT.includes(TIMELINE_RULE));
  const without = ADJUDICATE_PROMPT("msg", null, "2026-02-14", "claims", false);
  assert.ok(!without.includes("TRAVEL TIMELINE ("));
});

// A message speaks in its reader's own clock ("holding it until 11am"). Handed a UTC stamp
// alone, the judge read a deadline at 11am as already past and a held question was dropped
// as stale; every prompt now carries the instant on the owner's clock too.
const OWNER_TZ = createRequire(import.meta.url)("../lib/instance.cjs").instance().tz;
const CLOCK_NOW = "2026-03-10T16:52:14.000Z";
const CLOCK_OBSERVED = "2026-03-10T09:10:40.000Z";
const hm = (iso) => new Intl.DateTimeFormat("en-US", { timeZone: OWNER_TZ, hour: "numeric", minute: "2-digit" }).format(Date.parse(iso));

test("a stamp with a time of day also reads on the owner's own clock", { skip: !OWNER_TZ }, () => {
  const out = localClock(CLOCK_NOW);
  assert.ok(out.includes(hm(CLOCK_NOW)), `expected ${hm(CLOCK_NOW)} in ${out}`);
  assert.ok(out.startsWith(" ("), "an aside after the UTC stamp");
});

test("a bare date, an empty value or junk adds no local clock", () => {
  assert.equal(localClock("2026-03-10"), "");
  assert.equal(localClock(null), "");
  assert.equal(localClock("T-not-a-time"), "");
});

test("the adjudicator and the rewrite check see the local time and which clock a message's times are on", { skip: !OWNER_TZ }, () => {
  for (const observed of [null, CLOCK_OBSERVED]) {
    const prompt = ADJUDICATE_PROMPT("We will hold it until 11am.", observed, CLOCK_NOW, "claims", false);
    assert.ok(prompt.includes(hm(CLOCK_NOW)), "the local time is in the prompt");
    assert.ok(prompt.includes("own clock"));
    assert.ok(prompt.includes("never with a UTC stamp"));
    if (observed) assert.ok(prompt.includes(hm(CLOCK_OBSERVED)), "the observation time is shown locally too");
  }
  const check = REWRITE_CHECK_PROMPT({ original: "o", rewrite: "r", reason: "x", observedIso: CLOCK_OBSERVED, nowIso: CLOCK_NOW, claimBlock: "c" });
  assert.ok(check.includes(hm(CLOCK_NOW)));
  assert.ok(check.includes("own clock"));
});

test("a date-only 'now' keeps the old wording, with no clock rule to confuse it", () => {
  const prompt = ADJUDICATE_PROMPT("b", null, "2026-02-14", "claims", false);
  assert.ok(!prompt.includes("own clock"));
  assert.ok(prompt.includes("It is now 2026-02-14."));
});
