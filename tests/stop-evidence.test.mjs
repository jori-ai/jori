// stop-evidence.test.mjs — between the image content, the GPS and what the user
// said about it, the location should have been certain (a 14:10 lunch the user
// was asked about an hour after telling us). Synthetic coordinates and names.
// Run: node --test tests/stop-evidence.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
process.env.JORI_ATTACHMENTS_BUCKET = "test-attachments"; // the bucket name is an instance setting (lib/instance.cjs)

// A synthetic installation, set before the module reads the owner's name.
const LOCAL = fs.mkdtempSync(path.join(os.tmpdir(), "stop-evidence-"));
fs.writeFileSync(path.join(LOCAL, "instance.json"), JSON.stringify({ owner_name: "Alex" }));
process.env.JORI_LOCAL_DIR = LOCAL;
const {
  readJpegExif, exifTimeMs, exifFix, attachmentUrl, buildCandidates, hasDirectEvidence,
  acceptLegacy, interpretJev, decideVenue, evidenceVerdict, buildState, askSonnet,
  annotateWrittenFrom, gatherEvidence,
} = await import("../lib/stop-evidence.mjs");

// Synthetic coordinates: metres east/north of an obviously fake origin, so the
// fixtures keep the real traces' geometry without pinning a real place.
const ORIGIN = [12.3456, -65.4321];
const M_PER_DEG = 6371000 * Math.PI / 180;
const fakePt = (e, n) => { const lat = ORIGIN[0] + n / M_PER_DEG; return [lat, ORIGIN[1] + e / (M_PER_DEG * Math.cos(lat * Math.PI / 180))]; };
const fakeAt = (e, n) => { const [lat, lon] = fakePt(e, n); return { lat, lon }; };
const fakeRow = (e, n) => { const [latitude, longitude] = fakePt(e, n); return { latitude, longitude }; };

// Where he sat (stop-passage longest_rest_at) and the visit row's centroid, 101 m off.
const REST = { ...fakeAt(0, 0) };
const CENTROID = { ...fakeAt(-101.22, 18.13) };
const START = Date.parse("2023-10-12T11:10:05Z"), END = Date.parse("2023-10-12T12:15:37Z");
const TZ = "Europe/Athens";

// --- a minimal little-endian EXIF JPEG: IFD0 → ExifIFD (DateTimeOriginal, OffsetTimeOriginal) + GPS IFD.
function jpegWithExif({ lat, lon, dt, offset }) {
  const entries = (n) => 2 + n * 12 + 4;
  const ifd0At = 8, exifAt = ifd0At + entries(2), gpsAt = exifAt + entries(offset ? 2 : 1);
  let dataAt = gpsAt + entries(4);
  const t = Buffer.alloc(dataAt + 200);
  t.write("II", 0, "latin1"); t.writeUInt16LE(42, 2); t.writeUInt32LE(ifd0At, 4);
  const entry = (at, i, tag, type, count, val) => {
    const e = at + 2 + i * 12;
    t.writeUInt16LE(tag, e); t.writeUInt16LE(type, e + 2); t.writeUInt32LE(count, e + 4);
    if (typeof val === "number") t.writeUInt32LE(val, e + 8); else val(e + 8);
  };
  const putAscii = (s) => { const at = dataAt; t.write(s + "\0", at, "latin1"); dataAt += s.length + 1; return at; };
  const putRat = (vals) => { const at = dataAt; vals.forEach(([n, d], i) => { t.writeUInt32LE(n, at + i * 8); t.writeUInt32LE(d, at + i * 8 + 4); }); dataAt += vals.length * 8; return at; };
  const dms = (x) => { const d = Math.floor(x), mf = (x - d) * 60, m = Math.floor(mf), s = Math.round((mf - m) * 60 * 10000); return [[d, 1], [m, 1], [s, 10000]]; };
  t.writeUInt16LE(2, ifd0At);
  entry(ifd0At, 0, 0x8769, 4, 1, exifAt);
  entry(ifd0At, 1, 0x8825, 4, 1, gpsAt);
  t.writeUInt16LE(offset ? 2 : 1, exifAt);
  entry(exifAt, 0, 0x9003, 2, dt.length + 1, putAscii(dt));
  if (offset) entry(exifAt, 1, 0x9011, 2, offset.length + 1, putAscii(offset));
  t.writeUInt16LE(4, gpsAt);
  entry(gpsAt, 0, 1, 2, 2, (o) => t.write(lat >= 0 ? "N\0" : "S\0", o, "latin1"));
  entry(gpsAt, 1, 2, 5, 3, putRat(dms(Math.abs(lat))));
  entry(gpsAt, 2, 3, 2, 2, (o) => t.write(lon >= 0 ? "E\0" : "W\0", o, "latin1"));
  entry(gpsAt, 3, 4, 5, 3, putRat(dms(Math.abs(lon))));
  const tiff = t.subarray(0, dataAt);
  const app1 = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const len = Buffer.alloc(2); len.writeUInt16BE(app1.length + 2);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), len, app1, Buffer.from([0xff, 0xd9])]);
}

