// Tests for lib/memory-brief.mjs — the job-scoped memory brief background
// jobs carry (system/architecture.md § Memory brief).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULTS, jobForSource, profileForJob, readAnswers, readProjects, fitBudget,
  buildAll, partsFor, writeCache, readCache, isStale, briefReady, BriefInjector,
  renderForJob, renderBlock,
} from "../lib/memory-brief.mjs";
import { Dispatcher } from "../agent/supervisor/dispatcher.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "memory-brief-test-"));

const CFG = {
  ...DEFAULTS,
  skip: ["context-guard", "location-enrich"],
  default_profile: "general",
  profiles: {
    email: { jobs: ["gmail", "gmail-storm"], queries: ["email"], answers: false },
    hum: { jobs: ["hum", "hum-ideation"], queries: ["ping"] },
    people: { jobs: ["people-watch"], queries: ["person"] },
    events: { jobs: ["*-watch", "theater-*"], queries: ["event"] },
  },
};

const deps = (over = {}) => ({
  now: Date.parse("2026-12-05T12:00:00Z"),
  tz: "UTC",
  owner: "The user",
  readAnswers: () => [{ at: Date.parse("2026-12-04T10:00:00Z"), subject: "trip-start", question: "Should I start the plans myself?", answer: "Start both on my own" }],
  readProjects: () => [{ id: "project_a", title: "Project A", status: "active" }, { id: "project_b", title: "Project B", status: "upcoming" }],
  readRules: ({ queries }) => queries.map((q, i) => ({ id: `feedback_${q}_${i}`, title: `Rule about ${q}`, description: `Do the ${q} thing right.` })),
  ...over,
});

test("jobForSource strips cron- and the :id tail", () => {
  assert.equal(jobForSource("hum"), "hum");
  assert.equal(jobForSource("cron-flights-scan"), "flights-scan");
  assert.equal(jobForSource("gmail:1a2b3c4d5e6f"), "gmail");
  assert.equal(jobForSource("hum:moment"), "hum");
  assert.equal(jobForSource(""), null);
  assert.equal(jobForSource(null), null);
});

test("profileForJob: skip, first match wins, globs, default", () => {
  assert.equal(profileForJob("location-enrich", CFG), null);
  assert.equal(profileForJob("gmail", CFG), "email");
  assert.equal(profileForJob("people-watch", CFG), "people"); // listed before the *-watch glob
  assert.equal(profileForJob("village-watch", CFG), "events");
  assert.equal(profileForJob("theater-lottery", CFG), "events");
  assert.equal(profileForJob("daily-summary", CFG), "general");
  assert.equal(profileForJob(null, CFG), null);
});

test("readAnswers: window, answered only, newest per subject, newest first", () => {
  const dir = tmp();
  const f = path.join(dir, "learn.jsonl");
  const rows = [
    { id: "q1", subject: "s1", question: "old one", answer: "first", answered_at: "2026-12-01T10:00:00Z" },
    { id: "q2", subject: "s1", question: "again", answer: "second", answered_at: "2026-12-03T10:00:00Z" },
    { id: "q3", subject: "s2", question: "unanswered", answer: "", answered_at: "2026-12-04T10:00:00Z" },
    { id: "q4", subject: "s3", question: "too old", answer: "x", answered_at: "2026-10-01T10:00:00Z" },
    { id: "q5", subject: "s4", question: "newest", answer: "yes", answered_at: "2026-12-04T11:00:00Z" },
  ];
  fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join("\n") + "\nnot json\n");
  const out = readAnswers({ file: f, days: 14, now: Date.parse("2026-12-05T00:00:00Z") });
  assert.deepEqual(out.map((r) => r.answer), ["yes", "second"]);
  assert.deepEqual(readAnswers({ file: path.join(dir, "missing.jsonl") }), []);
});

