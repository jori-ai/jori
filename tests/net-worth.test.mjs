// bin/net-worth — the rendered monthly email and the snapshot row, from a
// synthetic gathered picture, and the OFF behaviour with no config.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const KERNEL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { renderHtml, snapshotRow } = require(path.join(KERNEL, "bin/net-worth"));

const now = {
  as_of_date: "2026-02-01",
  real_estate: 900_000, real_estate_as_of: "2026-02-01",
  brokerage: 1_200_000, brokerage_as_of: "2026-01-30",
  exchange: 20_000, exchange_as_of: "2026-01-31",
  bank_cash: 50_000, private_holdings: 25_000, card_debt: 4_000,
  gross_assets: 2_195_000, net_worth: 2_191_000,
  pending: [{ address: "1 Example Lane", contract_price: 300_000 }], pending_commitments: 300_000,
  stale_cards: [{ name: "Travel card", last_synced: "2026-01-28" }],
  lines: [["real_estate", "Real estate"], ["brokerage", "Brokerage"], ["bank_cash", "Bank cash"], ["exchange", "Exchange"], ["private_holdings", "Private"]],
  detail: {
    "Brokerage": [{ label: "Joint", value: 1_200_000, sub: null }],
    "Credit cards": [{ label: "Travel card", extra: "Travel", value: -4_000 }],
  },
};
const prev = { as_of_date: "2026-01-01", net_worth: 2_100_000, brokerage: 1_150_000, card_debt: 5_000 };

