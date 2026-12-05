// memory-brief.mjs — a short, job-scoped slice of long-term memory that rides
// the dispatch of every background job (ops tiers, ephemeral forks), built in
// code and cached, so a job reads what it usually needs without a tool call.
//
// Why it exists (system/architecture.md § Memory brief). Before it, a
// background session carried Claude's whole auto-memory index (MEMORY.md,
// ~24 KB, ~8k tokens) on every turn, most of it unrelated to the job, and the
// jobs that needed memory still searched ad hoc. The brief replaces the index
// for background work: three short parts, each sent once per session and
// re-sent only when it changes.
//
//   answers  — what the user already answered in the last N days (the hum
//              question log), so a job does not ask again
//   projects — the live projects, one line each with the page id, so a job
//              reads the right page directly instead of searching for it
//   rules    — the standing feedback rules for this job's profile, one line
//              each (title + description), picked by the profile's queries
//              and ids from the wiki's own full-text index
//
// Selection is retrieval, not interpretation: the wiki's FTS index and fixed
// time windows choose what goes in; nothing here reads what the user meant
// (agent/CLAUDE.md Rule #0b). Text is cut to a character budget, never parsed.
//
// Consumers:
//   - agent/supervisor/index.mjs — the dispatch preamble (BriefInjector below):
//     a cached read on the hot path, a detached rebuild when stale, per-session
//     dedup of each part, reset on compaction and rotation.
//   - agent/scripts/lib/run-ephemeral-opus.sh — `bin/memory-brief render <job>`
//     prepended to the fork's prompt (a sync build when stale).
//   - Both turn Claude's auto-memory index off for that session only while the
//     brief is working (briefReady), so the index is never removed with
//     nothing in its place.
//
// Config: agent/config/memory-brief.json (generic defaults), merged with the
// installation's agent/local/config/memory-brief.json (localConfig).

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

function rootPath(rel) {
  try { return require("./root.cjs").installTools(rel); } catch { return path.join(ROOT, rel); }
}

export const DEFAULTS = {
  enabled: true,
  replace_auto_memory: true,
  max_chars: 4500,
  rules_max_chars: 1500,
  ttl_minutes: 30,
  ready_max_age_hours: 6,
  answers: { days: 14, max: 8, question_chars: 130, answer_chars: 200 },
  projects: { statuses: ["active", "upcoming"], max: 30, title_chars: 80 },
  rules: { max: 8, description_chars: 150, types: ["feedback"] },
  skip: [],
  default_profile: "general",
  profiles: {},
};

export function loadConfig({ kernelPath = path.join(ROOT, "agent/config/memory-brief.json"), local = true } = {}) {
  let kernel = {};
  try { kernel = JSON.parse(fs.readFileSync(kernelPath, "utf8")); } catch { /* defaults */ }
  let loc = {};
  if (local) {
    try { loc = require("./instance.cjs").localConfig("memory-brief", {}) || {}; } catch { /* none */ }
  }
  const merged = { ...DEFAULTS, ...kernel, ...loc };
  for (const k of ["answers", "projects", "rules"]) merged[k] = { ...DEFAULTS[k], ...(kernel[k] || {}), ...(loc[k] || {}) };
  // Profiles merge per profile: the installation can add ids/queries to a
  // kernel profile or add its own.
  const profiles = { ...(kernel.profiles || {}) };
  for (const [name, p] of Object.entries(loc.profiles || {})) {
    const base = profiles[name] || {};
    profiles[name] = {
      ...base, ...p,
      jobs: [...new Set([...(base.jobs || []), ...(p.jobs || [])])],
      queries: [...new Set([...(base.queries || []), ...(p.queries || [])])],
      ids: [...new Set([...(base.ids || []), ...(p.ids || [])])],
    };
  }
  merged.profiles = profiles;
  merged.skip = [...new Set([...(kernel.skip || []), ...(loc.skip || [])])];
  return merged;
}

