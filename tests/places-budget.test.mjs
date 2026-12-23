// places-budget.test.mjs — `places-budget` (billing export attribution,
// the other projects on the billing account, the per-scope alerts), against a
// synthetic config: our project, another project on the same billing account,
// and a shipped app's project metered notify-only.
//
// Run: node --test tests/places-budget.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

// A synthetic installation: every require of bin/places-budget below reads this.
const LOCAL = fs.mkdtempSync(path.join(os.tmpdir(), "pb-local-"));
fs.mkdirSync(path.join(LOCAL, "config"));
fs.writeFileSync(path.join(LOCAL, "config", "places-budget.json"), JSON.stringify({
  bq_project: "proj-self",
  billing_table: "proj-self.billing_export.gcp_billing_export_v1_TEST",
  scopes: {
    app: { projects: ["proj-app"], warn_usd: 7.5, limit_usd: 10, enforcement: "notify-only", manual_block: "places-budget block app", label: "the app" },
    jori: { projects: ["proj-self"], warn_usd: 30, limit_usd: 40, enforcement: "local-guard", label: "this installation" },
    gateway: { projects: ["proj-gateway"], warn_usd: 20, limit_usd: 40, enforcement: "notify-only", manual_block: "set the gateway ceiling to 0", label: "the shared gateway" },
  },
}));
process.env.JORI_LOCAL_DIR = LOCAL;

test("places-budget attributes each day's actual charge to that day's calls, and reconciles per SKU", () => {
  const PB = require("../bin/places-budget");
  const SKU = "Places API Text Search Enterprise + Atmosphere";
  const e = (ts, job) => ({ ts, tool: "places", method: "searchText", tier: "enterprise_atmosphere", cached: false, job });
  const entries = [
    e("2026-10-03T10:00:00Z", "a"),                                  // inside the free pool: $0
    e("2026-10-04T10:00:00Z", "a"), e("2026-10-04T11:00:00Z", "b"),
    e("2026-10-04T12:00:00Z", "b"), e("2026-10-04T13:00:00Z", "b"),
  ];
  const bill = [
    { day: "2026-10-03", proj: "proj-self", sku: SKU, cost: 0, calls: 1 },
    { day: "2026-10-03", proj: "proj-gateway", sku: SKU, cost: 28.12, calls: 1002 },  // someone else's charge
    { day: "2026-10-04", proj: "proj-self", sku: SKU, cost: 0.16, calls: 4 },
    { day: "2026-10-05", proj: "proj-self", sku: SKU, cost: 0.04, calls: 1 }, // no log line that day
  ];
  const billed = PB.attributeBill(entries, bill, "job");
  assert.equal(billed.a, 0.04);
  assert.equal(billed.b, 0.12);
  assert.equal(billed["(billed, no log line)"], 0.04);
  const [rec] = PB.reconcile(entries, bill);
  assert.equal(rec.sku, SKU);
  assert.equal(rec.logged_calls, 5);
  assert.equal(rec.billed_calls, 6);
  assert.equal(rec.unlogged_calls, 1);
  assert.equal(rec.account_calls, 1008);
  assert.deepEqual(rec.other_projects, { "proj-gateway": 1002 });
  // the alert line, from a supplied bill (no BigQuery in tests)
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ptop-")), "calls.jsonl");
  fs.writeFileSync(f, entries.map((x) => JSON.stringify(x)).join("\n") + "\n");
  const top = execFileSync(process.execPath, ["-e",
    `console.log(require(${JSON.stringify(path.join(path.dirname(new URL(import.meta.url).pathname), "../bin/places-budget"))}).topCallersText("2026-10", 3, ${JSON.stringify(bill)}))`],
    { env: { ...process.env, JORI_LOCAL_DIR: LOCAL, PLACES_LOG_FILE: f }, encoding: "utf8" }).trim();
  assert.equal(top, "b $0.12 (3 calls), a $0.04 (2 calls), (billed, no log line) $0.04 (0 calls)");
});

