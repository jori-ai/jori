// Which gateways a lock is paired with is kept for a day, because each lookup is
// one TTLock API call per lock per hourly run and TTLock caps an app's calls per
// month. Whether a gateway is online is never taken from what was kept.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const { keptPairs } = createRequire(import.meta.url)("../lib/lock-health.js");

const HOUR = 3600 * 1000;
const NOW = Date.parse("2026-01-05T12:00:00Z");
const entry = (hoursAgo, gateways = [{ gatewayId: 1, gatewayName: "G1" }]) => ({ at: new Date(NOW - hoursAgo * HOUR).toISOString(), gateways });
const list = (...rows) => new Map(rows.map(([gatewayId, isOnline]) => [gatewayId, { gatewayId, isOnline }]));

test("a recent pairing whose gateway is online is used without asking", () => {
  assert.deepEqual(keptPairs(entry(5), list([1, 1]), NOW), [{ gatewayId: 1, gatewayName: "G1" }]);
});

test("TTLock is asked again after a day", () => {
  assert.equal(keptPairs(entry(24), list([1, 1]), NOW), null);
});

test("TTLock is asked at once when no kept gateway is online: the lock may have moved", () => {
  assert.equal(keptPairs(entry(1), list([1, 0], [2, 1]), NOW), null);
  assert.equal(keptPairs(entry(1), list([2, 1]), NOW), null);
});

test("nothing kept, nothing paired, or a broken entry means asking", () => {
  for (const e of [undefined, {}, entry(1, []), { at: "nonsense", gateways: [{ gatewayId: 1 }] }, entry(-3)]) {
    assert.equal(keptPairs(e, list([1, 1]), NOW), null);
  }
});
