// daily-summary-commits.test.mjs — the day's commits ship in their own section,
// in plain language, grouped by time of day (the requirement:
// plain language, by time of day).
//
// Run: node --test tests/daily-summary-commits.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { dayCommits, commitLines, partOf, routineTags, placeCommits } = require(path.join(ROOT, "lib/daily-summary-commits.js"));
const { buildSkeleton, buildMarkdown, assemble } = require(path.join(ROOT, "lib/daily-summary-render.js"));

const NY = "America/New_York";
// Invented subjects for 2023-10-24/21. 13:05Z = 9:05am EDT, 17:40Z = 1:40pm, 23:10Z = 7:10pm, 05:30Z(+1) = 1:30am.
const RAW = [
  { sha: "94d5c143", at: "2023-10-24T13:05:00Z", subject: "awardwallet-sync: weekly miles & points snapshot into loyalty_accounts, next to the bank tables" },
  { sha: "a6c9f8a1", at: "2023-10-24T13:40:00Z", subject: "awardwallet-sync: warn on disconnect, including the silent kind (no AwardWallet read in 21 days)" },
  { sha: "496bb4c5", at: "2023-10-24T17:40:00Z", subject: "site-pass: skip masked saved usernames; pin United to the XX000000 MileagePlus login" },
  { sha: "5bc34fe5", at: "2023-10-24T23:10:00Z", subject: "self-improve: apply owner-approved fix (Face-ID) — Jev call-held" },
  { sha: "a4301664", at: "2023-10-25T03:30:00Z", subject: "awardwallet: refresh via the extension in the mini's Chrome before syncing" },
];

test("parts of the day by local hour", () => {
  assert.equal(partOf("01:30"), "night");
  assert.equal(partOf("05:00"), "morning");
  assert.equal(partOf("11:52"), "morning");
  assert.equal(partOf("12:00"), "afternoon");
  assert.equal(partOf("17:00"), "evening");
  assert.equal(partOf("23:59"), "evening");
});

test("commits get the local clock and part of the day, chronologically", () => {
  const c = dayCommits([...RAW].reverse(), [], NY);
  assert.deepEqual(c.map((x) => [x.sha, x.local, x.part]), [
    ["94d5c143", "09:05", "morning"], ["a6c9f8a1", "09:40", "morning"], ["496bb4c5", "13:40", "afternoon"],
    ["5bc34fe5", "19:10", "evening"], ["a4301664", "23:30", "evening"],
  ]);
});

test("a written line covers several commits and sits at the earliest; an uncovered commit falls back to its subject", () => {
  const c = dayCommits(RAW, [], NY);
  const written = [
    { shas: ["a6c9f8a1", "94d5c143"], text: "Your airline miles and hotel points now get a weekly snapshot, with a warning if AwardWallet goes quiet." },
    { shas: ["496bb4c5"], text: "Logging in to United now picks the right MileagePlus account." },
    { shas: ["deadbeef"], text: "Invented work that no commit backs." },
  ];
  const { parts, uncovered } = commitLines(c, written);
  assert.deepEqual(parts.map((p) => p.label), ["Morning", "Afternoon", "Evening"]);
  assert.equal(parts[0].lines.length, 1);
  assert.equal(parts[0].lines[0].time, "09:05");
  assert.deepEqual(parts[0].lines[0].shas, ["94d5c143", "a6c9f8a1"]);
  assert.deepEqual(uncovered, ["5bc34fe5", "a4301664"]);
  assert.equal(parts[2].lines[0].plain, false);
  assert.ok(!JSON.stringify(parts).includes("Invented work"));
});

test("long and short shas match", () => {
  const c = dayCommits(RAW, [], NY);
  const { uncovered } = commitLines(c, [{ shas: ["a4301664aa11"], text: "x" }]);
  assert.ok(!uncovered.includes("a4301664"));
});

// Two stops: home 8:30am-12:30pm, a café 2:00pm-6:00pm (EDT). 1:40pm lands on the
// walk between them; 7:10pm and 11:30pm land after the user left the café.
const STOPS = [
  { id: "s1", start: "08:30", end: "12:30", start_ts_ms: Date.parse("2023-10-24T12:30:00Z"), end_ts_ms: Date.parse("2023-10-24T16:30:00Z"),
    duration_min: 240, place: { name: "Home A" }, title: "Home A", title_certainty: "answered", provenance: { tier: "CONFIRMED" } },
  { id: "s2", start: "14:00", end: "18:00", start_ts_ms: Date.parse("2023-10-24T18:00:00Z"), end_ts_ms: Date.parse("2023-10-24T22:00:00Z"),
    duration_min: 240, place: { name: "Café Grumpy" }, title: "Café Grumpy", title_certainty: "answered", provenance: { tier: "CONFIRMED" } },
];