test("free pools: what the OTHER projects on the billing account left of each allowance", () => {
  const PB = require("../bin/places-budget");
  const pools = PB.freePoolRemaining([
    { proj: "proj-gateway", sku: "Places API Text Search Enterprise + Atmosphere", calls: 1652 },
    { proj: "proj-gateway", sku: "Places API Place Details Photos", calls: 300 },
    { proj: "proj-app", sku: "Places API Nearby Search Pro", calls: 2 },
    { proj: "proj-self", sku: "Places API Nearby Search Enterprise", calls: 690 },  // ours: not counted
  ]);
  assert.deepEqual(pools, {
    "Places API Text Search Enterprise + Atmosphere": 0,   // Oct 2026: spent by Oct 3
    "Places API Place Details Photos": 700,
    "Places API Nearby Search Pro": 4998,
  });
});

test("places-budget: a notify-only scope over its cap quotes how to stop it, and no alert says 'undefined'", () => {
  // A shared gateway's over-cap alert once ended "so it is your call:
  // undefined" — the scope's status object never carried manual_block.
  const PB = require("../bin/places-budget");
  const spend = {};
  for (const [name, cfg] of Object.entries(PB.SCOPES)) spend[cfg.projects[0]] = { cost: cfg.limit_usd + 1, calls: 1234 };
  const { scopes } = PB.evaluate(spend, null, "2026-10");
  const notifyOnly = Object.keys(PB.SCOPES).filter((n) => PB.SCOPES[n].enforcement === "notify-only");
  assert.ok(notifyOnly.length > 0);
  for (const name of notifyOnly) {
    assert.equal(scopes[name].manual_block, PB.SCOPES[name].manual_block);
    const { verb, pointer } = PB.alertText(name, scopes[name]);
    assert.equal(verb, "OVER CAP");
    assert.ok(pointer.endsWith(`so it is your call: ${PB.SCOPES[name].manual_block}`), pointer);
    // Genuinely absent: point at the generic block command instead of printing a blank.
    const bare = PB.alertText("no-such-scope", { ...scopes[name], manual_block: null });
    assert.ok(bare.pointer.endsWith("so it is your call: places-budget block no-such-scope") && !bare.pointer.includes("undefined"), bare.pointer);
  }
  // Every branch, every scope: over the cap, at the warning line.
  for (const [name, s] of Object.entries(scopes)) {
    for (const level of ["blocked", "warned"]) {
      const { verb, pointer } = PB.alertText(name, { ...s, level });
      assert.ok(!`${verb} ${pointer}`.includes("undefined"), `${name}/${level}: ${pointer}`);
    }
  }
});

// The local ledger is what refuses calls, and the bill-based levels never see
// it: a ceiling that refused every paid call for days said nothing. `check`
// now posts one notice a month, the first time the ceiling refuses a call.
const NSE = "Places API Nearby Search Enterprise";
const refusedAt = (ts) => ({ ts, tool: "t", method: "searchNearby", tier: "enterprise", sku: NSE, blocked: true, note: "refused 5: Places month ceiling: $40.00 spent" });
const POLICY = { monthly_ceiling_usd: 40, assumed_free_per_month: { [NSE]: 800 } };
// A ledger file of this test's own; ceilingNoticeNow reads it at send time.
function ledgerAt(total, nseCalls) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pb-ledger-")), "ledger.json");
  fs.writeFileSync(f, JSON.stringify({ month: "2026-12", skus: { [NSE]: { calls: nseCalls, est_usd: total } }, total_usd: total }));
  process.env.PLACES_LEDGER_FILE = f;
  return f;
}

