// cost-rates-dated.test.mjs — the cost tools price a token at the rate in
// force when it was spent (a self-improvement review, item 13).
//
// On 2026-10-07 Anthropic cut Sonnet 5.5 cache reads from $0.20 to $0.10 per
// Mtok and launched Haiku 5.5 (claude-haiku-5-5). All three cost tools kept
// $0.20 for every Sonnet 5.5 cache read, overstating Sonnet by ~$41 a week,
// and none could price Haiku 5.5: the report fell back to Haiku 4.5's rate and
// the two transcript scanners dropped its tokens altogether.
//
// Run: node --test tests/cost-rates-dated.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { REPO_ROOT as ROOT } from "../lib/root.cjs";
const near = (got, want, what) => assert.ok(Math.abs(got - want) < 0.005, `${what}: ${got} vs ${want}`);

// A throwaway $HOME whose Dev/jori points at this checkout's code but has its
// own logs and transcripts, so nothing here reads a real ledger or session.
function fakeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cost-rates-"));
  const g = path.join(home, "Dev/jori");
  fs.mkdirSync(path.join(g, "agent/logs"), { recursive: true });
  fs.mkdirSync(path.join(g, "agent/ops-agent"), { recursive: true });
  fs.mkdirSync(path.join(g, "data"), { recursive: true });
  for (const rel of ["bin", "lib", "agent/config", "agent/scripts"]) {
    fs.symlinkSync(path.join(ROOT, rel), path.join(g, rel));
  }
  return { home, g };
}

// Sonnet 5.5 the day before and the day after the cut, Sonnet 5 after it (its
// cache read never changed), and Haiku 5.5 on each side of its 100k-token
// prompt threshold.
const ROWS = [
  { source: "sonnet55-before", ts: "2026-10-06T12:00:00.000Z", models: ["claude-sonnet-5-5"], input_tokens: 1000, output_tokens: 10_000, cache_read_tokens: 10_000_000, cache_creation_tokens: 100_000 },
  { source: "sonnet55-after", ts: "2026-10-08T12:00:00.000Z", models: ["claude-sonnet-5-5", "claude-haiku-4-5-20251001"], input_tokens: 1000, output_tokens: 10_000, cache_read_tokens: 10_000_000, cache_creation_tokens: 100_000 },
  { source: "sonnet5-after", ts: "2026-10-08T12:00:00.000Z", models: ["claude-sonnet-5"], input_tokens: 1000, output_tokens: 10_000, cache_read_tokens: 10_000_000, cache_creation_tokens: 100_000 },
  { source: "haiku55-short", ts: "2026-10-08T12:00:00.000Z", models: ["claude-haiku-5-5"], input_tokens: 1000, output_tokens: 1_000_000, cache_read_tokens: 60_000, cache_creation_tokens: 20_000 },
  { source: "haiku55-long", ts: "2026-10-08T12:00:00.000Z", models: ["claude-haiku-5-5"], input_tokens: 1000, output_tokens: 100_000, cache_read_tokens: 5_000_000, cache_creation_tokens: 200_000 },
].map((r, i) => ({ dispatch_id: `d${i}`, short_id: `s${i}`, session_id: `sess-${i}`, duration_ms: 1000, num_turns: 3,
  total_cost_usd: 1, session_cumulative_cost_usd: 1, web_search_requests: 0, terminal_reason: "completed", ...r }));

