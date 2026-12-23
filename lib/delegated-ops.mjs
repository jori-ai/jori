// delegated-ops.mjs — the user's standing "that is someone else's job" rules,
// checked before a machine-written item is put in front of them.
//
// Some routine work is handled by someone else, automatically, and the user
// has said so: Jori must never turn it into a to-do, a proposal, a ping or an
// idea for them, nor ask who covers it. The rules themselves are the
// installation's (agent/local/config/delegated-ops.json, never in the kernel):
//
//   { "rules": [ { "id": "<slug>", "rule": "<what is someone else's, in plain words>",
//                  "still_theirs": "<what stays the user's even then>",
//                  "said": "<the user's words, with the date>", "wiki": "<page id>" } ] }
//
// Why code and not only the playbooks: the playbooks already said such items
// were not tasks, and a nightly job still added one and a ping still went out.
// The writers that put things in front of the user ask here first and refuse a
// match: `projects task add` (a task or a wait the user did not ask for),
// `hum-ideas-append` (Rule 15) and `p1-task add`.
//
// Whether an item falls under a rule is a question of meaning, so a model
// answers it (tool-less, lib/jev-claude.mjs), never a pattern match. Fail-open:
// no rules, no model, a bad answer → nothing is refused, and the result says
// `checked: false` so the caller can report it.

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { localConfig } = require("./instance.cjs");
const { installTools } = require("./root.cjs");

const LOG = () => process.env.DELEGATED_OPS_LOG || path.join(installTools(), "data", "delegated-ops-log.jsonl");
const clip = (s, n) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; }; // lang-regex-ok: whitespace collapse, no meaning decided

/** The installation's rules ([] when it has none). */
export function loadRules() {
  if (process.env.DELEGATED_OPS_RULES) {
    try { return JSON.parse(process.env.DELEGATED_OPS_RULES).rules || []; } catch { return []; }
  }
  const cfg = localConfig("delegated-ops", { rules: [] });
  return (Array.isArray(cfg.rules) ? cfg.rules : []).filter((r) => r && r.id && r.rule);
}

export function promptFor(rules, items) {
  const rl = rules.map((r) => `- ${r.id}: ${r.rule}${r.still_theirs ? ` Still the user's, even then: ${r.still_theirs}` : ""}${r.said ? ` (The user's words: ${r.said})` : ""}`).join("\n");
  const il = items.map((x, i) => `[${i + 1}] "${clip(x.text, 1500)}"`).join("\n");
  return `The user's AI assistant is about to put the items below in front of the user: a to-do on their list, a proposal, a ping or an idea. The user has standing rules that some routine work is handled by someone else and never needs them, so it must not become a to-do, proposal, ping or idea for them, and the assistant must not ask who covers it.

Rules:
${rl}

Items:
${il}

For each item, decide whether it is routine work that one of the rules hands to someone else. Confirming, checking or arranging who covers, handles or is scheduled for that routine work also falls under the rule, and so does the routine work falling while the user is away or travelling. An item that raises a real problem or a decision the rule leaves with the user (the "still the user's" part) does not fall under the rule. An item about a different place, person or kind of work does not fall under it.

Reply with JSON only, one entry per item, "n" being the item's number in brackets: {"items": [{"n": 1, "rule": "<rule id, or none>", "why": "<one short sentence>"}]}`;
}

function log(row) {
  try { fs.appendFileSync(LOG(), JSON.stringify({ ts: new Date().toISOString(), ...row }) + "\n"); } catch { /* the log is a record, never a gate */ }
}

/**
 * Judge items against the rules.
 * @param {{id: string, text: string}[]} items
 * @returns {Promise<{checked: boolean, reason?: string, matches: Object<string, {rule: string, why: string|null, wiki: string|null, said: string|null}>}>}
 */
export async function checkDelegated(items, { caller = "unknown", timeoutMs = 60000, run } = {}) {
  const rules = loadRules();
  const list = (items || []).filter((x) => x && x.id && String(x.text || "").trim());
  if (!rules.length || !list.length || process.env.DELEGATED_OPS_OFF === "1") {
    return { checked: true, reason: rules.length ? "no items" : "no rules", matches: {} };
  }
  const ids = new Set(rules.map((r) => r.id));
  let out = "", error = null;
  try {
    const runner = run || (async (o) => (await import("./jev-claude.mjs")).runToollessDetailed(o));
    const { MODELS } = require("./models.cjs");
    ({ out, error } = await runner({ model: MODELS.sonnet, prompt: promptFor(rules, list), timeoutMs }));
  } catch (e) { error = { kind: "spawn_error", message: e.message }; }
  if (error) {
    log({ caller, checked: false, reason: `model: ${error.kind}`, items: list.map((x) => x.id) });
    return { checked: false, reason: `fail-open: ${error.kind}`, matches: {} };
  }
  let j = null;
  try { j = (await import("./extract-json.mjs")).extractJsonObject(out); } catch { j = null; }
  if (!j || !Array.isArray(j.items)) {
    log({ caller, checked: false, reason: "unparseable", items: list.map((x) => x.id) });
    return { checked: false, reason: "fail-open: unparseable answer", matches: {} };
  }
  const matches = {};
  for (const a of j.items) {
    // The model answers by the item's number (ids written by jobs are not safe to echo back).
    const item = a && Number.isInteger(Number(a.n)) ? list[Number(a.n) - 1] : null;
    if (!item || !ids.has(a.rule)) continue;
    const r = rules.find((x) => x.id === a.rule);
    matches[item.id] = { rule: r.id, why: typeof a.why === "string" ? clip(a.why, 300) : null, wiki: r.wiki || null, said: r.said || null };
  }
  log({ caller, checked: true, items: list.map((x) => ({ id: x.id, text: clip(x.text, 200) })), matches });
  return { checked: true, matches };
}

/** One line telling the writer why the item was refused. */
export function refusal(m) {
  return `standing rule ${m.rule}: this is someone else's job and never needs the user${m.said ? ` (${m.said})` : ""}${m.wiki ? `; wiki ${m.wiki}` : ""}. ${m.why || ""} Do not add it as a task, proposal, ping or idea, and do not ask who covers it.`.trim();
}