test("places-budget: one notice the first time in a month the ledger ceiling refuses a call", () => {
  const PB = require("../bin/places-budget");
  const entries = [
    refusedAt("2026-12-04T04:05:00Z"), refusedAt("2026-12-05T01:00:00Z"),
    { ts: "2026-12-05T02:00:00Z", tool: "t", method: "searchText", blocked: true, note: "refused 4: daily cap" }, // not the ceiling
    refusedAt("2026-11-30T23:00:00Z"),                                                                           // last month
  ];
  const r = PB.ceilingRefusals(entries, "2026-12");
  assert.deepEqual([r.refused, r.first, Object.keys(r.kinds)], [2, "2026-12-04T04:05:00Z", [NSE]]);
  ledgerAt(40, 1840);
  const figures = { month: "2026-12", entries, ledger_usd: 40, log_usd: 3.6, bill_usd: 3.19, ceiling_usd: 40, now: new Date("2026-12-05T03:00:00Z") };
  const first = PB.ledgerState(null, figures);
  assert.equal(first.due, true, "the first refusal of the month makes a notice due");
  const notice = PB.ceilingNoticeNow(first.state, { kinds: first.kinds, policy: POLICY, pools: {} });
  assert.match(notice, /^⚠️ Places is off for paid lookups/);
  assert.match(notice, /\$40\.00 of the \$40\.00/);
  assert.match(notice, /bill for the month says \$3\.19/);
  assert.match(notice, /come to \$3\.60 by my call log/);
  assert.match(notice, /places-budget ledger --write/);                     // ledger is the odd one out
  // Recorded as sent: silent for the rest of the month, whatever else is refused.
  const later = PB.ledgerState({ ...first.state, noticed_at: "2026-12-05T02:53:01Z" }, { ...figures, entries: [...entries, refusedAt("2026-12-09T00:00:00Z")] });
  assert.equal(later.due, false);
  assert.equal(later.state.refused, 3);
  // A new month starts over; nothing refused, nothing due.
  assert.equal(PB.ledgerState({ ...first.state, noticed_at: "x" }, { ...figures, month: "2027-01" }).due, false);
  assert.equal(PB.ledgerState({ ...first.state, month: "2026-11", noticed_at: "x" }, figures).due, true);
  // Real spend: the log agrees with the ledger, so the notice says so instead of offering a reset.
  const real = PB.ceilingNoticeText({ ...first.state, log_usd: 39.9, bill_usd: 31 });
  assert.match(real, /real spend/);
  assert.doesNotMatch(real, /--write/);
});

// The notice is checked again when it is sent: `places-budget ledger --write`
// can land between the refusal and the next hourly check, and a notice sent
// then would say Places is off (and, with the ledger now agreeing with the
// log, call it real spend) when nothing is refused any more.
test("places-budget: no notice when the ledger was rebuilt between the refusal and the send", () => {
  const PB = require("../bin/places-budget");
  const pc = require("../lib/places-client.js");
  const entries = [refusedAt("2026-12-04T04:05:00Z"), refusedAt("2026-12-05T01:00:00Z")];
  const f = ledgerAt(40, 1840);
  const { state, due, kinds } = PB.ledgerState(null, { month: "2026-12", entries, ledger_usd: 40, log_usd: 3.6, bill_usd: 3.19, ceiling_usd: 40 });
  assert.equal(due, true);
  // `places-budget ledger --write` runs now, before the send.
  pc.writeLedger({ month: "2026-12", skus: { [NSE]: { calls: 697, est_usd: 0 } }, total_usd: 3.6 });
  assert.equal(PB.ceilingNoticeNow(state, { kinds, policy: POLICY, pools: {} }), null);
  // The next check counts only refusals after the rebuild: nothing due.
  const rebuilt = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.equal(PB.ledgerState(state, { month: "2026-12", entries, ledger_usd: 3.6, log_usd: 3.6, bill_usd: 3.19, ceiling_usd: 40, rebuilt_at: rebuilt.rebuilt_at }).due, false);
  // A rebuilt ledger does not hide a bill that really is at the ceiling.
  assert.match(PB.ceilingNoticeNow({ ...state, log_usd: 3.6, bill_usd: 40.5 }, { kinds, policy: POLICY, pools: {} }) || "", /real spend/);
  // Nor a raised ceiling: refusing then, not now.
  ledgerAt(40, 1840);
  assert.equal(PB.ceilingNoticeNow(state, { kinds, policy: { ...POLICY, monthly_ceiling_usd: 60 }, pools: {} }), null);
});