test("each commit belongs to the stop he was at, or the one he walked away from", () => {
  const c = dayCommits(RAW, STOPS, NY);
  assert.deepEqual(c.map((x) => [x.sha, x.stop_id]), [
    ["94d5c143", "s1"], ["a6c9f8a1", "s1"], ["496bb4c5", "s1"], ["5bc34fe5", "s2"], ["a4301664", "s2"],
  ]);
  // Before the first stop it belongs to no stop: a diary never lists an event
  // under a header that starts later (the user, 2023-10-26).
  const early = dayCommits([{ sha: "2a6cdddc", at: "2023-10-24T06:00:00Z", subject: "x" }], STOPS, NY);
  assert.equal(early[0].stop_id, null);
  assert.equal(early[0].pre, "before_stop");
});

test("the email lists the work under each stop, in plain language, with no separate section", () => {
  const day = { date: "2023-10-24", tz: NY, tzs: [NY], stops: STOPS, travel_legs: [], commits: dayCommits(RAW, STOPS, NY) };
  const prose = { commits: [{ shas: ["94d5c143", "a6c9f8a1"], text: "You set up a weekly snapshot of your miles and points." }] };
  const html = assemble(buildSkeleton(day, {}), prose);
  assert.ok(!html.includes("{{"));
  assert.ok(!html.includes("What you worked on"));
  const [, home, cafe] = html.split("<h3");
  assert.ok(home.includes("<b>9:05am</b> You set up a weekly snapshot of your miles and points."), "the 9:05am work sits under the first stop");
  assert.ok(home.includes("<b>1:40pm</b>"), "the commit that landed on the walk sits under the stop he left");
  assert.ok(cafe.includes("<b>7:10pm</b>"), "the 7:10pm commit sits under the café");
  const md = buildMarkdown(day, prose);
  assert.ok(!md.includes("## What you worked on"));
  const [, mdHome] = md.split("### ");
  assert.ok(mdHome.includes("- **09:05** You set up a weekly snapshot"));
});

test("a walk block owns no work: it belongs to the stop walked away from", () => {
  const walk = { id: "w1", start: "13:00", end: "14:00", start_ts_ms: Date.parse("2023-10-24T17:00:00Z"),
    end_ts_ms: Date.parse("2023-10-24T18:00:00Z"), duration_min: 60, place: { name: "Walk around the park" },
    title: "Walk around the park", excursion: { mode: "walking", routed_m: 2000 } };
  const stops = [STOPS[0], walk, STOPS[1]];
  const c = dayCommits(RAW, stops, NY);
  assert.equal(c.find((x) => x.sha === "496bb4c5").stop_id, "s1", "1:40pm landed on the walk");
  const day = { date: "2023-10-24", tz: NY, tzs: [NY], stops, travel_legs: [], commits: c };
  const [, home, walked] = assemble(buildSkeleton(day, {}), {}).split("<h3");
  assert.ok(home.includes("<b>1:40pm</b>"), "listed under the stop just left, before the walk's header");
  assert.ok(walked.includes("Walk around the park") && !walked.includes("<b>1:40pm</b>"), "never under the walk");
  process.env.JORI_WORK_ON_WALKS = "1";
  try {
    assert.equal(dayCommits(RAW, stops, NY).find((x) => x.sha === "496bb4c5").stop_id, "w1");
  } finally { delete process.env.JORI_WORK_ON_WALKS; }
});

test("a day with no stops still lists the work, by time of day; a failed git read says so", () => {
  const day = { date: "2023-10-24", tz: NY, tzs: [NY], stops: [], travel_legs: [], commits: dayCommits(RAW, [], NY) };
  const html = assemble(buildSkeleton(day, {}), {});
  assert.ok(html.includes("What you worked on"));
  assert.ok(html.includes("Afternoon"));
  const none = { ...day, commits: [] };
  assert.ok(!assemble(buildSkeleton(none, {}), {}).includes("What you worked on"));
  assert.ok(assemble(buildSkeleton({ ...none, commits_error: "git exit 128" }, {}), {}).includes("Couldn't read the day's commits"));
});

