// hotel-compare: credit rules, ranking, one spend per credit. Run: node --test plugins/hotel-compare/tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "hotel-compare");
const { rank, DEFAULTS } = createRequire(import.meta.url)(BIN);
const today = "2026-12-08";
const cfg = { ...DEFAULTS, credits: [
  { id: "any", source: "portal-a", prepaid: true },
  { id: "lux", source: "portal-b", prepaid: true, min_nights: 2, programs: ["edit"], per_stay: 250 },
  { id: "brand", source: "portal-b", prepaid: true, min_nights: 2, brands: ["IHG"] },
] };
const left = { any: { left: 300, ends: "2026-12-31" }, lux: { left: 500, ends: "2026-12-31" }, brand: { left: 250, ends: "2026-12-31" } };
const stay = (options, nights = 3, name = "x") => ({ name, nights, options });
const nets = (s, l = left, c = cfg) => Object.fromEntries(rank([s], c, l, today).stays[0].options.map((o) => [o.room, o.net]));

test("a credit applies only to a rate that meets its terms", () => {
  const b = { source: "portal-b", total: 900, prepaid: true };
  assert.deepEqual(nets(stay([
    { room: "other site", source: "booking", total: 900, prepaid: true },
    { room: "pay later", source: "portal-a", total: 900, prepaid: false },
    { room: "pay now", source: "portal-a", total: 900, prepaid: true },
    { room: "edit", ...b, programs: ["edit"] }, { room: "ihg", ...b, brand: "ihg" }, { room: "plain", ...b },
    { room: "both", ...b, brand: "IHG", programs: ["edit"] },
  ])), { "other site": 900, "pay later": 900, "pay now": 600, edit: 650, ihg: 650, plain: 900, both: 400 });
  assert.equal(nets(stay([{ room: "one night", ...b, brand: "IHG" }], 1))["one night"], 900);
});

test("credits never go past the price, and a lapsed or unknown one counts as nothing", () => {
  const s = stay([{ room: "r", source: "portal-a", total: 200, prepaid: true }]);
  assert.equal(nets(s).r, 0);
  assert.equal(nets(s, {}).r, 200);
  assert.equal(nets(s, { any: { left: 300, ends: "2026-12-07" } }).r, 200);
});

test("a credit about to end tips the choice; one with months left does not", () => {
  const s = stay([{ room: "direct", source: "direct", total: 380 }, { room: "portal", source: "portal-a", total: 650, prepaid: true }]);
  const first = (ends) => rank([s], cfg, { any: { left: 300, ends } }, today).stays[0].options[0].room;
  assert.equal(first("2026-12-31"), "portal");
  assert.equal(first("2027-09-18"), "direct");
});

test("several stays share one credit, which goes where it saves most", () => {
  const mk = (name, cur, portal) => stay([{ source: "booking", total: cur, current: true }, { source: "portal-a", total: portal, prepaid: true }], 3, name);
  const r = rank([mk("a", 900, 900), mk("b", 900, 800)], cfg, left, today);
  assert.deepEqual(r.plan.map((p) => [p.stay, p.action, p.saves]), [["a", "keep", 0], ["b", "switch", 400]]);
  assert.equal(r.credits_left.any, 0);
});

test("a small saving is not worth a switch, and a non-refundable booking is a sunk cost", () => {
  const act = (cur, other) => rank([stay([{ source: "booking", current: true, ...cur }, { source: "direct", ...other }])], cfg, left, today).plan[0].action;
  assert.equal(act({ total: 500 }, { total: 480 }), "keep");
  assert.equal(act({ total: 500 }, { total: 400 }), "switch");
  assert.equal(act({ total: 500, sunk: true }, { total: 100 }), "keep");
});

test("bad input is refused; the command reads local settings and the credits command", () => {
  assert.throws(() => rank([stay([{ source: "booking", total: NaN }])], cfg, left, today), /no dollar total/);
  assert.throws(() => rank([], cfg, left, today));
  const local = fs.mkdtempSync(path.join(os.tmpdir(), "hotel-compare-"));
  fs.mkdirSync(path.join(local, "config"));
  fs.writeFileSync(path.join(local, "config", "hotel-compare.json"), JSON.stringify({ credits: cfg.credits,
    credits_command: [process.execPath, "-e", 'console.log(JSON.stringify([{id:"any",left:120,ends:"2026-12-31"}]))'] }));
  const run = (args, input) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", input, env: { ...process.env, JORI_LOCAL_DIR: local } });
  const credits = JSON.parse(run(["credits"]).stdout);
  assert.deepEqual(credits.map((c) => [c.id, c.left, c.known]), [["any", 120, true], ["lux", 0, false], ["brand", 0, false]]);
  const r = run(["rank"], JSON.stringify({ today, stays: [stay([{ source: "portal-a", total: 500, prepaid: true }])] }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).plan[0].pick.net, 380);
  assert.equal(run(["nope"]).status, 2);
});