test("EXIF: reads GPS and capture time from the photo the user shared", () => {
  const buf = jpegWithExif({ ...fakeAt(2.45, -10.44), dt: "2023:10:12 14:33:55", offset: "+03:00" });
  const ex = readJpegExif(buf);
  assert.ok(Math.abs(ex.lat - fakePt(2.45, -10.44)[0]) < 1e-5 && Math.abs(ex.lon - fakePt(2.45, -10.44)[1]) < 1e-5);
  assert.equal(exifTimeMs(ex, TZ), Date.parse("2023-10-12T11:33:55Z"));
});

test("EXIF: no offset tag → the wall time is read in the day's timezone", () => {
  const ex = readJpegExif(jpegWithExif({ ...fakeAt(0, 0), dt: "2023:10:12 14:33:55" }));
  assert.equal(exifTimeMs(ex, TZ), Date.parse("2023-10-12T11:33:55Z"));
});

test("EXIF: a stripped re-encode (the share-sheet bug) yields no fix, and nothing throws", () => {
  assert.equal(readJpegExif(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), null);
  assert.equal(readJpegExif(Buffer.from("not a jpeg")), null);
  assert.equal(exifFix({ exif: null, sentAt: START, rest: REST, start: START, end: END, tz: TZ }), null);
});

test("a sent photo is a camera fix only near where he rested and inside the window", () => {
  const at = { ...fakeAt(2.45, -10.44), datetime_original: "2023:10:12 14:33:55", offset: "+03:00" };
  const fix = exifFix({ exif: at, sentAt: Date.parse("2023-10-12T12:00:57Z"), rest: REST, start: START, end: END, tz: TZ });
  assert.ok(fix && fix.distance_m < 20 && fix.time_from === "exif");
  // 300 m away → not this stop.
  assert.equal(exifFix({ exif: { ...at, lat: fakePt(47.29, -278.79)[0] }, sentAt: START, rest: REST, start: START, end: END, tz: TZ }), null);
  // Taken the day before → not this stop, even at the same spot.
  assert.equal(exifFix({ exif: { ...at, datetime_original: "2023:10:11 14:33:55" }, sentAt: START, rest: REST, start: START, end: END, tz: TZ }), null);
});

test("attachment links are recognised by their storage path, nothing else", () => {
  assert.ok(attachmentUrl("https://example-project.supabase.co/storage/v1/object/public/test-attachments/6228355F/photo.jpg"));
  assert.equal(attachmentUrl("Having lunch here today"), null);
  assert.equal(attachmentUrl("https://example.com/photo.jpg"), null);
  assert.equal(attachmentUrl("https://example-project.supabase.co/storage/v1/object/public/test-attachments/x/doc.pdf"), null);
});

test("candidates are measured from the REST, so the restaurant 20 m from him is in and ranked first", () => {
  const google = [
    { name: "מפות דוגמה - מפיות", primary_type: "store", ...fakeAt(-100.10, 10.02) },          // 3 m from the centroid, ~95 m from him
    { name: "גריל לדוגמה", primary_type: "restaurant", ...fakeAt(-20.36, -0.43), reviews: 3264 },
  ];
  const c = buildCandidates({ rest: REST, google, photoPoints: [{ ...fakeAt(2.45, -10.44) }] });
  assert.equal(c[0].name, "גריל לדוגמה");
  assert.ok(c[0].from_rest_m <= 25);
  assert.ok(!c.some((x) => x.name.startsWith("מפות דוגמה")), "the shop by the centroid is outside 60 m of where he sat");
  // From the centroid the same list would have offered the shop and not the restaurant's 80 m.
  const fromCentroid = buildCandidates({ rest: CENTROID, google });
  assert.equal(fromCentroid[0].name.startsWith("מפות דוגמה"), true);
});

