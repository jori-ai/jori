// catalog.mjs — loading card products and our cards into the database.
//
// A catalog file (catalog/*.json, or one the new-card review drafts):
//   { "products": [ { "id", "issuer", "name", "network"?, "source_url"?,
//       "fees": [ { "from", "to"?, "fee" } ],
//       "benefits": [ { "slug", "title", "kind", "per"?, "aw_label"?,
//         "versions": [ { "from", "to"?, "amount", "unit"?, "period_type", "period_n"?, "schedule"?,
//                         "attribution"?, "safe_use_days"?, "enrollment_required"?, "terms"?, "source_url"?, "verified_at"? } ],
//         "rules": [ { "side", "pattern", "amount_min"?, "amount_max"?, "lag_days"?, "from"?, "to"? } ] } ] } ] }
//
// An accounts file (this installation's own cards; never in the kernel):
//   { "accounts": [ { "id", "nickname", "holder"?, "purpose"?, "status"?, "opened_on"?, "closed_on"?,
//       "products": [ { "product_id", "from", "to"? } ],
//       "plaid_masks": ["1918"],                  linked to plaid_accounts of type credit with that mask
//       "cardholders": [ { "mask", "holder"?, "role"? } ],
//       "benefits": { "<slug>": { "enrolled_on"?, "opted_out"?, "opted_out_reason"?, "usage_plan"?,
//                                  "counts_toward_score"?, "cardmember_anchor"?, "alias"? } } } ] }
//
// validateCatalog() is the schema check every proposal passes before it can be
// shown, let alone approved (design §8: proposal input is untrusted).

const KINDS = new Set(["statement_credit", "certificate", "membership"]);
const PERIODS = new Set(["monthly", "quarterly", "semiannual", "annual_calendar", "cardmember_year", "every_n_years", "one_time"]);
const SIDES = new Set(["credit", "purchase", "use"]);
const ATTR = new Set(["purchase_date", "purchase_posted", "credit_date"]);
const DATE = /^\d{4}-\d{2}-\d{2}$/; // lang-regex-ok: ISO date syntax
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/; // lang-regex-ok: id syntax

export function validateCatalog(c) {
  const errs = [];
  if (!c || !Array.isArray(c.products)) return ["products must be a list"];
  for (const [i, p] of c.products.entries()) {
    const at = `products[${i}]`;
    if (!SLUG.test(String(p.id || ""))) errs.push(`${at}.id is malformed`);
    if (!p.issuer || !p.name) errs.push(`${at} needs issuer and name`);
    for (const f of p.fees || []) if (!DATE.test(String(f.from)) || !(Number(f.fee) >= 0)) errs.push(`${at}.fees: from and fee are required`);
    for (const [j, b] of (p.benefits || []).entries()) {
      const bt = `${at}.benefits[${j}]`;
      if (!SLUG.test(String(b.slug || ""))) errs.push(`${bt}.slug is malformed`);
      if (!b.title || String(b.title).length > 200) errs.push(`${bt}.title is required (≤200 chars)`);
      if (!KINDS.has(b.kind)) errs.push(`${bt}.kind must be one of ${[...KINDS].join(", ")}`);
      if (!Array.isArray(b.versions) || !b.versions.length) errs.push(`${bt} needs at least one version`);
      const vs = [...(b.versions || [])].sort((x, y) => (x.from < y.from ? -1 : 1));
      for (const [k, v] of vs.entries()) {
        const vt = `${bt}.versions[${k}]`;
        if (!DATE.test(String(v.from))) errs.push(`${vt}.from must be YYYY-MM-DD`);
        if (v.to != null && (!DATE.test(String(v.to)) || v.to < v.from)) errs.push(`${vt}.to must be a date on or after from`);
        if (!(Number(v.amount) >= 0)) errs.push(`${vt}.amount must be a number`);
        if (!PERIODS.has(v.period_type)) errs.push(`${vt}.period_type is unknown`);
        if (v.attribution && !ATTR.has(v.attribution)) errs.push(`${vt}.attribution is unknown`);
        if (k > 0 && (!vs[k - 1].to || vs[k - 1].to >= v.from)) errs.push(`${vt} overlaps the version before it`);
      }
      for (const [k, r] of (b.rules || []).entries()) {
        const rt = `${bt}.rules[${k}]`;
        if (!SIDES.has(r.side)) errs.push(`${rt}.side must be credit, purchase or use`);
        try { new RegExp(String(r.pattern), "i"); } catch { errs.push(`${rt}.pattern is not a valid regex`); }
        if (!r.pattern || String(r.pattern).length > 200) errs.push(`${rt}.pattern is required (≤200 chars)`);
      }
    }
  }
  return errs;
}

