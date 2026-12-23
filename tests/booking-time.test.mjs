import test from "node:test";
import assert from "node:assert/strict";
import { isDateOnly, isPlaceholderTime, dayOfValue, placeholderDay } from "../lib/booking-time.mjs";

test("a bare date, midnight as written and midnight UTC are not times", () => {
  assert.equal(isDateOnly("2030-12-23"), true);
  assert.equal(isDateOnly("2030-12-23T11:45:00"), false);
  assert.equal(isPlaceholderTime("2030-12-23"), true);
  assert.equal(isPlaceholderTime("2030-12-23 00:00"), true);
  assert.equal(isPlaceholderTime("2030-12-23T00:00:00+09:00"), true);
  assert.equal(isPlaceholderTime("2030-12-23T00:00:00+00:00"), true);
  assert.equal(isPlaceholderTime("2030-12-23T00:00:00.000Z"), true);
});

test("a real clock time is a time, in any zone", () => {
  assert.equal(isPlaceholderTime("2030-12-23T11:45:00-08:00"), false);
  assert.equal(isPlaceholderTime("2030-12-23T19:45:00+00:00", "America/Los_Angeles"), false);
  assert.equal(isPlaceholderTime("2030-12-23 06:00"), false);
});

test("midnight on the traveller's own wall is a placeholder even when the instant is not midnight UTC", () => {
  assert.equal(isPlaceholderTime("2030-12-22T15:00:00+00:00", "Asia/Tokyo"), true);
  assert.equal(isPlaceholderTime("2030-12-22T15:00:00+00:00", "Europe/London"), false);
  assert.equal(isPlaceholderTime("2030-12-22T15:00:00+00:00"), false);
});

test("nothing and nonsense are 'missing', not placeholders", () => {
  assert.equal(isPlaceholderTime(""), false);
  assert.equal(isPlaceholderTime(null), false);
  assert.equal(isPlaceholderTime("soon"), false);
  assert.equal(isPlaceholderTime("2030-12-23T11:45:00", "Not/AZone"), false);
});

test("dayOfValue reads the day in the zone; placeholderDay is the date the mail gave", () => {
  assert.equal(dayOfValue("2030-12-23T19:45:00+00:00", "America/Los_Angeles"), "2030-12-23");
  assert.equal(dayOfValue("2030-12-24T02:00:00+00:00", "America/Los_Angeles"), "2030-12-23");
  assert.equal(dayOfValue("2030-12-23"), "2030-12-23");
  assert.equal(dayOfValue("junk"), null);
  // a date read as 00:00 UTC is the date it was, not the evening before in Los Angeles
  assert.equal(placeholderDay("2030-12-23T00:00:00+00:00", "America/Los_Angeles"), "2030-12-23");
  assert.equal(dayOfValue("2030-12-23T00:00:00+00:00", "America/Los_Angeles"), "2030-12-22");
  assert.equal(placeholderDay("2030-12-23"), "2030-12-23");
});

test("an instant written with another offset is a real clock there, not a placeholder", () => {
  for (const v of ["2030-01-02T19:00:00-05:00", "2030-01-02T20:00:00-04:00", "2030-01-02T16:00:00-08:00", "2030-01-02T09:00:00+09:00", "2030-01-02T05:30:00+05:30"]) {
    assert.equal(isPlaceholderTime(v), false, v);
  }
  assert.equal(isPlaceholderTime("2030-01-02T00:00:00Z"), true);
  assert.equal(isPlaceholderTime("2030-01-02T00:00:00+00:00"), true);
});
