// ask-miss — how often Jori asks the owner something its own records already
// answer (harness W10f). Nightly, off the live path: each question that
// reached the owner yesterday is replayed through the speak gate AS OF the
// moment it was sent (bin/speak-gate.mjs with as_of), as a proactive message
// so the self-resolve check runs even on a reply. A "resolve" verdict means the
// answer was on file then: a miss. Target: under 10% per asker.
//
// Picking which messages hold a question is structure, not meaning: a "?"
// outside links and code. Over-picking costs a replay, never a wrong count:
// the gate itself decides whether the message asks anything.

export const MISS = Object.freeze({ per_night: 6, max_age_h: 36 });

const strip = (s) => String(s || "")
  .replace(/https?:\/\/\S+/g, " ") // lang-regex-ok: URL syntax
  .replace(/`[^`]*`/g, " "); // lang-regex-ok: code spans
export const hasQuestionMark = (s) => strip(s).includes("?");

/**
 * Assistant messages → replay candidates, spread across askers (sender or
 * channel) round-robin, at most `n`. A reply is marked with the user message it
 * answers (reply_to, or a user message in the same conversation 15 min before).
 */
export function pick(rows, { n = MISS.per_night } = {}) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const byConv = new Map();
  for (const r of rows) { const k = r.conversation_id || r.channel; if (!byConv.has(k)) byConv.set(k, []); byConv.get(k).push(r); }
  const cands = [];
  for (const list of byConv.values()) {
    list.sort((a, b) => a.created_at.localeCompare(b.created_at));
    list.forEach((m, i) => {
      if (m.role !== "assistant" || !hasQuestionMark(m.content)) return;
      let replyText = null;
      if (m.reply_to && byId.get(m.reply_to)?.role === "user") replyText = byId.get(m.reply_to).content;
      else { const p = list[i - 1]; if (p && p.role === "user" && Date.parse(m.created_at) - Date.parse(p.created_at) < 15 * 60e3) replyText = p.content; }
      cands.push({ m, replyText, asker: askerOf(m, replyText) });
    });
  }
  const groups = new Map();
  for (const c of cands) { if (!groups.has(c.asker)) groups.set(c.asker, []); groups.get(c.asker).push(c); }
  const out = [];
  const queues = [...groups.values()];
  while (out.length < n && queues.some((q) => q.length)) for (const q of queues) { if (q.length && out.length < n) out.push(q.shift()); }
  return out;
}

export function askerOf(m, replyText) {
  if (replyText) return "chat-reply";
  if (m.sender && m.sender !== "jori") return `role:${m.sender}`;
  return `channel:${m.channel || "?"}`;
}

/** The speak-gate input for a replay as of the message's own time. */
export function gateInput(c) {
  const m = c.m;
  return {
    message: m.content, intent: (m.metadata && (m.metadata.intent || m.metadata.question_id)) || `${m.channel}`,
    sender: m.sender, channel: m.channel, kind: "proactive", reply_to_text: c.replyText || null,
    as_of: new Date(Date.parse(m.created_at) - 1000).toISOString(), replay_id: m.id,
  };
}

export const isMiss = (r) => r && r.verdict === "resolve";

/** Rows of the last days → per-asker counts and miss share (errors left out of the denominator). */
export function stats(rows) {
  const by = {};
  for (const r of rows) {
    const k = r.asker || "?";
    by[k] = by[k] || { replayed: 0, misses: 0, errors: 0 };
    if (r.verdict === "error" || !r.verdict) { by[k].errors++; continue; }
    by[k].replayed++;
    if (r.verdict === "resolve") by[k].misses++;
  }
  let replayed = 0, misses = 0;
  for (const v of Object.values(by)) { v.miss_rate = v.replayed ? Math.round((v.misses / v.replayed) * 1000) / 10 : null; replayed += v.replayed; misses += v.misses; }
  return { replayed, misses, miss_rate: replayed ? Math.round((misses / replayed) * 1000) / 10 : null, by_asker: by };
}
