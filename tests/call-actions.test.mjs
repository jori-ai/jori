// call-actions.test.mjs — the action items of the user's calls, both sides, and
// their follow-up (lib/call-actions.mjs), plus the log fields that feed them
// (lib/call-log.mjs). Synthetic people; no network, no model.
//
// Run: node --test tests/call-actions.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.JORI_OWNER_NAME = "Ann";
process.env.JORI_OWNER_ID = "ann";
process.env.JORI_OWNER_EMAIL = "ann@example.org";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const CL = await import(path.join(ROOT, "lib/call-log.mjs"));
const CA = await import(path.join(ROOT, "lib/call-actions.mjs"));

const TZ = "America/New_York";
const rec = { uuid: "U1==", start: "2023-11-20T15:00:00Z", end: "2023-11-20T15:45:00Z", minutes: 45, topic: "", guests: [{ name: "Rob Day", email: null, minutes: 44 }] };
const candidates = [{ id: "user_robin_day", title: "Robin Day", description: "a client" }];
const answer = {
  title: "Pilot scope with Robin", summary: "Ann and Robin agreed the pilot scope.", points: ["Pilot scope"],
  remember: ["Robin's team starts the pilot in January"],
  next_steps_ann: [{ step: "Send Robin the pilot proposal", due: "2023-11-22" }, { step: "Ask legal about the NDA", due: null }],
  next_steps_others: [{ who: "Robin Day", step: "Share last quarter's numbers", due: null }],
  done_items: [],
  people: [{ participant: "Rob Day", wiki_id: "user_robin_day", name: "Robin Day" }], language: "en",
};

test("the log takes items with dates, facts to remember, and only offered done ids", () => {
  const ctx = { rec, candidates, hasContent: true, openItems: [{ id: "ca-aaaaaa-1" }] };
  assert.equal(CL.validateLog(answer, ctx), null);
  assert.equal(CL.validateLog({ ...answer, done_items: ["ca-aaaaaa-1"] }, ctx), null);
  assert.match(CL.validateLog({ ...answer, done_items: ["ca-zzzzzz-9"] }, ctx), /done_items/);
  assert.match(CL.validateLog({ ...answer, next_steps_ann: [{ step: "x", due: "Friday" }] }, ctx), /next_steps_ann/);
  // the older shape (plain strings) still passes
  assert.equal(CL.validateLog({ ...answer, next_steps_ann: ["Send it"] }, ctx), null);
  const log = CL.cleanLog(answer, rec);
  assert.deepEqual(log.next_steps_ann, ["Send Robin the pilot proposal", "Ask legal about the NDA"]);
  assert.deepEqual(log.due, { self: ["2023-11-22", null], others: [null] });
  assert.deepEqual(log.remember, ["Robin's team starts the pilot in January"]);
});

test("the prompt lists earlier open items and reads the transcript as a transcript", () => {
  const p = CL.logPrompt(rec, { kind: "transcript", text: "Ann: hi" }, candidates, TZ, [], [{ id: "ca-aaaaaa-1", owner: "other", who: "Robin Day", step: "Send the deck", call_date: "2023-11-13" }]);
  assert.ok(p.includes("ca-aaaaaa-1 | Robin Day | Send the deck | from the call on 2023-11-13"));
  assert.ok(p.includes("machine transcript"));
  assert.ok(!p.includes("Zoom's AI wrote"));
});

const entry = { ...rec, tz: TZ, local_date: "2023-11-20", status: "logged", source: "transcript", log: CL.cleanLog(answer, rec) };