test("readProjects reads live project pages from the wiki db", () => {
  const dir = tmp();
  const dbPath = path.join(dir, "w.db");
  const { DatabaseSync } = require_sqlite();
  const d = new DatabaseSync(dbPath);
  d.exec("CREATE TABLE pages (id TEXT, title TEXT, description TEXT, status TEXT, frontmatter_json TEXT, updated_at TEXT)");
  const ins = d.prepare("INSERT INTO pages VALUES (?,?,?,?,?,?)");
  ins.run("project_live", "Live", "", "active", JSON.stringify({ entity: "project", project_status: "active" }), "2026-12-04");
  ins.run("project_done", "Done", "", "active", JSON.stringify({ entity: "project", project_status: "done" }), "2026-12-03");
  ins.run("project_soon", "Soon", "", "active", JSON.stringify({ entity: "project", project_status: "upcoming" }), "2026-12-02");
  ins.run("user_x", "Person", "", "active", JSON.stringify({ entity: "person" }), "2026-12-05");
  ins.run("project_old", "Retired", "", "superseded", JSON.stringify({ entity: "project" }), "2026-12-05");
  d.close();
  const out = readProjects({ dbPath, statuses: ["active", "upcoming"] });
  assert.deepEqual(out.map((r) => r.id), ["project_live", "project_soon"]);
  assert.deepEqual(readProjects({ dbPath: path.join(dir, "none.db") }), []);
});

function require_sqlite() {
  return process.getBuiltinModule("node:sqlite");
}

test("fitBudget trims the longest part's tail lines first", () => {
  const long = ["head", ...Array.from({ length: 50 }, (_, i) => `- line ${i} ${"x".repeat(40)}`)].join("\n");
  const parts = fitBudget([{ key: "a", text: long }, { key: "b", text: "head\n- short" }], 800);
  const total = parts.reduce((s, p) => s + p.text.length + 2, 0);
  assert.ok(total <= 800, `total ${total}`);
  assert.equal(parts[1].text, "head\n- short");
  assert.ok(parts[0].text.startsWith("head\n- line 0"));
});

test("buildAll + partsFor: email has no answers part, hum has all three", () => {
  const built = buildAll(CFG, deps());
  const email = partsFor(built, "email", CFG).map((p) => p.key);
  const hum = partsFor(built, "hum", CFG).map((p) => p.key);
  assert.deepEqual(email, ["projects", "rules:email"]);
  assert.deepEqual(hum, ["answers", "projects", "rules:hum"]);
  const general = partsFor(built, "general", CFG).map((p) => p.key);
  assert.deepEqual(general, ["answers", "projects"]);
  assert.match(built.shared.answers, /Start both on my own/);
  assert.match(built.shared.projects, /project_b \(upcoming\)/);
});

test("BriefInjector sends each part once per session, again when it changes or after forget()", () => {
  const dir = tmp();
  writeCache(buildAll(CFG, deps({ now: Date.now() })), dir);
  const logged = [];
  const inj = new BriefInjector({ tier: "ops-light", cfg: CFG, dir, refresh: () => {}, log: (r) => logged.push(r) });
  const first = inj.block({ source: "hum" });
  assert.match(first, /<memory-brief job="hum" profile="hum">/);
  assert.match(first, /already answered/);
  const second = inj.block({ source: "hum" });
  assert.doesNotMatch(second, /already answered/);
  assert.match(second, /Unchanged since earlier in this session, still in force: answers, projects, rules:hum/);
  assert.ok(second.length < 300);
  // A different profile re-uses the shared parts and adds only its own rules.
  const email = inj.block({ source: "gmail:abc123" });
  assert.match(email, /Standing rules for email jobs/);
  assert.doesNotMatch(email, /Live projects/);
  // Changed content is sent again.
  writeCache(buildAll(CFG, deps({ now: Date.now(), readProjects: () => [{ id: "project_c", title: "C", status: "active" }] })), dir);
  assert.match(inj.block({ source: "hum" }), /project_c/);
  inj.forget();
  assert.match(inj.block({ source: "hum" }), /already answered/);
  assert.equal(inj.block({ source: "location-enrich" }), "");
  assert.equal(inj.block({ source: "context-guard" }), "");
  assert.ok(logged.length >= 5);
  assert.equal(logged[0].tier, "ops-light");
});