test("Apple POIs join the list and dedupe against Google's listing of the same place", () => {
  const google = [{ name: "Corner Grill restaurant", primary_type: "restaurant", ...fakeAt(-20.36, -0.43) }];
  const c = buildCandidates({ rest: REST, google, applePois: [
    { name: "Corner Grill", category: "restaurant", ...fakeAt(-19.78, -1.35) },
    { name: "Example Center", category: "mall", ...fakeAt(4.08, -7.76) },
  ] });
  assert.equal(c.length, 2);
  assert.deepEqual(c.find((x) => x.name.startsWith("Corner")).sources.sort(), ["apple", "google"]);
});

test("no word of his and no photo → no decision at all", () => {
  assert.equal(hasDirectEvidence({ transcript: [{ who: "Jori", text: "P1 email" }], photos: [] }), false);
  assert.equal(hasDirectEvidence({ transcript: [{ who: "Alex", text: "hi" }], photos: [] }), true);
  assert.equal(hasDirectEvidence({ transcript: [], photos: [{}] }), true);
});

const CANDS = [{ id: "c0", name: "גריל לדוגמה", sources: ["google"] }, { id: "c1", name: "METRO CITY", sources: ["google"] }];

test("fallback answers settle only when grounded and confident", () => {
  assert.equal(acceptLegacy({ venue: "Corner Grill", listed_id: "c0", named_by: "jori_accepted", confidence: 0.95 }, CANDS).name, "גריל לדוגמה");
  assert.equal(acceptLegacy({ venue: "Corner Grill", listed_id: null, named_by: "jori_accepted", confidence: 0.95 }, CANDS).name, "Corner Grill");
  assert.equal(acceptLegacy({ venue: "Corner Grill", listed_id: "c0", named_by: "jori_accepted", confidence: 0.6 }, CANDS), null);
  assert.equal(acceptLegacy({ venue: "Somewhere", listed_id: "c0", named_by: "phone_guess", confidence: 0.99 }, CANDS), null, "a phone guess alone never settles");
  assert.equal(acceptLegacy({ venue: "Café X", listed_id: null, named_by: "photo_sign", confidence: 0.95 }, CANDS), null, "an unlisted name needs his words");
  assert.equal(acceptLegacy({ venue: null, named_by: "none", confidence: 0.9 }, CANDS), null);
});

test("Jev picks map to venues; unlisted and none never name the stop", () => {
  const conf = (a) => a.confidence;
  assert.equal(interpretJev({ venue: { choice: "c0", confidence: 0.93 } }, CANDS, conf).value.name, "גריל לדוגמה");
  assert.equal(interpretJev({ venue: { choice: "unlisted", confidence: 0.99 } }, CANDS, conf).value, null);
  assert.equal(interpretJev({ venue: { choice: "none", confidence: 0.9 } }, CANDS, conf).value.name, null);
});

// A decide() stub that mimics jev-shadow: Jev's value if confident, else legacy().
const stubDecide = (jevAnswer, threshold = 0.85) => async (o) => {
  const it = jevAnswer ? o.interpret({ venue: jevAnswer }) : { value: null, confidence: 0 };
  if (it.confidence >= threshold) return { value: it.value, used: "jev" };
  return { value: await o.legacy(), used: "legacy" };
};

test("decideVenue: a confident Jev pick settles; 'unlisted' falls through to the speller", async () => {
  const state = { chat: [] };
  const a = await decideVenue({ state, candidates: CANDS, decideImpl: stubDecide({ choice: "c0", confidence: 0.92 }), legacyImpl: async () => null });
  assert.equal(a.name, "גריל לדוגמה");
  const b = await decideVenue({ state, candidates: CANDS, decideImpl: stubDecide({ choice: "unlisted", confidence: 0.95 }),
    legacyImpl: async () => ({ venue: "Corner Grill", listed_id: null, named_by: "jori_accepted", confidence: 0.94, basis: "he said yes" }) });
  assert.equal(b.name, "Corner Grill");
  const c = await decideVenue({ state, candidates: CANDS, decideImpl: stubDecide({ choice: "none", confidence: 0.95 }), legacyImpl: async () => null });
  assert.equal(c, null);
});