// ---------------------------------------------------------------------------
// Dispatch source → job → profile. Sources are machine strings the dispatch
// paths set ("hum", "cron-flights-scan", "gmail:<messageId>", "hum:moment").

export function jobForSource(source) {
  let s = String(source || "").trim();
  if (!s) return null;
  if (s.startsWith("cron-")) s = s.slice(5);
  const colon = s.indexOf(":");
  if (colon > 0) s = s.slice(0, colon);
  return s || null;
}

function globMatch(pattern, name) {
  if (pattern === name) return true;
  if (!pattern.includes("*")) return false;
  const [pre, ...rest] = pattern.split("*");
  const post = rest[rest.length - 1] ?? "";
  return name.startsWith(pre) && name.endsWith(post) && name.length >= pre.length + post.length;
}

/** The profile name for a job, or null when the job gets no brief. */
export function profileForJob(job, cfg) {
  if (!job) return null;
  if ((cfg.skip || []).some((p) => globMatch(p, job))) return null;
  for (const [name, p] of Object.entries(cfg.profiles || {})) {
    if ((p.jobs || []).some((pat) => globMatch(pat, job))) return name;
  }
  return cfg.default_profile || null;
}

// ---------------------------------------------------------------------------
// Sources (injectable for tests).

function clip(s, n) {
  const t = String(s ?? "").replace(/\s+/g, " ").trim(); // lang-regex-ok: whitespace collapse, not a reading
  return t.length > n ? t.slice(0, Math.max(0, n - 1)).trimEnd() + "…" : t;
}

/** The user's answers from the hum question log, newest first, one per subject. */
export function readAnswers({ file = rootPath("data/hum-learnings.jsonl"), days = 14, now = Date.now() } = {}) {
  let raw = "";
  try { raw = fs.readFileSync(file, "utf8"); } catch { return []; }
  const since = now - days * 86_400_000;
  const bySubject = new Map();
  for (const line of raw.split("\n")) {
    if (!line) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    const at = Date.parse(o.answered_at || o.asked_at || "");
    if (!Number.isFinite(at) || at < since) continue;
    if (!o.answer || !String(o.answer).trim()) continue;
    const key = o.subject || o.memory_hook || o.id;
    const prev = bySubject.get(key);
    if (!prev || prev.at <= at) bySubject.set(key, { at, subject: o.subject || null, question: o.question || "", answer: o.answer });
  }
  return [...bySubject.values()].sort((a, b) => b.at - a.at);
}

function openWikiDb(dbPath) {
  const { DatabaseSync } = require("node:sqlite");
  return new DatabaseSync(dbPath, { readOnly: true });
}

/** Live project pages (entity: project) with the given statuses. */
export function readProjects({ dbPath = process.env.MEMORY_INDEX_DB || rootPath("data/memory-index.db"), statuses = ["active", "upcoming"] } = {}) {
  let d;
  try { d = openWikiDb(dbPath); } catch { return []; }
  try {
    const rows = d.prepare(
      "SELECT id, title, description, updated_at, json_extract(frontmatter_json, '$.project_status') AS status " +
      "FROM pages WHERE status = 'active' AND json_extract(frontmatter_json, '$.entity') = 'project' " +
      // By id, not by last edit: project pages are edited many times a day,
      // and a reordered list would change the part's fingerprint and re-send
      // it to every live session.
      "ORDER BY id",
    ).all();
    return rows
      .map((r) => ({ ...r, status: r.status || "active" }))
      .filter((r) => statuses.includes(r.status));
  } catch { return []; } finally { try { d.close(); } catch { /* */ } }
}

