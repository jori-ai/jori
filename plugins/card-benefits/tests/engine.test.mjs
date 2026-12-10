// card-benefits: period math and matching. Run: node --test plugins/card-benefits/tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import { windowAt, periodsFor, amountFor } from "../lib/periods.mjs";
import { matchAccount, periodStatus, score, fingerprint } from "../lib/match.mjs";

const v = (o) => ({ effective_from: "2020-01-01", effective_to: null, amount: 100, unit: "usd", safe_use_days: 3, ...o });

test("windows for each period type", () => {
  assert.deepEqual(windowAt(v({ period_type: "monthly" }), "2026-02-14"), { start: "2026-02-01", end: "2026-02-28" });
  assert.deepEqual(windowAt(v({ period_type: "quarterly" }), "2026-11-03"), { start: "2026-10-01", end: "2026-12-31" });
  assert.deepEqual(windowAt(v({ period_type: "semiannual" }), "2026-06-30"), { start: "2026-01-01", end: "2026-06-30" });
  assert.deepEqual(windowAt(v({ period_type: "semiannual" }), "2026-07-01"), { start: "2026-07-01", end: "2026-12-31" });
  assert.deepEqual(windowAt(v({ period_type: "annual_calendar" }), "2026-07-01"), { start: "2026-01-01", end: "2026-12-31" });
  assert.deepEqual(windowAt(v({ period_type: "cardmember_year" }), "2026-12-10", "10-15"), { start: "2026-10-15", end: "2027-10-14" });
  assert.deepEqual(windowAt(v({ period_type: "cardmember_year" }), "2026-10-14", "10-15"), { start: "2025-10-15", end: "2026-10-14" });
  assert.deepEqual(windowAt(v({ period_type: "every_n_years", period_n: 4 }), "2027-03-01", "2024-05-01"), { start: "2024-05-01", end: "2028-04-30" });
});

test("a Feb 29 anchor falls back to Feb 28", () => {
  assert.deepEqual(windowAt(v({ period_type: "cardmember_year" }), "2026-03-01", "2024-02-29"), { start: "2026-02-28", end: "2027-02-27" });
});

test("schedule amounts by month", () => {
  assert.equal(amountFor(v({ period_type: "monthly", amount: 15, schedule: { 12: 35 } }), "2026-12-01"), 35);
  assert.equal(amountFor(v({ period_type: "monthly", amount: 15, schedule: { 12: 35 } }), "2026-11-01"), 15);
});

test("periods only while the card is held; a mid-period version still entitles the period; later terms win", () => {
  const versions = [
    v({ period_type: "quarterly", amount: 50, effective_to: "2026-02-15" }),
    v({ period_type: "quarterly", amount: 100, effective_from: "2026-02-16" }),
  ];
  const ps = periodsFor({ versions, held: [{ from: "2025-11-20", to: null }], from: "2025-01-01", to: "2026-06-30" });
  assert.deepEqual(ps.map((p) => [p.start, p.entitled]), [["2025-10-01", 50], ["2026-01-01", 100], ["2026-04-01", 100]]);
  assert.equal(ps[2].last_safe_day, "2026-06-27");
});

test("a retired benefit stops; a closed card stops", () => {
  const versions = [v({ period_type: "monthly", effective_to: "2026-03-10" })];
  assert.equal(periodsFor({ versions, held: [{ from: "2026-01-01", to: null }], from: "2026-01-01", to: "2026-12-31" }).length, 3);
  const open = [v({ period_type: "monthly" })];
  assert.equal(periodsFor({ versions: open, held: [{ from: "2026-01-01", to: "2026-02-01" }], from: "2026-01-01", to: "2026-12-31" }).length, 2);
});

const catalog = {
  benefits: [
    { id: "plat/ent", product_id: "plat" },
    { id: "plat/resy", product_id: "plat" },
    { id: "plat/walmart", product_id: "plat" },
    { id: "plat/doordash", product_id: "plat" },
  ],
  versions: {
    "plat/ent": [v({ period_type: "monthly", amount: 25 })],
    "plat/resy": [v({ period_type: "quarterly", amount: 100, attribution: "purchase_date" })],
    "plat/walmart": [v({ period_type: "monthly", amount: 12.95 })],
    "plat/doordash": [v({ period_type: "monthly", amount: 10 })],
  },
  rules: [
    { benefit_id: "plat/ent", side: "credit", pattern: "digital entertainment credit" },
    { benefit_id: "plat/resy", side: "credit", pattern: "resy credit" },
    { benefit_id: "plat/resy", side: "purchase", pattern: "\\bresy\\b(?!.*credit)", lag_days: 30 },
    { benefit_id: "plat/walmart", side: "credit", pattern: "^walmart", amount_min: 12.95, amount_max: 14.5 },
    { benefit_id: "plat/walmart", side: "purchase", pattern: "walmart\\+", amount_min: 12.95, amount_max: 14.75, lag_days: 10 },
    { benefit_id: "plat/doordash", side: "use", pattern: "doordash" },
  ],
};
const account = { id: "plat", products: [{ product_id: "plat", from: "2020-01-01", to: null }], masks: { pa: "1009" } };
const none = { byId: new Map(), byFingerprint: new Map() };
const tx = (id, date, amount, name, extra = {}) => ({ transaction_id: id, account_id: "pa", date, amount, name, merchant_name: null, pending: false, ...extra });