test("places-budget with no config: one local-guard scope, and check is off rather than broken", () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "pb-empty-"));
  const bin = path.join(path.dirname(new URL(import.meta.url).pathname), "../bin/places-budget");
  const env = { ...process.env, JORI_LOCAL_DIR: empty, JORI_GCP_PROJECT: "" };
  const scopes = JSON.parse(execFileSync(process.execPath, ["-e", `console.log(JSON.stringify(require(${JSON.stringify(bin)}).SCOPES))`], { env, encoding: "utf8" }));
  assert.deepEqual(Object.keys(scopes), ["jori"]);
  assert.equal(scopes.jori.enforcement, "local-guard");
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "pb-home-"));
  // `check` never reaches bq without a billing table; it logs and exits 0.
  execFileSync(process.execPath, [bin, "check"], { env: { ...env, JORI_HOME: data, PATH: "/usr/bin:/bin" }, encoding: "utf8" });
});

// A ledger already inflated by requests Google turned away (charged as paid
// before the refund existed) is rebuilt from the call log by `check` itself,
// but only when the bill does not back the ledger either.
test("places-budget: ledgerHeal rebuilds only a counting fault the bill does not back", () => {
  const PB = require("../bin/places-budget");
  const now = new Date("2026-12-21T12:00:00Z");
  const base = { ledger_usd: 40, log_usd: 3.6, bill_usd: 3.19, month: "2026-12", first_log_ts: "2026-11-28T10:00:00Z", rebuilt_at: null, now };
  const yes = PB.ledgerHeal(base);
  assert.equal(yes.heal, true, yes.reason);
  assert.match(yes.reason, /above the call log/);
  // The bill is near the ledger: real spend, not a counting fault.
  assert.equal(PB.ledgerHeal({ ...base, bill_usd: 39.4 }).heal, false);
  // Bill unknown (bq down, no scope): spend cannot be ruled out.
  assert.equal(PB.ledgerHeal({ ...base, bill_usd: null }).heal, false);
  assert.match(PB.ledgerHeal({ ...base, bill_usd: null }).reason, /bill is unknown/);
  // The log and the ledger agree: nothing to repair.
  assert.equal(PB.ledgerHeal({ ...base, log_usd: 39.5 }).heal, false);
  // The call log does not reach back before the month: it cannot stand in for the ledger.
  assert.equal(PB.ledgerHeal({ ...base, first_log_ts: "2026-12-01T00:00:05Z" }).heal, false);
  assert.equal(PB.ledgerHeal({ ...base, first_log_ts: null }).heal, false);
  // Rebuilt under 6 h ago: leave it be. Older than 6 h: rebuild again.
  assert.equal(PB.ledgerHeal({ ...base, rebuilt_at: "2026-12-21T07:00:00Z" }).heal, false);
  assert.match(PB.ledgerHeal({ ...base, rebuilt_at: "2026-12-21T07:00:00Z" }).reason, /under 6 hours/);
  assert.equal(PB.ledgerHeal({ ...base, rebuilt_at: "2026-12-21T05:52:00Z" }).heal, true);
  assert.equal(PB.ledgerHeal({ ...base, rebuilt_at: "not a date" }).heal, false);
});

