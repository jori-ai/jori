"use strict";
// property-reconcile — how several opinions of a property's value become ONE figure,
// under an installation's valuation policy (bin/property-values reads it from the
// `policy` key of agent/local/config/property-values.json; with no policy the older
// median rule in that tool applies unchanged).
//
// THE POLICY (an installation's own rule, set in its config): a model that does not agree
// with the reference within a tolerance is dropped, and a recent arm's-length purchase is
// anchored on the price paid unless both models agree it has moved. So:
//
//   1. A model whose own range is wider than 80% of its estimate is not an opinion (that
//      rule lives in property-values, which flags it `low_confidence` before we see it).
//   2. The REFERENCE source (Zillow) is the one the others are checked against. Another
//      model that is more than `agree_within` (10%) away from it is LEFT OUT. With no
//      reference figure there is nothing to check against: the model stands, and says so.
//   3. What is left is the models' median (the mean of two).
//   4. A purchase within `anchor_years` (2) of the valuation date is held at the PRICE PAID,
//      unless BOTH models survived step 2 (so they agree with each other) AND their figure
//      sits more than `agree_within` from the price paid. One model alone, or two that are
//      near the price anyway, does not show that the value has moved.
//   5. A RENT CHECK is a third opinion, shown beside the figure and never added to it:
//      net income ÷ a cap rate, only where a clean net income is on file for the holding.
//
// Everything is arithmetic over numbers already held; no model reads any language here.
// A "unit" below is whatever one purchase price covers: a parcel bought on its own, or
// several parcels bought in one closing whose price is only known as a total.

