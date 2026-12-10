// periods.mjs — the period math of the card-benefits plugin. Pure: dates in,
// windows out. Every date is a 'YYYY-MM-DD' string (a calendar day; the
// issuers count days, not instants).
//
//   windowAt(version, day, anchor)       the period window containing `day`
//   periodsFor({ version(s), held, from, to, anchor, enrolledOn })
//                                         every period between from and to,
//                                         with what it entitles and its last safe day
//
// Rules (design §4):
// - A benefit version in force on ANY day of a period entitles the whole
//   period's amount. When two versions overlap one period, the later one wins
//   (new terms start that period).
// - A period counts only if we held the card (with this product) on some day
//   of it; earlier and later periods are not produced at all, so they can
//   never read as "missed".
// - The cardmember year runs from an anchor month/day (the annual fee's
//   posting date, else the open date). Feb 29 anchors fall back to Feb 28 in
//   other years.

const DAY = 86400000;

export const toDate = (s) => new Date(`${s}T00:00:00Z`);
export const ymd = (d) => d.toISOString().slice(0, 10);
export const addDays = (s, n) => ymd(new Date(toDate(s).getTime() + n * DAY));
export const daysBetween = (a, b) => Math.round((toDate(b) - toDate(a)) / DAY);
const lastOfMonth = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); // m: 0-based
const mk = (y, m, d) => ymd(new Date(Date.UTC(y, m, Math.min(d, lastOfMonth(y, m)))));
const minDay = (a, b) => (a <= b ? a : b);
const maxDay = (a, b) => (a >= b ? a : b);

/** The anniversary of `anchor` (YYYY-MM-DD or MM-DD) in year y. */
function anniversary(anchor, y) {
  const [m, d] = String(anchor).slice(-5).split("-").map(Number);
  return mk(y, m - 1, d);
}

/**
 * The window of a period type containing `day`.
 * @returns {{start: string, end: string}}
 */
export function windowAt(version, day, anchor = null) {
  const d = toDate(day);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  switch (version.period_type) {
    case "monthly":
      return { start: mk(y, m, 1), end: mk(y, m, 31) };
    case "quarterly": {
      const q = Math.floor(m / 3) * 3;
      return { start: mk(y, q, 1), end: mk(y, q + 2, 31) };
    }
    case "semiannual": {
      const h = m < 6 ? 0 : 6;
      return { start: mk(y, h, 1), end: mk(y, h + 5, 31) };
    }
    case "annual_calendar":
      return { start: `${y}-01-01`, end: `${y}-12-31` };
    case "cardmember_year": {
      if (!anchor) throw new Error("cardmember_year needs an anchor");
      let start = anniversary(anchor, y);
      if (start > day) start = anniversary(anchor, y - 1);
      const sy = toDate(start).getUTCFullYear();
      return { start, end: addDays(anniversary(anchor, sy + 1), -1) };
    }
    case "every_n_years": {
      const n = version.period_n || 4;
      const base = anchor || version.effective_from;
      const by = toDate(base).getUTCFullYear();
      let k = Math.floor((y - by) / n);
      let start = anniversary(base, by + k * n);
      if (start > day) { k -= 1; start = anniversary(base, by + k * n); }
      return { start, end: addDays(anniversary(base, by + (k + 1) * n), -1) };
    }
    case "one_time":
      return { start: version.effective_from, end: version.effective_to || "9999-12-31" };
    default:
      throw new Error(`unknown period_type ${version.period_type}`);
  }
}

/** Amount a version entitles for the period starting `start` (the schedule wins by month "1".."12"). */
export function amountFor(version, start) {
  const month = String(toDate(start).getUTCMonth() + 1);
  const s = version.schedule || null;
  if (s && s[month] !== undefined) return Number(s[month]);
  return Number(version.amount);
}

const overlaps = (aStart, aEnd, bStart, bEnd) => aStart <= (bEnd || "9999-12-31") && (aEnd || "9999-12-31") >= bStart;

/**
 * Every period of a benefit on one account between `from` and `to`.
 *
 * @param {object}   a
 * @param {object[]} a.versions   cb_benefit_versions rows of ONE benefit (any order)
 * @param {{from: string, to: string|null}[]} a.held  when we held the card with this product
 * @param {string}   a.from       first day of interest
 * @param {string}   a.to         last day of interest
 * @param {string}   [a.anchor]   cardmember-year / every-n-years anchor
 * @returns {{start, end, version, entitled, unit, last_safe_day}[]}
 */
export function periodsFor({ versions, held, from, to, anchor = null }) {
  const vs = [...versions].sort((x, y) => (x.effective_from < y.effective_from ? -1 : 1));
  if (!vs.length || !held?.length) return [];
  const out = [];
  const seen = new Set();
  for (const v of vs) {
    const vFrom = maxDay(v.effective_from, from);
    const vTo = minDay(v.effective_to || "9999-12-31", to);
    if (vFrom > vTo) continue;
    let day = vFrom;
    let guard = 0;
    while (day <= vTo && guard++ < 2000) {
      const w = windowAt(v, day, anchor);
      if (!seen.has(w.start) && held.some((h) => overlaps(w.start, w.end, h.from, h.to))) {
        // The latest version in force on any day of this window sets its terms.
        const inForce = vs.filter((x) => overlaps(w.start, w.end, x.effective_from, x.effective_to));
        const chosen = inForce[inForce.length - 1];
        seen.add(w.start);
        const safe = Number(chosen.safe_use_days ?? 3);
        out.push({
          start: w.start,
          end: w.end,
          version: chosen,
          entitled: amountFor(chosen, w.start),
          unit: chosen.unit || "usd",
          last_safe_day: addDays(w.end, -safe),
        });
      }
      if (w.end >= "9999-12-31") break;
      day = addDays(w.end, 1);
    }
  }
  return out.sort((a, b) => (a.start < b.start ? -1 : 1));
}

/** The period (from a periodsFor list) a day falls in, or null. */
export function periodOf(periods, day) {
  return periods.find((p) => p.start <= day && day <= p.end) || null;
}
