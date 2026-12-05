// hum-resolve-first-location-guard.test.mjs — a "where were you?" question is
// dropped only when the location store already names the stop.
//
// The shape that built it: a 24-minute stop went unnamed (the phone's street
// address only). Hum asked twice where the user had been; both times the
// resolve-first model called it "resolved" from an errand on file (an open
// returns task, drop-off emails timed after that stop ended) that named no
// place, and dropped the question. A dropped question writes nothing back, so
// the stop stayed unnamed. Now code checks the store; the model's verdict is
// only a suggestion. Synthetic ids, places and times; no network, no model.
//
// Run: node --test tests/hum-resolve-first-location-guard.test.mjs
import "./synthetic-instance.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveFirst, buildPrompt, rememberIfSettled, isSuppressedQuestion, locationGuard } from "../lib/hum-resolve-first.mjs";
import { stopRef, stopNamedInStore } from "../lib/location-stop-named.mjs";

const VISIT = "00000000-0000-4000-8000-0000000000a1";
const QUESTION = "You stopped near 1 Example Ave for about 20 minutes a little while ago. Where were you?";
const SECTIONS = [
  { id: "tasks", title: "Tasks", as_of: "read live", text: "open: return two parcels to the shop (due today)" },
  { id: "mail", title: "Mail", as_of: "read live", text: "11:28 drop-off confirmation for both parcels" },
];
const gather = async () => SECTIONS;
const model = (obj) => async () => ({ out: JSON.stringify(obj), error: null });
const ERRAND = { verdict: "resolved", floats: "where the stop was", answer: "It was the returns run.", sources: ["tasks", "mail"],
  checked: "tasks and mail", useful_fyi: false, fyi_text: null, gap_text: null };
const input = { message: QUESTION, intent: "hum:location_context:question",
  context: { kind: "question", lane: "location_context", dedup_key: `location_ask:${VISIT}`,
    finding: { topic: "location_context", dedup_key: `location_ask:${VISIT}`, supporting_data: { visit_id: VISIT } } } };
const deps = (over) => ({ gather, killSwitch: false, taskLive: async () => null, lookup: null, ...over });