/** Standing rules for a profile: its ids first, then FTS hits for its queries. */
export function readRules({ ids = [], queries = [], types = ["feedback"], max = 8, search = null, getPage = null } = {}) {
  let ws = null;
  const ensureWs = () => { if (!ws) ws = require("./wiki-store.js"); return ws; };
  const doSearch = search || ((q, opts) => ensureWs().searchPages(q, opts));
  const doGet = getPage || ((id) => ensureWs().getPage(id));
  const out = [];
  const seen = new Set();
  const push = (r) => {
    if (!r || !r.id || seen.has(r.id) || out.length >= max) return;
    if (r.status && r.status !== "active") return;
    seen.add(r.id);
    out.push({ id: r.id, title: r.title || r.id, description: r.description || "" });
  };
  for (const id of ids) { try { push(doGet(id)); } catch { /* missing page */ } }
  for (const q of queries) {
    for (const t of types) {
      let hits = [];
      try { hits = doSearch(q, { type: t, limit: max }) || []; } catch { hits = []; }
      for (const h of hits) push(h);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rendering.

function fmtDay(ms, tz) {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric" }).format(new Date(ms));
  } catch { return new Date(ms).toISOString().slice(0, 10); }
}

function ownerName() {
  try { return require("./instance.cjs").instance().owner_name || "The user"; } catch { return "The user"; }
}

export function renderAnswers(answers, cfg, tz, owner = ownerName()) {
  const a = cfg.answers;
  const rows = answers.slice(0, a.max);
  if (!rows.length) return "";
  const lines = rows.map((r) =>
    `- ${fmtDay(r.at, tz)}${r.subject ? ` · ${clip(r.subject, 48)}` : ""}: "${clip(r.answer, a.answer_chars)}" (asked: ${clip(r.question, a.question_chars)})`);
  return `${owner} already answered (last ${a.days} days; do not ask these again, and treat them as settled):\n${lines.join("\n")}`;
}

export function renderProjects(projects, cfg) {
  const p = cfg.projects;
  const rows = projects.slice(0, p.max);
  if (!rows.length) return "";
  const lines = rows.map((r) => `- ${r.id}${r.status !== "active" ? ` (${r.status})` : ""} — ${clip(r.title, p.title_chars)}`);
  return `Live projects (wiki_read the id for detail; no search needed):\n${lines.join("\n")}`;
}

export function renderRules(rules, cfg, profile) {
  if (!rules.length) return "";
  const n = cfg.rules.description_chars;
  const lines = rules.map((r) => `- ${r.id} — ${clip(r.title, 90)}${r.description ? `: ${clip(r.description, n)}` : ""}`);
  return `Standing rules for ${profile} jobs (wiki_read the id when the line is not enough):\n${lines.join("\n")}`;
}

/** Cut parts to the character budget, trimming the longest part's tail lines first. */
export function fitBudget(parts, maxChars) {
  const total = () => parts.reduce((s, p) => s + (p.text ? p.text.length + 2 : 0), 0);
  let guard = 500;
  while (total() > maxChars && guard-- > 0) {
    const longest = parts.filter((p) => p.text).sort((a, b) => b.text.length - a.text.length)[0];
    if (!longest) break;
    const lines = longest.text.split("\n");
    if (lines.length <= 2) { longest.text = ""; continue; }
    lines.pop();
    longest.text = lines.join("\n");
  }
  return parts;
}

const sha = (s) => createHash("sha1").update(String(s)).digest("hex").slice(0, 12);

// ---------------------------------------------------------------------------
// Build + cache.

export function cacheDir() {
  return process.env.JORI_MEMORY_BRIEF_DIR || rootPath("data/memory-brief");
}

/**
 * Build every part for every profile. Returns { built_at, shared: {answers, projects},
 * profiles: {name: {rules}} }, each part {text, fp}. Sources are injectable.
 */
export function buildAll(cfg = loadConfig(), deps = {}) {
  const now = deps.now ?? Date.now();
  let tz = "UTC";
  try { tz = require("./instance.cjs").instance().tz || "UTC"; } catch { /* UTC */ }
  const answers = (deps.readAnswers || readAnswers)({ days: cfg.answers.days, now });
  const projects = (deps.readProjects || readProjects)({ statuses: cfg.projects.statuses });
  // The shared parts are fitted once, the same for every profile, so a part
  // has one fingerprint whichever job a session runs next (the per-session
  // dedup compares fingerprints). The rules part gets the rest of the budget.
  const rulesBudget = Math.min(cfg.rules_max_chars ?? 1500, cfg.max_chars);
  const fitted = fitBudget([
    { key: "answers", text: renderAnswers(answers, cfg, deps.tz || tz, deps.owner) },
    { key: "projects", text: renderProjects(projects, cfg) },
  ], Math.max(0, cfg.max_chars - rulesBudget));
  const shared = { answers: fitted[0].text, projects: fitted[1].text };
  const profiles = {};
  const names = new Set([...Object.keys(cfg.profiles || {}), cfg.default_profile].filter(Boolean));
  for (const name of names) {
    const p = (cfg.profiles || {})[name] || {};
    const rules = (deps.readRules || readRules)({
      ids: p.ids || [], queries: p.queries || [], types: p.types || cfg.rules.types, max: p.max_rules || cfg.rules.max,
    });
    const [r] = fitBudget([{ key: "rules", text: renderRules(rules, cfg, name) }], rulesBudget);
    profiles[name] = { rules: r.text, answers: p.answers !== false };
  }
  return { built_at: new Date(now).toISOString(), shared, profiles };
}

/** The parts a dispatch of `profile` carries, fitted to the budget: [{key, text, fp}]. */
export function partsFor(built, profile, cfg) {
  const prof = built.profiles?.[profile];
  if (!prof) return [];
  const parts = [];
  if (prof.answers !== false && built.shared?.answers) parts.push({ key: "answers", text: built.shared.answers });
  if (built.shared?.projects) parts.push({ key: "projects", text: built.shared.projects });
  if (prof.rules) parts.push({ key: `rules:${profile}`, text: prof.rules });
  // Fitted at build time (buildAll), not here: trimming per profile would give
  // one part several fingerprints.
  return parts.filter((p) => p.text).map((p) => ({ ...p, fp: sha(p.text) }));
}

export function writeCache(built, dir = cacheDir()) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "brief.json");
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(built, null, 1));
  fs.renameSync(tmp, file);
  return file;
}