test("places-budget: healLedgerStep rewrites a drifted ledger from the call log and keeps the old one", () => {
  const PB = require("../bin/places-budget");
  const pc = require("../lib/places-client.js");
  const live = (i) => ({ ts: `2026-12-0${1 + (i % 3)}T0${i % 10}:00:00Z`, tool: "t", method: "searchNearby", tier: "enterprise", sku: NSE, status: 200 });
  const turnedAway = (i) => ({ ...live(i), status: 429 });
  const entries = [...Array.from({ length: 900 }, (_, i) => live(i)), ...Array.from({ length: 300 }, (_, i) => turnedAway(i))];
  const fromLog = pc.ledgerFromLog(entries, POLICY, {}, "2026-12");
  assert.equal(fromLog.skus[NSE].calls, 900, "requests Google turned away are not charged");
  assert.ok(fromLog.total_usd > 0 && fromLog.total_usd < 40);
  const f = ledgerAt(40, 1200);
  const drifted = JSON.parse(fs.readFileSync(f, "utf8"));
  const args = { fromLog, ledger: drifted, bill_usd: 3.19, month: "2026-12", first_log_ts: "2026-11-28T00:00:00Z", now: new Date("2026-12-21T12:00:00Z") };
  // Not backed by the bill: untouched.
  const kept = PB.healLedgerStep({ ...args, bill_usd: 39 });
  assert.equal(kept.rebuilt, null);
  assert.equal(JSON.parse(fs.readFileSync(f, "utf8")).total_usd, 40);
  // Healed: the file holds the log's figure, stamped rebuilt, the old one kept beside it.
  const step = PB.healLedgerStep(args);
  assert.equal(step.heal, true, step.reason);
  const after = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.equal(after.total_usd, fromLog.total_usd);
  assert.ok(after.rebuilt_at);
  assert.equal(JSON.parse(fs.readFileSync(`${f}.before-rebuild`, "utf8")).total_usd, 40);
  // The next hourly check sees it rebuilt: no second rewrite, and refusals restart after it.
  const again = PB.healLedgerStep({ ...args, ledger: { ...after, total_usd: 40 }, now: new Date(Date.parse(after.rebuilt_at) + 3600_000) });
  assert.equal(again.rebuilt, null);
  const refusals = [refusedAt("2026-12-04T04:05:00Z")];
  assert.equal(PB.ledgerState(null, { month: "2026-12", entries: refusals, ledger_usd: after.total_usd, log_usd: fromLog.total_usd, bill_usd: 3.19, ceiling_usd: 40, rebuilt_at: after.rebuilt_at }).due, false);
  // No ledger for this month yet: nothing to repair.
  assert.equal(PB.healLedgerStep({ ...args, ledger: null }).rebuilt, null);
});

test("places-budget: the repair line says what the ledger read before and after, and what the bill says", () => {
  const PB = require("../bin/places-budget");
  const text = PB.ledgerHealText({ before_usd: 40, after_usd: 3.6, bill_usd: 3.19, ceiling_usd: 40 });
  assert.match(text, /over-counting/);
  assert.match(text, /\$40\.00 to \$3\.60/);
  assert.match(text, /bill for the month \(\$3\.19, it lags a few hours\) agrees with the call log/);
  assert.match(text, /Paid lookups are back on/);
  assert.doesNotMatch(text, /[—–]/);
  // A bill far from the log is not called agreement; a log still at the ceiling does not claim lookups are back.
  assert.match(PB.ledgerHealText({ before_usd: 60, after_usd: 41, bill_usd: 20, ceiling_usd: 40 }), /well under what the ledger claimed.*stay off/);
  assert.doesNotMatch(PB.ledgerHealText({ before_usd: 40, after_usd: 3.6, bill_usd: null, ceiling_usd: 40 }), /bill/);
});

