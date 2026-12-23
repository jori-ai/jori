// daily-summary-settle.test.mjs — the day's facts settle as JSON, iteratively,
// BEFORE anything is formatted (the user wants the day skeleton building to be
// deterministic JSON, allows multiple passes to get the JSON right, and wants the
// final email formatted only once the JSON is as good as it can get.)
//
// The case that forced the split is reproduced here in generic form: Jori asked
// about a window, and the user answered two hours and three unrelated Jori
// messages later, with two OTHER location asks still open. The old pipeline
// titled that window "~Place A? · unconfirmed (also: Place B, Place C)" and wrote
// correct prose underneath it. Settling now binds the answer to the right ask, and the
// title is decided once, in the JSON, before any HTML exists.
//
// Run: node --test tests/daily-summary-settle.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { settleDay, mineAskAnswers, settleDrivesByTaps, _internal } = require(path.join(ROOT, "lib/daily-summary-day.js"));
const { _internal: render } = require(path.join(ROOT, "lib/daily-summary-render.js"));

const iso = (hhmm) => `2023-07-30T${hhmm}:00+02:00`;

// The three location-enrich asks Jori actually sent that day, plus the
// unrelated traffic between them, plus the user's single answer.
const MESSAGES = [
  { id: "m1", role: "assistant", created_at: iso("12:54"),
    content: "31m near the port around 12:03 today, but GPS shows you moving/driving over a wide stretch (~1.4km) the whole time, not parked anywhere — real stop somewhere (MIRABO for lunch, maybe?), or just driving back from the coastal walk?" },
  { id: "m2", role: "user", created_at: iso("12:54"), content: "Yes. Harborview was canceled." },
  { id: "m3", role: "assistant", created_at: iso("13:09"),
    content: "9m near Plage Fernwick around 12:42 — but GPS shows you moving the whole stretch, not sitting still. Just a walk along the beach, or did you actually stop somewhere (Solstice, maybe)?" },
  { id: "m4", role: "assistant", created_at: iso("13:45"), content: "Daily summary emailed, 2 stop(s) I couldn't pin, reply to label." },
  { id: "m5", role: "assistant", created_at: iso("14:08"),
    content: "20m near a cluster of vacation rentals around 13:20, but GPS shows you drifting ~200m the whole time — wandering the block, or just back at your place?" },
  { id: "m6", role: "user", created_at: iso("15:06"), content: "We were walking along the coastline in the fernwick park." },
];

function day() {
  return {
    date: "2023-07-30",
    stops: [
      { id: "s-2", start: "12:02", end: "12:38", duration_min: 36,
        place: { name: "Résidence avec Piscine face au port", source: "google_places", confidence: 0.5 },
        alternatives: [{ name: "Standard Studio", distance_km: 0.05 }], sample_count: 3, pattern: "browse",
        start_ts_ms: Date.parse(iso("12:02")), end_ts_ms: Date.parse(iso("12:38")) },
      { id: "s-3", start: "12:42", end: "12:55", duration_min: 13,
        place: { name: "L'Auberge", source: "osm_overpass", confidence: 0.5, distance_m: 40 },
        alternatives: [{ name: "Domino's", distance_km: 0.05 }, { name: "Cafe Five", distance_km: 0.06 }],
        sample_count: 12, pattern: "browse", companions: ["Sam"],
        start_ts_ms: Date.parse(iso("12:42")), end_ts_ms: Date.parse(iso("12:55")) },
      { id: "s-4", start: "13:06", end: "13:20", duration_min: 14,
        place: { name: "T2 Sea View", source: "google_places", confidence: 0.5 },
        alternatives: [{ name: "Vrbo Property", distance_km: 0.05 }], sample_count: 3, pattern: "browse",
        start_ts_ms: Date.parse(iso("13:06")), end_ts_ms: Date.parse(iso("13:20")) },
    ],
  };
}

