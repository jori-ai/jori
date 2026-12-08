// property-reconcile.test.mjs — the valuation policy (lib/property-reconcile.js): the other
// model is checked against the reference and left out beyond 10%; a purchase in the last two
// years is held at the price paid unless both models agree it has moved; a rent check is a
// third opinion that never moves the figure. Pure arithmetic: no network, no database.
// Run: node --test tests/property-reconcile.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { normalizePolicy, parcelModels, valueHoldings, rentCheck } = require("../lib/property-reconcile.js");

const policy = normalizePolicy({ reference_source: "zillow", agree_within: 0.1, anchor_years: 2, rent_cap_rate: 0.09 });
const src = (source, estimate, low = false) => ({ source, estimate, low_confidence: low });

test("no policy configured: null, so the older median rule applies", () => {
  assert.equal(normalizePolicy(null), null);
  assert.equal(normalizePolicy(undefined), null);
});

test("a model more than 10% from the reference is left out; within 10% the two are averaged", () => {
  const far = parcelModels([src("zillow", 1200000), src("rentcast", 1000000)], policy);
  assert.equal(far.value, 1200000);
  assert.deepEqual(far.dropped.map((d) => d.source), ["rentcast"]);

  const near = parcelModels([src("zillow", 700000), src("rentcast", 650000)], policy);
  assert.equal(near.value, 675000);
  assert.equal(near.dropped.length, 0);
});

test("the 10% is measured from the reference: 10.5% is out, 9.3% is in", () => {
  assert.equal(parcelModels([src("zillow", 600000), src("rentcast", 537000)], policy).dropped.length, 1);
  assert.equal(parcelModels([src("zillow", 700000), src("rentcast", 635000)], policy).dropped.length, 0);
});

test("with no reference figure the model stands, flagged as unchecked", () => {
  const r = parcelModels([src("rentcast", 900000)], policy);
  assert.equal(r.value, 900000);
  assert.equal(r.unchecked, true);
});

test("a model whose own range was too wide stays out, whatever the reference says", () => {
  const r = parcelModels([src("zillow", 370000), src("rentcast", 160000, true)], policy);
  assert.equal(r.value, 370000);
  assert.deepEqual(r.wide.map((w) => w.source), ["rentcast"]);
});

// A synthetic book that exercises every branch of the policy (valued on 2026-12-01).
const registry = {
  holdings: { h_single: { rent_check: { net_income: 52000, net_income_note: "the seller's listing", cap_rate: 0.09 }, notice: { text: "One-off correction.", until: "2027-02-01" } } },
  holding_acquisition_totals: {
    h_closing: { total: 850000, date: "2025-11-21" },
    h_single: { total: 555000, date: "2026-07-10" },
  },
  parcels: [
    { id: "old_house", holding: "h_old", owned: true, acquisition_price: 400000, acquisition_date: "2019-03-10" },
    { id: "unit_a", label: "Apt A", holding: "h_pair", owned: true, acquisition_price: 300000, acquisition_date: "2020-05-09" },
    { id: "unit_b", label: "Apt B", holding: "h_pair", owned: true, acquisition_price: 700000, acquisition_date: "2026-09-01" },
    { id: "recent_house", holding: "h_recent", owned: true, acquisition_price: 590000, acquisition_date: "2025-06-06" },
    { id: "closing_1", holding: "h_closing", owned: true, acquisition_price: null, acquisition_date: "2025-11-21" },
    { id: "closing_2", holding: "h_closing", owned: true, acquisition_price: null, acquisition_date: "2025-11-21" },
    { id: "closing_3", holding: "h_closing", owned: true, acquisition_price: null, acquisition_date: "2025-11-21" },
    { id: "single", holding: "h_single", owned: true, acquisition_price: null, acquisition_date: "2026-07-10" },
    { id: "unclosed", holding: "later", owned: false, acquisition_price: 1 },
  ],
};
const sources = {
  old_house: [src("zillow", 1000000), src("rentcast", 800000)],          // RentCast 20% under: out; bought 2019: no anchor
  unit_a: [src("rentcast", 900000)],                                      // no reference figure
  unit_b: [src("zillow", 700000), src("rentcast", 640000)],               // 8.6% apart: both count; near the price paid
  recent_house: [src("zillow", 600000), src("rentcast", 537000)],        // RentCast 10.5% under: out
  closing_1: [src("zillow", 340000), src("rentcast", 121000)],
  closing_2: [src("zillow", 338000), src("rentcast", 119000)],
  closing_3: [src("zillow", 305000), src("rentcast", 119000)],
  single: [src("zillow", 560000), src("rentcast", 250000)],
};
const book = () => Object.fromEntries(valueHoldings(registry, (id) => sources[id] || [], policy, "2026-12-01").map((h) => [h.holding, h]));