test("a logged call's items go in the ledger once, both sides, with ids", () => {
  const store = { calls: { [entry.uuid]: entry } };
  const { added } = CA.recordEntry(store, entry, "next_steps_ann", Date.parse("2023-11-20T16:00:00Z"));
  assert.equal(added.length, 3);
  assert.deepEqual(added.map((a) => [a.owner, a.who, a.due]), [["self", null, "2023-11-22"], ["self", null, null], ["other", "Robin Day", null]]);
  assert.equal(added[2].wiki_id, "user_robin_day");
  assert.match(added[0].id, /^ca-[0-9a-f]{6}-1$/);
  CA.setStatus(store, added[1].id, "done", { note: "legal said fine" });
  assert.equal(CA.recordEntry(store, entry, "next_steps_ann").added.length, 0);
  assert.equal(store.actions[added[1].id].status, "done"); // a re-log never reopens it
  // a later call with the same person sees their open items and can close them
  assert.deepEqual(CA.openItemsFor(store, [{ wiki_id: "user_robin_day", name: "Robin Day" }]).map((a) => a.id).sort(), [added[0].id, added[2].id].sort());
  const later = { ...entry, uuid: "U2==", local_date: "2023-11-24", log: { ...CL.cleanLog({ ...answer, next_steps_ann: [], next_steps_others: [] }, rec), done_items: [added[2].id] } };
  const { closed } = CA.recordEntry(store, later, "next_steps_ann");
  assert.deepEqual(closed.map((a) => a.id), [added[2].id]);
  assert.equal(store.actions[added[2].id].closed_by, "call");
});

// The whole day in one step: the tick claims the pick, the turn settles it.
const raise = (store, plan) => { CA.claimFollowup(store, plan); CA.settleFollowup(store, { date: plan.date, outcome: "sent" }); };
const at = (d, h = 10) => Date.parse(`${d}T${String(h + 5).padStart(2, "0")}:00:00Z`); // h o'clock in TZ (UTC-5 in November)

test("follow-up pacing: due dates, then day 2/5/10 for the user and 3/6/11 for others, once a day", () => {
  const store = { calls: { [entry.uuid]: entry } };
  CA.recordEntry(store, entry, "next_steps_ann");
  assert.equal(CA.followupPlan(store, { tz: TZ, now: at("2023-11-21") }).due, false); // day 1: nothing
  const d2 = CA.followupPlan(store, { tz: TZ, now: at("2023-11-22") });
  assert.equal(d2.due, true);
  assert.equal(d2.text, undefined); // code picks; the words are the turn's
  assert.deepEqual(d2.items.map((x) => x.why), ["due today", "from the call on 2023-11-20"]); // NDA hits day 2
  assert.equal(CA.followupPlan(store, { tz: TZ, now: at("2023-11-22", 7) }).why, "before 9:00");
  raise(store, d2);
  assert.equal(CA.followupPlan(store, { tz: TZ, now: at("2023-11-22", 15) }).due, false); // one a day
  const d3 = CA.followupPlan(store, { tz: TZ, now: at("2023-11-23") });
  assert.deepEqual(d3.items.map((x) => [x.item.owner, x.why]), [["self", "due 2023-11-22, 1 day ago"], ["other", "from the call on 2023-11-20"]]);
  raise(store, d3);
  // a done item is never raised again; a missed mark day is caught up once
  CA.setStatus(store, Object.values(store.actions).find((a) => a.due).id, "done");
  const d9 = CA.followupPlan(store, { tz: TZ, now: at("2023-11-29") });
  assert.deepEqual(d9.items.map((x) => x.item.owner), ["self", "other"]);
  raise(store, d9);
  // the last marks: day 10 for the user's, day 11 for Robin's; then quiet for good
  const d10 = CA.followupPlan(store, { tz: TZ, now: at("2023-11-30") });
  assert.deepEqual(d10.items.map((x) => x.item.owner), ["self"]);
  raise(store, d10);
  const d11 = CA.followupPlan(store, { tz: TZ, now: at("2023-12-01") });
  assert.deepEqual(d11.items.map((x) => x.item.owner), ["other"]);
  raise(store, d11);
  assert.equal(CA.followupPlan(store, { tz: TZ, now: at("2023-12-24") }).due, false);
});

test("a claimed day waits for its turn, is retried once, then left for the next day", () => {
  const store = { calls: { [entry.uuid]: entry } };
  CA.recordEntry(store, entry, "next_steps_ann");
  const plan = (h, d = "2023-11-22") => CA.followupPlan(store, { tz: TZ, now: at(d, h) });
  CA.claimFollowup(store, plan(9), at("2023-11-22", 9));
  assert.equal(plan(10).why, "a turn already has today's follow-up");
  // not dispatched after all: the next tick picks again, and it does not count as a turn
  CA.releaseFollowup(store);
  assert.equal(plan(10).due, true);
  CA.claimFollowup(store, plan(10), at("2023-11-22", 10));
  assert.equal(plan(11).due, false);
  assert.equal(plan(12).due, true); // the turn never settled the day
  CA.claimFollowup(store, plan(12), at("2023-11-22", 12));
  assert.match(plan(16).why, /2 turns did not finish/);
  assert.equal(plan(9, "2023-11-23").due, true); // nothing was raised, so nothing is lost
});