test("the email leads with net worth and the month-over-month change", () => {
  const html = renderHtml(now, prev, { footer_note: "No mortgage debt.", property: { footnote: "Property is an estimate." } });
  assert.ok(html.includes("$2,191,000"));
  assert.ok(html.includes("▲ $91,000"));
  assert.ok(html.includes("since January 2026"));
  assert.ok(html.includes("Not counted:</strong> 1 Example Lane contracted at $300,000"));
  assert.ok(html.includes("Travel card last reported 2026-01-28"));
  assert.ok(html.includes("Brokerage as of 2026-01-30"));
  assert.ok(html.includes("Property is an estimate."));
  assert.ok(html.includes("No mortgage debt."));
  // Lower card debt is good news: green, pointing down.
  assert.match(html, /color:#1a7f37">▼ \$1,000/);
});

test("the snapshot row carries one column per configured line", () => {
  const row = snapshotRow(now);
  for (const k of ["real_estate", "brokerage", "exchange", "bank_cash", "private_holdings", "card_debt", "net_worth"]) {
    assert.ok(k in row, k);
  }
  assert.equal(row.brokerage, 1_200_000);
  assert.equal(row.detail, now);
});

test("no config: OFF, exit 0, nothing sent", () => {
  const local = fs.mkdtempSync(path.join(os.tmpdir(), "net-worth-off-"));
  const r = spawnSync(process.execPath, [path.join(KERNEL, "bin/net-worth"), "--json", "--email"], {
    env: { ...process.env, JORI_LOCAL_DIR: local }, encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).configured, false);
  fs.rmSync(local, { recursive: true, force: true });
});

// ---- the itemised section shows each row's change (2026-12-01) ----
const { withChange, propertyWhy } = require(path.join(KERNEL, "bin/net-worth"));

const prevWithDetail = {
  as_of_date: "2026-01-01", net_worth: 2_100_000, card_debt: 5_000,
  detail: { detail: {
    Brokerage: [{ label: "Joint", value: 1_000_000, sub: null }, { label: "Old IRA", value: 5_000, sub: null }],
    "Credit cards": [{ label: "Travel card", extra: "Travel", value: -5_000 }, { label: "Paid card", extra: "Home", value: -800 }],
    Private: [{ label: "Stake", value: 10_000, sub: null }],
  } },
};

test("each itemised row carries last month's change in amount and percent; a new row says new; a row that left says so", () => {
  const n = { ...now, detail: {
    Brokerage: [{ label: "Joint", value: 1_200_000, sub: null }, { label: "New acct", value: 3_000, sub: null }],
    "Credit cards": [{ label: "Travel card", extra: "Travel", value: -4_000 }, { label: "Paid card", extra: "Home", value: 0 }],
  } };
  const html = renderHtml(n, prevWithDetail, {});
  assert.match(html, /▲ \$200,000 <span[^>]*>\(\+20\.0%\)/);           // Joint 1.0M -> 1.2M
  assert.ok(html.includes(">new<"), "a row with no earlier figure says new");
  assert.match(html, /▲ \$1,000 <span[^>]*>\(\+20\.0%\)/);             // card debt down $1,000: up for net worth, green
  assert.match(html, /▲ \$800 <span[^>]*>\(\+100\.0%\)/);              // the paid-off card, still listed at $0
  assert.ok(html.includes("Paid card"));
  assert.ok(html.includes("Old IRA") && html.includes("no longer listed"), "an account that left the list is shown");
  assert.ok(html.includes(">Change<"));
});

test("a section with no earlier itemised detail gets no change column, and a renamed section matches by its rows", () => {
  const before = withChange(prev, "Brokerage", [{ label: "Joint", value: 1 }]);   // prev has no itemised detail
  assert.equal(before.tracked, false);
  const renamed = withChange(prevWithDetail, "Stakes", [{ label: "Stake", value: 12_000 }]);
  assert.equal(renamed.tracked, true);
  assert.equal(renamed.rows[0].was, 10_000);
});

test("a percent off a tiny base is 'over 999%', not a number", () => {
  const n = { ...now, detail: { "Credit cards": [{ label: "Card", extra: "Home", value: -24_000 }] } };
  const p = { ...prevWithDetail, detail: { detail: { "Credit cards": [{ label: "Card", extra: "Home", value: -900 }] } } };
  const html = renderHtml(n, p, {});
  assert.ok(html.includes("over 999%"));
});

test("why real estate moved: per holding, each model's total and whether it counted, and where the change sits", () => {
  const parcels = [{ id: "a1", holding: "alpha", owned: true }, { id: "a2", holding: "alpha", owned: true }, { id: "b1", holding: "beta", owned: true }];
  const row = (parcel_id, source, estimate, low_confidence = false) => ({ parcel_id, source, estimate, low_confidence });
  const why = propertyWhy({
    parcels,
    nowRows: [row("a1", "zillow", 300), row("a1", "rentcast", 100), row("a2", "zillow", 300), row("a2", "rentcast", 100), row("b1", "zillow", 500)],
    prevRows: [row("a1", "zillow", 300), row("a1", "rentcast", 200, true), row("a2", "zillow", 300), row("a2", "rentcast", 200, true), row("b1", "zillow", 490)],
    nowItems: [{ label: "alpha", value: 400 }, { label: "beta", value: 500 }],
    prevItems: [{ label: "alpha", value: 600 }, { label: "beta", value: 490 }],
  });
  assert.deepEqual(why.map((w) => [w.label, w.delta]), [["alpha", -200], ["beta", 10]]);
  const a = why[0].models.rentcast;
  assert.equal(a.now.sum, 200); assert.equal(a.now.left_out, 0);
  assert.equal(a.was.sum, 400); assert.equal(a.was.left_out, 2);
  const html = renderHtml(now, prevWithDetail, {}, { propertyWhy: why });
  assert.ok(html.includes("Why real estate moved"));
  assert.ok(html.includes("alpha") && html.includes("RentCast counts for 2 of 2 parcels (last month 0 of 2)"));
  assert.match(html, /−\$200 sits in alpha/);
});

test("a parcel merged into another since last month: last month's total still counts both, and the note says how the figure was reached", () => {
  const parcels = [{ id: "d1", holding: "duplex", owned: true, former_ids: ["d2"] }];
  const row = (parcel_id, source, estimate) => ({ parcel_id, source, estimate, low_confidence: false });
  const why = propertyWhy({
    parcels,
    nowRows: [row("d1", "zillow", 560)],
    prevRows: [row("d1", "zillow", 550), row("d2", "zillow", 350)],
    nowItems: [{ label: "duplex", value: 555, sub: "purchase price", note: "Held at the $555 price paid." }],
    prevItems: [{ label: "duplex", value: 900, sub: "sum of parcels · zillow" }],
  });
  assert.equal(why[0].models.zillow.was.sum, 900); // 550 + 350, not 550
  assert.equal(why[0].delta, -345);
  const html = renderHtml(now, prevWithDetail, { property: { rules_note: "RULES." } }, { propertyWhy: why });
  assert.ok(html.includes("Held at the $555 price paid."));
  assert.ok(html.includes("The valuation rules changed this month"));
  assert.ok(html.includes("RULES."));
});

test("a re-issue opens with the correction, and escapes it", () => {
  const html = renderHtml(now, null, {}, { correction: "Replaces the 7:22 email. <b>x</b>" });
  assert.ok(html.indexOf("Replaces the 7:22 email.") < html.indexOf("February 2026"));
  assert.ok(html.includes("&lt;b&gt;x&lt;/b&gt;"));
  assert.ok(!renderHtml(now, null, {}, {}).includes("#2f6fd0"));
});