test("credits, pairing to purchases, attribution by purchase date, refunds, payments, unmatched", () => {
  const txns = [
    tx("p1", "2026-09-28", 120, "RESY NYC DINNER", { authorized_date: "2026-09-27" }),
    tx("c1", "2026-10-03", -100, "AMEX RESY CREDIT"),
    tx("e1", "2026-11-17", -25, "Platinum Digital Entertainment Credit"),
    tx("w1", "2026-11-05", -13.97, "Walmart"),
    tx("w2", "2026-11-09", -54.1, "Walmart"),
    tx("pay", "2026-11-20", -2000, "PAYMENT THANK YOU"),
    tx("b1", "2026-11-01", 80, "Best Buy"),
    tx("b2", "2026-11-11", -80, "Best Buy"),
    tx("pend", "2026-11-30", -25, "Platinum Digital Entertainment Credit", { pending: true }),
    tx("dd", "2026-11-12", 22, "DOORDASH*DINNER"),
  ];
  const r = matchAccount({ account, txns, catalog, decisions: none, today: "2026-12-10" });
  const resy = r.usage.find((u) => u.benefit_id === "plat/resy");
  assert.equal(resy.event_date, "2026-09-27"); // purchase date → Q3, though the credit posted in Q4
  assert.equal(resy.amount, 100);
  assert.equal(resy.purchase_ref, "p1");
  assert.equal(r.usage.filter((u) => u.benefit_id === "plat/ent").length, 1); // the pending one is ignored
  assert.equal(r.usage.filter((u) => u.benefit_id === "plat/walmart").length, 1); // only the membership-sized one
  assert.equal(r.usage.find((u) => u.benefit_id === "plat/doordash").state, "posted");
  assert.deepEqual(r.unmatched.map((u) => u.transaction_id), ["w2"]); // not the payment, not the Best Buy refund
});

test("a purchase without its credit awaits it, then is flagged after the lag; a refund flags a clawback", () => {
  const txns = [tx("p1", "2026-10-01", 50, "RESY BAR"), tx("p2", "2026-11-25", 40, "RESY CAFE"), tx("r2", "2026-11-28", -40, "RESY CAFE")];
  const r = matchAccount({ account, txns, catalog, decisions: none, today: "2026-12-10" });
  assert.equal(r.usage.filter((u) => u.state === "awaiting_credit").length, 1);
  assert.ok(r.flags.some((f) => f.kind === "credit_never_posted" && f.purchase_ref === "p1"));
  assert.ok(r.flags.some((f) => f.kind === "possible_clawback" && f.purchase_ref === "p2"));
});

test("a reversed credit reduces the period", () => {
  const txns = [tx("e1", "2026-11-17", -25, "Platinum Digital Entertainment Credit"), tx("e2", "2026-11-20", 25, "Platinum Digital Entertainment Credit")];
  const r = matchAccount({ account, txns, catalog, decisions: none, today: "2026-12-10" });
  const ps = periodsFor({ versions: catalog.versions["plat/ent"], held: [{ from: "2026-11-01", to: null }], from: "2026-11-01", to: "2026-11-30" });
  const st = periodStatus({ periods: ps, usage: r.usage, today: "2026-12-10" });
  assert.equal(st[0].captured, 0);
  assert.equal(st[0].state, "missed");
});

test("the owner's decision survives a new transaction id (fingerprint)", () => {
  const t = tx("new-id", "2026-11-09", -54.1, "Walmart");
  const fp = fingerprint(t, "1009");
  const decisions = { byId: new Map(), byFingerprint: new Map([[fp, { decision: "assign", benefit_id: "plat/walmart" }]]) };
  const r = matchAccount({ account, txns: [t], catalog, decisions, today: "2026-12-10" });
  assert.equal(r.unmatched.length, 0);
  assert.equal(r.usage[0].benefit_id, "plat/walmart");
});

