// plugin-pages.mjs — web pages that a plugin serves from the memory site
// (lib/wiki-serve.js), so a feature can have a page in every Jori install
// without its own server, port, tunnel or login.
//
// A plugin declares it in plugin.json:
//   "pages": { "module": "web/routes.mjs", "title": "Card benefits", "hostname": "benefits" }
//
// Where it is served (only while the plugin is enabled; resolved per request):
//   /x/<plugin>/…            on the memory site, every install (tailnet, Access, a rented server's host)
//   https://<hostname>.<domain>/…   when the install has routed that hostname to the memory
//                            site's origin (tunnel + the same Access application; see
//                            docs/writing-a-plugin.md); the path is then the plugin's own.
//
// Who may open it (the kernel decides; the plugin never sees a request it may not):
//   - the owner (and control-room admins), as for /control;
//   - emails listed for the plugin in agent/local/config/plugin-pages.json:
//       { "<plugin>": { "allow": ["someone@example.com"] } }
//   - without Cloudflare Access (the tailnet instance), callers on this machine
//     or the tailnet, as for /control.
// Writes (any method but GET/HEAD) must carry the page's token (header
// X-Page-Token or form field _token): an HMAC of plugin + viewer with a
// per-process secret, which a cross-site form cannot know.
// A plugin's exception becomes a 500 page; it never takes the server down.
//
// The module's contract:
//   export async function handle({ method, path, query, body, viewer, token, base })
//     → { title, html, status? }      a page, drawn inside the site shell
//     | { document, status? }         a complete HTML document of the plugin's own
//     | { json, status? }             JSON
//     | { redirect }                  303 to a path under base
//     | null                          404
//   viewer = { email|null, label, owner: boolean }; base = the URL prefix to put
//   before the plugin's own paths ("/x/<plugin>" or "" on its own hostname).

import crypto from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const plugins = require("./plugins.cjs");
const inst = require("./instance.cjs");
const SECRET = crypto.randomBytes(32);
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/; // lang-regex-ok: plugin id syntax

/** Enabled plugins that declare pages: [{ name, dir, pages }]. */
let _cache = { at: 0, list: null };
export function pagePlugins() {
  // Every memory-site request asks; reading the plugin directories each time
  // would be wasteful, and a toggle showing up within 10 s is soon enough.
  if (_cache.list && Date.now() - _cache.at < 10_000) return _cache.list;
  _cache = { at: Date.now(), list: readPagePlugins() };
  return _cache.list;
}
function readPagePlugins() {
  return plugins.enabledPlugins().filter((p) => p.manifest && p.manifest.pages && p.manifest.pages.module).map((p) => ({ name: p.name, dir: p.dir, pages: p.manifest.pages }));
}

/**
 * Which plugin page a request is for, or null.
 * @returns {{ name, dir, pages, sub, base } | null}
 */
export function route(pathname, host, list = pagePlugins()) {
  const m = String(pathname || "").match(/^\/x\/([a-z0-9-]+)(\/.*)?$/); // lang-regex-ok: URL route
  if (m && NAME.test(m[1])) {
    const p = list.find((x) => x.name === m[1]);
    return p ? { ...p, sub: m[2] || "/", base: `/x/${p.name}` } : null;
  }
  const label = String(host || "").split(":")[0].split(".")[0].toLowerCase();
  const p = label ? list.find((x) => x.pages.hostname && String(x.pages.hostname).toLowerCase() === label) : null;
  return p ? { ...p, sub: pathname || "/", base: "" } : null;
}

/** True for a hostname some enabled plugin owns (the server then serves nothing else there). */
export function ownsHost(host, list = pagePlugins()) {
  const label = String(host || "").split(":")[0].split(".")[0].toLowerCase();
  return !!label && list.some((x) => x.pages.hostname && String(x.pages.hostname).toLowerCase() === label);
}

export function allowList(name) {
  const cfg = inst.localConfig("plugin-pages", {});
  return ((cfg[name] && cfg[name].allow) || []).map((e) => String(e).toLowerCase());
}

/**
 * May this viewer open the plugin's pages?
 * @param {{ email, viaAccess, canControl }} who   canControl: the control-room decision for this caller
 */
export function allowed(name, { email, viaAccess, canControl }) {
  if (canControl) return true;
  if (!viaAccess || !email) return false;
  return allowList(name).includes(String(email).toLowerCase());
}

export function tokenFor(name, who) {
  return crypto.createHmac("sha256", SECRET).update(`${name}\u0001${who}`).digest("hex").slice(0, 32);
}

async function readBody(req, limit = 256_000) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error("request too large"), { status: 413 });
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  const type = String(req.headers["content-type"] || "");
  if (type.includes("application/json")) return raw ? JSON.parse(raw) : {};
  return Object.fromEntries(new URLSearchParams(raw));
}

const _mods = new Map();
async function load(p) {
  const file = path.join(p.dir, p.pages.module);
  if (!file.startsWith(p.dir + path.sep)) throw new Error("pages.module must be inside the plugin");
  if (!_mods.has(file)) _mods.set(file, import(pathToFileURL(file).href));
  return _mods.get(file);
}

/**
 * Serve one request for a plugin page. The caller (wiki-serve) has verified the
 * identity already and passes the decision in.
 * @returns {Promise<boolean>} true when it answered
 */
export async function serve({ req, res, u, r, who, page, send, json }) {
  if (!allowed(r.name, who)) {
    // Indistinguishable from a page that does not exist.
    send(404, page("Not found", "<h1>Not found</h1>"));
    return true;
  }
  const whoKey = who.email || "local";
  const token = tokenFor(r.name, whoKey);
  const method = req.method || "GET";
  let body = null;
  if (method !== "GET" && method !== "HEAD") {
    try { body = await readBody(req); } catch (e) { send(e.status || 400, "Bad request", "text/plain; charset=utf-8"); return true; }
    const given = req.headers["x-page-token"] || (body && body._token) || "";
    if (given !== token) { send(403, "Forbidden", "text/plain; charset=utf-8"); return true; }
  }
  const viewer = { email: who.email || null, label: who.label || whoKey, owner: !!who.canControl };
  let out;
  try {
    const mod = await load(r);
    out = await mod.handle({ method, path: r.sub, query: u.searchParams, body, viewer, token, base: r.base });
  } catch (err) {
    console.error(`[plugin-pages] ${r.name}: ${err && err.stack ? err.stack : err}`);
    send(500, page("Error", `<h1>Something went wrong</h1><p>The ${escape(r.pages.title || r.name)} page failed. It has been logged.</p>`));
    return true;
  }
  if (!out) { send(404, page("Not found", "<h1>Not found</h1>")); return true; }
  if (out.redirect) {
    const to = String(out.redirect);
    res.writeHead(303, { location: to.startsWith("/") ? `${r.base}${to}` : r.base || "/", "cache-control": "no-store" });
    res.end();
    return true;
  }
  if (out.json !== undefined) { json(out.status || 200, out.json); return true; }
  if (out.document !== undefined) { send(out.status || 200, String(out.document)); return true; }
  send(out.status || 200, page(out.title || r.pages.title || r.name, out.html || "", { active: `x-${r.name}` }));
  return true;
}

function escape(s) {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}