/** Catalog → table rows. */
export function catalogRows(c) {
  const rows = { products: [], fees: [], benefits: [], versions: [], rules: [] };
  for (const p of c.products) {
    rows.products.push({ id: p.id, issuer: p.issuer, name: p.name, network: p.network || null, source_url: p.source_url || null, note: p.note || null });
    for (const f of p.fees || []) rows.fees.push({ product_id: p.id, effective_from: f.from, effective_to: f.to || null, annual_fee: f.fee, source_url: f.source_url || null });
    for (const b of p.benefits || []) {
      const id = `${p.id}/${b.slug}`;
      rows.benefits.push({ id, product_id: p.id, slug: b.slug, title: b.title, kind: b.kind, per: b.per || "account", aw_label: b.aw_label || null });
      for (const v of b.versions) {
        rows.versions.push({
          benefit_id: id, effective_from: v.from, effective_to: v.to || null, amount: v.amount, unit: v.unit || "usd",
          period_type: v.period_type, period_n: v.period_n || null, schedule: v.schedule || null, attribution: v.attribution || "credit_date",
          safe_use_days: v.safe_use_days ?? 3, enrollment_required: !!v.enrollment_required, terms: v.terms || null,
          source_url: v.source_url || null, verified_at: v.verified_at || null,
        });
      }
      for (const r of b.rules || []) {
        rows.rules.push({ benefit_id: id, side: r.side, pattern: r.pattern, amount_min: r.amount_min ?? null, amount_max: r.amount_max ?? null, lag_days: r.lag_days ?? 45, effective_from: r.from || "2000-01-01", effective_to: r.to || null, origin: r.origin || "seed", note: r.note || null });
      }
    }
  }
  return rows;
}

/** Write a catalog (replaces the versions and seed rules of the benefits it names). */
export async function loadCatalog(c, { request }) {
  const errs = validateCatalog(c);
  if (errs.length) throw new Error(`catalog invalid:\n  ${errs.join("\n  ")}`);
  const rows = catalogRows(c);
  const up = (table, body, key) => body.length && request(`/rest/v1/${table}?on_conflict=${key}`, { method: "POST", body, prefer: "resolution=merge-duplicates" });
  await up("cb_products", rows.products, "id");
  await up("cb_product_fees", rows.fees, "product_id,effective_from");
  await up("cb_benefits", rows.benefits, "id");
  const ids = rows.benefits.map((b) => `"${b.id}"`).join(",");
  if (ids) {
    await request(`/rest/v1/cb_benefit_versions?benefit_id=in.(${ids})`, { method: "DELETE" });
    await request(`/rest/v1/cb_rules?benefit_id=in.(${ids})&origin=eq.seed`, { method: "DELETE" });
  }
  if (rows.versions.length) await request("/rest/v1/cb_benefit_versions", { method: "POST", body: rows.versions });
  if (rows.rules.length) await request("/rest/v1/cb_rules", { method: "POST", body: rows.rules });
  return { products: rows.products.length, benefits: rows.benefits.length, versions: rows.versions.length, rules: rows.rules.length };
}