test("his answer binds to the ask it answers, not the newest or the nearest", () => {
  const d = day();
  const { answers } = mineAskAnswers(MESSAGES, d.stops);
  assert.equal(answers.length, 1, JSON.stringify(answers));
  const a = answers[0];
  // Three asks were open at 15:06. "fernwick" is the discriminating token.
  assert.equal(a.stop_id, "s-3");
  assert.equal(a.kind, "movement");
  assert.equal(a.label, "We were walking along the coastline in the fernwick park");
  assert.equal(a.method, "overlap");
});

test("settling titles the answered window with his words and leaves the others hedged", () => {
  const d = day();
  const out = settleDay(d, { messages: MESSAGES });

  const byId = Object.fromEntries(out.stops.map(s => [s.id, s]));
  assert.equal(byId["s-3"].provenance.title, "Fernwick Park");
  assert.equal(byId["s-3"].provenance.movement_note, "We were walking along the coastline in the fernwick park");
  assert.equal(byId["s-3"].provenance.certainty, "answered");
  assert.equal(byId["s-3"].provenance.title_kind, "movement");
  assert.deepEqual(byId["s-3"].provenance.alternatives, []);
  assert.equal(byId["s-3"].needs_review, null);

  // The two the user did NOT answer stay honest guesses — this is the behavior the
  // change must not break. A guess belongs in a title exactly where no answer is.
  assert.equal(byId["s-2"].provenance.certainty, "weak_guess");
  assert.ok(byId["s-2"].needs_review, "an unanswered thin guess should still ask for review");
  assert.equal(byId["s-4"].provenance.certainty, "weak_guess");
});

test("the header formats the settled title and decides nothing itself", () => {
  const d = day();
  settleDay(d, { messages: MESSAGES });
  const h = render.stopHeaderHtml(d.stops[1]).replace(/<[^>]+>/g, "");
  // start-time header, not a start-end range
  assert.match(h, /12:42pm · Fernwick Park · walking/);
  assert.doesNotMatch(h, /Auberge|Domino|Comptoir|unconfirmed|~/);
  assert.match(h, /with Sam/);
});

test("a threaded reply binds exactly, with no keyword guessing", () => {
  const d = day();
  // Same three asks, but the user's reply names nothing at all — only the thread.
  const msgs = MESSAGES.slice(0, 5).concat([
    { id: "m6", role: "user", created_at: iso("15:06"), reply_to: "m3", content: "yeah just walking" },
  ]);
  const { answers } = mineAskAnswers(msgs, d.stops);
  assert.equal(answers.length, 1);
  assert.equal(answers[0].stop_id, "s-3");
  assert.equal(answers[0].method, "thread");
  assert.equal(answers[0].kind, "movement");
});

test("an ambiguous reply is left open rather than titling the wrong stop", () => {
  const d = day();
  // "walking" appears in ask m1 AND ask m3 — a tie. Nothing else discriminates.
  const msgs = MESSAGES.slice(0, 5).concat([
    { id: "m6", role: "user", created_at: iso("15:06"), content: "we were walking" },
  ]);
  const { answers, unattributed } = mineAskAnswers(msgs, d.stops);
  assert.deepEqual(answers, [], "a tie must drop, not guess");
  assert.equal(unattributed.length, 1, "but it must still be surfaced, not lost");
  const out = settleDay(d, { messages: msgs });
  assert.equal(out.stops.find(s => s.id === "s-3").provenance.certainty, "weak_guess");
});

// The mis-bindings a first cut of this produced when run against a real
// day. Every one came from treating "the only open location ask" as
// sufficient — the user answers Jori's questions out of order and hours late,
// so the most recent message is routinely not the one the user is replying to.
test("a reply to a DIFFERENT question never becomes a stop's title", () => {
  const d = day();
  const msgs = [
    { id: "q-cal", role: "assistant", created_at: iso("11:35"),
      content: "Your Riverton calendar has two stay events for Aug 1-Aug 10 — the Harborview listing was canceled 6/25 but it's still sitting there next to the real one with Valerie. Want me to flag it for removal?" },
    MESSAGES[0],                                                     // the 12:03 location ask, 12:54:05
    { id: "m2", role: "user", created_at: iso("12:55"), content: "Yes. Harborview was canceled." },
  ];
  // The location ask was the most recent message and the user replied seconds later —
  // but the user was answering the calendar question from 80 minutes earlier.
  const out = mineAskAnswers(msgs, d.stops);
  assert.deepEqual(out.answers, []);
  assert.equal(out.unattributed.length, 1, "surfaced for the agent, never dropped");
});

