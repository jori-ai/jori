// Plugin pages (lib/plugin-pages.mjs): routing by /x/<plugin>/ and by a
// plugin's hostname, who may open them, the write token, and a failing plugin.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-pages-"));
const KDIR = path.join(tmp, "plugins");
const LOCAL = path.join(tmp, "local");
fs.mkdirSync(path.join(LOCAL, "config"), { recursive: true });
process.env.JORI_PLUGINS_DIR = KDIR;
process.env.JORI_LOCAL_DIR = LOCAL;

function mk(name, manifest, files) {
  const d = path.join(KDIR, name);
  fs.mkdirSync(path.join(d, "web"), { recursive: true });
  fs.writeFileSync(path.join(d, "plugin.json"), JSON.stringify({ name, title: name, description: name, default: "enabled", ...manifest }));
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(d, f), body);
}
mk("ledger", { pages: { module: "web/routes.mjs", hostname: "ledger" } }, {
  "web/routes.mjs": `export async function handle({ method, path, body, viewer, base }) {
    if (path === "/boom") throw new Error("boom");
    if (method === "POST") return { json: { ok: true, got: body.x } };
    return path === "/" ? { title: "Ledger", html: "<p>hi " + viewer.label + " at " + base + "</p>" } : null; }`,
});
mk("bad", { pages: { module: "../escape.mjs" } }, {});
fs.writeFileSync(path.join(LOCAL, "config", "plugin-pages.json"), JSON.stringify({ ledger: { allow: ["Partner@Example.com"] } }));

const PP = await import("../lib/plugin-pages.mjs");
const P = (await import("../lib/plugins.cjs")).default;

test("a malformed pages.module is a manifest error", () => {
  assert.ok(P.plugins().find((p) => p.name === "bad").errors.some((e) => e.startsWith("pages.module")));
});

test("routes by prefix and by hostname; nothing else", () => {
  assert.equal(PP.route("/x/ledger/", "mem.example.com").sub, "/");
  assert.equal(PP.route("/x/ledger", "mem.example.com").base, "/x/ledger");
  assert.equal(PP.route("/card/1", "ledger.example.com").sub, "/card/1");
  assert.equal(PP.route("/card/1", "ledger.example.com").base, "");
  assert.equal(PP.route("/x/bad/", "mem.example.com"), null);
  assert.equal(PP.route("/p/home", "mem.example.com"), null);
});

test("who may open it: owner, the allow list (case-insensitive), never an unknown signed-in email", () => {
  assert.equal(PP.allowed("ledger", { canControl: true }), true);
  assert.equal(PP.allowed("ledger", { email: "partner@example.com", viaAccess: true, canControl: false }), true);
  assert.equal(PP.allowed("ledger", { email: "stranger@example.com", viaAccess: true, canControl: false }), false);
  assert.equal(PP.allowed("ledger", { email: null, viaAccess: false, canControl: false }), false);
});

function fakeRes() {
  const r = { status: 0, headers: {}, body: "", writeHead(s, h) { r.status = s; r.headers = h || {}; }, end(b) { r.body = b || ""; } };
  return r;
}
async function call({ method = "GET", pathname = "/x/ledger/", host = "mem.example.com", who, body = null, headers = {} }) {
  const r = PP.route(pathname, host);
  const req = Readable.from(body ? [Buffer.from(body)] : []);
  req.method = method;
  req.headers = { "content-type": "application/x-www-form-urlencoded", ...headers };
  const res = fakeRes();
  const out = { status: 0, body: "" };
  const send = (s, b) => { out.status = s; out.body = b; };
  const json = (s, o) => { out.status = s; out.body = JSON.stringify(o); };
  await PP.serve({ req, res, u: new URL(`http://h${pathname}`), r, who, page: (t, b) => `<title>${t}</title>${b}`, send, json });
  return { ...out, res };
}

test("serves a page to an allowed viewer, 404s anyone else", async () => {
  const ok = await call({ who: { email: "partner@example.com", viaAccess: true, canControl: false, label: "Partner" } });
  assert.equal(ok.status, 200);
  assert.match(ok.body, /hi Partner at \/x\/ledger/);
  const no = await call({ who: { email: "x@example.com", viaAccess: true, canControl: false } });
  assert.equal(no.status, 404);
});

test("a write needs the page token", async () => {
  const who = { email: "owner@example.com", viaAccess: true, canControl: true };
  const denied = await call({ method: "POST", who, body: "x=1" });
  assert.equal(denied.status, 403);
  const token = PP.tokenFor("ledger", "owner@example.com");
  const ok = await call({ method: "POST", who, body: `x=1&_token=${token}` });
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.body), { ok: true, got: "1" });
  const viaHeader = await call({ method: "POST", who, body: "x=2", headers: { "x-page-token": token } });
  assert.equal(JSON.parse(viaHeader.body).got, "2");
});

test("a plugin that throws gives a 500 page, not a crash", async () => {
  const r = await call({ pathname: "/x/ledger/boom", who: { canControl: true } });
  assert.equal(r.status, 500);
});
