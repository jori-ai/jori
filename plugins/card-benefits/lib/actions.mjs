// actions.mjs — the owner's changes (from the page or the CLI). Each one
// writes a cb_* row and then re-runs the engine, so what the page shows next
// is computed, never patched by hand.

import { createRequire } from "node:module";
import { sync } from "./engine.mjs";
import { validateCatalog, loadCatalog } from "./catalog.mjs";

const require = createRequire(import.meta.url);
const supa = () => require("../../../lib/supabase-rest.js");
const enc = encodeURIComponent;
const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); // lang-regex-ok: escaping a literal for a rule

async function benefitOn(account, slugOrId) {
  const { request } = supa();
  const prods = ((await request(`/rest/v1/cb_account_products?select=product_id&account_id=eq.${enc(account)}`)) || []).map((p) => p.product_id);
  const all = (await request(`/rest/v1/cb_benefits?select=id,slug,product_id`)) || [];
  return all.find((b) => (b.id === slugOrId || b.slug === slugOrId) && prods.includes(b.product_id)) || null;
}

/** Assign an unmatched credit to a benefit (optionally learning its descriptor as a rule), or dismiss it. */
export async function decide({ row, decision, account, benefit, learn = false, note = null, by = "owner", today }) {
  const { request } = supa();
  let benefit_id = null;
  if (decision === "assign") {
    const b = await benefitOn(account, benefit);
    if (!b) throw new Error(`no benefit ${benefit} on ${account}`);
    benefit_id = b.id;
    if (learn && row.name) {
      await request("/rest/v1/cb_rules", { method: "POST", body: [{ benefit_id, side: "credit", pattern: `^${escRe(String(row.name).trim())}$`, origin: "learned", note: `learned from ${row.transaction_id} by ${by}` }] });
    }
  } else if (!["dismiss", "not_credit"].includes(decision)) throw new Error("decision must be assign, dismiss or not_credit");
  await request("/rest/v1/cb_decisions?on_conflict=fingerprint", {
    method: "POST", prefer: "resolution=merge-duplicates",
    body: [{ fingerprint: row.fingerprint, transaction_id: row.transaction_id, decision, benefit_id, account_id: account || row.account_id || null, note, decided_by: by, decided_at: new Date().toISOString() }],
  });
  return sync({ today });
}

/** Record a use no feed shows (a certificate, a credit used in an app). */
export async function markUsed({ account, benefit, amount = 0, date, note = null, by = "owner", today }) {
  const b = await benefitOn(account, benefit);
  if (!b) throw new Error(`no benefit ${benefit} on ${account}`);
  await supa().request("/rest/v1/cb_usage", { method: "POST", body: [{ account_id: account, benefit_id: b.id, period_start: date, period_end: date, amount: Number(amount) || 0, state: "manual", event_date: date, derived: false, note, created_by: by }] });
  return sync({ today });
}

/** Undo a manual use. */
export async function unmarkUsed({ id, today }) {
  await supa().request(`/rest/v1/cb_usage?id=eq.${Number(id)}&derived=eq.false`, { method: "DELETE" });
  return sync({ today });
}

const SETTABLE = new Set(["enrolled_on", "opted_out", "opted_out_reason", "usage_plan", "counts_toward_score"]);
/** Change our settings for one benefit on one account. */
export async function setSetting({ account, benefit, field, value, today }) {
  if (!SETTABLE.has(field)) throw new Error(`cannot set ${field}`);
  const b = await benefitOn(account, benefit);
  if (!b) throw new Error(`no benefit ${benefit} on ${account}`);
  let v = value;
  if (field === "opted_out" || field === "counts_toward_score") v = value === true || value === "true" || value === "1";
  if (field === "enrolled_on" && v && !/^\d{4}-\d{2}-\d{2}$/.test(String(v))) throw new Error("enrolled_on must be YYYY-MM-DD"); // lang-regex-ok: ISO date syntax
  if (typeof v === "string") v = v.slice(0, 300) || null;
  await supa().request("/rest/v1/cb_account_benefits?on_conflict=account_id,benefit_id", { method: "POST", prefer: "resolution=merge-duplicates", body: [{ account_id: account, benefit_id: b.id, [field]: v, updated_at: new Date().toISOString() }] });
  return sync({ today });
}

/** Approve or reject a proposal. Approving re-validates its diff and loads it. */
export async function decideProposal({ id, approve, by = "owner", today }) {
  const { request } = supa();
  const p = ((await request(`/rest/v1/cb_proposals?select=*&id=eq.${Number(id)}`)) || [])[0];
  if (!p || p.status !== "pending") throw new Error("no such pending proposal");
  if (approve) {
    const errs = validateCatalog(p.diff);
    if (errs.length) throw new Error(`proposal does not validate: ${errs.slice(0, 3).join("; ")}`);
    await loadCatalog(p.diff, { request });
  }
  await request(`/rest/v1/cb_proposals?id=eq.${p.id}`, { method: "PATCH", body: { status: approve ? "approved" : "rejected", decided_by: by, decided_at: new Date().toISOString() } });
  return approve ? sync({ today }) : { summary: { rejected: p.id } };
}

/** Which of our past bank rows a proposal's rules would match (shown before approval). */
export async function previewRules(diff, { from }) {
  const { request, requestAll } = supa();
  const rules = (diff.products || []).flatMap((p) => (p.benefits || []).flatMap((b) => (b.rules || []).map((r) => ({ ...r, benefit: `${p.id}/${b.slug}` }))));
  if (!rules.length) return [];
  const links = (await request("/rest/v1/cb_account_links?select=account_id,plaid_account_id")) || [];
  if (!links.length) return rules.map((r) => ({ ...r, hits: [] }));
  const ids = [...new Set(links.map((l) => l.plaid_account_id))].map((x) => `"${x}"`).join(",");
  const txns = await requestAll(`/rest/v1/plaid_transactions?select=transaction_id,account_id,date,amount,name,merchant_name&account_id=in.(${ids})&date=gte.${from}&pending=eq.false&order=date,transaction_id`);
  return rules.map((r) => {
    let re;
    try { re = new RegExp(r.pattern, "i"); } catch { return { ...r, hits: [], error: "invalid pattern" }; }
    const hits = txns.filter((t) => (r.side === "credit" ? Number(t.amount) < 0 : Number(t.amount) > 0) && re.test(`${t.name || ""} ${t.merchant_name || ""}`));
    return { ...r, hits: hits.slice(-20), count: hits.length };
  });
}