// ---- 2023-10-26: before the first stop, and Jori's own routine work ----

// A day shape: a night's sleep ending in the morning, then a first stop later that morning.
const JLM = "Europe/Athens";
const NIGHT = { onset_at: "2023-10-24T22:51:14Z", wake_at: "2023-10-25T05:46:02Z" };
const FIRST = { id: "j1", start: "08:57", end: "10:09", start_ts_ms: Date.parse("2023-10-25T05:57:45Z"), end_ts_ms: Date.parse("2023-10-25T07:09:00Z"),
  duration_min: 72, place: { name: "Café Example" }, title: "Café Example", title_certainty: "answered", provenance: { tier: "CONFIRMED" } };
const SECOND = { id: "j2", start: "10:30", end: "11:00", start_ts_ms: Date.parse("2023-10-25T07:30:00Z"), end_ts_ms: Date.parse("2023-10-25T08:00:00Z"),
  duration_min: 30, place: { name: "Merrow Seaside City" }, title: "Merrow Seaside City", title_certainty: "answered", provenance: { tier: "CONFIRMED" } };
const OVERNIGHT = [
  { sha: "9929ea92", at: "2023-10-24T22:10:09Z", subject: "purchase: read texted codes from attributedBody, 1Password-only logins" },
  { sha: "15ee9492", at: "2023-10-25T01:16:23Z", subject: "[auto-impl] The daily summary's walk line no longer says 'the phone lost you for N min'" },
  { sha: "962d745c", at: "2023-10-25T08:27:12Z", subject: "logins-import-apple: copy a login from Apple Passwords into the 1Password Logins vault" },
];

test("commits before the first stop are grouped by the Watch's night, never put under that stop", () => {
  const c = dayCommits(OVERNIGHT, [FIRST, SECOND], JLM, [FIRST, SECOND], { night: NIGHT });
  assert.deepEqual(c.map((x) => [x.sha, x.local, x.stop_id, x.pre]), [
    ["9929ea92", "01:10", null, "before_sleep"],
    ["15ee9492", "04:16", null, "asleep"],
    ["962d745c", "11:27", "j2", null],
  ]);
  // No Watch night -> no claim that the user was asleep.
  const noNight = dayCommits(OVERNIGHT, [FIRST, SECOND], JLM, [FIRST, SECOND]);
  assert.deepEqual(noNight.slice(0, 2).map((x) => x.pre), ["before_stop", "before_stop"]);
  // A day with no stop has nowhere to place them ahead of: they stay in the by-part list.
  assert.deepEqual(dayCommits(OVERNIGHT, [], JLM).map((x) => x.pre), [null, null, null]);
});

test("the email and the wiki page put pre-stop work in its own section ahead of the first stop", () => {
  const commits = dayCommits(OVERNIGHT, [FIRST, SECOND], JLM, [FIRST, SECOND], { night: NIGHT });
  const day = { date: "2023-10-25", tz: JLM, tzs: [JLM], stops: [FIRST, SECOND], travel_legs: [], commits };
  const prose = { commits: [
    { shas: ["9929ea92"], text: "You taught the shopping assistant to read texted codes." },
    { shas: ["15ee9492"], text: "Jori tidied the summary's walk lines." },
  ] };
  const html = assemble(buildSkeleton(day, {}), prose);
  assert.ok(!html.includes("{{"));
  const iBefore = html.indexOf("Before you went to sleep"), iAsleep = html.indexOf("While you slept"), iStop = html.indexOf("<h3");
  assert.ok(iBefore > -1 && iAsleep > iBefore && iStop > iAsleep, "sections run in time order, ahead of the first header");
  assert.ok(!html.slice(iStop).includes("1:10am"), "the 1:10am item is not under a stop");
  assert.ok(html.slice(html.indexOf("<h3", iStop + 1)).includes("<b>11:27am</b>"), "the 11:27am item sits under the stop he was at");
  const md = buildMarkdown(day, prose);
  assert.ok(md.indexOf("## While you slept") > -1 && md.indexOf("## While you slept") < md.indexOf("### "));
  assert.ok(md.includes("- **04:16** Jori tidied"));
  // Nothing before the first stop -> no section.
  const quiet = { ...day, commits: dayCommits([OVERNIGHT[2]], [FIRST, SECOND], JLM, [FIRST, SECOND], { night: NIGHT }) };
  const qh = assemble(buildSkeleton(quiet, {}), {});
  assert.ok(!qh.includes("While you slept") && !qh.includes("Before your first stop"));
});