test("prose that mentions where he was is advisory, not a title", () => {
  const d = day();
  const msgs = [
    { id: "q-loc", role: "assistant", created_at: iso("12:45"),
      content: "9m near Plage Fernwick around 12:42 — real stop, or did you walk past the restaurants?" },
    { id: "u", role: "user", created_at: iso("13:03"),
      content: "We stopped at one of the restaurants and had a plate of cheeses and wine, near the fernwick park." },
  ];
  const { answers } = mineAskAnswers(msgs, d.stops);
  assert.equal(answers.length, 1);
  assert.equal(answers[0].kind, "venue");
  assert.equal(answers[0].applied, false, "a sentence must not be printed as a header");
  // So the stop stays hedged and lands on the agent's work-list.
  const out = settleDay(d, { messages: msgs });
  assert.equal(out.stops.find(s => s.id === "s-3").provenance.certainty, "weak_guess");
  assert.ok(out.stops.find(s => s.id === "s-3").needs_review);
});

test("a short name-like answer DOES become the title", () => {
  const d = day();
  const msgs = [
    { id: "q-loc", role: "assistant", created_at: iso("12:45"),
      content: "9m near Plage Fernwick around 12:42 — which place was that?" },
    { id: "u", role: "user", created_at: iso("13:03"), reply_to: "q-loc", content: "Le Modèle" },
  ];
  const out = settleDay(d, { messages: msgs });
  const s3 = out.stops.find(s => s.id === "s-3");
  assert.equal(s3.provenance.title, "Le Modèle");
  assert.equal(s3.provenance.certainty, "answered");
});

