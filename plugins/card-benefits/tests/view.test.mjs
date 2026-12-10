// card-benefits: compute() over a whole account, the read model, and the page's escaping.
import { test } from "node:test";
import assert from "node:assert/strict";
import { compute, buildView, anchorFor, legacyCredits } from "../lib/engine.mjs";
import { _pages } from "../web/routes.mjs";
import { monthlyReport } from "../lib/report.mjs";

const data = {
  products: [{ id: "plat", issuer: "Amex", name: "Platinum" }],
  fees: [],
  benefits: [
    { id: "plat/ent", product_id: "plat", slug: "ent", title: "Digital entertainment", kind: "statement_credit" },
    { id: "plat/travel", product_id: "plat", slug: "travel", title: "Travel", kind: "statement_credit" },
  ],
  versions: [
    { benefit_id: "plat/ent", effective_from: "2020-01-01", effective_to: null, amount: 25, unit: "usd", period_type: "monthly", safe_use_days: 3 },
    { benefit_id: "plat/travel", effective_from: "2020-01-01", effective_to: null, amount: 300, unit: "usd", period_type: "cardmember_year", safe_use_days: 3 },
  ],
  rules: [{ benefit_id: "plat/ent", side: "credit", pattern: "digital entertainment credit" }],
  accounts: [{ id: "plat-chelsea", nickname: "Platinum <Chelsea>", status: "active" }],
  accProducts: [{ account_id: "plat-chelsea", product_id: "plat", effective_from: "2025-01-01", effective_to: null }],
  links: [{ account_id: "plat-chelsea", plaid_account_id: "pa", effective_from: "2000-01-01" }],
  holders: [{ account_id: "plat-chelsea", mask: "1009" }],
  accBenefits: [{ account_id: "plat-chelsea", benefit_id: "plat/ent", alias: "plat-entertainment", usage_plan: "Disney bundle" }],
  decisions: [],
  manual: [],
  plaidAccounts: [{ account_id: "pa", mask: "1009" }],
};
const txns = [
  { transaction_id: "f1", account_id: "pa", date: "2026-04-14", amount: 895, name: "RENEWAL MEMBERSHIP FEE" },
  { transaction_id: "e1", account_id: "pa", date: "2026-11-17", amount: -25, name: "Platinum Digital Entertainment Credit" },
  { transaction_id: "x1", account_id: "pa", date: "2026-11-20", amount: -9.99, name: "<script>alert(1)</script>" },
];

test("compute: anchors the cardmember year on the fee, builds status, finds the unmatched", () => {
  const out = compute(data, txns, { today: "2026-12-10", from: "2026-01-01" });
  assert.equal(out.anchors["plat-chelsea:plat/travel"], "04-14");
  const nov = out.status.find((s) => s.benefit_id === "plat/ent" && s.period_start === "2026-11-01");
  assert.equal(nov.state, "used");
  const dec = out.status.find((s) => s.benefit_id === "plat/ent" && s.period_start === "2026-12-01");
  assert.equal(dec.state, "open");
  assert.equal(dec.last_safe_day, "2026-12-28");
  assert.deepEqual(out.unmatched.map((u) => u.transaction_id), ["x1"]);
  assert.equal(out.fees["plat-chelsea"][0].amount, 895);
  assert.equal(anchorFor({ account: {}, txns: [], override: "2025-09-16" }), "09-16");
});

test("the read model, the legacy credits shape, the report, and escaped pages", async () => {
  const out = compute(data, txns, { today: "2026-12-10", from: "2026-01-01" });
  const run = { finished_at: "2026-12-10T15:00:00Z", summary: { unmatched_rows: out.unmatched, flag_rows: out.flags, fees: out.fees } };
  const v = buildView({ data, status: out.status, usage: out.usage, run, balances: [], proposals: [], today: "2026-12-10" });
  assert.ok(v.open.some((r) => r.benefit_id === "plat/ent"));
  assert.deepEqual(legacyCredits(v).find((c) => c.id === "plat-entertainment"), { id: "plat-entertainment", left: 25, ends: "2026-12-31", last_safe_day: "2026-12-28" });
  const html = _pages.nowPage(v, { base: "/x/card-benefits", token: "t" });
  assert.ok(html.includes("Disney bundle"));
  assert.ok(html.includes("Platinum &lt;Chelsea&gt;"));
  assert.ok(!html.includes("<Chelsea>"));
  const review = await _pages.reviewPage(v, { base: "", token: "t", viewer: { owner: true } });
  assert.ok(review.html.includes("&lt;script&gt;"));
  assert.ok(!review.html.includes("<script>alert"));
  const card = _pages.cardPage(v, "plat-chelsea", "2026", { base: "" });
  assert.ok(card.html.includes("Digital entertainment"));
  const rep = monthlyReport(v, { month: "2026-11" });
  assert.match(rep, /Card benefits, November 2026/);
});