// 2023-10-12 13:16Z: six fallback calls died in ~4 s, resolved null, and were
// logged as six Jev disagreements Jev had actually got right. A dead call must
// reject (jev-shadow then logs shadow.error); only a real answer resolves.
test("askSonnet: a dead call rejects; a real 'nothing names it' answer still resolves", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stop-evidence-"));
  const fake = (name, body) => { const p = path.join(dir, name); fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return p; };
  await assert.rejects(askSonnet({ chat: [] }, { bin: fake("dead", "echo 'Not logged in'; exit 1") }), /sonnet fallback: exit 1 — Not logged in/);
  await assert.rejects(askSonnet({ chat: [] }, { bin: fake("prose", "echo 'I cannot tell.'") }), /no JSON in the reply/);
  await assert.rejects(askSonnet({ chat: [] }, { bin: path.join(dir, "missing") }), /sonnet fallback: ENOENT/);
  const ans = await askSonnet({ chat: [] }, { bin: fake("none", `echo '{"venue":null,"listed_id":null,"named_by":"none","confidence":0.9,"basis":"nothing says"}'`) });
  assert.equal(ans.named_by, "none");
  assert.equal(acceptLegacy(ans, CANDS), null);
});

test("evidenceVerdict end to end on the 2023-10-12 lunch (stubbed DB, map, model)", async () => {
  const photoBuf = jpegWithExif({ ...fakeAt(-25.33, -17.88), dt: "2023:10:12 14:18:23", offset: "+03:00" });
  const sb = async (q) => {
    if (q.startsWith("jori_messages")) return [
      { role: "user", content: "https://example-project.supabase.co/storage/v1/object/public/test-attachments/8079/photo.jpg", created_at: "2023-10-12T12:00:57Z" },
      { role: "user", content: "Having lunch here today", created_at: "2023-10-12T12:00:58Z" },
      { role: "assistant", content: "That looks like Corner Grill (גריל לדוגמה), the grill on the corner.", created_at: "2023-10-12T11:47:01Z" },
      { role: "user", content: "Yes! It's great. Food is delicious and portions are gigantic", created_at: "2023-10-12T11:48:16Z" },
    ];
    if (q.startsWith("photos")) return [
      { uuid: "a", taken_at: "2023-10-12T11:33:55Z", ...fakeRow(2.45, -10.44), self_captured: true, labels: ["food", "meal", "plate"], detected_text: [] },
    ];
    return [];
  };
  const near = () => [{ name: "גריל לדוגמה", primary_type: "restaurant", ...fakeAt(-20.36, -0.43) },
                      { name: "METRO CITY", primary_type: "clothing_store", ...fakeAt(-11.79, 15.56) }];
  const fetchImpl = async () => ({ ok: true, arrayBuffer: async () => photoBuf });
  let seen = null;
  const decideImpl = async (o) => { seen = o.state; return { value: o.interpret({ venue: { choice: "c0", confidence: 0.94 } }).value }; };
  const r = await evidenceVerdict({ sb, start: START, end: END, tz: TZ, rest: REST, fallback: CENTROID, near, decideImpl, fetchImpl });
  assert.equal(r.settled, true);
  assert.equal(r.venue.name, "גריל לדוגמה");
  assert.equal(r.summary.photos_sent_as_fixes, 1);
  assert.ok(seen.chat.some((m) => m.sent_a_photo && m.sent_a_photo.startsWith("taken")));
  assert.ok(seen.photos_he_took[0].shows.includes("food"));
  assert.equal(seen.places_nearby[0].name, "גריל לדוגמה");
});

test("buildState carries the phone's ordered sign lines and its guess as a witness", () => {
  const s = buildState({ start: START, end: END, tz: TZ, rest: REST, transcript: [], candidates: [],
    photos: [{ t: START + 60000, from_rest_m: 8, labels: ["sign"], detected_text: ["b", "a"], ocr_lines: ["EXAMPLE", "CORNER"],
      device_venue: { name: "Corner Grill", confidence: 0.9, basis: "sign" } }] });
  assert.deepEqual(s.photos_he_took[0].sign_text_lines, ["EXAMPLE", "CORNER"]);
  assert.equal(s.photos_he_took[0].sign_words_unordered, undefined);
  assert.equal(s.photos_he_took[0].phone_guess.venue, "Corner Grill");
});