test("a tag that turned up on most of the last week is routine, so its commits are omitted and not owed", () => {
  const week = (n) => Array.from({ length: n }, (_, i) => ({ date: `2026-10-${14 + i}`, tags: ["[auto-impl]"] }));
  assert.deepEqual([...routineTags(week(7))], ["[auto-impl]"]);
  assert.deepEqual([...routineTags(week(3))], []);
  assert.deepEqual([...routineTags(null)], [], "a failed read hides nothing");
  const routine = routineTags(week(7));
  const c = dayCommits(OVERNIGHT, [FIRST, SECOND], JLM, [FIRST, SECOND], { night: NIGHT, routineTags: routine });
  assert.equal(c[1].autonomous, true);
  assert.equal(c[1].omitted, "routine");
  assert.equal(c[0].omitted, undefined, "his own work is never omitted");
  const { uncovered, lines } = commitLines(c, []);
  assert.deepEqual(uncovered, ["9929ea92", "962d745c"]);
  assert.equal(lines.length, 2);
  // Rare autonomous work (not routine) is kept, flagged so the narrator keeps it to a few words.
  const kept = dayCommits(OVERNIGHT, [FIRST, SECOND], JLM, [FIRST, SECOND], { night: NIGHT, routineTags: routineTags(week(1)) });
  assert.equal(kept[1].omitted, undefined);
  assert.equal(kept[1].autonomous, true);
  // The overnight section vanishes when everything in it was routine.
  const day = { date: "2023-10-25", tz: JLM, tzs: [JLM], stops: [FIRST, SECOND], travel_legs: [], commits: c };
  const html = assemble(buildSkeleton(day, {}), {});
  assert.ok(!html.includes("While you slept"));
  assert.ok(html.includes("Before you went to sleep"));
});

// ---- 2023-10-27: git's bare "Merge branch '…'" subjects are left out ----

test("a bare merge commit is left out and not owed; a described merge and the merged work stay", () => {
  const { bareMerge } = require(path.join(ROOT, "lib/daily-summary-commits.js"));
  // Invented subjects for 2023-10-26.
  assert.equal(bareMerge("Merge branch 'worktree-agent-da1b2ade2ac114792'"), true);
  assert.equal(bareMerge("Merge branch 'main' of github.com:user/jori"), true);
  assert.equal(bareMerge("Merge remote-tracking branch 'origin/main' into main"), true);
  assert.equal(bareMerge("Merge the phone sign-in page for the shop Chrome (browser.example.com)"), false);
  assert.equal(bareMerge("Merge branch 'x': and also fix the Quinn agenda"), false);
  const day = [
    { sha: "24558539", at: "2023-10-25T11:57:41Z", subject: "English- and Hebrew-language events wherever you are, not just home: new language-events-watch lane" },
    { sha: "ffcb622c", at: "2023-10-25T11:58:32Z", subject: "Merge branch 'worktree-agent-da1b2ade2ac114792'" },
    { sha: "ef8629d8", at: "2023-10-25T07:13:39Z", subject: "Merge the phone sign-in page for the shop Chrome (browser.example.com)" },
  ];
  const c = dayCommits(day, [FIRST, SECOND], JLM, [FIRST, SECOND], { night: NIGHT });
  const bySha = Object.fromEntries(c.map((x) => [x.sha, x]));
  assert.equal(bySha["ffcb622c"].omitted, "merge");
  assert.equal(bySha["24558539"].omitted, undefined, "the merged work itself is listed");
  assert.equal(bySha["ef8629d8"].omitted, undefined, "a merge with its own description is kept");
  const { uncovered } = commitLines(c, []);
  assert.deepEqual(uncovered.sort(), ["24558539", "ef8629d8"], "nothing falls back to the raw 'Merge branch' subject");
  // A merge outranks the routine tag, so `why` says what it is.
  const both = dayCommits([{ sha: "2a6cdddc", at: "2023-10-25T11:58:32Z", subject: "Merge branch 'worktree-agent-a1'" }],
    [FIRST, SECOND], JLM, [FIRST, SECOND], { routineTags: new Set(["[auto-impl]"]) });
  assert.equal(both[0].omitted, "merge");
});