test("BriefInjector with no cache returns nothing and asks for a rebuild", () => {
  let asked = 0;
  const inj = new BriefInjector({ cfg: CFG, dir: tmp(), refresh: () => { asked++; }, log: () => {} });
  assert.equal(inj.block({ source: "hum" }), "");
  assert.equal(asked, 1);
});

test("isStale: TTL and a source newer than the build", () => {
  const dir = tmp();
  const src = path.join(dir, "src");
  fs.writeFileSync(src, "x");
  const built = { built_at: new Date(Date.now() + 60_000).toISOString() };
  assert.equal(isStale(built, CFG, { sources: [src] }), false);
  assert.equal(isStale({ built_at: new Date(Date.now() - 31 * 60_000).toISOString() }, CFG, { sources: [] }), true);
  assert.equal(isStale({ built_at: new Date(Date.now() - 60_000).toISOString() }, CFG, { sources: [src] }), true);
  assert.equal(isStale(null, CFG), true);
});

test("briefReady: fresh cache yes, old cache no, JORI_AUTO_MEMORY=1 no, disabled no", () => {
  const dir = tmp();
  assert.equal(briefReady(CFG, { dir }), false);
  writeCache({ built_at: new Date().toISOString(), shared: {}, profiles: {} }, dir);
  assert.equal(briefReady(CFG, { dir }), false, "an empty build is not ready");
  writeCache({ built_at: new Date().toISOString(), shared: { projects: "Live projects:\n- p" }, profiles: {} }, dir);
  assert.equal(briefReady(CFG, { dir }), true);
  assert.equal(briefReady({ ...CFG, replace_auto_memory: false }, { dir }), false);
  process.env.JORI_AUTO_MEMORY = "1";
  try { assert.equal(briefReady(CFG, { dir }), false); } finally { delete process.env.JORI_AUTO_MEMORY; }
  writeCache({ built_at: new Date(Date.now() - 7 * 3_600_000).toISOString(), shared: { projects: "x" }, profiles: {} }, dir);
  assert.equal(briefReady(CFG, { dir }), false);
});

test("renderForJob builds a missing cache and renders the whole block", () => {
  const dir = tmp();
  const text = renderForJob("dream", { cfg: CFG, dir, deps: deps() });
  assert.match(text, /<memory-brief job="dream" profile="general">/);
  assert.ok(readCache(dir));
  assert.equal(renderForJob("location-enrich", { cfg: CFG, dir, deps: deps() }), "");
  assert.equal(renderBlock("x", "y", []), "");
});

test("Dispatcher.forgetSent calls onForget", () => {
  let n = 0;
  const fake = { on() {}, send() {}, removeListener() {}, off() {} };
  const d = new Dispatcher(fake, { onForget: () => { n++; } });
  d.forgetSent();
  assert.equal(n, 1);
  d.dispose?.();
});

test("a shared part has one fingerprint for every profile, even when cut to the budget", () => {
  const many = Array.from({ length: 60 }, (_, i) => ({ id: `project_${String(i).padStart(2, "0")}`, title: `Project ${i} ${"x".repeat(50)}`, status: "active" }));
  const answers = Array.from({ length: 20 }, (_, i) => ({ at: Date.parse("2026-12-04T10:00:00Z") - i * 1000, subject: `s${i}`, question: "q ".repeat(80), answer: "a ".repeat(120) }));
  const built = buildAll(CFG, deps({ readProjects: () => many, readAnswers: () => answers }));
  const fp = (profile, key) => partsFor(built, profile, CFG).find((p) => p.key === key)?.fp;
  assert.equal(fp("hum", "projects"), fp("email", "projects"));
  assert.equal(fp("hum", "projects"), fp("general", "projects"));
  assert.equal(fp("hum", "answers"), fp("general", "answers"));
  for (const prof of ["hum", "email", "general", "people"]) {
    const total = partsFor(built, prof, CFG).reduce((s, p) => s + p.text.length + 2, 0);
    assert.ok(total <= CFG.max_chars, `${prof} ${total}`);
  }
});
