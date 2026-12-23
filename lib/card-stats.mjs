// card-stats — how the tap-to-answer cards and decision cards are doing, in numbers.
//
// Per card kind over a window: how many were built, how many were kept back
// before the speak gate (already answered, or held before and unchanged), what
// the gate did with the rest, how many reached the user, and how many the user
// answered (a tap on an option, or their own words threaded to the card).
//
// Read-only. Sources, each optional (a missing one counts as nothing):
//   data/card-events.jsonl    `suppressed` lines (outcome, by): cards stopped before the gate
//                             (lib/card_holds.py, and any pre-card check that writes the
//                             same shape: {ts, kind, ref, outcome: "suppressed", by, reason?})
//   data/speak-gate-log.jsonl the gate's verdict on every card it judged (intent
//                             `choice:<kind>`, or `decision:ask` for decision cards)
//   jori_messages             the cards that were written to the chat (metadata.choices,
//                             with its kind) and the user's replies to them
//
// built = cards kept back (each counted once) + gate judgments. A gate error is delivered as written, so it
// counts as sent by the gate. `sent` is from the chat itself (what the user could see).

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const HELD = new Set(["resolve", "drop", "digest"]);

/** The card kind a speak-gate log intent is about, or null when it is not a card. */
export function kindOfIntent(intent) {
  const s = String(intent || "");
  if (s.startsWith("choice:")) return s.slice("choice:".length) || null;
  if (s === "decision:ask") return "decision";
  return null;
}

export function readJsonl(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
}

const blank = () => ({ built: 0, kept_back: 0, kept_back_by: {}, judged: 0, gate: {}, gate_held: 0, sent: 0, answered: 0, tapped: 0, typed: 0 });

/**
 * Count. All inputs are plain arrays; rows outside [since, until) are ignored.
 * @param {{gateRows?: object[], eventRows?: object[], cards?: {id, created_at, kind, labels?: string[]}[],
 *   replies?: {reply_to, role, content}[], since: string|Date, until?: string|Date}} o
 */
export function cardStats({ gateRows = [], eventRows = [], cards = [], replies = [], since, until = new Date() }) {
  const t0 = Date.parse(since instanceof Date ? since.toISOString() : since);
  const t1 = Date.parse(until instanceof Date ? until.toISOString() : until);
  const inWindow = (ts) => { const t = Date.parse(ts); return Number.isFinite(t) && t >= t0 && t < t1; };
  const by = {};
  const row = (k) => (by[k] ||= blank());

  // A card kept back is counted once however many cycles stopped it (segment-ask
  // re-checks a stop every half hour): distinct kind + ref + reason-source.
  const seen = new Set();
  for (const e of eventRows) {
    if (e.outcome !== "suppressed" || !e.kind || !inWindow(e.ts)) continue;
    const k = `${e.kind}|${e.ref ?? `#${seen.size}`}|${e.by || "unknown"}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const r = row(e.kind);
    r.kept_back += 1;
    r.kept_back_by[e.by || "unknown"] = (r.kept_back_by[e.by || "unknown"] || 0) + 1;
  }
  for (const g of gateRows) {
    const k = kindOfIntent(g.intent);
    if (!k || !inWindow(g.ts)) continue;
    const r = row(k);
    const v = String(g.verdict || "error");
    r.judged += 1;
    r.gate[v] = (r.gate[v] || 0) + 1;
    if (HELD.has(v)) r.gate_held += 1;
  }
  const answeredBy = new Map();
  for (const rp of replies) {
    if (rp.role !== "user" || !rp.reply_to) continue;
    const id = String(rp.reply_to);
    if (!answeredBy.has(id)) answeredBy.set(id, rp);
  }
  for (const c of cards) {
    if (!c.kind || !inWindow(c.created_at)) continue;
    const r = row(c.kind);
    r.sent += 1;
    const a = answeredBy.get(String(c.id));
    if (!a) continue;
    r.answered += 1;
    const said = String(a.content || "").trim();
    if ((c.labels || []).includes(said)) r.tapped += 1; else r.typed += 1;
  }
  const total = blank();
  for (const r of Object.values(by)) {
    r.built = r.kept_back + r.judged;
    for (const k of ["built", "kept_back", "judged", "gate_held", "sent", "answered", "tapped", "typed"]) total[k] += r[k];
    for (const [k, n] of Object.entries(r.gate)) total.gate[k] = (total.gate[k] || 0) + n;
    for (const [k, n] of Object.entries(r.kept_back_by)) total.kept_back_by[k] = (total.kept_back_by[k] || 0) + n;
  }
  return { since: new Date(t0).toISOString(), until: new Date(t1).toISOString(), kinds: by, total };
}

