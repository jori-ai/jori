// venue-report.test.mjs — the scheduled entertainment report (lib/venue-events/report.mjs):
// window buckets, repeat-listing collapse, travel gating, the per-section caps
// and grounding of the model's picks, rendering, and what a report remembers.
//
// All venues and metros are synthetic; JORI_LOCAL_DIR points at the test's own config.
// Run: node --test tests/venue-report.test.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

const LOCAL = fs.mkdtempSync(path.join(os.tmpdir(), "venue-report-test-"));
fs.mkdirSync(path.join(LOCAL, "config"));
fs.writeFileSync(path.join(LOCAL, "config", "venue-events.json"), JSON.stringify({ home_metro: "metro_a", metros: ["metro_a", "metro_b"] }));
process.env.JORI_LOCAL_DIR = LOCAL;
process.env.JORI_TZ = "UTC";

const R = await import("../lib/venue-events/report.mjs");
const TODAY = "2023-12-07";
const ev = (title, date, extra = {}) => ({ key: `${title}|v|${date}`, title, venue: extra.venue || "Hall One", city: "metro_b", date, time: "20:00", groups: ["south"], category: "music", first_seen: "2023-11-05T00:00:00Z", price_min: 40, url: `https://tickets.example/${encodeURIComponent(title)}`, ...extra });

test("a fresh install has no reports", () => {
  assert.deepEqual(R.reportConfig().reports, {});
});

test("repeat listings collapse into one row with its run", () => {
  const rows = R.collapseRepeats([ev("Play", "2023-12-14"), ev("Play", "2023-12-09"), ev("Play", "2023-12-24"), ev("Play", "2023-12-10", { venue: "Hall Two" })]);
  assert.equal(rows.length, 2);
  const run = rows.find((r) => r.venue === "Hall One");
  assert.equal(run.date, "2023-12-09");
  assert.equal(run.run_dates, 3);
  assert.equal(run.run_last, "2023-12-24");
});

test("windows: week, month (once), ahead only when new, free inside its horizon", () => {
  const newSince = "2023-11-29T00:00:00Z";
  const w = (e, reported = new Set()) => R.windowsFor(e, { today: TODAY, newSince, reported });
  assert.deepEqual(w(ev("A", "2023-12-12")), ["week", "free"]);
  assert.deepEqual(w(ev("B", "2023-12-24")), ["month", "free"]);
  assert.deepEqual(w(ev("B", "2023-12-24", { run_key: "b|v" }), new Set(["b|v"])), ["free"]);
  assert.deepEqual(w(ev("C", "2024-04-04")), []);
  assert.deepEqual(w(ev("C", "2024-04-04", { first_seen: "2023-12-05T00:00:00Z" })), ["ahead"]);
  assert.deepEqual(w(ev("D", "2023-12-04")), []);
});

test("away note names the trip inside the next month only", () => {
  assert.match(R.awayNote(["2023-12-27", "2023-12-28", "2023-12-29"], { today: TODAY }), /away Dec 27 – Dec 29,/);
  // Two trips with home days between are two ranges, not one.
  assert.match(R.awayNote(["2023-12-09", "2023-12-10", "2023-12-11", "2023-12-27", "2023-12-28"], { today: TODAY }), /away Dec 9 – Dec 11 and Dec 27 – Dec 28,/);
  assert.equal(R.awayNote(["2024-03-04"], { today: TODAY }), "");
});

test("prices read as free / from / the page", () => {
  assert.equal(R.priceLabel({ price_min: 0 }), "Free");
  assert.equal(R.priceLabel({ price_min: 39.5 }), "from $40");
  assert.equal(R.priceLabel({ price_min: null }), "price on the booking page");
  assert.equal(R.priceLabel({ price_text: "$25–$60", price_min: 25 }), "$25–$60");
});

function harness({ picks, away = [], avail = {} }) {
  const sent = { email: [], label: [], pointer: [] };
  const store = { updated_at: "x", events: Object.fromEntries([
    ev("Week Show", "2023-12-10"), ev("Week Show", "2023-12-11"), ev("DJ Night", "2023-12-09"),
    ev("Month Show", "2024-01-01"), ev("Trip Night", "2023-12-28"),
    ev("Big Tour", "2024-04-13", { first_seen: new Date().toISOString() }),
    ev("Park Fest", "2023-12-17", { price_min: 0, category: "festival" }),
    ev("Gone", "2023-12-13", { status: "cancelled" }),
  ].map((e) => [e.key, e])) };
  const deps = {
    today: TODAY, store,
    judge: async ({ prompt }) => {
      const rows = JSON.parse(prompt.slice(prompt.indexOf("Candidates:\n") + 12));
      const id = (t) => rows.find((r) => r.title === t)?.id;
      return { picks: picks.map(([t, section]) => ({ id: id(t) || "c999", section, why: `${t} fits` })) };
    },
    presence: async (dates) => new Map(dates.map((d) => [d, !away.includes(d)])),
    availability: async (ps) => new Map(ps.map((p) => [p.key, avail[p.title] || "available"])),
    send: { email: (m) => sent.email.push(m), label: async (s) => sent.label.push(s), pointer: (m) => sent.pointer.push(m) },
  };
  return { deps, sent };
}