export function readCache(dir = cacheDir()) {
  try {
    const raw = fs.readFileSync(path.join(dir, "brief.json"), "utf8");
    if (raw.length > 512 * 1024) return null;
    return JSON.parse(raw);
  } catch { return null; }
}

function mtime(p) { try { return fs.statSync(p).mtimeMs; } catch { return 0; } }

/** True when the cache is older than its TTL or a source changed after it was built. */
export function isStale(built, cfg, { now = Date.now(), sources = null } = {}) {
  if (!built?.built_at) return true;
  const at = Date.parse(built.built_at);
  if (!Number.isFinite(at)) return true;
  if (now - at > cfg.ttl_minutes * 60_000) return true;
  // The answers log is the source that must show up fast (a settled question
  // must not be re-asked); wiki edits ride the TTL (the DB's WAL file changes
  // every minute, so watching it would rebuild on every dispatch).
  const srcs = sources || [rootPath("data/hum-learnings.jsonl")];
  return srcs.some((p) => mtime(p) > at);
}

/** The brief is working: a cache built within ready_max_age_hours. */
export function briefReady(cfg = loadConfig(), { now = Date.now(), dir = cacheDir() } = {}) {
  if (!cfg.enabled || !cfg.replace_auto_memory) return false;
  if (process.env.JORI_AUTO_MEMORY === "1") return false;
  const built = readCache(dir);
  const at = Date.parse(built?.built_at || "");
  // Content, not just a timestamp: every source reader fails soft to nothing,
  // so a build that could not read the wiki is fresh and empty. Without the
  // projects part the brief is not replacing anything.
  if (!built?.shared?.projects) return false;
  return Number.isFinite(at) && now - at <= cfg.ready_max_age_hours * 3_600_000;
}