// `check` itself, with BigQuery and the phone stubbed out: a ledger at the
// ceiling that the call log and the bill do not back is rebuilt in the same
// run, with one silent repair notice and no ceiling notice.
test("places-budget check: repairs a ledger the call log and the bill do not back, quietly", () => {
  const PB = require("../bin/places-budget");
  const pc = require("../lib/places-client.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-check-"));
  const month = new Date().toISOString().slice(0, 7);
  const line = (ts, status) => JSON.stringify({ ts, tool: "t", method: "searchNearby", tier: "enterprise", sku: NSE, status });
  const live = Array.from({ length: 900 }, (_, i) => line(`${month}-01T${String(1 + (i % 22)).padStart(2, "0")}:00:00Z`, 200));
  const turnedAway = Array.from({ length: 300 }, (_, i) => line(`${month}-01T${String(1 + (i % 22)).padStart(2, "0")}:30:00Z`, 429));
  const refused = JSON.stringify({ ts: `${month}-01T23:23:00Z`, tool: "t", method: "searchNearby", tier: "enterprise", sku: NSE, blocked: true, note: "refused 5: Places month ceiling: $40.00 spent" });
  const callLog = path.join(dir, "places-calls.jsonl");
  // The log starts last month, so it can stand in for this month's ledger.
  fs.writeFileSync(callLog, [line("2020-01-01T00:00:00Z", 200), ...live, ...turnedAway, refused].join("\n") + "\n");
  const policyFile = path.join(dir, "policy.json");
  fs.writeFileSync(policyFile, JSON.stringify(POLICY));
  const ledgerFile = path.join(dir, "ledger.json");
  fs.writeFileSync(ledgerFile, JSON.stringify({ month, skus: { [NSE]: { calls: 1840, est_usd: 40 } }, total_usd: 40 }));
  const calls = path.join(dir, "calls.ndjson");
  const stub = path.join(dir, "stub.cjs");
  fs.writeFileSync(stub, `
    const cp = require("child_process"), fs = require("fs"), path = require("path");
    cp.execFileSync = (bin, args) => {
      const name = path.basename(bin);
      fs.appendFileSync(process.env.STUB_CALLS, JSON.stringify([name, args]) + "\\n");
      if (name === "bq") return String(args[args.length - 1]).includes("AS sku") ? "[]" : JSON.stringify([{ proj: "proj-self", cost: "3.19", calls: "697" }]);
      if (name === "jori-send-curl" || name === "jori-notify") return "";
      throw new Error("stub: no " + name);
    };`);
  const bin = path.join(path.dirname(new URL(import.meta.url).pathname), "../bin/places-budget");
  const env = { ...process.env, JORI_LOCAL_DIR: LOCAL, JORI_HOME: dir, STUB_CALLS: calls, PLACES_LOG_FILE: callLog,
    PLACES_POLICY_FILE: policyFile, PLACES_LEDGER_FILE: ledgerFile, PLACES_BUDGET_STATE_FILE: path.join(dir, "client-state.json") };
  const expected = pc.ledgerFromLog([...live, ...turnedAway].map((l) => JSON.parse(l)), POLICY, {}, month).total_usd;
  assert.ok(expected > 0 && expected < 39, `precondition: the log implies ${expected}`);

  execFileSync(process.execPath, ["-r", stub, bin, "check"], { env, encoding: "utf8" });

  const after = JSON.parse(fs.readFileSync(ledgerFile, "utf8"));
  assert.equal(after.total_usd, expected);
  assert.ok(after.rebuilt_at);
  assert.equal(JSON.parse(fs.readFileSync(`${ledgerFile}.before-rebuild`, "utf8")).total_usd, 40);
  const sent = fs.readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter(([n]) => n === "jori-send-curl");
  assert.equal(sent.length, 1, "one notice: the repair, not the ceiling");
  const [, sendArgs] = sent[0];
  assert.deepEqual(sendArgs.slice(0, 5), ["--channel", "system", "--skip-precheck", "--intent", "places-ledger-reset"]);
  assert.ok(!sendArgs.includes("--push"), "a repair is a silent row");
  assert.match(sendArgs[5], /over-counting/);
  assert.match(sendArgs[5], /\$40\.00 to \$/);
  const state = JSON.parse(fs.readFileSync(path.join(dir, "data/places-budget-state.json"), "utf8"));
  assert.equal(state.ledger.ledger_usd, Math.round(expected * 100) / 100);
  assert.equal(state.ledger.refused, 0, "refusals count from the rebuild on");
  assert.equal(state.ledger.noticed_at, null);

  // The next hourly check leaves a rebuilt ledger alone.
  fs.writeFileSync(calls, "");
  fs.writeFileSync(ledgerFile, JSON.stringify({ ...after, total_usd: 40 }));
  execFileSync(process.execPath, ["-r", stub, bin, "check"], { env, encoding: "utf8" });
  assert.equal(JSON.parse(fs.readFileSync(ledgerFile, "utf8")).total_usd, 40, "rebuilt under 6 hours ago: not rebuilt again");
});