test("an errand that names no place cannot drop a where-were-you question", async () => {
  let asked = null;
  const d = await resolveFirst(input, deps({ model: model(ERRAND), locationNamed: async (ref) => { asked = ref; return { named: false }; } }));
  assert.equal(asked.id, VISIT);
  assert.equal(d.action, "send", "the question goes out as written");
  assert.equal(d.location_guard.overrode, true);
  assert.equal(d.location_guard.model_action, "drop");
  assert.equal(isSuppressedQuestion(d), false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hrf-loc-"));
  assert.equal(rememberIfSettled(d, { file: path.join(dir, "store.jsonl") }), false, "nothing settled, nothing remembered");
});

test("a place the records name rides along as a suggestion, never as fact", async () => {
  const d = await resolveFirst(input, deps({ model: model({ ...ERRAND, useful_fyi: true, fyi_text: "You were at Example Fresh.", place_named: "Example Fresh" }),
    locationNamed: async () => ({ named: false }) }));
  assert.equal(d.action, "rewrite");
  assert.equal(d.still_question, true);
  assert.ok(d.text.startsWith(QUESTION), "the original question leads");
  assert.ok(d.text.includes("Example Fresh"));
  assert.ok(d.text.includes("rather hear it from you"));
});

test("a stop already named in the store is dropped as before", async () => {
  const d = await resolveFirst(input, deps({ model: model(ERRAND), locationNamed: async () => ({ named: true, by: "row user-confirmed" }) }));
  assert.equal(d.action, "drop");
  assert.equal(d.location_guard.named, true);
  assert.ok(!d.location_guard.overrode);
});

test("a store that cannot be read sends the question", async () => {
  const d = await resolveFirst(input, deps({ model: model(ERRAND), locationNamed: async () => { throw new Error("down"); } }));
  assert.equal(d.action, "send");
  assert.match(d.location_guard.error, /down/);
});

test("other lanes and a still-open question are untouched", async () => {
  const other = { ...input, intent: "hum:travel:question", context: { ...input.context, lane: "travel" } };
  const d = await resolveFirst(other, deps({ model: model(ERRAND), locationNamed: async () => { throw new Error("must not be called"); } }));
  assert.equal(d.action, "drop");
  const g = await locationGuard({ lane: "location_context", context: input.context, act: { action: "send" }, v: ERRAND, message: QUESTION,
    deps: { locationNamed: async () => { throw new Error("must not be called"); } } });
  assert.equal(g.act.action, "send");
  assert.equal(g.guard, undefined);
});

test("the prompt tells the model a time must fall inside the stop's window", () => {
  const p = buildPrompt({ message: QUESTION, intent: input.intent, lane: "location_context", kind: "question", finding: null, sections: SECTIONS });
  assert.ok(p.includes("only a record that NAMES the place"));
  assert.ok(p.includes("falls inside that stop's own window"));
  assert.ok(p.includes("place_named"));
});

test("an installation's own rule_resolved cannot drop the location rule", async () => {
  const { buildPrompt: bp, LOCATION_RULE_SENTENCE } = await import("../lib/hum-resolve-first.mjs");
  const p = bp({ message: QUESTION, intent: input.intent, lane: "location_context", kind: "question", finding: null, sections: SECTIONS });
  const occurrences = p.split("only a record that NAMES the place").length - 1;
  assert.equal(occurrences, 1, "once, not twice, when the default is in use");
  assert.ok(typeof LOCATION_RULE_SENTENCE === "function");
});

test("store check: a neighbour that only grazes the window, or sits across the plaza, does not name it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hrf-store2-"));
  const confirmedFile = path.join(dir, "confirmed.json");
  const row = { id: VISIT, place_name: "1 Example Ave", place_type: "address", arrived_at: "2026-01-29T15:56:00Z",
    departed_at: "2026-01-29T16:21:00Z", latitude: 10, longitude: 20 };
  process.env.SUPABASE_SERVICE_ROLE_KEY ||= "test-key";
  // A named twin 100 m off whose stretched departure covers the whole window.
  const twin = { id: "t", place_name: "Example Sushi", place_type: "user-confirmed", latitude: 10.0009, longitude: 20,
    arrived_at: "2026-01-29T15:00:00Z", departed_at: "2026-01-29T16:30:00Z" };
  // A named twin at the spot that only grazes the first 3 minutes.
  const graze = { ...twin, id: "g", latitude: 10, arrived_at: "2026-01-29T15:30:00Z", departed_at: "2026-01-29T15:59:00Z" };
  const fetchFn = async (url) => ({ ok: true, json: async () => (url.includes(`id=eq.${VISIT}`) ? [row] : [twin, graze]) });
  fs.writeFileSync(confirmedFile, JSON.stringify([{ name: "Example Sushi", centroid: { lat: 10.0009, lon: 20 },
    stop_window: { start: "2026-01-29T15:00:00Z", end: "2026-01-29T16:30:00Z" } }]));
  const r = await stopNamedInStore({ id: VISIT, uuid: true }, { fetchFn, confirmedFile });
  assert.equal(r.named, false);
});

test("stopRef reads our own ids, never the message", () => {
  assert.deepEqual(stopRef({ dedup_key: `location_ask:${VISIT}` }), { id: VISIT, uuid: true });
  assert.deepEqual(stopRef({ dedup_key: "location_ask:lc-20260129-1120-10.000-20.000" }), { id: "lc-20260129-1120-10.000-20.000", uuid: false });
  assert.equal(stopRef({ dedup_key: "walk:abc" }), null);
});

test("store check: a confirmed stop overlapping the window names it; an address row does not", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hrf-store-"));
  const confirmedFile = path.join(dir, "confirmed.json");
  const row = { id: VISIT, place_name: "1 Example Ave", place_type: "address", arrived_at: "2026-01-29T15:56:00Z",
    departed_at: "2026-01-29T16:21:00Z", latitude: 10, longitude: 20 };
  const fetchFn = async (url) => ({ ok: true, json: async () => (url.includes(`id=eq.${VISIT}`) ? [row] : []) });
  process.env.SUPABASE_SERVICE_ROLE_KEY ||= "test-key";
  fs.writeFileSync(confirmedFile, "[]");
  assert.equal((await stopNamedInStore({ id: VISIT, uuid: true }, { fetchFn, confirmedFile })).named, false);
  fs.writeFileSync(confirmedFile, JSON.stringify([{ name: "Example Fresh", centroid: { lat: 10.0003, lon: 20 },
    stop_window: { start: "2026-01-29T15:56:00Z", end: "2026-01-29T16:21:00Z" } }]));
  const r = await stopNamedInStore({ id: VISIT, uuid: true }, { fetchFn, confirmedFile });
  assert.equal(r.named, true);
  assert.equal(r.name, "Example Fresh");
  const confirmedRow = { ...row, place_type: "user-confirmed", place_name: "Example Fresh" };
  fs.writeFileSync(confirmedFile, "[]");
  const f2 = async () => ({ ok: true, json: async () => [confirmedRow] });
  assert.equal((await stopNamedInStore({ id: VISIT, uuid: true }, { fetchFn: f2, confirmedFile })).named, true);
});