// Four location asks went out during a day at a theme park; the user answered
// all four in ONE threaded reply that evening. Binding it to the threaded ask alone
// loses three answers, and classifying the whole text (it contains "Just walked")
// would have marked a midday stop a non-stop and titled it with the entire
// paragraph. Attributing the pieces deterministically is not possible — an answer
// about lunch after a show shares its rare words with the SHOW ask, not the lunch
// ask it actually answers — so the reply is surfaced whole, with every candidate
// stop, for the agent to split.
test("one reply answering several asks is surfaced, never guessed at", () => {
  const t = (hhmm) => `2023-07-31T${hhmm}:00+02:00`;
  const stops = [
    { id: "p-1", start: "10:53", end: "11:51", start_ts_ms: Date.parse(t("10:53")), end_ts_ms: Date.parse(t("11:51")),
      place: { name: "Parc Exemple", source: "google_places", confidence: 0.5 }, sample_count: 8 },
    { id: "p-2", start: "11:51", end: "12:41", start_ts_ms: Date.parse(t("11:51")), end_ts_ms: Date.parse(t("12:41")),
      place: { name: "Le Relais Modèle", source: "google_places", confidence: 0.5 }, sample_count: 6 },
    { id: "p-3", start: "13:29", end: "14:39", start_ts_ms: Date.parse(t("13:29")), end_ts_ms: Date.parse(t("14:39")),
      place: { name: "Second Example", source: "google_places", confidence: 0.5 }, sample_count: 9 },
    { id: "p-4", start: "14:45", end: "15:04", start_ts_ms: Date.parse(t("14:45")), end_ts_ms: Date.parse(t("15:04")),
      place: { name: "Le Labyrinthe Modèle", source: "google_places", confidence: 0.5 }, sample_count: 5 },
  ];
  const msgs = [
    { id: "a1", role: "assistant", created_at: t("12:08"),
      content: "The Example Show around 10:53 (~1h there) — did you catch that show at Parc Exemple, or was it just walking the park before lunch?" },
    { id: "a2", role: "assistant", created_at: t("13:39"),
      content: "50m for lunch around Parc Exemple at 11:51, right after the show — but GPS shows you drifting ~300m the whole time, more like Le Relais Modèle or bouncing between a few food spots?" },
    { id: "a3", role: "assistant", created_at: t("14:54"),
      content: "Was the Second Example show your stop at Parc Exemple, ~1h10 starting 13:29?" },
    { id: "a4", role: "assistant", created_at: t("15:53"),
      content: "19m in the Parc Exemple park around 14:45, but GPS has you covering ~600m the whole stretch — sounds like walking between attractions rather than a stop somewhere. Or did you actually pause, like at Le Labyrinthe Modèle?" },
    { id: "u", role: "user", created_at: t("18:11"), reply_to: "a3",
      content: "No. We saw the first show, then the second show, then the arena show. We had lunch after the first show at the rotissirie (roast chicken and potatoes). Just walked around in between." },
  ];

  const { answers, multi } = mineAskAnswers(msgs, stops);
  assert.equal(multi.length, 1, "the reply must be recognized as covering several asks");
  assert.deepEqual(multi[0].candidates.map(c => c.stop_id), ["p-1", "p-2", "p-3", "p-4"]);
  assert.equal(multi[0].threaded_to, "a3");
  assert.ok(multi[0].segments.length >= 4, JSON.stringify(multi[0].segments));
  // Nothing auto-applied: no stop gets titled off a paragraph that spans four.
  assert.deepEqual(answers, []);

  // And every stop it covers is flagged for the agent, with the reason.
  const out = settleDay({ date: "2023-07-31", stops }, { messages: msgs });
  for (const s of out.stops) {
    assert.ok(s.needs_review, `${s.id} should be flagged`);
    assert.match(s.needs_review.reason, /covering several stops/);
  }
  // Critically: the 13:29 stop is NOT marked a non-stop by the stray "Just walked".
  const p3 = out.stops.find(s => s.id === "p-3");
  assert.notEqual(p3.provenance.title_kind, "movement");
  assert.ok(!p3.provenance.non_stop);
});

test('a bare "no" to a "was it X?" ask rejects the venue — it is not a non-stop', () => {
  const t = (hhmm) => `2023-07-31T${hhmm}:00+02:00`;
  const stops = [{ id: "p-3", start: "13:29", end: "14:39",
    start_ts_ms: Date.parse(t("13:29")), end_ts_ms: Date.parse(t("14:39")),
    place: { name: "Second Example", source: "google_places", confidence: 0.5 }, sample_count: 9 }];
  const msgs = [
    { id: "a3", role: "assistant", created_at: t("14:54"),
      content: "Was the Second Example show your stop at Parc Exemple, ~1h10 starting 13:29?" },
    { id: "u", role: "user", created_at: t("18:11"), reply_to: "a3", content: "No" },
  ];
  const { answers } = mineAskAnswers(msgs, stops);
  assert.equal(answers[0].kind, "rejection");
  assert.equal(answers[0].applied, false);

  const out = settleDay({ date: "2023-07-31", stops }, { messages: msgs });
  const p3 = out.stops[0];
  assert.ok(!p3.provenance.non_stop, "he rejected the venue, not the stop");
  assert.match(p3.needs_review.reason, /rejected the venue/);
});

test("a command is not an answer", () => {
  assert.equal(_internal.classifyAnswer("show me the flights").kind, "unclear");
  assert.equal(_internal.classifyAnswer("Le Modèle").kind, "venue");
  assert.equal(_internal.classifyAnswer("no").kind, "movement");
  assert.equal(_internal.classifyAnswer("just walking around").label, "Just walking around");
});