// Looking at the pictures (2023-10-12): only a listed place, only at 0.85+.
test("acceptLook settles only on a listed place at high confidence", async () => {
  const { acceptLook } = await import("../lib/stop-evidence.mjs");
  const cands = [{ id: "c0", name: "Corner Grill", from_rest_m: 21 }];
  assert.equal(acceptLook({ listed_id: "c0", confidence: 0.9, basis: "skewers in a display case" }, cands).name, "Corner Grill");
  assert.equal(acceptLook({ listed_id: "c0", confidence: 0.7 }, cands), null);
  assert.equal(acceptLook({ listed_id: "c9", confidence: 0.95 }, cands), null);
  assert.equal(acceptLook({ listed_id: null, confidence: 0.95 }, cands), null);
});

// The audit counts a stop as asked only when a question about it reached chat
// (si-20231031-12). 2023-10-26 had five ask-gate passes and one question; the
// old audit re-checked all five and reported two places, neither ever
// asked. Shapes below are the real gate-log and jori_messages rows, trimmed.
const V = (p) => `${p}-0000-4000-8000-000000000000`; // a visit row id from its short form
const gate = (visit_id, ts, start, end, ask = true) =>
  ({ ts, visit_id, mode: "ask", ask, window: { start, end }, check: "left" });
const card = (created_at, kind, ref, subject = null, role = "assistant") =>
  ({ role, created_at, metadata: { choices: JSON.stringify({ v: 1, id: "x", kind, ref, ...(subject ? { subject } : {}) }) } });

test("audit: only stops a question reached chat about are 'asked'", async () => {
  const { askedStops, stopQuestions } = await import("../bin/stop-evidence");
  const gateRows = [
    gate(V("8f84be69"), "2023-10-26T07:31:07.812Z", "2023-10-26T06:09:53.000Z", "2023-10-26T07:06:00.000Z"),
    gate(V("fbcee7f1"), "2023-10-26T07:31:45.440Z", "2023-10-26T06:05:08.000Z", "2023-10-26T07:23:00.000Z"),
    gate(V("b4567eed"), "2023-10-26T11:16:09.714Z", "2023-10-26T10:18:03.000Z", "2023-10-26T10:56:00.000Z"),
    gate(V("d4774ac3"), "2023-10-26T15:16:09.225Z", "2023-10-26T14:47:23.000Z", "2023-10-26T15:06:00.000Z"),
    gate(V("0447ef20"), "2023-10-26T18:46:27.563Z", "2023-10-26T15:33:42.000Z", "2023-10-26T18:26:00.000Z"),
    // a later pass on the same stop moves its window; the latest ask:true window wins
    gate(V("fbcee7f1"), "2023-10-26T07:36:00.000Z", "2023-10-26T06:05:08.000Z", "2023-10-26T07:24:00.000Z"),
    gate(V("fbcee7f1"), "2023-10-26T07:41:00.000Z", "2023-10-26T06:00:00.000Z", "2023-10-26T09:00:00.000Z", false),
  ];
  const messages = [
    card("2023-10-26T07:47:11.429962+00:00", "location_stop", V("fbcee7f1")),
    card("2023-10-26T08:06:00+00:00", "location_stop", V("fbcee7f1")),             // a re-send: the first one counts
    card("2023-10-26T13:25:59.29945+00:00", "decision", "cost:q-allowance"),     // not a stop question
    card("2023-10-26T14:00:00+00:00", "location_stop", V("b4567eed"), null, "user"), // not from Jori
    card("2023-10-25T21:16:00+00:00", "location_ask", V("35bd7003"),                // 00:16 on the 22nd locally
      { start: "2023-10-25T19:00:00Z", end: "2023-10-25T20:00:00Z" }),
    card("2023-10-25T20:16:00+00:00", "location_stop", V("3ba49e87")),             // 23:16 on the 21st: another day
    { role: "assistant", created_at: "2023-10-26T09:00:00Z", metadata: { choices: "{not json" } },
    { id: "dsf-row", role: "assistant", created_at: "2023-10-26T10:00:00Z", metadata: { question_id: "dsf:1" } }, // not hum's
  ];
  const { asked, unlinked } = askedStops(gateRows, messages, "2023-10-26", "Europe/Athens");
  assert.deepEqual([...asked.keys()].sort(), [V("35bd7003"), V("fbcee7f1")]);
  assert.deepEqual(asked.get(V("fbcee7f1")), { start: "2023-10-26T06:05:08.000Z", end: "2023-10-26T07:24:00.000Z",
    asked_at: "2023-10-26T07:47:11.429962+00:00" }, "gate window, first question time as the evidence cut-off");
  assert.deepEqual(asked.get(V("35bd7003")), { start: "2023-10-25T19:00:00Z", end: "2023-10-25T20:00:00Z",
    asked_at: "2023-10-25T21:16:00+00:00" }, "no gate row: the card's own window");
  assert.equal(asked.has(V("b4567eed")), false, "a gate pass that never became a question is not 'asked'");
  assert.deepEqual(unlinked, []);
  assert.equal(stopQuestions(messages, "2023-10-25", "Europe/Athens").asked.has(V("3ba49e87")), true);
  assert.equal(askedStops(gateRows, [], "2023-10-26", "Europe/Athens").asked.size, 0, "gate passes alone ask nothing");
  const noWindow = askedStops([], [card("2023-10-26T08:00:00Z", "location_ask", V("6682bdfe"))], "2023-10-26", "Europe/Athens").asked;
  assert.deepEqual(noWindow.get(V("6682bdfe")), { asked_at: "2023-10-26T08:00:00Z", start: null, end: null });
});