test("jori-cost-report: Sonnet 5.5 cache reads are $0.10 from 2026-10-07, Haiku 5.5 has its own rate", () => {
  const { home, g } = fakeHome();
  try {
    const dir = path.join(g, "agent/logs/supervisor-ops-light");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "job-costs.ndjson"), ROWS.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const out = JSON.parse(execFileSync("node", [path.join(ROOT, "bin/jori-cost-report"), "--since", "2026-10-01", "--json"],
      { env: { ...process.env, HOME: home, JORI_HOME: g }, encoding: "utf8" }));
    const job = (s) => out.jobs.find((j) => j.source === s).weighted_cost_usd;
    // $2 in / $10 out / $2.50 5m write either side; only the cache read moved.
    const rest = (1000 * 2 + 10_000 * 10 + 100_000 * 2.5) / 1e6;
    near(job("sonnet55-before"), rest + 10_000_000 * 0.20 / 1e6, "Sonnet 5.5 before the cut keeps $0.20");
    near(job("sonnet55-after"), rest + 10_000_000 * 0.10 / 1e6, "Sonnet 5.5 after the cut is $0.10");
    near(job("sonnet5-after"), rest + 10_000_000 * 0.20 / 1e6, "Sonnet 5 never changed");
    // Whole row under 100k prompt tokens: every request in it was short.
    near(job("haiku55-short"), (1000 * 0.10 + 1_000_000 * 0.50 + 60_000 * 0.01 + 20_000 * 0.125) / 1e6, "Haiku 5.5 short prompt");
    // Over it, the per-request split is unknown: priced at the long-prompt rate.
    near(job("haiku55-long"), (1000 * 0.50 + 100_000 * 2.50 + 5_000_000 * 0.05 + 200_000 * 0.625) / 1e6, "Haiku 5.5 long prompt");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// One transcript line per API request, in the shape Claude Code writes.
const line = (id, model, ts, usage) => JSON.stringify({ type: "assistant", timestamp: ts, message: { id, model, role: "assistant", usage } });
const userLine = (text) => JSON.stringify({ type: "user", timestamp: "2026-10-06T11:59:00.000Z", message: { role: "user", content: text } });
const U = (i, o, cr, cw) => ({ input_tokens: i, output_tokens: o, cache_read_input_tokens: cr, cache_creation_input_tokens: cw });

// Expected list USD for the transcript below, at the rates in force.
const SONNET_BEFORE = (1000 * 2 + 10_000 * 10 + 100_000 * 2.5 + 10_000_000 * 0.20) / 1e6;
const SONNET_AFTER = (1000 * 2 + 10_000 * 10 + 100_000 * 2.5 + 10_000_000 * 0.10) / 1e6;
const HAIKU_SHORT = (1000 * 0.10 + 1_000_000 * 0.50 + 60_000 * 0.01 + 20_000 * 0.125) / 1e6;
const HAIKU_LONG = (1000 * 0.50 + 100_000 * 2.50 + 5_000_000 * 0.05 + 200_000 * 0.625) / 1e6;

test("jori-allowance-coverage prices each transcript request at its own date and prompt length", () => {
  const { home } = fakeHome();
  try {
    const proj = path.join(home, ".claude/projects/-Users-operator-Dev-jori");
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, "a.jsonl"), [
      userLine("hello"),
      line("m1", "claude-sonnet-5-5", "2026-10-06T12:00:00.000Z", U(1000, 10_000, 10_000_000, 100_000)),
      line("m2", "claude-sonnet-5-5", "2026-10-08T12:00:00.000Z", U(1000, 10_000, 10_000_000, 100_000)),
      line("m3", "claude-haiku-5-5", "2026-10-08T12:00:00.000Z", U(1000, 1_000_000, 60_000, 20_000)),
      line("m4", "claude-haiku-5-5", "2026-10-08T12:00:00.000Z", U(1000, 100_000, 5_000_000, 200_000)),
    ].join("\n") + "\n");
    const out = JSON.parse(execFileSync("node", [path.join(ROOT, "bin/jori-allowance-coverage"), "--since", "2026-10-01T00:00:00Z", "--json"],
      { env: { ...process.env, HOME: home }, encoding: "utf8" }));
    near(out.account_usd_list, SONNET_BEFORE + SONNET_AFTER + HAIKU_SHORT + HAIKU_LONG, "account list USD");
    // The Haiku 5.5 tokens are counted, not skipped as an unknown id.
    assert.equal(out.account_tokens, 2 * (1000 + 10_000 + 10_000_000 + 100_000) + (1000 + 1_000_000 + 60_000 + 20_000) + (1000 + 100_000 + 5_000_000 + 200_000));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// jori-allowance-coverage reads a transcript a chunk at a time. A whole-file
// utf8 read throws ERR_STRING_TOO_LONG past ~512 MB, and the tool used to drop
// such a session from the account total without a word (a 1.2 GB interactive
// session, 2026-12). Synthetic transcripts under a throwaway HOME.
const covLine = (o) => JSON.stringify(o) + "\n";
const covUsage = (id, i, o, cw, cr) => covLine({
  type: "assistant", cwd: "/Users/someone/Dev/trip", timestamp: "2026-12-09T10:00:00.000Z",
  message: { id, model: "claude-opus-5-5", usage: { input_tokens: i, output_tokens: o, cache_creation_input_tokens: cw, cache_read_input_tokens: cr } },
});
function covFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cov-test-"));
  const dir = path.join(home, ".claude/projects/-Users-someone-Dev-trip");
  fs.mkdirSync(dir, { recursive: true });
  // a long text line first, so one line is far longer than the small test chunk
  const body = covLine({ type: "user", cwd: "/Users/someone/Dev/trip", timestamp: "2026-12-09T09:59:00.000Z", message: { role: "user", content: "x".repeat(5000) } })
    + covUsage("m1", 10, 100, 2000, 300000)
    + covUsage("m1", 10, 100, 2000, 300000)      // same message id again: counted once
    + covUsage("m2", 10, 200, 1000, 500000);
  fs.writeFileSync(path.join(dir, "abcdef12-0000-0000-0000-000000000000.jsonl"), body);
  return { home, dir };
}
function covRun(home, env = {}) {
  const out = execFileSync("node", [path.join(ROOT, "bin/jori-allowance-coverage"), "--since", "2026-12-01T00:00:00Z", "--json"], {
    encoding: "utf8", env: { ...process.env, HOME: home, ...env },
  });
  return JSON.parse(out);
}

test("jori-allowance-coverage reads a transcript the same whatever the chunk size, lines longer than a chunk included", () => {
  const { home } = covFixture();
  try {
    const whole = covRun(home);
    const tiny = covRun(home, { JORI_COVERAGE_CHUNK_BYTES: "7" });
    assert.equal(whole.account_tokens, tiny.account_tokens);
    // m1 once (10 + 100 + 2000 + 300000 = 302110) + m2 (10 + 200 + 1000 + 500000)
    assert.equal(whole.account_tokens, 302110 + 501210);
    assert.equal(whole.unreadable_transcripts, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("jori-allowance-coverage lists the user's own sessions with their largest context, and no message text", () => {
  const { home } = covFixture();
  try {
    const out = covRun(home);
    assert.equal(out.interactive_top.length, 1);
    const s = out.interactive_top[0];
    assert.equal(s.session, "abcdef12");
    assert.equal(s.cwd, "/Users/someone/Dev/trip");
    assert.equal(s.max_context_tokens, 10 + 1000 + 500000);
    assert.ok(!JSON.stringify(out).includes("xxxxx"), "no transcript text in the output");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("jori-allowance-coverage counts a transcript it cannot read instead of dropping it silently", () => {
  const { home, dir } = covFixture();
  try {
    fs.mkdirSync(path.join(dir, "broken.jsonl"));   // opens, then fails to read
    const out = covRun(home);
    assert.equal(out.unreadable_transcripts, 1);
    assert.equal(out.interactive_top.length, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("ChatGPT usage is visible separately and never priced as Claude", () => {
  const { home, g } = fakeHome();
  try {
    const env = { ...process.env, HOME: home, JORI_HOME: g };
    const run = (bin, ...args) => execFileSync("node", [path.join(ROOT, "bin", bin), ...args], { env, encoding: "utf8" });
    const read = (bin, ...args) => JSON.parse(run(bin, "--since", "24h", "--json", ...args));
    const write = (tier, rows) => {
      const dir = path.join(g, "agent/logs", tier);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "job-costs.ndjson"), rows.map(r => JSON.stringify(r)).join("\n"));
    };
    const base = { ...ROWS[1], ts: new Date(Date.now() - 60_000).toISOString(), source: "hum",
      input_tokens: 1_000_000, output_tokens: 0, cache_creation_tokens: 0, cache_read_tokens: 0 };
    const other = { ...base, models: ["chatgpt"], total_cost_usd: 0, num_turns: 40 };
    write("supervisor-ops", [base, other]);
    write("ephemeral-forks", [{ ...other, source: "fork" }]);
    const report = read("jori-cost-report", "--efficiency");
    assert.equal(report.dispatches, 1);
    assert.equal(report.weighted_cost_usd, 2);
    assert.equal(report.top_jobs[0].runs, 1);
    assert.equal(report.turns_per_dispatch, 3);
    assert.equal(report.supervisors.find(x => x.supervisor === "ops").dispatches, 1);
    assert.deepEqual(report.coverage.excluded_chatgpt, { dispatches: 2, input_tokens: 2_000_000, output_tokens: 0 });
    const input = path.join(g, "data/report.json"), output = path.join(g, "data/derived.json");
    fs.writeFileSync(input, JSON.stringify(report));
    run("cost-review-prefetch.mjs", input, input, output);
    const d = JSON.parse(fs.readFileSync(output, "utf8"));
    assert.deepEqual(d.errors, []);
    assert.equal(d.ledger.totals.current.runs, 1);
    assert.equal(d.lane_activity.running_rates.hum.usd_per_run, 1);
    assert.equal(d.job_cost_index.hum.runs, 1);
    const coverage = read("jori-allowance-coverage");
    assert.equal(coverage.ledger_tokens, 1_000_000);
    assert.equal(coverage.excluded_chatgpt_rows, 2);
    write("supervisor-ops", [other]);
    const only = read("jori-cost-report", "--efficiency");
    assert.equal(only.dispatches, 0);
    assert.equal(only.coverage.excluded_chatgpt.dispatches, 2);
    assert.deepEqual(only.top_jobs, []);
    write("supervisor-ops", [[], ["unknown"], ["chatgpt", "unknown"]].map(models => ({ ...base, models })));
    assert.equal(read("jori-cost-report").jobs[0].weighted_cost_usd, 15);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