test("the agent's vetted name outranks a mined answer, and settling converges", () => {
  const d = day();
  const out = settleDay(d, { messages: MESSAGES, confirmed: { "s-3": "Le Modèle" } });
  const s3 = out.stops.find(s => s.id === "s-3");
  assert.equal(s3.provenance.title, "Le Modèle");
  assert.equal(s3.provenance.certainty, "answered");
  // Convergence is the contract: the loop must stop on its own, well inside the
  // cap, and say what each pass did.
  assert.ok(out.passes.length >= 1 && out.passes.length < _internal.MAX_PASSES,
    `expected convergence, got ${out.passes.length} passes`);
  assert.deepEqual(out.passes[out.passes.length - 1].titles_changed, []);
});

test("a user-confirmed row outranks an earlier mined answer to the same ask", () => {
  // A thread reply to an ask says the user was just passing through, then a
  // correction says it was a real stop with another person. The row
  // was re-confirmed; the mined first answer must not undo it.
  const d = day();
  const s3 = d.stops.find(s => s.id === "s-3");
  s3.place = { name: "Rover's walk at the North Harbor port", source: "user_confirmed", confidence: 1 };
  const msgs = MESSAGES.slice(0, 5).concat([
    { id: "m6", role: "user", created_at: iso("15:06"), reply_to: "m3", content: "Just passing through" },
  ]);
  assert.equal(mineAskAnswers(msgs, d.stops).answers[0].stop_id, "s-3", "the answer still binds");
  const out = settleDay(d, { messages: msgs });
  const got = out.stops.find(s => s.id === "s-3");
  assert.equal(got.provenance.title, "Rover's walk at the North Harbor port");
  assert.equal(got.provenance.certainty, "answered");
  assert.notEqual(got.user_non_stop, true);
});

test("no chat at all → pure resolver behavior, unchanged", () => {
  const d = day();
  const out = settleDay(d, {});
  assert.equal(out.stops.find(s => s.id === "s-3").provenance.certainty, "weak_guess");
  assert.deepEqual(out.ask_answers, []);
  assert.deepEqual(out.multi_answer_replies, []);
});

test("a reply about something else does not consume the open location asks", () => {
  // The false multi this branch produced on one day: an evening
  // message about a change of lodging has 3 sentences, and two location asks
  // happened to be open — so it was read as a multi-answer, marked BOTH asks
  // answered, and the genuine North Harbor answer that arrived later had nothing
  // left to bind to. Multi now requires per-segment evidence that the reply is
  // about a location ask at all.
  const d = day();
  const msgs = MESSAGES.slice(0, 5).concat([
    { id: "m7", role: "user", created_at: iso("18:17"),
      content: "Already canceled Riverton. Waiting for the host to approve the refund. As soon as that's confirmed will book the other apartment." },
    { id: "m8", role: "user", created_at: iso("18:23"), content: "We were walking along the coastline in the fernwick park." },
  ]);
  const { answers, multi } = mineAskAnswers(msgs, d.stops);
  assert.deepEqual(multi, [], "an off-topic reply is not a multi-answer");
  assert.equal(answers.length, 1, "and the real answer still lands");
  assert.equal(answers[0].stop_id, "s-3");
});