test("runReport: gates, grounds and caps the picks, renders and remembers", async () => {
  const stateFile = path.join(LOCAL, "report-state.json");
  const { deps, sent } = harness({
    away: ["2023-12-28"],
    avail: { "Month Show": "unclear" },
    picks: [["Week Show", "week"], ["Week Show", "month"], ["Month Show", "month"], ["Big Tour", "ahead"], ["Park Fest", "free"],
      ["Trip Night", "month"], ["Gone", "week"], ["Big Tour", "week"], ["Nope", "week"]],
  });
  const rc = { metro: "metro_b", groups: ["south"], state_file: stateFile, max_per_section: { month: 1 },
    deliver: { subject: "Region report — {date}", pointer: "Report emailed: {summary}.", push: "Report ready" } };
  const res = await R.runReport("south", rc, { deps, log: () => {} });
  assert.equal(res.picks, 4);
  assert.equal(sent.email.length, 1);
  const html = sent.email[0].html;
  for (const t of ["Week Show", "Month Show", "Big Tour", "Park Fest"]) assert.ok(html.includes(t), t);
  for (const t of ["Trip Night", "Gone", "DJ Night"]) assert.ok(!html.includes(t), t);
  assert.match(html, /runs through/);
  assert.match(html, /check availability/);
  assert.match(html, /Free/);
  assert.match(html, /you&#39;re away Dec 28|you're away Dec 28/);
  assert.equal(sent.label[0], sent.email[0].subject);
  assert.match(sent.pointer[0].pointer, /1 this week/);
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.ok(state.reported.some((r) => r.key === "month-show|hall-one"));

  // Next week: the month pick is not listed in the month section again.
  const again = harness({ picks: [["Month Show", "month"]] });
  const res2 = await R.runReport("south", rc, { deps: again.deps, log: () => {} });
  assert.equal(res2.picks, 0);
  assert.equal(again.sent.email.length, 0);
});

test("dry run sends and records nothing", async () => {
  const stateFile = path.join(LOCAL, "dry-state.json");
  const { deps, sent } = harness({ picks: [["Week Show", "week"]] });
  const res = await R.runReport("south", { metro: "metro_b", groups: ["south"], state_file: stateFile }, { deps, dryRun: true, log: () => {} });
  assert.equal(res.picks, 1);
  assert.equal(res.items[0].price, "from $40");
  assert.equal(sent.email.length, 0);
  assert.ok(!fs.existsSync(stateFile));
});

test("listing pages: a followed weekly article is read and its events become rows; a failing page is skipped", async () => {
  const reads = [];
  const read = async (url) => {
    reads.push(url);
    if (url === "https://guide.example/broken") throw new Error("timeout");
    if (url === "https://paper.example/arts") return { text: "index", links: [{ text: "Other story", href: "https://paper.example/x" }, { text: "The 15 Best Things to Do This Week", href: "https://paper.example/week-15" }] };
    return { text: `page ${url}`, links: [] };
  };
  const run = async ({ prompt }) => ({ events: prompt.includes("week-15")
    ? [{ title: "Street Fair", date: "2030-01-05", time: "", venue: "Main St", area: "Town", price: "Free", url: "https://paper.example/week-15", category: "festival" },
       { title: "Old Thing", date: "2029-12-01", time: "", venue: "Hall", area: "", price: "", url: "", category: "music" }]
    : [] });
  const logs = [];
  const rows = await R.pageRows("south", { metro: "metro_b", listing_pages: [
    { url: "https://paper.example/arts", label: "Paper weekly", follow: "best things to do" },
    { url: "https://guide.example/broken", label: "Broken" },
  ] }, { today: "2030-01-01", w: { ahead_to: 180 }, run, log: (m) => logs.push(m), pageText: read });
  assert.deepEqual(reads.sort(), ["https://guide.example/broken", "https://paper.example/arts", "https://paper.example/week-15"]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, "Street Fair");
  assert.equal(rows[0].price_min, 0);
  assert.ok(logs.some((l) => /Broken failed: timeout/.test(l)));
});
