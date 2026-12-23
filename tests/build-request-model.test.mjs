// build-request --model/--effort: the model the user named for a build rides on the
// request, and trigger-chat-build.sh uses it instead of the governor's step-down.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "build-request");

function run(home, ...args) {
  return spawnSync("bash", [BIN, ...args], { encoding: "utf8", env: { ...process.env, JORI_HOME: home } });
}
const pending = (home) => path.join(home, "data", "build-queue", "pending");

test("the model and effort the user named are written on the request", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "br-"));
  const r = run(home, "--size", "large", "--model", "opus", "--effort", "high", "--", "Finish the saved build");
  assert.equal(r.status, 0, r.stderr);
  const req = JSON.parse(fs.readFileSync(path.join(pending(home), `${r.stdout.trim()}.json`), "utf8"));
  assert.equal(req.model, "opus");
  assert.equal(req.effort, "high");
  assert.equal(req.size, "large");
  fs.rmSync(home, { recursive: true, force: true });
});

test("a request with no model named carries none", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "br-"));
  const r = run(home, "Add a setting");
  assert.equal(r.status, 0, r.stderr);
  const req = JSON.parse(fs.readFileSync(path.join(pending(home), `${r.stdout.trim()}.json`), "utf8"));
  assert.equal("model" in req, false);
  assert.equal("effort" in req, false);
  fs.rmSync(home, { recursive: true, force: true });
});

test("an unknown model or effort is refused and nothing is queued", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "br-"));
  assert.equal(run(home, "--model", "gpt", "x").status, 64);
  assert.equal(run(home, "--effort", "huge", "x").status, 64);
  assert.equal(fs.existsSync(pending(home)) ? fs.readdirSync(pending(home)).length : 0, 0);
  fs.rmSync(home, { recursive: true, force: true });
});

test("the trigger hands the named model to the governor, and the governor's answer decides", () => {
  const src = fs.readFileSync(path.join(ROOT, "agent", "scripts", "trigger-chat-build.sh"), "utf8");
  const ask = src.indexOf('[ -n "$ASK_MODEL" ] && TIER="$ASK_MODEL"');
  const gate = src.indexOf('allowance_gate chat-build "$ID" "$TIER" "$ASK_MODEL"');
  assert.ok(ask > 0 && gate > ask, "the governor prices the run on the family the user asked for, and knows it was asked");
  const cheaper = src.indexOf('if [ "$BRAKE_RC" -eq 4 ]; then');
  const named = src.indexOf('elif [ -n "$ASK_MODEL" ] || [ -n "$ASK_EFFORT" ]; then');
  assert.ok(cheaper > gate && named > cheaper, "a cheaper answer (a card the user answered) wins over the named model");
  assert.ok(src.indexOf('if [ "$BRAKE_RC" -eq 3 ]') < cheaper, "a hold still holds");
  const gateSh = fs.readFileSync(path.join(ROOT, "agent", "scripts", "lib", "allowance-gate.sh"), "utf8");
  assert.ok(gateSh.includes('${asked:+--asked-model "$asked"}'), "allowance_gate passes the named model on");
});