/** Build and cache synchronously when stale; returns the cached build. */
export function ensureFresh(cfg = loadConfig(), { force = false, dir = cacheDir(), deps = {} } = {}) {
  const cur = readCache(dir);
  if (!force && cur && !isStale(cur, cfg)) return cur;
  const built = buildAll(cfg, deps);
  writeCache(built, dir);
  return built;
}

let lastSpawn = 0;
/** Rebuild in a detached child (never blocks the caller); at most once per 2 minutes. */
export function refreshDetached({ now = Date.now() } = {}) {
  if (now - lastSpawn < 120_000) return false;
  lastSpawn = now;
  try {
    const child = spawn(process.execPath, [path.join(ROOT, "bin/memory-brief"), "build", "--quiet"], {
      detached: true, stdio: "ignore", cwd: ROOT,
    });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch { return false; }
}

// ---------------------------------------------------------------------------
// The block a dispatch carries.

const HOW = "Built in code from the wiki and the user's own answers; use it before searching memory. If it is not enough, wiki_read an id named here, or make ONE recall call (chat + wiki fused) for anything else; episode_search for a past day.";

export function renderBlock(job, profile, parts, { omitted = [] } = {}) {
  if (!parts.length && !omitted.length) return "";
  const head = `<memory-brief job="${job}" profile="${profile}">`;
  const body = [];
  if (parts.length) body.push(HOW, ...parts.map((p) => p.text));
  if (omitted.length) body.push(`Unchanged since earlier in this session, still in force: ${omitted.join(", ")}.`);
  return `${head}\n${body.join("\n\n")}\n</memory-brief>\n\n`;
}

/** Log one injection (measurement for `memory-brief stats`). Never throws. */
export function logInjection(row, dir = cacheDir()) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "injections.jsonl"), JSON.stringify({ ts: new Date().toISOString(), ...row }) + "\n");
  } catch { /* best effort */ }
}

/**
 * Per-session injector for a supervisor. One instance per session: what it
 * already sent is forgotten on compaction (forget()) and a new session gets a
 * new instance. block(item) returns the text to prepend, or "".
 */
export class BriefInjector {
  constructor({ tier = null, cfg = null, dir = cacheDir(), refresh = refreshDetached, log = logInjection } = {}) {
    this.tier = tier;
    this.cfg = cfg || loadConfig();
    this.dir = dir;
    this.refresh = refresh;
    this.log = log;
    this.sent = new Map(); // part key -> fp
  }
  forget() { this.sent.clear(); }
  block(item) {
    try {
      const cfg = this.cfg;
      if (!cfg.enabled) return "";
      const job = jobForSource(item?.source);
      const profile = profileForJob(job, cfg);
      if (!profile) return "";
      const built = readCache(this.dir);
      if (!built || isStale(built, cfg)) this.refresh();
      if (!built) return "";
      const parts = partsFor(built, profile, cfg);
      const fresh = [];
      const omitted = [];
      for (const p of parts) {
        if (this.sent.get(p.key) === p.fp) omitted.push(p.key);
        else fresh.push(p);
      }
      const text = renderBlock(job, profile, fresh, { omitted });
      for (const p of fresh) this.sent.set(p.key, p.fp);
      this.log({ tier: this.tier, job, profile, chars: text.length, sent: fresh.map((p) => p.key), unchanged: omitted, built_at: built.built_at }, this.dir);
      return text;
    } catch {
      return "";
    }
  }
}

/** The whole block for a one-shot fork (no dedup). Builds when stale. */
export function renderForJob(job, { cfg = loadConfig(), dir = cacheDir(), deps = {} } = {}) {
  if (!cfg.enabled) return "";
  const profile = profileForJob(job, cfg);
  if (!profile) return "";
  const built = ensureFresh(cfg, { dir, deps });
  return renderBlock(job, profile, partsFor(built, profile, cfg));
}
