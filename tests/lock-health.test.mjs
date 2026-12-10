// lock-health — the rules behind bin/lock-health (lib/lock-health.js) and the
// read-only TTLock client (lib/ttlock.js). Run: node --test tests/lock-health.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const lh = require("../lib/lock-health.js");
const { TTLockClient, TTLockError, ERR, borrowedToken } = require("../lib/ttlock.js");

const NOW = Date.parse("2026-11-04T15:00:00Z");
const HOUR = 3600e3;
const cfg = { battery_low_pct: 20, probe_every_hours: 6, preflight_hours: 36, confirm_runs: 2 };
// Tests about state carry-over or wording, not about how long a reach problem
// waits, confirm it over two runs; the reach wait itself is tested below.
const cfgFast = { ...cfg, reach_confirm_runs: 2 };

const ttl = (over = {}) => ({
  key: "ttlock:1", provider: "ttlock", name: "Back door", property: "P1", units: ["u1"],
  battery: 80, has_gateway: true, gateway: { id: 9, name: "GW", online: true }, probe: { at: new Date(NOW).toISOString(), ok: true }, ...over,
});
const sch = (over = {}) => ({ key: "schlage:front", provider: "schlage", name: "Front", property: "P2", units: ["P2"], online: true, battery: 70, battery_low: false, ...over });

// ── conditions ──────────────────────────────────────────────────────────────

test("a healthy lock has no conditions", () => {
  assert.deepEqual(lh.conditionsOf(ttl(), cfg), []);
  assert.deepEqual(lh.conditionsOf(sch(), cfg), []);
});

test("TTLock: dead lock (-2012) is unreachable, busy gateway (-3003) is its own kind", () => {
  const dead = ttl({ probe: { ok: false, errcode: ERR.NOT_CONNECTED_TO_GATEWAY, errmsg: "The Device is not connected to any Gateway." } });
  assert.deepEqual(lh.conditionsOf(dead, cfg), ["unreachable"]);
  assert.match(lh.conditionText("unreachable", dead), /dead batteries or out of range/);
  const busy = ttl({ probe: { ok: false, errcode: ERR.GATEWAY_BUSY, errmsg: "busy" } });
  assert.deepEqual(lh.conditionsOf(busy, cfg), ["gateway_busy"]);
});

test("TTLock: gateway offline outranks a stale probe; no gateway is read from the lock list", () => {
  assert.deepEqual(lh.conditionsOf(ttl({ gateway: { id: 9, name: "GW", online: false }, probe: null }), cfg), ["gateway_offline"]);
  assert.deepEqual(lh.conditionsOf(ttl({ has_gateway: false, gateway: null, probe: null }), cfg), ["no_gateway"]);
});

test("battery: at or under the threshold alerts; TTLock's 0 is not a reading", () => {
  assert.deepEqual(lh.conditionsOf(ttl({ battery: 20 }), cfg), ["battery_low"]);
  assert.deepEqual(lh.conditionsOf(ttl({ battery: 0 }), cfg), []);
  assert.deepEqual(lh.conditionsOf(sch({ battery: 60, battery_low: true }), cfg), ["battery_low"]);
});

test("Schlage offline; an unreadable provider is one condition and nothing else", () => {
  assert.deepEqual(lh.conditionsOf(sch({ online: false }), cfg), ["offline"]);
  assert.deepEqual(lh.conditionsOf({ key: "provider:ttlock", provider: "ttlock", name: "TTLock account", error: "token expired" }, cfg), ["unreadable"]);
});

// ── probing ─────────────────────────────────────────────────────────────────

test("a healthy lock is probed only every probe_every_hours; an open problem every run; a needed lock if over an hour stale", () => {
  const st = (agoH, open = false) => ({
    probes: { "ttlock:1": { at: new Date(NOW - agoH * HOUR).toISOString(), ok: true } },
    conditions: open ? { "ttlock:1|unreachable": {} } : {},
  });
  assert.equal(lh.shouldProbe("ttlock:1", st(2), { nowMs: NOW, cfg }), false);
  assert.equal(lh.shouldProbe("ttlock:1", st(6), { nowMs: NOW, cfg }), true);
  assert.equal(lh.shouldProbe("ttlock:1", st(0.1, true), { nowMs: NOW, cfg }), true);
  assert.equal(lh.shouldProbe("ttlock:1", st(2), { needed: true, nowMs: NOW, cfg }), true);
  assert.equal(lh.shouldProbe("ttlock:1", st(0.5), { needed: true, nowMs: NOW, cfg }), false);
  assert.equal(lh.shouldProbe("ttlock:1", {}, { nowMs: NOW, cfg }), true);
});

// ── alert once, recover once ────────────────────────────────────────────────