test("period states and the score", () => {
  const ps = periodsFor({ versions: [v({ period_type: "monthly", amount: 25 })], held: [{ from: "2026-09-01", to: null }], from: "2026-09-01", to: "2027-01-31" });
  const usage = [
    { event_date: "2026-09-16", amount: 25, state: "posted" },
    { event_date: "2026-10-16", amount: 10, state: "posted" },
    { event_date: "2026-12-02", amount: 30, state: "awaiting_credit" },
  ];
  const st = periodStatus({ periods: ps, usage, today: "2026-12-10" });
  assert.deepEqual(st.map((s) => s.state), ["used", "partial", "missed", "open", "upcoming"]);
  assert.equal(st[3].awaiting, 25);
  assert.equal(st[3].remaining, 25);
  const sc = score(st);
  assert.equal(sc.entitled, 100);
  assert.equal(sc.captured, 35);
  assert.equal(sc.pct, 35);
  const opt = periodStatus({ periods: ps, usage: [], settings: { opted_out: true }, today: "2026-12-10" });
  assert.equal(score(opt).pct, null);
});

test("a membership charge that reads like its credit is not a reversal", () => {
  // Every month: the fee, then a day later the credit for the same amount.
  const txns = [
    tx("m0", "2026-11-03", 13.55, "Walmart", { merchant_name: "Walmart+" }), tx("w0", "2026-11-04", -13.55, "Walmart"),
    tx("m1", "2026-12-03", 13.55, "Walmart", { merchant_name: "Walmart+" }), tx("w1", "2026-12-04", -13.55, "Walmart"),
  ];
  const r = matchAccount({ account, txns, catalog, decisions: none, today: "2026-12-10" });
  assert.deepEqual(r.usage.filter((u) => u.benefit_id === "plat/walmart").map((u) => u.amount), [13.55, 13.55]);
  // Without a purchase rule, the look-ahead alone keeps the fee from reading as a reversal.
  const bare = { ...catalog, rules: catalog.rules.filter((x) => !(x.benefit_id === "plat/walmart" && x.side === "purchase")) };
  const r2 = matchAccount({ account, txns, catalog: bare, decisions: none, today: "2026-12-10" });
  assert.deepEqual(r2.usage.filter((u) => u.benefit_id === "plat/walmart").map((u) => u.amount), [13.55, 13.55]);
});

test("a certificate in hand runs to its own expiry, not the card year's end", async () => {
  const { issuerBalances, applyCertificates } = await import("../lib/engine.mjs");
  const data = {
    accounts: [{ id: "brilliant" }],
    holders: [{ account_id: "brilliant", mask: "1006" }],
    links: [],
    plaidAccounts: [],
    accProducts: [{ account_id: "brilliant", product_id: "amex-marriott-brilliant", effective_from: "2022-09-22", effective_to: null }],
    benefits: [{ id: "amex-marriott-brilliant/free-night", product_id: "amex-marriott-brilliant", kind: "certificate", aw_label: "Amex Brilliant Benefit" }],
  };
  const loyalty = [{ account_id: 1, last_retrieve_date: "2026-11-29", sub_accounts: [
    { display_name: "Marriott (Bonvoy) - Certificate: Free Night Award up to 85K pts: Amex Brilliant Benefit", balance_raw: null, expiration_date: "2027-11-07T00:00:00.000Z" },
    { display_name: "Marriott (Bonvoy) - Certificate: Free Night Award up to 85K pts: Amex Brilliant Benefit", balance_raw: null, expiration_date: "2025-11-07T00:00:00.000Z" },
  ] }];
  const bal = issuerBalances({ data, loyalty, today: "2026-12-10" });
  assert.equal(bal.length, 1);
  assert.equal(bal[0].remaining, 1);
  assert.equal(bal[0].expires_on, "2027-11-07");
  const status = [
    { account_id: "brilliant", benefit_id: "amex-marriott-brilliant/free-night", period_start: "2024-12-22", period_end: "2025-12-21", state: "no_record", remaining: 1, last_safe_day: "2025-12-18", counts: false },
    { account_id: "brilliant", benefit_id: "amex-marriott-brilliant/free-night", period_start: "2025-12-22", period_end: "2026-12-21", state: "open", remaining: 1, last_safe_day: "2026-12-18", counts: true },
    { account_id: "brilliant", benefit_id: "amex-marriott-brilliant/free-night", period_start: "2026-12-22", period_end: "2027-12-21", state: "upcoming", remaining: 1, last_safe_day: "2027-12-18", counts: false },
  ];
  const out = applyCertificates(status, bal, data.benefits, "2026-12-10");
  assert.equal(out[1].last_safe_day, "2027-11-04");
  assert.equal(out[1].state, "open");
  assert.equal(out[0].state, "no_record");
  assert.equal(out[2].state, "upcoming");
});