const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : "-");

/** A plain table for a terminal or a review note. */
export function formatStats(s) {
  const lines = [`Cards ${s.since.slice(0, 10)} to ${s.until.slice(0, 10)}`, ""];
  const head = ["kind", "built", "kept back", "judged", "held by gate", "sent", "answered"];
  const rows = Object.entries(s.kinds).sort((a, b) => b[1].built - a[1].built || b[1].sent - a[1].sent)
    .map(([k, r]) => [k, r.built, r.kept_back, r.judged, `${r.gate_held} (${pct(r.gate_held, r.judged)})`, r.sent, `${r.answered} (${pct(r.answered, r.sent)})`]);
  rows.push(["total", s.total.built, s.total.kept_back, s.total.judged, `${s.total.gate_held} (${pct(s.total.gate_held, s.total.judged)})`, s.total.sent, `${s.total.answered} (${pct(s.total.answered, s.total.sent)})`]);
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const fmt = (r) => r.map((c, i) => (i === 0 ? String(c).padEnd(w[i]) : String(c).padStart(w[i]))).join("  ");
  lines.push(fmt(head), ...rows.map(fmt), "");
  for (const [k, r] of Object.entries(s.kinds)) {
    const gate = Object.entries(r.gate).map(([v, n]) => `${v} ${n}`).join(", ");
    const kept = Object.entries(r.kept_back_by).map(([v, n]) => `${v} ${n}`).join(", ");
    if (gate || kept) lines.push(`${k}: gate ${gate || "none"}${kept ? `; kept back: ${kept}` : ""}${r.answered ? `; answered ${r.tapped} by tap, ${r.typed} typed` : ""}`);
  }
  return lines.join("\n");
}

/** Cards written to the chat since `since`, with their kind and option labels, and the replies to them. */
export async function fetchCards(since) {
  const rest = require(path.join(path.dirname(new URL(import.meta.url).pathname), "supabase-rest.js"));
  const rows = await rest.requestAll(`/rest/v1/jori_messages?select=id,created_at,metadata&role=eq.assistant&metadata=not.is.null`
    + `&created_at=gte.${encodeURIComponent(since)}&order=created_at.asc`, { maxRows: 20000 });
  const cards = [];
  for (const r of rows || []) {
    let p = r.metadata && r.metadata.choices;
    if (!p) continue;
    if (typeof p === "string") { try { p = JSON.parse(p); } catch { continue; } }
    if (!p || !p.kind) continue;
    const labels = (p.options || []).flatMap((o) => [o.label, o.value]).filter(Boolean);
    cards.push({ id: r.id, created_at: r.created_at, kind: p.kind, labels });
  }
  const replies = [];
  for (let i = 0; i < cards.length; i += 100) {
    const ids = cards.slice(i, i + 100).map((c) => c.id).join(",");
    const rs = await rest.request(`/rest/v1/jori_messages?select=reply_to,role,content,created_at&role=eq.user&reply_to=in.(${ids})&order=created_at.asc`);
    replies.push(...(rs || []));
  }
  return { cards, replies };
}