/** File a catalog as one proposal per product instead of loading it. */
export async function proposeCatalog(c, { request, foundBy = "seed", sources = [] }) {
  const errs = validateCatalog(c);
  if (errs.length) throw new Error(`catalog invalid:\n  ${errs.join("\n  ")}`);
  const body = c.products.map((p) => ({ kind: "add_product", title: `${p.issuer} ${p.name}`.slice(0, 200), diff: { products: [p] }, sources, found_by: foundBy }));
  await request("/rest/v1/cb_proposals", { method: "POST", body });
  return { proposals: body.length };
}

/** Write this installation's cards. Plaid accounts are linked by mask. */
export async function loadAccounts(f, { request }) {
  const accs = f.accounts || [];
  const masks = [...new Set(accs.flatMap((a) => a.plaid_masks || []))];
  const plaid = masks.length ? (await request(`/rest/v1/plaid_accounts?select=account_id,mask,type&type=eq.credit&mask=in.(${masks.join(",")})`)) || [] : [];
  const benefits = (await request("/rest/v1/cb_benefits?select=id,product_id,slug")) || [];
  const out = { accounts: 0, links: 0, missing_masks: [] };
  for (const a of accs) {
    await request("/rest/v1/cb_accounts?on_conflict=id", { method: "POST", prefer: "resolution=merge-duplicates", body: [{ id: a.id, nickname: a.nickname, holder: a.holder || null, purpose: a.purpose || null, status: a.status || "active", opened_on: a.opened_on || null, closed_on: a.closed_on || null }] });
    out.accounts++;
    await request(`/rest/v1/cb_account_products?account_id=eq.${encodeURIComponent(a.id)}`, { method: "DELETE" });
    if (a.products?.length) await request("/rest/v1/cb_account_products", { method: "POST", body: a.products.map((p) => ({ account_id: a.id, product_id: p.product_id, effective_from: p.from, effective_to: p.to || null })) });
    await request(`/rest/v1/cb_account_links?account_id=eq.${encodeURIComponent(a.id)}`, { method: "DELETE" });
    const links = [];
    for (const m of a.plaid_masks || []) {
      const hits = plaid.filter((p) => p.mask === m);
      if (!hits.length) out.missing_masks.push(`${a.id}:${m}`);
      for (const h of hits) links.push({ account_id: a.id, plaid_account_id: h.account_id, effective_from: "2000-01-01" });
    }
    if (links.length) { await request("/rest/v1/cb_account_links", { method: "POST", body: links }); out.links += links.length; }
    await request(`/rest/v1/cb_cardholders?account_id=eq.${encodeURIComponent(a.id)}`, { method: "DELETE" });
    if (a.cardholders?.length) await request("/rest/v1/cb_cardholders", { method: "POST", body: a.cardholders.map((h) => ({ account_id: a.id, mask: h.mask, holder: h.holder || null, role: h.role || "primary" })) });
    const settings = [];
    const pids = new Set((a.products || []).map((p) => p.product_id));
    for (const [slug, s] of Object.entries(a.benefits || {})) {
      const b = benefits.find((x) => x.slug === slug && pids.has(x.product_id));
      if (!b) { (out.unknown_benefits ||= []).push(`${a.id}:${slug}`); continue; }
      settings.push({ account_id: a.id, benefit_id: b.id, enrolled_on: s.enrolled_on || null, opted_out: !!s.opted_out, opted_out_reason: s.opted_out_reason || null, usage_plan: s.usage_plan || null, counts_toward_score: s.counts_toward_score !== false, cardmember_anchor: s.cardmember_anchor || null, alias: s.alias || null, updated_at: new Date().toISOString() });
    }
    if (settings.length) await request("/rest/v1/cb_account_benefits?on_conflict=account_id,benefit_id", { method: "POST", body: settings, prefer: "resolution=merge-duplicates" });
  }
  return out;
}