const DAY = 86400000;
const num = (v) => { if (v === null || v === undefined || v === "") return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const usd = (n) => `$${Math.round(Number(n)).toLocaleString("en-US")}`;
// one decimal when it is not whole, so "10.5%" is never printed as the "10%" it is being compared to
const pctOf = (x) => { const v = Math.round(Math.abs(x) * 1000) / 10; return `${Number.isInteger(v) ? v : v.toFixed(1)}%`; };
const NAMES = { zillow: "Zillow", rentcast: "RentCast", purchase: "the purchase price" };
const nameOf = (s) => NAMES[s] || s;
const fmtDate = (d) => new Date(`${String(d).slice(0, 10)}T00:00:00Z`)
  .toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const yearsBetween = (a, b) => (Date.parse(`${String(b).slice(0, 10)}T00:00:00Z`) - Date.parse(`${String(a).slice(0, 10)}T00:00:00Z`)) / (DAY * 365.25);
const sum = (arr, f) => arr.reduce((s, x) => s + (Number(f(x)) || 0), 0);
const label = (id) => String(id).replace(/_/g, " "); // lang-regex-ok: formatting a machine id for display

/** The policy with its defaults, or null when none is configured (older rule applies). */
function normalizePolicy(p) {
  if (!p || typeof p !== "object") return null;
  return {
    reference_source: p.reference_source || "zillow",
    agree_within: num(p.agree_within) ?? 0.1,
    anchor_years: num(p.anchor_years) ?? 2,
    rent_cap_rate: num(p.rent_cap_rate) ?? 0.09,
  };
}

const median = (vals) => {
  if (!vals.length) return null;
  const v = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : Math.round((v[mid - 1] + v[mid]) / 2);
};

/** One parcel's models after steps 1-3: which counted, which were left out, and the figure. */
function parcelModels(sources, policy) {
  const credible = (sources || []).filter((x) => !x.low_confidence && num(x.estimate));
  const wide = (sources || []).filter((x) => x.low_confidence && num(x.estimate))
    .map((x) => ({ source: x.source, estimate: Number(x.estimate) }));
  const ref = credible.find((x) => x.source === policy.reference_source) || null;
  const kept = [];
  const dropped = [];
  for (const s of credible) {
    if (!ref || s === ref) { kept.push(s); continue; }
    const off = (Number(s.estimate) - Number(ref.estimate)) / Number(ref.estimate);
    if (Math.abs(off) > policy.agree_within) dropped.push({ source: s.source, estimate: Number(s.estimate), reference: Number(ref.estimate), off });
    else kept.push(s);
  }
  const models = kept.map((x) => ({ source: x.source, estimate: Number(x.estimate) }));
  return {
    value: median(models.map((m) => m.estimate)),
    models, dropped, wide,
    // credible figures exist but none is the reference, so none could be checked against it
    unchecked: !ref && models.length > 0,
  };
}

function modelStatements(per, policy) {
  const out = [];
  // models left out for disagreeing with the reference, summed over the unit's parcels
  const bySource = {};
  for (const p of per) for (const d of p.dropped) {
    const b = (bySource[d.source] = bySource[d.source] || { est: 0, ref: 0 });
    b.est += d.estimate; b.ref += d.reference;
  }
  for (const [src, b] of Object.entries(bySource)) {
    const off = (b.est - b.ref) / b.ref;
    out.push(`${nameOf(src)} ${usd(b.est)} is ${pctOf(off)} ${off < 0 ? "below" : "above"} ${nameOf(policy.reference_source)} ${usd(b.ref)}, more than the ${pctOf(policy.agree_within)} the two may differ, so it is left out.`);
  }
  const wideSrc = [...new Set(per.flatMap((p) => p.wide.map((w) => w.source)))];
  for (const src of wideSrc) out.push(`${nameOf(src)}'s own range was wider than 80% of its estimate, so it is left out.`);
  if (per.some((p) => p.unchecked)) {
    const only = [...new Set(per.flatMap((p) => p.models.map((m) => m.source)))];
    out.push(`Only ${only.map(nameOf).join(" and ")} has a figure, so there is nothing to check it against.`);
  }
  return out;
}

/**
 * One unit: parcels = [{ id, sources }], paid = price paid for the whole unit (or null),
 * acquiredOn = its closing date (or null). Returns the unit's figure, basis and notes.
 */
function valueUnit({ parcels, paid, acquiredOn }, policy, asOfDate) {
  const per = parcels.map((p) => ({ id: p.id, ...parcelModels(p.sources, policy) }));
  const haveAll = per.every((p) => p.value != null);
  const modelValue = haveAll ? sum(per, (p) => p.value) : null;
  const bothModels = per.length > 0 && per.every((p) => p.models.length >= 2);
  const paidN = num(paid);
  const recent = paidN && acquiredOn && yearsBetween(acquiredOn, asOfDate) <= policy.anchor_years;
  const statements = modelStatements(per, policy);
  const modelsLine = per.length && haveAll
    ? per.length === 1
      ? per[0].models.map((m) => `${nameOf(m.source)} ${usd(m.estimate)}`).join(", ")
      : [...new Set(per.flatMap((p) => p.models.map((m) => m.source)))].map((src) => {
        const rows = per.map((p) => p.models.find((m) => m.source === src));
        return rows.every(Boolean) ? `${nameOf(src)} ${usd(sum(rows, (m) => m.estimate))}` : null;
      }).filter(Boolean).join(", ")
    : "";
  const contributorsOf = () => [...new Set(per.flatMap((p) => p.models.map((m) => m.source)))];
  const basisOf = () => (per.length === 1
    ? (per[0].models.length >= 2 ? `median_of_${per[0].models.length}` : `${per[0].models[0].source}_only`)
    : "sum_of_parcels");

  if (recent) {
    if (haveAll && bothModels && Math.abs(modelValue - paidN) / paidN > policy.agree_within) {
      const move = (modelValue - paidN) / paidN;
      return {
        per, value: modelValue, basis: basisOf(), contributors: contributorsOf(), anchored: false, statements,
        note: `${modelsLine}, which agree with each other. That is ${pctOf(move)} ${move < 0 ? "below" : "above"} the ${usd(paidN)} paid (${fmtDate(acquiredOn)}), so the models are trusted over the price paid.`,
      };
    }
    const why = haveAll && bothModels
      ? `The two models' figure is within ${pctOf(policy.agree_within)} of it, so they do not show it has moved.`
      : "The models do not both show it has moved.";
    const seen = haveAll && modelsLine
      ? ` ${modelsLine}${per.every((p) => p.models.length === 1) ? "" : `; their median is ${usd(modelValue)}`}, ${pctOf((modelValue - paidN) / paidN)} ${modelValue < paidN ? "below" : "above"} the price paid.`
      : "";
    return {
      per, value: paidN, basis: "purchase_price", contributors: ["purchase"], anchored: true, statements,
      note: `Held at the ${usd(paidN)} price paid (bought ${fmtDate(acquiredOn)}). ${why}${seen}`,
    };
  }
  if (haveAll) {
    return { per, value: modelValue, basis: basisOf(), contributors: contributorsOf(), anchored: false, statements, note: null };
  }
  if (paidN) {
    return { per, value: paidN, basis: "purchase_price", contributors: ["purchase"], anchored: true, statements, note: "No credible estimate, so it is held at cost." };
  }
  const any = per.flatMap((p) => p.wide.map((w) => w.estimate));
  return any.length
    ? { per, value: Math.max(...any), basis: "low_confidence_only", contributors: [], anchored: false, statements, note: "No credible source and no purchase price." }
    : { per, value: 0, basis: "none", contributors: [], anchored: false, statements, note: "No valuation at all." };
}

/** A third opinion from rent: net income ÷ cap rate. null when no clean net income is on file. */
function rentCheck(spec, figure, policy) {
  const income = num(spec && spec.net_income);
  if (!income || income <= 0) return null;
  const cap = num(spec.cap_rate) ?? policy.rent_cap_rate;
  const value = Math.round(income / cap);
  const vs = figure ? (value - figure) / figure : null;
  const disagrees = vs != null && Math.abs(vs) > policy.agree_within;
  const basis = spec.net_income_note ? ` (${spec.net_income_note})` : "";
  return {
    value, net_income: income, cap_rate: cap, vs_figure: vs, disagrees,
    note: `Rent check, a third opinion that does not move the figure: net income ${usd(income)}${basis} ÷ a ${pctOf(cap)} cap rate = ${usd(value)}`
      + `${vs == null ? "." : `, ${pctOf(vs)} ${vs < 0 ? "below" : "above"} the figure${disagrees ? `; it disagrees by more than ${pctOf(policy.agree_within)}.` : "."}`}`,
  };
}

/**
 * Every owned holding of the registry, valued under the policy.
 * `sourcesByParcel(id)` returns that parcel's latest opinions ({ source, estimate, low_confidence }).
 * Returns the legacy shape ({ holding, value, basis, contributors, parts, note }) plus
 * `treatment` (the sentences the net-worth email shows), `rent_check` and `rows`
 * (what to write to the reconciled table: one row per parcel, or one `holding:` row where a
 * single price covers several parcels).
 */
function valueHoldings(registry, sourcesByParcel, policy, asOfDate) {
  const owned = registry.parcels.filter((p) => p.owned);
  const totals = registry.holding_acquisition_totals || {};
  const byHolding = new Map();
  for (const p of owned) {
    if (!byHolding.has(p.holding)) byHolding.set(p.holding, []);
    byHolding.get(p.holding).push(p);
  }
  const out = [];
  for (const [holding, hp] of byHolding) {
    const total = totals[holding] || null;
    const own = hp.filter((p) => num(p.acquisition_price));
    const shared = hp.filter((p) => !num(p.acquisition_price));
    const units = [
      ...own.map((p) => ({ parcels: [p], paid: num(p.acquisition_price), acquiredOn: p.acquisition_date || null })),
      ...(shared.length ? [{ parcels: shared, paid: total ? num(total.total) : null, acquiredOn: (total && total.date) || shared[0].acquisition_date || null }] : []),
    ].map((u) => ({ ...u, parcels: u.parcels.map((p) => ({ id: p.id, name: p.label || label(p.id), sources: sourcesByParcel(p.id) })) }));

    const results = units.map((u) => ({ unit: u, ...valueUnit(u, policy, asOfDate) }));
    const value = sum(results, (r) => r.value);
    const multiUnit = results.length > 1;
    const rows = [];
    for (const r of results) {
      const ids = r.unit.parcels.map((p) => p.id);
      if (r.anchored && ids.length > 1) {
        const wholeHolding = ids.length === hp.length;
        rows.push({ parcel_id: wholeHolding ? `holding:${holding}` : ids[0], holding, value: r.value, basis: r.basis, contributors: r.contributors, note: r.note });
      } else {
        for (const p of r.per) {
          rows.push({
            parcel_id: p.id, holding,
            value: r.anchored ? r.value : p.value,
            basis: r.basis, contributors: r.contributors, note: r.note,
          });
        }
      }
    }

    const rc = rentCheck(registry.holdings && registry.holdings[holding] && registry.holdings[holding].rent_check, value, policy);
    const sentences = results.map((r) => {
      const head = multiUnit ? `${r.unit.parcels.map((p) => p.name).join(" + ")}: ` : "";
      return `${head}${[r.note, ...r.statements].filter(Boolean).join(" ")}`;
    }).filter((s) => s.trim());
    if (rc) sentences.push(rc.note);
    // a one-off correction the reader should be told about, for as long as it is news
    const notice = registry.holdings && registry.holdings[holding] && registry.holdings[holding].notice;
    if (notice && notice.text && (!notice.until || String(asOfDate) <= String(notice.until))) sentences.unshift(notice.text);

    out.push({
      holding, value,
      basis: results.length === 1 ? results[0].basis : "sum_of_parcels",
      contributors: [...new Set(results.flatMap((r) => r.contributors))],
      parts: results.flatMap((r) => r.per.map((p) => ({
        parcel: p.id, value: r.anchored ? null : p.value, basis: r.basis, contributors: r.contributors,
        models: p.models, left_out: p.dropped, range_too_wide: p.wide,
      }))),
      note: sentences.join(" ") || null,
      treatment: sentences.join(" ") || null,
      rent_check: rc,
      rows,
    });
  }
  return out;
}

module.exports = { normalizePolicy, parcelModels, valueUnit, valueHoldings, rentCheck, median };