test("an ask from the NEXT day doesn't bind to a stop that merely covers its clock time", () => {
  // The chat window spans the target day and the next, so an evening ask
  // answered the following morning still lands. But an ask carries a clock time
  // with no date: a next-day ask about a show around 10:53 bound straight
  // onto the previous day's morning stop, which covers 10:53. A stop must also be
  // plausible for the ask — asked after it began, within 12h of it ending.
  const stops = [
    { id: "y-morning", start: "06:08", end: "11:29",
      start_ts_ms: Date.parse("2023-07-30T06:08:00+02:00"), end_ts_ms: Date.parse("2023-07-30T11:29:00+02:00"),
      place: { name: "8 Impasse Example", source: "confirmed_stop", confidence: 1 } },
    { id: "y-night", start: "22:24", end: "02:25",
      start_ts_ms: Date.parse("2023-07-30T22:24:00+02:00"), end_ts_ms: Date.parse("2023-07-31T02:25:00+02:00"),
      place: { name: "8 Impasse Example", source: "confirmed_stop", confidence: 1 } },
  ];
  const msgs = [
    // Next-day ask about a next-day stop — must NOT reach yesterday's 11:29 stop.
    { id: "far", role: "assistant", created_at: "2023-07-31T12:08:00+02:00",
      content: "The Example Show around 10:53 (~1h there) — did you catch that show at Parc Exemple, or was it just walking the park?" },
    // Next-day ask about LAST night's stop — this one must still work.
    { id: "near", role: "assistant", created_at: "2023-07-31T08:39:00+02:00",
      content: "Back at the cottage after the concert — home for the night, right? (in around 22:24, ~10h there)" },
    { id: "u", role: "user", created_at: "2023-07-31T09:00:00+02:00", reply_to: "near", content: "yes" },
  ];
  const asks = _internal.findAsks(msgs);
  const far = asks.find(a => a.id === "far"), near = asks.find(a => a.id === "near");
  assert.equal(_internal.stopCoveringMinutes(stops, far.minutes, { askAtMs: far.atMs }), null,
    "a 24h-old stop must not answer today's ask");
  assert.equal(_internal.stopCoveringMinutes(stops, near.minutes, { askAtMs: near.atMs }).id, "y-night",
    "but last night's stop still binds to this morning's ask");
});

test("a movement answer about a window inside a walk block keeps the walk's title (2023-10-25)", () => {
  // Place A: the walk home from Place B was built from the user's "not a stop" answers, and
  // a reply saying they were just passing through, given to an earlier ask,
  // then turned the whole block into "not a stop" with no title.
  const at = (hhmm) => `2023-10-25T${hhmm}:00+03:00`;
  const d = { date: "2023-10-25", stops: [
    { id: "s-4", start: "13:17", end: "14:12", duration_min: 55, place: { name: "פלאפל דוגמה", source: "user_confirmed", confidence: 1 },
      start_ts_ms: Date.parse(at("13:17")), end_ts_ms: Date.parse(at("14:12")) },
    { id: "s-5-walk", start: "14:37", end: "17:06", duration_min: 148, pattern: "browse", companions: ["Sam", "Noa"],
      place: { name: "Walk in גן לדוגמה", source: "excursion", confidence: 0.7 },
      excursion: { routed_m: 2796, away_m: 2046, mode: "walking", non_stop_run: true },
      start_ts_ms: Date.parse(at("14:37")), end_ts_ms: Date.parse(at("17:06")) },
  ] };
  const msgs = [
    { id: "a1", role: "assistant", created_at: at("18:54"),
      content: "Looking back to this afternoon, around 14:37 — 14:37–15:10 (33 min), around 32 Example Street, after Quill's coffee cart — which of these was it?\n\nhttps://example-project.supabase.co/storage/v1/object/public/daily-photos/stop-maps/example-map.png" },
    { id: "u1", role: "user", created_at: at("19:09"), reply_to: "a1", content: "Just passing through" },
  ];
  const mined = mineAskAnswers(msgs, d.stops).answers;
  assert.equal(mined.length, 1);
  assert.equal(mined[0].stop_id, "s-5-walk", "the answer binds to the walk");
  const out = settleDay(d, { messages: msgs });
  const walk = out.stops.find(s => s.id === "s-5-walk");
  assert.notEqual(walk.user_non_stop, true);
  assert.equal(walk.provenance.title, "Walk in גן לדוגמה");
});

