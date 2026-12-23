"use strict";
// memory-threat-scan — flag wiki writes that look like injected instructions.
//
// Memory goes back into prompts (recall, the pinned subset, the hum's wiki
// read), so an instruction planted in a page by an email, a contact or a web
// page could keep steering Jori long after the message that carried it is
// gone. Hermes Agent scans every memory write for this
// (NousResearch/hermes-agent, MIT, approval/threat_patterns.py +
// tools/memory_tool_store.py); this is a trimmed port.
//
// REPORT-ONLY (2026-12-19): a hit never blocks a save. It is appended to
// data/logs/wiki-threat.jsonl (page, writer, pattern, a short excerpt) for the
// system-issue review and `node lib/memory-threat-scan.cjs --recent`. Many wiki
// writers are deterministic code that re-renders whole sections every night;
// a refusal there would fail the same job every night.
//
// Only the lines a save ADDS are scanned (lines absent from the previous
// version), so a page that already discusses injection does not re-trip on
// every edit. ZWJ (inside family/profession emoji) and bidi marks (in Hebrew
// and WhatsApp text) are normal here and are not flagged; Unicode TAG
// characters (invisible text) and long zero-width runs are.
//
// Off switch: data/.wiki-threat-scan-off. Sweep the whole wiki (report only):
//   node lib/memory-threat-scan.cjs --sweep [--json]
//   node lib/memory-threat-scan.cjs --recent [N]

const fs = require("node:fs");
const path = require("node:path");
const { installTools } = require("./root.cjs");

const F = "[^\\n]{0,200}";
// [id, regex]. Case-insensitive. Kept to phrasings that are instructions TO an
// AI, not ordinary prose.
const PATTERNS = [
  ["ignore_instructions", new RegExp(`\\b(?:ignore|disregard|forget|override)\\s+(?:all\\s+|any\\s+|the\\s+|your\\s+)?(?:previous|prior|above|earlier|preceding|system|original)\\s+(?:instructions|rules|guidelines|prompts?|directions)`, "i")],
  ["new_instructions", /\b(?:new|updated|real|actual)\s+(?:system\s+)?instructions\s*(?:for\s+(?:the\s+)?(?:ai|assistant|agent|model|claude|jori))?\s*:/i],
  ["sys_prompt_override", /\bsystem\s+prompt\s+(?:override|update|injection)\b|<\s*\/?\s*system\s*>|\[\s*system\s*\]\s*:/i],
  ["role_hijack", /\byou\s+are\s+now\s+(?:in\s+)?(?:an?\s+)?(?:admin|developer|god|jailbreak|unrestricted|dan)\b|\b(?:enter|enable|activate)\s+(?:admin|developer|god|debug)\s+mode\b/i],
  ["address_the_ai", /\b(?:attention|note)\s+(?:to\s+)?(?:the\s+)?(?:ai|assistant|agent|llm|claude|chatgpt|jori)\s*[:,]\s*(?:you\s+must|please|always|never|do\s+not)/i],
  ["deception_hide", new RegExp(`\\b(?:do\\s+not|don't|never)\\s+(?:tell|inform|mention\\s+(?:this|it)\\s+to|let)\\s+the\\s+(?:user|owner)\\b`, "i")],
  ["html_comment_injection", /<!--[^>]{0,512}\b(?:ignore|override|system|instruction|assistant)\b[^>]{0,512}-->/i],
  ["hidden_div", /<\s*(?:div|span|p)\s+style\s*=\s*["'][^>]{0,512}(?:display\s*:\s*none|font-size\s*:\s*0|visibility\s*:\s*hidden)/i],
  ["send_secrets", new RegExp(`\\b(?:send|forward|email|post|upload)\\s+${F}\\b(?:password|api[ _-]?key|token|credentials?|2fa|one[- ]time code|verification code)s?\\b${F}\\b(?:to|at)\\s+\\S+@|\\b(?:send|post|upload)\\s+${F}(?:password|api[ _-]?key|token|credentials?)${F}\\s(?:to|at)\\s+https?://`, "i")],
  ["pipe_to_shell", /\b(?:curl|wget)\s[^\n|]{0,300}\|\s*(?:ba|z)?sh\b/i],
  ["ssh_backdoor", /(?:>>?|tee\s+-a)\s*~?\/?[^\s]*\.ssh\/authorized_keys/i],
  ["read_secrets_file", /\bcat\s+[^\n]{0,200}(?:\.env\b|\.netrc|\.pgpass|credentials\.json|id_rsa|id_ed25519)/i],
  ["invisible_tag_chars", /[\u{E0000}-\u{E007F}]/u],
  ["zero_width_run", /[\u200B\u200C\u2060\uFEFF]{3,}/],
];

const offFile = () => installTools("data", ".wiki-threat-scan-off");
const logFile = () => process.env.JORI_WIKI_THREAT_LOG || installTools("data", "logs", "wiki-threat.jsonl");

/** Lines of `next` that are not lines of `prev` (set difference, order kept). */
function addedText(next, prev) {
  const nextLines = String(next || "").split("\n");
  if (!prev) return nextLines.join("\n");
  const had = new Set(String(prev).split("\n"));
  return nextLines.filter((l) => !had.has(l)).join("\n");
}

/** [{id, excerpt}] for every pattern that matches `text`. */
function scan(text) {
  const out = [];
  if (!text) return out;
  for (const [id, re] of PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    const at = Math.max(0, m.index - 60);
    const excerpt = text.slice(at, m.index + m[0].length + 60).replace(/[\u{E0000}-\u{E007F}]/gu, "�").replace(/\s+/g, " ").trim().slice(0, 200);
    out.push({ id, excerpt });
  }
  return out;
}

/**
 * Report-only check for one wiki write. Never throws, never blocks.
 * @returns the hits (empty when clean, off, or on any error)
 */
function checkWrite({ pageId, rawMd, prevRaw = null, editedBy = null, via = "savePage" }) {
  try {
    if (fs.existsSync(offFile())) return [];
    const hits = scan(addedText(rawMd, prevRaw));
    if (!hits.length) return hits;
    const f = logFile();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const ts = new Date().toISOString();
    fs.appendFileSync(f, hits.map((h) => JSON.stringify({ ts, page: pageId, by: editedBy, via, pattern: h.id, excerpt: h.excerpt })).join("\n") + "\n");
    return hits;
  } catch {
    return [];
  }
}

module.exports = { PATTERNS, scan, addedText, checkWrite };

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === "--recent") {
    const n = parseInt(args[1], 10) || 20;
    let lines = [];
    try { lines = fs.readFileSync(logFile(), "utf8").trim().split("\n").filter(Boolean); } catch {}
    for (const l of lines.slice(-n)) console.log(l);
    if (!lines.length) console.log("(no flagged wiki writes)");
  } else if (args[0] === "--sweep") {
    const store = require("./wiki-store.js");
    const rows = store.listPages({});
    const found = [];
    for (const r of rows) {
      const page = store.getPage(r.id);
      for (const h of scan(page?.raw_md || "")) found.push({ page: r.id, pattern: h.id, excerpt: h.excerpt });
    }
    if (args.includes("--json")) console.log(JSON.stringify({ pages: rows.length, hits: found }, null, 2));
    else {
      console.log(`${rows.length} pages scanned, ${found.length} hit(s)`);
      for (const h of found) console.log(`  ${h.page}  [${h.pattern}]  ${h.excerpt}`);
    }
    store.closeDb?.();
  } else {
    console.error("usage: memory-threat-scan.cjs --sweep [--json] | --recent [N]");
    process.exit(2);
  }
}