const dead = ttl({ probe: { ok: false, errcode: -2012, errmsg: "not connected" } });

test("a probe failure alerts once confirmed (here at 2 runs), then stays quiet, then recovers once", () => {
  let r = lh.plan({ readings: [dead], state: {}, nowMs: NOW, cfg: cfgFast });
  assert.equal(r.alerts.length, 0, "one bad probe may be a blip");
  r = lh.plan({ readings: [dead], state: r.state, nowMs: NOW + HOUR, cfg: cfgFast });
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].kind, "unreachable");
  r = lh.plan({ readings: [dead], state: r.state, nowMs: NOW + 2 * HOUR, cfg: cfgFast });
  assert.equal(r.alerts.length, 0, "never twice for the same condition");
  r = lh.plan({ readings: [ttl()], state: r.state, nowMs: NOW + 3 * HOUR, cfg: cfgFast });
  assert.equal(r.recoveries.length, 1);
  assert.deepEqual(r.state.conditions, {});
  r = lh.plan({ readings: [ttl()], state: r.state, nowMs: NOW + 4 * HOUR, cfg: cfgFast });
  assert.equal(r.recoveries.length, 0);
});

// Guards the "🔐 Lock problem … gateway offline" push + "✅ back to normal" row
// pairs that fired for every gateway drop of a few hours while no lease or
// pending code touched the lock: such a drop cannot fail a code, so a reach
// problem with no need waits for reach_confirm_runs consecutive runs, and one
// that clears sooner says nothing at all (no alert, no recovery).
test("a reach problem with no need stays silent for five runs, alerts once on the sixth, then recovers once", () => {
  assert.equal(lh.DEFAULTS.reach_confirm_runs, 6);
  assert.equal(lh.settings(cfg).reach_confirm_runs, 6, "the installation config does not have to set it");
  let r = { state: {} };
  for (let i = 0; i < 5; i++) {
    r = lh.plan({ readings: [dead], state: r.state, nowMs: NOW + i * HOUR, cfg });
    assert.equal(r.alerts.length, 0, `run ${i + 1} is still waiting`);
  }
  r = lh.plan({ readings: [dead], state: r.state, nowMs: NOW + 5 * HOUR, cfg });
  assert.equal(r.alerts.length, 1, "the sixth run alerts");
  assert.equal(r.alerts[0].kind, "unreachable");
  for (const i of [6, 7]) {
    r = lh.plan({ readings: [dead], state: r.state, nowMs: NOW + i * HOUR, cfg });
    assert.equal(r.alerts.length, 0, "never twice for the same condition");
  }
  r = lh.plan({ readings: [ttl()], state: r.state, nowMs: NOW + 8 * HOUR, cfg });
  assert.equal(r.recoveries.length, 1);
  assert.deepEqual(r.state.conditions, {});
  r = lh.plan({ readings: [ttl()], state: r.state, nowMs: NOW + 9 * HOUR, cfg });
  assert.equal(r.recoveries.length, 0);
});

test("a short reach outage with no need says nothing, however many runs it lasted below the wait", () => {
  for (let bad = 1; bad <= 5; bad++) {
    let r = { state: {} };
    for (let i = 0; i < bad; i++) {
      r = lh.plan({ readings: [dead], state: r.state, nowMs: NOW + i * HOUR, cfg });
      assert.equal(r.alerts.length + r.recoveries.length, 0, `run ${i + 1} of ${bad}`);
    }
    r = lh.plan({ readings: [ttl()], state: r.state, nowMs: NOW + bad * HOUR, cfg });
    assert.equal(r.alerts.length + r.recoveries.length, 0, `clearing after ${bad} bad runs is silent`);
    assert.deepEqual(r.state.conditions, {}, "a clean run drops the condition, so its counter restarts");
  }
});

test("a reach problem on a lock someone needs alerts on the first run, whatever the wait", () => {
  const needs = new Map([["ttlock:1", [{ property: "P1", unit: "u1", atMs: NOW + 20 * HOUR, why: "check-in" }]]]);
  const r = lh.plan({ readings: [dead], state: {}, needs, nowMs: NOW, cfg });
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].needs.length, 1);
  const pending = new Map([["ttlock:1", [{ property: "P1", unit: "u1", atMs: null, why: "code-pending" }]]]);
  const noGw = ttl({ has_gateway: false, gateway: null, probe: null });
  assert.equal(lh.plan({ readings: [noGw], state: {}, needs: pending, nowMs: NOW, cfg }).alerts.length, 1);
});