test("the turn gets the claimed items with their call, less what was closed or moved since", () => {
  const store = { calls: { [entry.uuid]: entry } };
  const [mine, nda] = CA.recordEntry(store, entry, "next_steps_ann").added;
  assert.deepEqual(CA.followupItems(store, "2023-11-22"), []);
  assert.match(CA.followupRefusal(store, "2023-11-22"), /no follow-up was picked today/);
  CA.claimFollowup(store, CA.followupPlan(store, { tz: TZ, now: at("2023-11-22") }));
  assert.equal(CA.followupRefusal(store, "2023-11-22"), null);
  assert.match(CA.followupRefusal(store, "2023-11-23"), /no follow-up was picked today/); // a turn that runs past midnight
  const items = CA.followupItems(store, "2023-11-22");
  assert.deepEqual(items.map((i) => i.id), [mine.id, nda.id]);
  assert.deepEqual(items[0].call, { date: "2023-11-20", with: "Robin Day", title: "Pilot scope with Robin", summary: "Ann and Robin agreed the pilot scope." });
  CA.setStatus(store, mine.id, "done", { by: "followup" });
  CA.setStatus(store, nda.id, "due", { due: "2023-11-28" });
  assert.deepEqual(CA.followupItems(store, "2023-11-22"), []);
  // a moved item counts as raised today, and its new date still gets its own follow-ups
  CA.settleFollowup(store, { date: "2023-11-22", outcome: "silent" });
  assert.match(CA.followupRefusal(store, "2023-11-22"), /already done \(silent\)/);
  assert.equal(CA.followupReason(store.actions[nda.id], "2023-11-28"), "due today");
});

// bin/call-log end to end, with a stand-in for jori-send-curl that records its arguments.
function cli(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "call-log-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "call-log.json"), sent = path.join(dir, "sent"), stub = path.join(dir, "send");
  fs.writeFileSync(stub, `#!/bin/bash
printf '%s\\n' "$@" >> "${sent}"
cp "${file}" "${dir}/during.json"
[ -n "$STUB_SLEEP" ] && sleep "$STUB_SLEEP"
while [ $# -gt 1 ]; do [ "$1" = --capture-id ] && [ -n "$STUB_RESULT" ] && printf '%s' "$STUB_RESULT" > "$2"; shift; done
exit \${STUB_RC:-0}
`, { mode: 0o755 });
  // A zone where it is noon now, so the 9:00 rule never decides the test.
  const off = 12 - new Date().getUTCHours();
  const tz = off === 0 ? "Etc/GMT" : `Etc/GMT${off > 0 ? "-" : "+"}${Math.abs(off)}`;
  const today = CA.localNow(Date.now(), tz).date;
  const item = { id: "ca-aaaaaa-1", uuid: "U1==", call_date: today, status: "open", nudges: [], owner: "self", who: null, wiki_id: null, step: "Send Robin the pilot proposal", due: today };
  fs.writeFileSync(file, JSON.stringify({ v: 1, calls: {}, actions: { [item.id]: item } }));
  const run = (args, { input = "", env = {} } = {}) => spawnSync(process.execPath, [path.join(ROOT, "bin/call-log"), "followup", ...args],
    { encoding: "utf8", input, env: { ...process.env, CALL_LOG_FILE: file, JORI_SEND_BIN: stub, JORI_TZ: tz, ...env } });
  return { run, today, id: item.id, store: () => JSON.parse(fs.readFileSync(file, "utf8")), during: () => JSON.parse(fs.readFileSync(path.join(dir, "during.json"), "utf8")),
    sent: () => (fs.existsSync(sent) ? fs.readFileSync(sent, "utf8") : "") };
}