// A commit that landed after the stop the user left ended, before the next one began,
// still belongs to that stop, but a diary prints it after the stop's travel
// line: an approval sat under a stop that had already ended, above the
// "<time> · N min to next" line.
test("work that landed between stops prints after the travel line, in time order", () => {
  const between = [{ sha: "37cd681e", at: "2023-10-24T17:05:00Z", subject: "self-improve: apply owner-approved fix (Face-ID)" }];
  const legs = [{ from: "s1", to: "s2", duration_min: 90, distance_km: 3.2, mode: null }];
  const day = { date: "2023-10-24", tz: NY, tzs: [NY], stops: STOPS, travel_legs: legs, commits: dayCommits(between, STOPS, NY) };
  const placed = placeCommits(day.commits, STOPS);
  assert.equal(placed[0].stop_id, "s1");
  assert.equal(placed[0].after_stop, true);
  const html = assemble(buildSkeleton(day, {}), { commits: [{ shas: ["37cd681e"], text: "You approved a fix." }] });
  assert.ok(!html.includes("{{"));
  const flat = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(flat, /12:30pm · 1h 30m [^.]*\. 1:05pm You approved a fix\. 2:00pm ·/,
    "the 1:05pm line comes after the 12:30pm travel line and before the next stop");
});

test("work at the stop stays inside it; JORI_WORK_AFTER_LEG=0 keeps every line inside the stop", () => {
  const during = [{ sha: "f713e93b", at: "2023-10-24T15:00:00Z", subject: "x" }];
  assert.ok(!placeCommits(dayCommits(during, STOPS, NY), STOPS)[0].after_stop);
  process.env.JORI_WORK_AFTER_LEG = "0";
  try {
    const between = [{ sha: "37cd681e", at: "2023-10-24T17:05:00Z", subject: "x" }];
    assert.ok(!placeCommits(dayCommits(between, STOPS, NY), STOPS)[0].after_stop);
  } finally { delete process.env.JORI_WORK_AFTER_LEG; }
});

// 2023-11-11: the walks the step counter found under a stop were printed as paragraphs
// above its work list, so a 10pm walk sat over two 5pm work lines of the same stop.
test("a walk under a stop is listed among its work lines in time order", () => {
  const home = { id: "s1", start: "08:30", end: "23:30", start_ts_ms: Date.parse("2023-10-24T12:30:00Z"), end_ts_ms: Date.parse("2023-10-25T03:30:00Z"),
    duration_min: 900, place: { name: "Home A" }, title: "Home A", title_certainty: "answered", provenance: { tier: "CONFIRMED" } };
  const walk = (from, to, steps) => ({ kind: "in_stop", stop_id: "s1", start_ms: Date.parse(from), end_ms: Date.parse(to),
    mins: Math.round((Date.parse(to) - Date.parse(from)) / 60000), steps });
  const raw = [{ sha: "2a6cdddc", at: "2023-10-24T20:49:00Z", subject: "a fix" }];
  const day = { date: "2023-10-24", tz: NY, tzs: [NY], stops: [home], travel_legs: [], commits: dayCommits(raw, [home], NY),
    steps: { walks: [walk("2023-10-24T19:26:00Z", "2023-10-24T19:36:00Z", 650), walk("2023-10-25T02:01:00Z", "2023-10-25T02:15:00Z", 850)] } };
  const prose = { commits: [{ shas: ["2a6cdddc"], text: "You made a fix." }] };
  const html = assemble(buildSkeleton(day, {}), prose);
  const early = html.indexOf("Walk 3:26"), work = html.indexOf("You made a fix."), late = html.indexOf("Walk 10:01");
  assert.ok(early > 0 && early < work && work < late, `walk, work, walk in time order: ${early} ${work} ${late}`);
  process.env.JORI_WALK_IN_LIST = "0";
  try {
    const old = assemble(buildSkeleton(day, {}), prose);
    assert.ok(old.indexOf("Walk 10:01") < old.indexOf("You made a fix."), "the switch prints the walks above the list again");
  } finally { delete process.env.JORI_WALK_IN_LIST; }
});