test("the longer reach wait is only for reach layers: a low battery alerts on first sight, a Schlage offline at two runs", () => {
  assert.equal(lh.plan({ readings: [ttl({ battery: 12 })], state: {}, nowMs: NOW, cfg }).alerts.length, 1);
  const off = sch({ online: false });
  let r = lh.plan({ readings: [off], state: {}, nowMs: NOW, cfg });
  assert.equal(r.alerts.length, 0, "first sight waits for a second run");
  r = lh.plan({ readings: [off], state: r.state, nowMs: NOW + HOUR, cfg });
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].kind, "offline");
});

test("reach_confirm_runs is a setting, and never confirms sooner than confirm_runs", () => {
  const three = { ...cfg, reach_confirm_runs: 3 };
  let r = { state: {} };
  const seen = [];
  for (let i = 0; i < 4; i++) {
    r = lh.plan({ readings: [dead], state: r.state, nowMs: NOW + i * HOUR, cfg: three });
    seen.push(r.alerts.length);
  }
  assert.deepEqual(seen, [0, 0, 1, 0], "alerts on the third run only");
  const one = { ...cfg, reach_confirm_runs: 1 };
  r = lh.plan({ readings: [dead], state: {}, nowMs: NOW, cfg: one });
  assert.equal(r.alerts.length, 0, "confirm_runs (2) is the floor");
  r = lh.plan({ readings: [dead], state: r.state, nowMs: NOW + HOUR, cfg: one });
  assert.equal(r.alerts.length, 1);
});

test("a blip that clears before confirming says nothing either way", () => {
  let r = lh.plan({ readings: [dead], state: {}, nowMs: NOW, cfg });
  r = lh.plan({ readings: [ttl()], state: r.state, nowMs: NOW + HOUR, cfg });
  assert.equal(r.alerts.length + r.recoveries.length, 0);
});

test("a low battery alerts on first sight", () => {
  const r = lh.plan({ readings: [ttl({ battery: 12 })], state: {}, nowMs: NOW, cfg });
  assert.equal(r.alerts.length, 1);
});

test("a lock someone needs soon alerts on the first bad reading (the pre-flight)", () => {
  const needs = new Map([["ttlock:1", [{ property: "P1", unit: "u1", atMs: NOW + 20 * HOUR, why: "check-in" }]]]);
  const r = lh.plan({ readings: [dead], state: {}, needs, nowMs: NOW, cfg });
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].needs.length, 1);
});

test("an unreadable provider keeps its locks' conditions: no data is not a recovery", () => {
  let r = lh.plan({ readings: [dead], state: {}, nowMs: NOW, cfg: cfgFast });
  r = lh.plan({ readings: [dead], state: r.state, nowMs: NOW + HOUR, cfg: cfgFast });
  const acct = { key: "provider:ttlock", provider: "ttlock", name: "TTLock account", error: "HTTP 502" };
  r = lh.plan({ readings: [acct], state: r.state, nowMs: NOW + 2 * HOUR, cfg: cfgFast, unread: new Set(["provider:ttlock"]) });
  assert.equal(r.recoveries.length, 0);
  assert.ok(r.state.conditions["ttlock:1|reach"].alerted_at);
});

// Guards the "🔐 Lock problem … no gateway paired" row that also said "✅ … no
// longer gateway … offline" for the same lock: one gateway dropping in and out
// is one problem, whichever layer reports it on a given run.
test("a lock's reach problem changing layer is one condition: no recovery, no second alert, words follow the layer", () => {
  const needs = new Map([["ttlock:1", [{ property: "P1", unit: "u1", atMs: null, why: "code-pending" }]]]);
  const gwOff = ttl({ gateway: { id: 9, name: "Main GW", online: false }, probe: null });
  const noGw = ttl({ has_gateway: false, gateway: null, probe: null });
  const failed = ttl({ probe: { ok: false, errcode: ERR.FAILED, errmsg: "failed or means no" } });
  let r = lh.plan({ readings: [gwOff], state: {}, needs, nowMs: NOW, cfg });
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].kind, "gateway_offline");
  for (const [i, reading] of [noGw, failed].entries()) {
    r = lh.plan({ readings: [reading], state: r.state, needs, nowMs: NOW + (i + 1) * HOUR, cfg });
    assert.equal(r.alerts.length + r.recoveries.length, 0, "a change of layer says nothing");
  }
  assert.deepEqual(Object.keys(r.state.conditions), ["ttlock:1|reach"]);
  assert.equal(r.state.conditions["ttlock:1|reach"].text, "the gateway can't reach the lock (the lock didn't answer it)");
  r = lh.plan({ readings: [ttl()], state: r.state, needs, nowMs: NOW + 3 * HOUR, cfg });
  assert.equal(r.recoveries.length, 1, "one recovery when it is really back");
  assert.match(lh.compose({ alerts: [], recoveries: r.recoveries }).text, /no longer the gateway can't reach the lock$/);
});