// hum-ask sends its questions with NO card (2023-10-22 13:34Z, an afternoon visit),
// so the card rule alone silently stopped counting every hum stop question. Since
// 2023-10-31 the row carries finding_key; the ledger says it landed as a question.
test("audit: a cardless hum-ask stop question counts by finding_key; one sent before the stamp is 'unlinked'", async () => {
  const { askedStops, landedQuestions } = await import("../bin/stop-evidence");
  const VISIT = "872c372d-30d8-4635-af7d-88e87cd5aa1f";
  const hum = (id, created_at, question_id, extra = {}) => ({ id, role: "assistant", created_at,
    metadata: { question_id, question_until: "2023-10-22T20:46:36.233Z", question_state: "answered", ...extra } });
  const ledger = [
    { ev: "asked", id: "q-stamped", at: "2023-10-22T13:34:05.540Z", lane: "location_context", msg_id: "row-stamped" },
    { ev: "asked", id: "q-old", at: "2023-10-22T07:25:02.000Z", lane: "location_context", msg_id: "row-old" },
    { ev: "asked", id: "q-idea", at: "2023-10-22T10:16:43.000Z", lane: "ideas", msg_id: "row-idea" },
    { ev: "asked", id: "q-edge", at: "2023-10-22T11:00:00.000Z", lane: "location_context", msg_id: "row-edge" },
    { ev: "asked", id: "q-lc", at: "2023-10-22T12:17:38.000Z", lane: "location_context", msg_id: "row-lc" },
  ];
  const landed = landedQuestions(ledger);
  assert.deepEqual(landed.get("row-stamped"), { question_id: "q-stamped", lane: "location_context" });
  const messages = [
    hum("row-stamped", "2023-10-22T13:34:05.46595+00:00", "q-stamped", { finding_key: `location_ask:${VISIT}` }),
    hum("row-old", "2023-10-22T07:25:02.1+00:00", "q-old"),                                   // before the stamp: no key
    hum("row-idea", "2023-10-22T10:16:43+00:00", "q-idea", { finding_key: "idea-20231021-x" }), // not about a stop
    hum("row-edge", "2023-10-22T11:00:00+00:00", "q-edge", { finding_key: "location_context:edge:arrived:e1" }), // live arrival, not a stop-passage ask
    // the location-confirm flow's synthetic id names no visit row: reported, never re-run with no window
    hum("row-lc", "2023-10-22T12:17:38+00:00", "q-lc", { finding_key: "location_ask:lc-20231029-1410-12.346--65.432" }),
    // the resolve-first gate answered it and sent an FYI instead: same metadata, never recorded as asked
    hum("row-fyi", "2023-10-22T15:00:00+00:00", "q-fyi", { finding_key: "location_ask:fyi-visit" }),
  ];
  const gateRows = [gate(VISIT, "2023-10-22T13:31:07.980Z", "2023-10-22T11:37:05.000Z", "2023-10-22T13:06:38.000Z")];
  const { asked, unlinked } = askedStops(gateRows, messages, "2023-10-22", "Europe/Athens", landed);
  assert.deepEqual([...asked.keys()], [VISIT]);
  assert.deepEqual(asked.get(VISIT), { start: "2023-10-22T11:37:05.000Z", end: "2023-10-22T13:06:38.000Z",
    asked_at: "2023-10-22T13:34:05.46595+00:00" });
  assert.deepEqual(unlinked, [{ question_id: "q-old", message_id: "row-old", lane: "location_context", asked_at: "2023-10-22T07:25:02.1+00:00", ref: null },
    { question_id: "q-lc", message_id: "row-lc", lane: "location_context", asked_at: "2023-10-22T12:17:38+00:00", ref: "lc-20231029-1410-12.346--65.432" }],
    "reported, not silently zero, and not audited as a stop with no window");
  // Without the ledger nothing hum-ask sent can be told from an FYI, so none of it counts.
  assert.equal(askedStops(gateRows, messages, "2023-10-22", "Europe/Athens").asked.size, 0);
});

