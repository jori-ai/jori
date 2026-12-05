// location-confirm-known-places.test.mjs — the user's own places reach the live
// ask as candidates with their history, and never confirm themselves.
//
// lib/stop_candidates.py adds the user's confirmed places within a footprint's
// reach to the live ask (bin/location-current-stop). The resolver's tier 1
// auto-confirms a candidate whose name matches a past confirmation; a candidate
// that IS a past confirmation would match itself, so tier 1 now counts only
// independent candidates (OSM/Google), and the history goes to the model.
// Synthetic places and coordinates.
//
// Run: node --test tests/location-confirm-known-places.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { historyNote } from "../lib/location-confirm-jev.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RESOLVE = path.resolve(HERE, "../bin/location-confirm-resolve.mjs");
const C = { lat: 10.0, lon: 20.0 };

function resolveOnly(payload, confirmed) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lc-known-"));
  const file = path.join(dir, "confirmed.json");
  fs.writeFileSync(file, JSON.stringify(confirmed));
  const r = spawnSync(process.execPath, [RESOLVE, "--resolve-only"], {
    input: JSON.stringify(payload), encoding: "utf8", env: { ...process.env, JORI_CONFIRMED_STOPS_FILE: file },
  });
  return JSON.parse(r.stdout || "{}");
}

test("a candidate that is only the user's own history does not confirm itself", () => {
  const known = { name: "Example Fresh", source: "confirmed_history", history: { times: 1, last_date: "2026-01-20", distance_m: 62 } };
  const deli = { name: "Example Deli", source: "osm_overpass", address: "" };
  const confirmed = [{ name: "Example Fresh", centroid: { lat: 10.0005, lon: 20.0 }, ts: "2026-01-20T22:00:00Z" }];
  const r = resolveOnly({
    centroid: C, candidates: [known, deli],
    calendarEvents: [{ summary: "Pick up at Example Deli", location: "", description: "", start: "2026-01-29T15:00:00Z", end: "2026-01-29T17:00:00Z" }],
    dwellWindow: { startMs: Date.parse("2026-01-29T15:56:00Z"), endMs: Date.parse("2026-01-29T16:21:00Z") },
  }, confirmed);
  assert.notEqual(r.source, "local:memory", "tier 1 must not fire on the history candidate itself");
  assert.equal(r.venue, "Example Deli");
});

test("an independent candidate with the confirmed name still confirms on memory", () => {
  const confirmed = [{ name: "Example Fresh", centroid: { lat: 10.0005, lon: 20.0 }, ts: "2026-01-20T22:00:00Z" }];
  const r = resolveOnly({ centroid: C, candidates: [{ name: "Example Fresh", source: "osm_overpass" }] }, confirmed);
  assert.equal(r.source, "local:memory");
  assert.equal(r.venue, "Example Fresh");
});

test("the model reads the history next to the candidate", () => {
  assert.equal(historyNote({ name: "x" }), "");
  const n = historyNote({ name: "Example Fresh", history: { times: 2, last_date: "2026-01-20", distance_m: 61.6 } });
  assert.ok(n.includes("confirmed 2 times, last 2026-01-20, 62 m"));
});

test("two different places of the user's own: the memory tier never picks between them", () => {
  const confirmed = [{ name: "Example Fresh", centroid: { lat: 10.0005, lon: 20.0 }, ts: "2026-01-20T22:00:00Z" },
    { name: "Example Fresh", centroid: { lat: 10.0005, lon: 20.0 }, ts: "2026-01-21T22:00:00Z" }];
  const r = resolveOnly({ centroid: C, known_ambiguous: true, candidates: [{ name: "Example Fresh", source: "osm_overpass" }],
    calendarEvents: [{ summary: "Example Fresh pickup", location: "", description: "", start: "2026-01-29T15:00:00Z", end: "2026-01-29T17:00:00Z" }],
    dwellWindow: { startMs: Date.parse("2026-01-29T15:56:00Z"), endMs: Date.parse("2026-01-29T16:21:00Z") } }, confirmed);
  assert.notEqual(r.source, "local:memory");
});