// Guards the "🔐 Lock problem … no gateway paired, so codes can't be sent to
// it" rows that named several locks at once and all cleared within hours: a
// no-gateway reading follows the gateway's connection, so it confirms over two
// runs like every other reach layer, and its words do not claim a pairing fact.
test("no gateway is a reach layer: a one-run reading says nothing, a confirmed one alerts (here at 2 runs)", () => {
  const noGw = ttl({ has_gateway: false, gateway: null, probe: null });
  let r = lh.plan({ readings: [noGw], state: {}, nowMs: NOW, cfg: cfgFast });
  assert.equal(r.alerts.length, 0, "first sight waits for a second run");
  const cleared = lh.plan({ readings: [ttl()], state: r.state, nowMs: NOW + HOUR, cfg: cfgFast });
  assert.equal(cleared.alerts.length + cleared.recoveries.length, 0, "a blip that clears says nothing");
  r = lh.plan({ readings: [noGw], state: r.state, nowMs: NOW + HOUR, cfg: cfgFast });
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].kind, "no_gateway");
  assert.equal(r.state.conditions["ttlock:1|reach"].text, "no gateway connected, so codes can't be sent to it");
  // A lock someone needs soon still alerts at once.
  const needs = new Map([["ttlock:1", [{ property: "P1", unit: "u1", atMs: NOW + HOUR, why: "check-in" }]]]);
  assert.equal(lh.plan({ readings: [noGw], state: {}, needs, nowMs: NOW, cfg }).alerts.length, 1);
  // A low battery is still stated outright.
  assert.equal(lh.plan({ readings: [ttl({ battery: 10 })], state: {}, nowMs: NOW, cfg }).alerts.length, 1);
});

test("state written under the old per-layer keys folds into the reach key: no spurious recovery on deploy", () => {
  const old = { conditions: { "ttlock:1|gateway_offline": { lock: "ttlock:1", kind: "gateway_offline", name: "Back door", property: "P1", first_seen: new Date(NOW).toISOString(), runs: 3, alerted_at: new Date(NOW).toISOString(), text: "gateway GW offline" } } };
  const r = lh.plan({ readings: [ttl({ has_gateway: false, gateway: null, probe: null })], state: old, nowMs: NOW + HOUR, cfg });
  assert.equal(r.alerts.length + r.recoveries.length, 0);
  assert.equal(r.state.conditions["ttlock:1|reach"].runs, 4);
  assert.equal(lh.plan({ readings: [ttl()], state: old, nowMs: NOW + HOUR, cfg }).recoveries.length, 1);
});

// ── needs ───────────────────────────────────────────────────────────────────

test("upcoming needs: a signed lease starting inside the window, and a code the hub has not set", () => {
  const leases = [
    { status: "completed", terms: { propertySlug: "P1", unitId: "u1", startDate: "2026-11-05T00:00:00Z" } },
    { status: "completed", terms: { propertySlug: "P1", unitId: "u2", startDate: "2026-12-01T00:00:00Z" } }, // too far
    { status: "sent", terms: { propertySlug: "P1", unitId: "u3", startDate: "2026-11-05T00:00:00Z" } },      // unsigned
    { status: "completed", terms: { propertySlug: "P1", unitId: "u4", startDate: "2026-10-01T00:00:00Z" } }, // long started
  ];
  const tenants = [
    { propertySlug: "P1", unitId: "u5", status: "future", leaseStartDate: "2026-11-05T00:00:00Z", ttlockError: "Back door: error -2012" },
    { propertySlug: "P1", unitId: "u6", status: "former", leaseStartDate: "2026-11-05T00:00:00Z", ttlockError: "old" },
    { propertySlug: "P1", unitId: "u7", status: "current", leaseStartDate: "2026-11-05T00:00:00Z" },
    // Guards the 'Lock problem … needed: 2 codes waiting to be set' alert that
    // fired on every one-hour reach blip: a door error on a tenant who checked
    // in months ago is past the hub's retry, so it is not a need.
    { propertySlug: "P1", unitId: "u8", status: "current", leaseStartDate: "2026-08-01T00:00:00Z", ttlockError: "window not moved, error -2012" },
    { propertySlug: "P1", unitId: "u9", status: "current", ttlockError: "no lease start: the hub does not retry it either" },
    // Check-in today at the property (Berlin, 16:00 on Nov 4) is still retried.
    { propertySlug: "P1", unitId: "u10", status: "future", leaseStartDate: "2026-11-04T00:00:00Z", schlageError: "busy" },
  ];
  const needs = lh.upcomingNeeds({ leases, tenants, nowMs: NOW, cfg, tz: "Europe/Berlin" });
  assert.deepEqual(needs.map((n) => `${n.unit}:${n.why}`), ["u1:check-in", "u5:code-pending", "u10:code-pending"]);
  // 15:00 at the property's wall clock (Berlin in November = UTC+1).
  assert.equal(new Date(needs[0].atMs).toISOString(), "2026-11-05T14:00:00.000Z");
});

