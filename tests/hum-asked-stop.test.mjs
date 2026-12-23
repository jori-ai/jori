// hum-asked-stop.test.mjs — a stop question that went out is not composed again.
//
//   hum-ask          records the finding key, drops the queued ask and marks the
//                    pending row asked
//   recentlyAsked    what the harvester skips for 24 hours
//
// Fake sender and fake bins in a throwaway HOME.
// Run: node --test tests/hum-asked-stop.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { recentlyAsked } from "../lib/location-ask-filter.mjs";

// The fixture is found through HOME; an inherited JORI_HOME would point every
// write at the live installation.
delete process.env.JORI_HOME;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HUM_ASK = path.join(ROOT, "bin/hum-ask");

const script = (file, body) => { fs.writeFileSync(file, `#!${process.execPath}\n${body}`); fs.chmodSync(file, 0o755); };

function ask(mode, dedupKey) {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "hum-asked-"));
  const bin = path.join(h, "Dev/jori/bin");
  const data = path.join(h, "Dev/jori/data");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(h, "Dev/jori/.env"), "SUPABASE_SERVICE_ROLE_KEY=fake\n");
  const calls = path.join(h, "calls.log");
  for (const name of ["location-ask-queue", "findme"]) {
    script(path.join(bin, name), `require("node:fs").appendFileSync(${JSON.stringify(calls)}, ${JSON.stringify(name)} + " " + process.argv.slice(2).join(" ") + "\\n");`);
  }
  script(path.join(bin, "jori-send-curl"), `
const fs = require("node:fs");
const a = process.argv.slice(2);
const cap = a[a.indexOf("--capture-id") + 1];
fs.writeFileSync(cap, process.env.FAKE_MODE === "precheck" ? JSON.stringify({ suppressed: true, reason: "dup" }) : "msg-1\\n");`);
  const r = spawnSync(process.execPath, [HUM_ASK, "--id", "q-1", "--lane", "location_context", "--message", "Lunch there?",
    "--findings", JSON.stringify([{ topic: "location_context", dedup_key: dedupKey, supporting_data: { visit_id: "v-1" } }])], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`, HOME: h, HUM_SEND_BIN: path.join(bin, "jori-send-curl"), FAKE_MODE: mode },
  });
  const read = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
  return { r, calls: read(calls), ledger: read(path.join(data, "open-questions.jsonl")) };
}

test("a stop question that went out leaves the queue, is marked asked, and its key is on the ledger", () => {
  const { r, calls, ledger } = ask("ok", "location_ask:v-1");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls, "location-ask-queue drop v-1\nfindme mark-asked v-1\n");
  assert.ok(recentlyAsked(ledger.trim().split("\n").map((l) => JSON.parse(l))).stopIds.has("v-1"));
});

test("a suppressed question stays queued and unasked", () => {
  const { r, calls, ledger } = ask("precheck", "location_ask:v-1");
  assert.equal(r.status, 14, r.stderr);
  assert.equal(calls, "");
  assert.equal(ledger, "");
});

test("a question about anything else touches neither", () => {
  const { r, calls } = ask("ok", "idea-42");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls, "");
});

test("only the last 24 hours count, and a departure question does not settle the stop", () => {
  const now = Date.parse("2030-01-02T12:00:00Z");
  const ev = (finding_key, at) => ({ ev: "asked", id: finding_key, at, finding_key });
  const got = recentlyAsked([
    ev("location_ask:old", "2030-01-01T11:00:00Z"),
    ev("location_ask:new", "2030-01-01T13:00:00Z"),
    ev("location_context:edge:arrived:here", "2030-01-02T11:00:00Z"),
    ev("location_context:edge:departed:left", "2030-01-02T11:00:00Z"),
    { ev: "asked", id: "no-key", at: "2030-01-02T11:00:00Z" },
  ], now);
  assert.deepEqual([...got.stopIds].sort(), ["here", "new"]);
  assert.ok(got.keys.has("location_context:edge:departed:left"));
});