// A message written before the window began was written wherever the user was THEN.
// The next stop, 300 m on, must not be named from a remark sent at the first.
test("a message written before the window carries how far the phone was from this stop", () => {
  const msgs = [{ t: START - 4 * 60000, who: "Alex", text: "This place was great" }, { t: START + 5 * 60000, who: "Alex", text: "still here" }];
  const fixes = [{ t: START - 5 * 60000, ...fakeAt(311.52, 52.64), acc: 12 }];
  assert.equal(annotateWrittenFrom(msgs, fixes, REST, START), 1);
  assert.ok(Math.abs(msgs[0].from_stop_m - 317) <= 2);
  assert.equal(msgs[1].from_stop_m, undefined, "a message inside the window is not tagged");
});

test("no fix near the message in time, or only a poor one, tags nothing (fail open)", () => {
  const msg = () => [{ t: START - 4 * 60000, who: "Alex", text: "x" }];
  const far = msg(), poor = msg(), noAnchor = msg();
  assert.equal(annotateWrittenFrom(far, [{ t: START - 30 * 60000, ...fakeAt(291.79, 54.79), acc: 10 }], REST, START), 0);
  assert.equal(annotateWrittenFrom(poor, [{ t: START - 4 * 60000, ...fakeAt(291.79, 54.79), acc: 2000 }], REST, START), 0);
  assert.equal(annotateWrittenFrom(noAnchor, [{ t: START - 4 * 60000, ...fakeAt(291.79, 54.79), acc: 10 }], null, START), 0);
  assert.equal(far[0].from_stop_m, undefined);
});

test("buildState carries the distance and says how to read it; with none the state is as before", () => {
  const base = { start: START, end: END, tz: TZ, rest: REST, photos: [], candidates: [], minutes: 65 };
  const withDist = buildState({ ...base, transcript: [{ t: START - 4 * 60000, who: "Alex", text: "This place was great", from_stop_m: 317 }] });
  assert.equal(withDist.chat[0].written_m_from_this_stop, 317);
  assert.match(withDist.how_to_read_the_chat, /another place/);
  const plain = buildState({ ...base, transcript: [{ t: START + 60000, who: "Alex", text: "here" }] });
  assert.equal("how_to_read_the_chat" in plain, false);
  assert.equal("written_m_from_this_stop" in plain.chat[0], false);
});

test("gatherEvidence reads the phone's fixes only when a message came before the window", async () => {
  const queries = [];
  const mk = (messages) => async (q) => {
    queries.push(q);
    if (q.startsWith("jori_messages")) return messages;
    if (q.startsWith("location_history")) return [{ ...fakeRow(311.52, 52.64), accuracy_m: 12, arrived_at: new Date(START - 5 * 60000).toISOString() }];
    return [];
  };
  const before = { role: "user", content: "This place was great", created_at: new Date(START - 4 * 60000).toISOString() };
  const inside = { role: "user", content: "still here", created_at: new Date(START + 5 * 60000).toISOString() };
  const ev = await gatherEvidence({ sb: mk([before, inside]), start: START, end: END, tz: TZ, rest: REST, fallback: CENTROID, near: () => [] });
  assert.ok(Math.abs(ev.transcript[0].from_stop_m - 317) <= 2);
  assert.equal(ev.transcript[1].from_stop_m, undefined);
  assert.equal(queries.filter((q) => q.startsWith("location_history")).length, 1);
  queries.length = 0;
  await gatherEvidence({ sb: mk([inside]), start: START, end: END, tz: TZ, rest: REST, fallback: CENTROID, near: () => [] });
  assert.equal(queries.filter((q) => q.startsWith("location_history")).length, 0);
});