test("a need touches its unit's locks, or the whole property when the unit is unknown", () => {
  const readings = [ttl({ key: "ttlock:1", units: ["u1"] }), ttl({ key: "ttlock:2", units: ["u2"] }), sch()];
  assert.deepEqual(lh.locksForNeed({ property: "P1", unit: "u1" }, readings), ["ttlock:1"]);
  assert.deepEqual(lh.locksForNeed({ property: "P1", unit: null }, readings), ["ttlock:1", "ttlock:2"]);
  assert.deepEqual(lh.locksForNeed({ property: "P1", unit: "nope" }, readings), ["ttlock:1", "ttlock:2"]);
});

// ── words ───────────────────────────────────────────────────────────────────

test("compose: one bullet per lock, property name first, push only for new problems", () => {
  const needs = [{ why: "check-in", atMs: Date.parse("2026-11-05T14:00:00Z") }, { why: "code-pending" }];
  const a = [
    { lock: "ttlock:1", kind: "unreachable", name: "Back door", property: "P1", text: "the gateway can't reach the lock (dead batteries or out of range)", needs },
    { lock: "ttlock:1", kind: "battery_low", name: "Back door", property: "P1", text: "battery 8%", needs: [] },
  ];
  const m = lh.compose({ alerts: a, recoveries: [], propertyNames: { P1: "Oak House" }, tz: "Europe/Berlin" });
  assert.equal(m.text.split("\n").length, 2);
  assert.match(m.text, /^🔐 Lock problem, before anyone needs the door\n- Oak House · Back door: the gateway can't reach the lock .*; battery 8% · needed: check-in Thu, Nov 5, 3 PM, 1 code waiting to be set$/);
  assert.equal(m.push, "Lock problem: Oak House · Back door");

  const rec = lh.compose({ alerts: [], recoveries: [{ lock: "schlage:front", kind: "offline", name: "Front", property: "P2", text: "offline (its cloud can't reach it)" }], propertyNames: {} });
  assert.equal(rec.push, null, "a recovery posts silently");
  assert.equal(rec.text, "✅ Lock back to normal\n- P2 · Front: no longer offline");
  assert.equal(lh.compose({ alerts: [], recoveries: [] }), null);
});

// ── repeat pages ────────────────────────────────────────────────────────────

// Guards the identical "🔐 Lock problem … no gateway connected" page that a
// lock with its own gateway offline posts again and again: the second page and
// later say they are repeats, and a no-gateway page names the gateway the lock
// was last seen on. A lock's first page is unchanged.
const DAY = 24 * HOUR;
const iso = (agoMs) => new Date(NOW - agoMs).toISOString();
const alertOf = (over = {}) => ({ lock: "ttlock:1", kind: "unreachable", name: "Back door", property: "P1", text: "the gateway can't reach the lock (dead batteries or out of range)", needs: [], ...over });
const say = (alerts, extra = {}) => lh.compose({ alerts, recoveries: [], propertyNames: { P1: "Oak House" }, nowMs: NOW, ...extra }).text;
const FIRST = "🔐 Lock problem, before anyone needs the door\n- Oak House · Back door: the gateway can't reach the lock (dead batteries or out of range)";

test("a first page reads exactly as before, with or without history to look at", () => {
  assert.equal(say([alertOf()]), FIRST);
  assert.equal(say([alertOf()], { history: { "ttlock:9|reach": [iso(DAY)] }, lastGateway: { "ttlock:1": { name: "GW" } } }), FIRST);
});

test("a repeat page keeps the old bullet as its prefix and counts the pages since the earliest one", () => {
  const needs = [{ why: "code-pending" }];
  const first = say([alertOf({ needs })]);
  assert.equal(say([alertOf({ needs })], { history: { "ttlock:1|reach": [iso(5 * DAY)] } }), `${first} · 2nd page for this lock since Oct 30`);
  const twice = say([alertOf({ needs })], { history: { "ttlock:1|reach": [iso(2 * DAY), iso(10 * DAY)] } });
  assert.equal(twice, `${first} · 3rd page for this lock since Oct 25`);
  assert.ok(first.endsWith("1 code waiting to be set"));
});

test("history older than 14 days is not counted, and the list is capped at 10", () => {
  assert.equal(say([alertOf()], { history: { "ttlock:1|reach": [iso(15 * DAY)] } }), FIRST);
  assert.match(say([alertOf()], { history: { "ttlock:1|reach": [iso(15 * DAY), iso(3 * DAY)] } }), /2nd page for this lock since Nov 1$/);
  const many = Array.from({ length: 12 }, (_, i) => iso((12 - i) * HOUR));
  assert.deepEqual(lh.pruneHistory(["junk", ...many, iso(20 * DAY), null], NOW), many.slice(-10));
  assert.deepEqual(lh.pruneHistory([iso(HOUR), iso(3 * HOUR)], NOW), [iso(3 * HOUR), iso(HOUR)], "oldest first");
  assert.deepEqual(lh.pruneHistory(undefined, NOW), []);
});

test("recordDelivered adds only the delivered alerts' keys to a copy, pruning the rest", () => {
  const state = { conditions: { c: 1 }, alert_history: { "ttlock:1|reach": [iso(3 * DAY)], "ttlock:2|reach": [iso(2 * DAY)], "ttlock:3|reach": [iso(20 * DAY)] } };
  const before = structuredClone(state);
  const out = lh.recordDelivered(state, [alertOf(), alertOf({ kind: "battery_low", text: "battery 8%" })], NOW);
  assert.deepEqual(state, before, "the input is not touched");
  assert.deepEqual(out.alert_history, {
    "ttlock:1|reach": [iso(3 * DAY), iso(0)], "ttlock:1|battery_low": [iso(0)], "ttlock:2|reach": [iso(2 * DAY)],
  });
  assert.deepEqual(out.conditions, { c: 1 });
  assert.deepEqual(lh.recordDelivered({}, [], NOW), { alert_history: {} }, "nothing delivered records nothing");
});

test("plan remembers the last online named gateway per lock, and a reading without one keeps it", () => {
  const stamp = new Date(NOW).toISOString();
  let r = lh.plan({ readings: [ttl()], state: {}, nowMs: NOW, cfg });
  assert.deepEqual(r.state.last_gateway, { "ttlock:1": { name: "GW", at: stamp } });
  const noGw = ttl({ has_gateway: false, gateway: null, probe: null });
  const off = ttl({ key: "ttlock:2", gateway: { id: 8, name: "Other", online: false } });
  const unnamed = ttl({ key: "ttlock:3", gateway: { id: 7, name: null, online: true } });
  const kept = lh.plan({ readings: [noGw, off, unnamed], state: r.state, nowMs: NOW + HOUR, cfg: cfgFast });
  assert.deepEqual(kept.state.last_gateway, { "ttlock:1": { name: "GW", at: stamp } });
  const plain = lh.plan({ readings: [noGw, off, unnamed], state: {}, nowMs: NOW + HOUR, cfg: cfgFast });
  assert.deepEqual([kept.alerts, kept.recoveries, kept.state.conditions], [plain.alerts, plain.recoveries, plain.state.conditions]);
});

test("a repeat no-gateway page names the last gateway; no other kind, and no first page, does", () => {
  const noGw = alertOf({ kind: "no_gateway", text: "no gateway connected, so codes can't be sent to it" });
  const lastGateway = { "ttlock:1": { name: "Next-door GW", at: iso(DAY) } };
  const history = { "ttlock:1|reach": [iso(5 * DAY)] };
  const bullet = "- Oak House · Back door: no gateway connected, so codes can't be sent to it";
  assert.ok(say([noGw], { history, lastGateway }).endsWith(`${bullet} · 2nd page for this lock since Oct 30 (last seen paired with Next-door GW)`));
  assert.ok(say([noGw], { lastGateway }).endsWith(bullet), "a first page is as before");
  assert.ok(say([noGw], { history }).endsWith("since Oct 30"), "no known gateway, no parenthesis");
  assert.ok(!say([alertOf()], { history, lastGateway }).includes("last seen"), "only a no-gateway page names it");
});

test("a repeat page hands the speak gate the record behind its repeat line; a first page and a recovery hand it nothing", () => {
  const noGw = alertOf({ kind: "no_gateway", text: "no gateway connected, so codes can't be sent to it" });
  const lastGateway = { "ttlock:1": { name: "Next-door GW", at: iso(DAY) } };
  const history = { "ttlock:1|reach": [iso(2 * DAY), iso(5 * DAY)] };
  const m = lh.compose({ alerts: [noGw], recoveries: [], propertyNames: { P1: "Oak House" }, history, lastGateway, nowMs: NOW });
  assert.deepEqual(m.facts.repeats, [{ lock: "Oak House · Back door", page_number: 3, since: iso(5 * DAY), last_gateway: "Next-door GW" }]);
  assert.ok(JSON.stringify(m.facts).length < 800, "the gate shows the judge only the first 800 characters");
  assert.match(m.facts.source_of_record, /lock-health-state\.json/);
  assert.match(m.text, /3rd page for this lock since Oct 30 \(last seen paired with Next-door GW\)$/);
  const other = lh.compose({ alerts: [alertOf()], recoveries: [], propertyNames: { P1: "Oak House" }, history, lastGateway, nowMs: NOW });
  assert.equal(other.facts.repeats[0].last_gateway, undefined, "only a no-gateway page names a gateway");
  assert.equal(lh.compose({ alerts: [alertOf()], recoveries: [], nowMs: NOW }).facts, null, "a first page has no repeat line to back");
  const rec = [{ lock: "schlage:front", kind: "offline", name: "Front", property: "P2", text: "offline (its cloud can't reach it)" }];
  assert.equal(lh.compose({ alerts: [], recoveries: rec, history, lastGateway, nowMs: NOW }).facts, null);
});

// Guards the "🔐 Lock problem … no gateway connected" page that never said the
// gateway itself was down: two gateways were offline in the account's own list,
// several locks read "no gateway" together, and the page named only one lock.
// TTLock reads "no gateway" for a lock while its gateway is down, so when the
// gateway it was last seen on is down right now the page says so (and hands the
// speak gate the fact, or it cuts the line as unsourced).
test("lastGatewayOffline: true / false from the account's list, null when it cannot be told", () => {
  const list = [{ gatewayName: "North GW", isOnline: 0 }, { gatewayName: "South GW", isOnline: 1 }, { gatewayName: "Odd GW", isOnline: 2 }];
  assert.equal(lh.lastGatewayOffline("North GW", list), true);
  assert.equal(lh.lastGatewayOffline("South GW", list), false);
  assert.equal(lh.lastGatewayOffline("Odd GW", list), null, "an unknown state is not offline");
  assert.equal(lh.lastGatewayOffline("Gone GW", list), null, "not in the list");
  assert.equal(lh.lastGatewayOffline(undefined, list), null, "no gateway on record for the lock");
  assert.equal(lh.lastGatewayOffline("North GW", undefined), null);
});

test("a no-gateway page says its last gateway is offline now, on a first page and on a repeat page", () => {
  const down = alertOf({ kind: "no_gateway", text: "no gateway connected, so codes can't be sent to it", reading: { last_gateway_offline: true } });
  const lastGateway = { "ttlock:1": { name: "Next-door GW", at: iso(DAY) } };
  const bullet = "- Oak House · Back door: no gateway connected, so codes can't be sent to it";
  assert.ok(say([down], { lastGateway }).endsWith(`${bullet} · last paired with Next-door GW, which is offline now`));
  const history = { "ttlock:1|reach": [iso(5 * DAY)] };
  assert.ok(say([down], { history, lastGateway }).endsWith(`${bullet} · 2nd page for this lock since Oct 30 (last seen paired with Next-door GW, which is offline now)`));
});

test("the gateway is called offline only when the reading says so, and only on a no-gateway page", () => {
  const lastGateway = { "ttlock:1": { name: "Next-door GW", at: iso(DAY) } };
  const history = { "ttlock:1|reach": [iso(5 * DAY)] };
  const noGw = (reading) => alertOf({ kind: "no_gateway", text: "no gateway connected, so codes can't be sent to it", reading });
  for (const reading of [undefined, {}, { last_gateway_offline: false }, { last_gateway_offline: null }]) {
    assert.ok(!say([noGw(reading)], { history, lastGateway }).includes("offline now"), JSON.stringify(reading));
    assert.ok(!say([noGw(reading)], { lastGateway }).includes("offline now"), JSON.stringify(reading));
  }
  assert.ok(!say([noGw({ last_gateway_offline: true })], { history }).includes("offline now"), "no gateway on record: nothing to name");
  const other = alertOf({ reading: { last_gateway_offline: true } });
  assert.ok(!say([other], { history, lastGateway }).includes("offline now"), "another kind of condition never says it");
});

test("the speak gate is handed the offline fact, with a first page that has no repeat line", () => {
  const lastGateway = { "ttlock:1": { name: "Next-door GW", at: iso(DAY) } };
  const down = alertOf({ kind: "no_gateway", text: "no gateway connected, so codes can't be sent to it", reading: { last_gateway_offline: true } });
  const first = lh.compose({ alerts: [down], recoveries: [], propertyNames: { P1: "Oak House" }, lastGateway, nowMs: NOW });
  assert.deepEqual(first.facts.gateways_offline_now, [{ lock: "Oak House · Back door", gateway: "Next-door GW" }]);
  assert.equal(first.facts.repeats, undefined);
  assert.match(first.facts.source_of_record, /gateway list read this run/);
  const history = { "ttlock:1|reach": [iso(2 * DAY), iso(5 * DAY)] };
  const again = lh.compose({ alerts: [down], recoveries: [], propertyNames: { P1: "Oak House" }, history, lastGateway, nowMs: NOW });
  assert.deepEqual(again.facts.repeats, [{ lock: "Oak House · Back door", page_number: 3, since: iso(5 * DAY), last_gateway: "Next-door GW", gateway_offline_now: true }]);
  assert.match(again.facts.source_of_record, /lock-health-state\.json.*gateway list read this run/);
  assert.ok(JSON.stringify(again.facts).length < 800, "the gate shows the judge only the first 800 characters");
  const plain = alertOf({ kind: "no_gateway", text: "no gateway connected, so codes can't be sent to it" });
  assert.equal(lh.compose({ alerts: [plain], recoveries: [], lastGateway, nowMs: NOW }).facts, null, "nothing to back, nothing handed over");
});

test("recovery lines do not change when history is passed", () => {
  const recoveries = [{ lock: "schlage:front", kind: "offline", name: "Front", property: "P2", text: "offline (its cloud can't reach it)" }];
  const history = { "schlage:front|offline": [iso(DAY)], "ttlock:1|reach": [iso(DAY)] };
  assert.deepEqual(lh.compose({ alerts: [], recoveries, history, lastGateway: {}, nowMs: NOW }), lh.compose({ alerts: [], recoveries }));
  const both = lh.compose({ alerts: [alertOf()], recoveries, history, nowMs: NOW });
  assert.ok(both.text.endsWith("\n\n✅ Lock back to normal\n- P2 · Front: no longer offline"));
  assert.equal(both.push, "Lock problem: P1 · Back door");
});

test("ordinal", () => {
  const got = [1, 2, 3, 4, 11, 12, 13, 21, 22, 23].map(lh.ordinal);
  assert.deepEqual(got, ["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd"]);
});

test("preflightVerdict reports blips too, and an unknown property as not ok", () => {
  const busy = ttl({ probe: { ok: false, errcode: -3003, errmsg: "busy" } });
  const v = lh.preflightVerdict({ need: { property: "P1", unit: "u1" }, readings: [busy], cfg });
  assert.equal(v.ok, false);
  assert.match(v.locks[0].problems[0], /busy/);
  assert.equal(lh.preflightVerdict({ need: { property: "ZZ" }, readings: [busy], cfg }).ok, false);
  assert.equal(lh.preflightVerdict({ need: { property: "P1", unit: "u1" }, readings: [ttl()], cfg }).ok, true);
});

// ── the TTLock client ───────────────────────────────────────────────────────

test("TTLock client signs every call with clientId/token/date and surfaces errcodes", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const p = Object.fromEntries(new URLSearchParams(init.body.toString()));
    calls.push({ url, p });
    if (url.endsWith("/v3/lock/queryOpenState")) return { ok: true, json: async () => ({ errcode: -2012, errmsg: "The Device is not connected to any Gateway." }) };
    return { ok: true, json: async () => ({ list: [{ lockId: 1 }] }) };
  };
  const c = new TTLockClient({ clientId: "cid", accessToken: "tok", base: "https://x.test/", fetchImpl });
  assert.deepEqual(await c.listLocks(), [{ lockId: 1 }]);
  assert.equal(calls[0].url, "https://x.test/v3/lock/list");
  assert.equal(calls[0].p.clientId, "cid");
  assert.equal(calls[0].p.accessToken, "tok");
  assert.ok(Number(calls[0].p.date) > 0);
  await assert.rejects(c.queryOpenState(1), (e) => e instanceof TTLockError && e.errcode === -2012);
});

test("TTLock client has no write path", () => {
  const methods = Object.getOwnPropertyNames(TTLockClient.prototype);
  assert.deepEqual(methods.filter((m) => /^(add|delete|change|set|unlock|lock\b)|passcode/i.test(m)), []);
});

test("borrowedToken reads the hub's token and never accepts an expired one", async () => {
  const DOC = "auth_store/current";
  const db = (doc) => ({ get: async (col, id) => (`${col}/${id}` === DOC ? doc : null) });
  assert.equal((await borrowedToken(db({ accessToken: "a", expiresAt: NOW + HOUR }), DOC, NOW)).accessToken, "a");
  assert.match((await borrowedToken(db({ accessToken: "a", expiresAt: NOW - 1 }), DOC, NOW)).error, /expired/);
  assert.match((await borrowedToken(db(null), DOC, NOW)).error, /no TTLock token/);
  assert.match((await borrowedToken(db(null), "", NOW)).error, /no token doc/);
});