// -----------------------------------------------------------------------------------------------------
// A leg the pace alone called a drive is an unsure ride when the day's charges show a transit fare and
// nothing that belongs to a car. A ride home with fixes the whole way at 29 km/h was drawn "Drive"
// (day-path calls 22 km/h and up "driving", and the motion sensor says automotive on a train too) while
// the day's only charge was a transit fare. The neutral word loses a detail; "drove" was a false
// statement. JORI_TAP_MODES=0 turns it off.
// -----------------------------------------------------------------------------------------------------
const tapT = (hm) => Date.parse(`2023-12-15T${hm}:00-05:00`);
const tapLeg = (id, from, to, over = {}) => ({ type: "leg", id, mode: "driving", mode_uncertain: false, median_kmh: 29.3, start_ms: tapT(from), end_ms: tapT(to),
  mins: (tapT(to) - tapT(from)) / 60000, routed_m: 5500, straight_m: 5100, ...over });
const tapJourney = (over = {}) => ({ id: "j-1", kind: "drive", mode: "drive", title: "Drive", source: "trace", mode_basis: "spine", pace_kmh: 20,
  start_ms: tapT("14:29"), end_ms: tapT("15:21"), ...over });
const tapDay = (legs, journeys = [tapJourney()]) => ({ path: { spine: legs }, routes: [], journeys });
const SUBWAY_TAP = { merchant: "MTA", mode: "subway", amount: 3, pending: true };

test("a driving leg on a day with a transit fare and no car charge becomes an unsure ride, and its journey a ride", () => {
  const d = tapDay([tapLeg("l3", "14:30", "14:39"), tapLeg("l4", "14:52", "15:21", { mode: "riding", mode_uncertain: true, median_kmh: 14 })]);
  d.routes = [{ legs: [{ spine_leg: "l3", mode: "drove" }, { spine_leg: "l9", mode: "drove" }] }];
  const out = settleDrivesByTaps(d, [SUBWAY_TAP]);
  assert.deepEqual(out, { legs: ["l3"], journeys: ["j-1"] });
  const l3 = d.path.spine[0];
  assert.deepEqual([l3.mode, l3.mode_uncertain, l3.mode_was, l3.mode_by_taps], ["riding", true, "driving", true]);
  assert.deepEqual([d.journeys[0].kind, d.journeys[0].title, d.journeys[0].mode_basis], ["ride", "Ride", "uncertain"]);
  assert.equal(d.routes[0].legs[0].mode, "rode");
  assert.equal(d.routes[0].legs[1].mode, "drove", "a route leg under no changed spine leg is left alone");
});

test("a ride-hailing fare, parking, fuel or a toll on the day leaves the drive a drive", () => {
  for (const car of ["rideshare", "parking", "fuel", "toll", "transport"]) {
    const d = tapDay([tapLeg("l3", "14:30", "14:39")]);
    assert.deepEqual(settleDrivesByTaps(d, [SUBWAY_TAP, { merchant: "X", mode: car }]), { legs: [], journeys: [] }, car);
    assert.equal(d.path.spine[0].mode, "driving");
    assert.equal(d.journeys[0].title, "Drive");
  }
});

test("a day with no transit fare, or no charges at all, is left as the pace read it", () => {
  assert.equal(_internal.dayHasTransitAndNoCar([]), false);
  assert.equal(_internal.dayHasTransitAndNoCar(undefined), false);
  assert.equal(_internal.dayHasTransitAndNoCar([{ mode: "micromobility" }]), false);
  const d = tapDay([tapLeg("l3", "14:30", "14:39")]);
  assert.deepEqual(settleDrivesByTaps(d, []), { legs: [], journeys: [] });
  assert.equal(d.path.spine[0].mode, "driving");
});

test("a leg faster than any ground train is a road and stays a drive", () => {
  const d = tapDay([tapLeg("l3", "14:30", "14:39", { median_kmh: 95, routed_m: 14000 })]);
  assert.deepEqual(settleDrivesByTaps(d, [SUBWAY_TAP]), { legs: [], journeys: [] });
  assert.equal(d.path.spine[0].mode, "driving");
});