test("call-log followup: the tick claims and sends nothing; the turn's message goes out once, gates on", (t) => {
  const c = cli(t);
  assert.equal(c.run(["--send"], { input: "Too early" }).status, 5); // nothing picked yet
  assert.equal(c.run(["--quiet"]).status, 0);
  assert.equal(c.sent(), "");
  assert.equal(c.run(["--quiet"]).status, 3); // claimed
  assert.deepEqual(JSON.parse(c.run(["--items"]).stdout).map((i) => i.id), [c.id]);
  assert.equal(c.run(["--send", "--checked", "x"]).status, 2); // no message
  assert.equal(c.run(["--send"], { input: "Hi" }).status, 2);  // nothing checked
  const r = c.run(["--send", "--checked", "no mail to Robin since the call"], { input: "Did the proposal go to Robin?\n" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(c.sent().startsWith("--intent\ncall-log\n"));
  assert.ok(c.sent().endsWith("Did the proposal go to Robin?\n"));
  assert.ok(c.sent().includes("no mail to Robin since the call"));
  assert.ok(!c.sent().includes("--skip-precheck"));
  assert.equal(c.during().followup.last_date, c.today); // settled before the send, so a killed caller cannot send twice
  assert.deepEqual(c.store().actions[c.id].nudges, [c.today]);
  assert.equal(c.run(["--send"], { input: "Again" }).status, 5);
  assert.equal(c.run(["--quiet"]).status, 3);
});

test("call-log followup: a failed send reopens the day, a held one does not, a quiet day sends nothing", (t) => {
  const c = cli(t);
  c.run([]);
  assert.equal(c.run(["--send", "--checked", "x"], { input: "Hi", env: { STUB_RC: "6" } }).status, 1);
  assert.deepEqual(c.store().actions[c.id].nudges, []);
  assert.equal(c.store().followup.last_date, undefined);
  const held = c.run(["--send", "--checked", "x"], { input: "Hi", env: { STUB_RESULT: '{"suppressed":true,"by":"speak-gate","reason":"known"}' } });
  assert.equal(held.status, 0);
  assert.match(held.stdout, /held by a gate, do not send it again: known/);
  assert.equal(c.store().followup.outcome, "held");
  // a send that outlasts the wait may have gone out: the day stays settled
  const slow = cli(t);
  slow.run([]);
  assert.equal(slow.run(["--send", "--checked", "x"], { input: "Hi", env: { STUB_SLEEP: "2", CALL_LOG_SEND_TIMEOUT_MS: "300" } }).status, 0);
  assert.equal(slow.store().followup.last_date, slow.today);
  const q = cli(t);
  q.run([]);
  assert.equal(q.run(["--settle"]).status, 2);
  assert.equal(q.run(["--settle", "already tracked"]).status, 0);
  assert.equal(q.sent(), "");
  assert.deepEqual([q.store().followup.outcome, q.store().followup.note], ["silent", "already tracked"]);
  assert.equal(q.run([]).status, 3);
});

test("a new date resets its follow-ups; past-due nudges stop after three", () => {
  const store = { calls: { [entry.uuid]: entry } };
  const [mine] = CA.recordEntry(store, entry, "next_steps_ann").added;
  for (const d of ["2023-11-22", "2023-11-23", "2023-11-24"]) store.actions[mine.id].nudges.push(d);
  assert.equal(CA.followupReason(store.actions[mine.id], "2023-11-25"), null);
  CA.setStatus(store, mine.id, "due", { due: "2023-11-28" });
  assert.equal(CA.followupReason(store.actions[mine.id], "2023-11-28"), "due today");
  assert.throws(() => CA.setStatus(store, mine.id, "due", { due: "next week" }), /YYYY-MM-DD/);
  assert.throws(() => CA.setStatus(store, "ca-nope-1", "done"), /no action item/);
});

test("the recap names the call, both sides' items and what got done", () => {
  const store = { calls: { [entry.uuid]: entry } };
  const { added } = CA.recordEntry(store, entry, "next_steps_ann");
  const t = CA.recapText(entry, added, [], { who: "Robin Day" });
  assert.ok(t.startsWith("Call with Robin Day, 45 min: Pilot scope with Robin."));
  assert.ok(t.includes("• Send Robin the pilot proposal (by 2023-11-22)"));
  assert.ok(t.includes("Theirs:\n• Robin Day: Share last quarter's numbers"));
  assert.ok(t.includes("(from the call's transcript)"));
});

test("the person page line keeps the facts worth remembering", () => {
  const line = CL.personLine(entry, "user_robin_day");
  assert.ok(line.includes("Worth remembering: Robin's team starts the pilot in January."));
});
