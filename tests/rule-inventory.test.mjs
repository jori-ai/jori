import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as R from "../lib/rule-inventory.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "rule-inventory");

const MD = `# Rules
Intro paragraph
over two lines.

## Sending
- Never send X.
  - detail of X
- Always use \`email-send\` for mail.
\`\`\`
email-send --to me
\`\`\`

| a | b |
|---|---|
| row | one |

### Dates
Added 2026-11-21 after a slip.
`;

test("splitMarkdown: headings become sections; bullets keep their children; fences join the unit before", () => {
  const u = R.splitMarkdown(MD, "x.md");
  assert.deepEqual(u.map((x) => x.shape), ["paragraph", "bullet", "bullet", "table-row", "table-row", "paragraph"]);
  assert.equal(u[0].section, "Rules");
  assert.match(u[1].text, /detail of X/);
  assert.match(u[2].text, /email-send --to me/);
  assert.equal(u[2].section, "Rules > Sending");
  assert.equal(u[5].section, "Rules > Sending > Dates");
});

test("annotate: stable id, dates, tools that exist in bin/", () => {
  const [, , b] = R.splitMarkdown(MD, "x.md");
  const a = R.annotate(b, { binNames: new Set(["email-send"]) });
  assert.deepEqual(a.tools, ["email-send"]);
  assert.equal(a.id, R.annotate(b, { binNames: new Set() }).id);
  assert.deepEqual(R.annotate(R.splitMarkdown(MD, "x.md")[5]).dates, ["2026-11-21"]);
});

test("register: agreement keeps the kind, disagreement is review, junk kinds dropped", () => {
  const units = R.splitMarkdown(MD, "x.md").map((u) => R.annotate(u));
  const a = R.validClassifications({ units: [{ id: units[1].id, kind: "make-code", reason: "r" }, { id: units[2].id, kind: "enforced", enforced_by: "code: email-send" }, { id: units[0].id, kind: "nonsense" }] }, units);
  assert.equal(a.length, 2);
  const b = [{ id: units[1].id, kind: "keep", reason: "judgment" }, { id: units[2].id, kind: "enforced" }];
  const reg = R.register(units, a, b);
  assert.equal(reg[0].kind, "unclassified");
  assert.equal(reg[1].kind, "review");
  assert.equal(reg[2].kind, "enforced");
  assert.equal(R.summary(reg).by_kind.review.units, 1);
});

test("the bin: split, two passes (b only on acting units), register", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ri-"));
  fs.mkdirSync(path.join(root, "agent"), { recursive: true });
  fs.writeFileSync(path.join(root, "agent", "CLAUDE.md"), MD);
  const out = path.join(root, "out");
  const units = R.inventory(root, R.KERNEL_FILES);
  const fx = path.join(root, "fx.json");
  const env = { ...process.env, RULE_INVENTORY_ROOT: root, RULE_INVENTORY_OUT: out, RULE_INVENTORY_MODEL_FIXTURE: fx, RULE_INVENTORY_NO_BRAKE: "1" };
  fs.writeFileSync(fx, JSON.stringify([{ units: units.map((u, i) => ({ id: u.id, kind: i === 1 ? "make-code" : "keep", reason: "r" })) }]));
  let r = spawnSync(process.execPath, [BIN, "classify", "--pass", "a", "--model", "test-model"], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  fs.writeFileSync(fx, JSON.stringify([{ units: [{ id: units[1].id, kind: "make-code", reason: "same" }] }]));
  r = spawnSync(process.execPath, [BIN, "classify", "--pass", "b", "--model", "test-model-2"], { env, encoding: "utf8" });
  assert.match(r.stdout, /1 to do/);
  r = spawnSync(process.execPath, [BIN, "register"], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const reg = JSON.parse(fs.readFileSync(path.join(out, "register.json"), "utf8"));
  assert.equal(reg.units.find((u) => u.id === units[1].id).second, "agrees");
  assert.match(fs.readFileSync(path.join(out, "summary.md"), "utf8"), /## make-code \(1\)/);
});