test("a journey that still holds a certain drive stays a drive", () => {
  const d = tapDay([tapLeg("l3", "14:30", "14:39"), tapLeg("l5", "14:53", "15:13", { median_kmh: 90, routed_m: 30000 })]);
  const out = settleDrivesByTaps(d, [SUBWAY_TAP]);
  assert.deepEqual(out.legs, ["l3"]);
  assert.deepEqual(out.journeys, []);
  assert.equal(d.journeys[0].title, "Drive");
});

test("a journey drawn as a drive by pace alone follows the same rule, and a booked one is never touched", () => {
  const byPace = tapDay([], [tapJourney({ mode_basis: "pace", pace_kmh: 31 })]);
  assert.deepEqual(settleDrivesByTaps(byPace, [SUBWAY_TAP]).journeys, ["j-1"]);
  const fast = tapDay([], [tapJourney({ mode_basis: "pace", pace_kmh: 120 })]);
  assert.deepEqual(settleDrivesByTaps(fast, [SUBWAY_TAP]).journeys, []);
  const booked = tapDay([], [tapJourney({ source: "booking", kind: "train", title: "Train", mode_basis: undefined })]);
  assert.deepEqual(settleDrivesByTaps(booked, [SUBWAY_TAP]).journeys, []);
});

test("running it again changes nothing, and JORI_TAP_MODES=0 turns it off", () => {
  const d = tapDay([tapLeg("l3", "14:30", "14:39")]);
  settleDrivesByTaps(d, [SUBWAY_TAP]);
  assert.deepEqual(settleDrivesByTaps(d, [SUBWAY_TAP]), { legs: [], journeys: [] });
  process.env.JORI_TAP_MODES = "0";
  try {
    const off = tapDay([tapLeg("l3", "14:30", "14:39")]);
    assert.deepEqual(settleDrivesByTaps(off, [SUBWAY_TAP]), { legs: [], journeys: [] });
    assert.equal(off.path.spine[0].mode, "driving");
  } finally { delete process.env.JORI_TAP_MODES; }
});

test("the travel line says Drove only for a certain drive, so the changed leg reads without it", () => {
  const stopA = { id: "s-1", start_ts_ms: tapT("13:53"), end_ts_ms: tapT("14:29"), tz: "America/New_York" };
  const stopB = { id: "s-2", start_ts_ms: tapT("14:39"), end_ts_ms: tapT("14:53"), tz: "America/New_York" };
  const mk = () => tapDay([tapLeg("l3", "14:30", "14:39")], []);
  const before = mk();
  const after = mk();
  settleDrivesByTaps(after, [SUBWAY_TAP]);
  const line = (d) => render.travelHtml({ from: "s-1", to: "s-2", duration_min: 10, distance_km: 5.5 }, stopA, stopB, { ...d, stops: [stopA, stopB], date: "2023-12-15", tz: "America/New_York", tzs: ["America/New_York"] });
  assert.match(line(before), /Drove/);
  assert.ok(!/Drove/.test(line(after)), line(after));
});

// A correction recorded after the build counts as the user's words: without this,
// a rebuild reused the resolved day and printed a stop the user had just denied.
test("a resolved day is kept until a newer correction is recorded", async (t) => {
  const fs = require("node:fs");
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "resolved-stale-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { resolvedOlderThanWords } = require(path.join(ROOT, "bin/daily-summary-build"));
  const DATE = "2000-01-01"; // a date with no statements file of its own
  const resolved = path.join(dir, "resolved.json");
  const corrections = path.join(dir, `${DATE}.jsonl`);
  const at = (file, when) => { fs.writeFileSync(file, "{}\n"); fs.utimesSync(file, new Date(when), new Date(when)); };
  const older = () => resolvedOlderThanWords(DATE, resolved, dir);
  assert.equal(older(), false, "nothing built yet");
  at(resolved, "2000-01-02T04:00:00Z");
  assert.equal(older(), false, "no correction");
  at(corrections, "2000-01-02T03:00:00Z");
  assert.equal(older(), false, "a correction the build already had");
  at(corrections, "2000-01-02T09:00:00Z");
  assert.equal(older(), true, "a correction made after the build");
});
