// The daily summary records the photos it could not show.
//
// A day shipped twice without some of its stop photos:
// `photos embed-uuids` dropped them with a stderr line and nothing else said
// so; the user wants to know why available photos are missing.
// `daily-summary-build render` now stamps each manifest stop with
// photos_not_shown, read by photosNotShown from embed-uuids' own output.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { photosNotShown } = require("../lib/daily-summary-render.js");

const stop = { id: "s-c1", photos: [
  { uuid: "9EC48BEF-D0DE-45B1-B83B-6D51F272B574", ts: "2023-10-20T11:28:17.145Z" },
  { uuid: "AAAA0000-0000-0000-0000-000000000000", ts: "2023-10-20T11:30:00Z" },
] };

test("the photos embed-uuids reports dropping are recorded with their time and reason", () => {
  const stderr = "[embed-uuids] thumb failed 9EC48BEF-D0DE-45B1-B83B-6D51F272B574: export produced no image file\n"
    + "[embed-uuids] thumb failed FFFF0000-0000-0000-0000-000000000000: not this stop's\n";
  assert.deepEqual(photosNotShown(stop, { status: 0, stderr }), [
    { uuid: "9EC48BEF-D0DE-45B1-B83B-6D51F272B574", taken_at: "2023-10-20T11:28:17.145Z", reason: "export produced no image file" },
  ]);
});

test("a clean embed records nothing, a failed or timed-out one records every photo", () => {
  assert.deepEqual(photosNotShown(stop, { status: 0, stderr: "" }), []);
  assert.equal(photosNotShown(stop, { status: 1, stderr: "boom" }).length, 2);
  assert.equal(photosNotShown(stop, { status: null, stderr: "" }).length, 2);
  assert.deepEqual(photosNotShown({ id: "x", photos: [] }, { status: 0, stderr: "x" }), []);
});