test("each holding lands where the policy says", () => {
  const b = book();
  assert.equal(b.h_old.value, 1000000);
  assert.equal(b.h_old.basis, "zillow_only");
  assert.equal(b.h_pair.value, 900000 + 700000);            // Apt B held at the price paid; Apt A one unchecked model
  assert.equal(b.h_recent.value, 590000);                   // one model alone cannot move a recent purchase
  assert.equal(b.h_closing.value, 850000);                  // price paid for the whole closing
  assert.equal(b.h_single.value, 555000);                   // counted once, at the price paid
  assert.equal(Object.values(b).reduce((s, h) => s + h.value, 0), 4595000);
});

test("a recent purchase moves off the price paid only when both models agree and both are far from it", () => {
  const moved = valueHoldings(
    { parcels: [{ id: "p", holding: "h", owned: true, acquisition_price: 500000, acquisition_date: "2026-01-01" }] },
    () => [src("zillow", 640000), src("rentcast", 620000)], policy, "2026-12-01")[0];
  assert.equal(moved.value, 630000);
  assert.notEqual(moved.basis, "purchase_price");

  const oneModel = valueHoldings(
    { parcels: [{ id: "p", holding: "h", owned: true, acquisition_price: 500000, acquisition_date: "2026-01-01" }] },
    () => [src("zillow", 640000)], policy, "2026-12-01")[0];
  assert.equal(oneModel.value, 500000);
  assert.equal(oneModel.basis, "purchase_price");
});

test("a purchase older than the anchor window is valued by the models", () => {
  const old = valueHoldings(
    { parcels: [{ id: "p", holding: "h", owned: true, acquisition_price: 500000, acquisition_date: "2023-01-01" }] },
    () => [src("zillow", 640000)], policy, "2026-12-01")[0];
  assert.equal(old.value, 640000);
});

test("rows to write: a single price over three parcels is ONE holding row; a one-parcel holding keeps its parcel id", () => {
  const b = book();
  assert.deepEqual(b.h_closing.rows.map((r) => r.parcel_id), ["holding:h_closing"]);
  assert.deepEqual(b.h_single.rows.map((r) => [r.parcel_id, r.value]), [["single", 555000]]);
  assert.deepEqual(b.h_pair.rows.map((r) => [r.parcel_id, r.value]).sort(), [["unit_a", 900000], ["unit_b", 700000]]);
});

test("the unclosed parcel is never valued", () => {
  assert.equal(book().later, undefined);
});

test("a unit's own label names it when a holding has several", () => {
  assert.match(book().h_pair.treatment, /Apt A: Only RentCast has a figure/);
});

test("rent check: net income over the cap rate, shown beside the figure and never moving it", () => {
  const rc = rentCheck({ net_income: 52000, cap_rate: 0.09 }, 555000, policy);
  assert.equal(rc.value, 577778);
  assert.equal(rc.disagrees, false);
  assert.equal(book().h_single.value, 555000);
  assert.ok(book().h_single.rent_check);
  assert.equal(rentCheck({ net_income: 52000, cap_rate: 0.09 }, 400000, policy).disagrees, true);
  assert.equal(rentCheck(null, 555000, policy), null);
  assert.equal(rentCheck({ net_income: -26000 }, 555000, policy), null); // no clean net income: no check
});

test("a registry notice leads the holding's note while it is news, and not after its date", () => {
  assert.match(book().h_single.treatment, /^One-off correction\./);
  const later = valueHoldings(registry, (id) => sources[id] || [], policy, "2027-03-01").find((h) => h.holding === "h_single");
  assert.doesNotMatch(later.treatment, /One-off correction/);
});
