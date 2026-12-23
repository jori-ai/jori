// wechat-channel: reads WeChat for Mac's chat list off its window and appends
// what is new to data/wechat-inbox.jsonl. WeChat has no API and shows nothing
// to Accessibility, so wxread.swift pictures that one window and reads the text
// on this machine (core.mjs says what a preview-only reading can and cannot know).
//
// Reading never touches WeChat: no clicks, no files read, the app unmodified.
// POST /send types one approved message into the window (sender.mjs); POST
// /lookup reads the account behind a phone number and POST /add adds it
// (both in sender.mjs too).
// Needs: WeChat open and logged in, its window not minimized, Stage Manager off
// (it shrinks background windows), and Screen Recording for the node binary.
// Nothing is logged on first start; the list is only remembered.
// GET /health (port `wechat`) says when the list was last read and why not.
//
// Deliberately not here: lib/jori-mention.mjs. Who wrote a preview is a guess,
// so no WeChat text may act as the user's instruction.

// First: re-exec without the .env in the starting environment (lib/env-isolate.cjs).
import "../../lib/env-isolate-first.mjs";
import { createServer } from "node:http";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { execFile, spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { installTools } from "../../lib/root.cjs";
import { queueAlert, recentFromInbox } from "../../lib/message-alert.mjs";
import { diffRows, inboxEntry, looksLikeList, parseList } from "./core.mjs";
import { addContact, lookupNumber, openBySearch, sendMessage } from "./sender.mjs";

const require = createRequire(import.meta.url);
const netTrust = require("../../lib/net-trust.cjs");
const PORT = Number(process.env.WECHAT_CHANNEL_PORT || require("../../lib/ports.cjs").port("wechat"));
const POLL_MS = Number(process.env.WECHAT_CHANNEL_POLL_MS || 4000);
const SEND_GAP_MS = 15 * 1000;
const SEND_PER_HOUR = 20;
const SAME_TEXT_MS = 10 * 60 * 1000;
// WeChat restricts accounts that search or add by number in quantity.
const LOOKUPS_PER_HOUR = 10;
const ADDS_PER_HOUR = 3;
const DIR = path.dirname(fileURLToPath(import.meta.url));
const BIN = (name) => installTools(`data/.bin/${name}`);
const SENT_LOG = installTools("data/wechat-sent.jsonl");
// Touched as typing into WeChat starts: lib/stale-code-watch.mjs restarts this
// runner onto new code only after the marker has been still for 5 minutes.
const BUSY_MARK = installTools("data/.wechat-channel-busy");
const markBusy = () => { try { writeFileSync(BUSY_MARK, new Date().toISOString() + "\n"); } catch { /* only delays a restart */ } };
const INBOX = installTools("data/wechat-inbox.jsonl");
const STATE = installTools("data/wechat-channel-state.json");
const FAIL_PAGE_AFTER_MS = 15 * 60 * 1000;

const log = (m) => console.error(`[wechat-channel] ${new Date().toISOString()} ${m}`);

function readState() { try { return JSON.parse(readFileSync(STATE, "utf8")); } catch { return {}; } }
function writeState(s) {
  mkdirSync(path.dirname(STATE), { recursive: true });
  writeFileSync(`${STATE}.tmp`, JSON.stringify(s), { mode: 0o600 });
  renameSync(`${STATE}.tmp`, STATE);
}

function build(name) {
  const src = path.join(DIR, `${name}.swift`), bin = BIN(name);
  if (existsSync(bin) && statSync(bin).mtimeMs >= statSync(src).mtimeMs) return;
  mkdirSync(path.dirname(bin), { recursive: true });
  const r = spawnSync("swiftc", ["-O", src, "-o", bin], { encoding: "utf8", timeout: 180000 });
  if (r.status !== 0) throw new Error(`swiftc failed: ${(r.stderr || "").slice(0, 200)}`);
}

const runJson = (name, args = [], input = null) => new Promise((resolve) => {
  const child = execFile(BIN(name), args, { timeout: 60000, maxBuffer: 4e6 }, (err, stdout) => {
    try { resolve(JSON.parse(stdout)); } catch { resolve({ ok: false, error: err ? String(err.message).slice(0, 160) : "no output" }); }
  });
  child.stdin.on("error", () => {});
  child.stdin.end(input ?? "");
});
const capture = () => runJson("wxread");
const captureAll = () => runJson("wxread", ["--all"]);
const io = {
  read: capture, readAll: captureAll, act: (a, i) => runJson("wxact", a, i),
  sleep: (ms) => new Promise((f) => setTimeout(f, ms + Math.random() * 400)),
};

function page(text) {
  try { spawn(installTools("bin/jori-send-curl"), ["--channel", "system", "--skip-precheck", text], { detached: true, stdio: "ignore" }).unref(); } catch (e) { log(`page failed: ${e.message}`); }
}

function start() {
  const status = { ok: false, last_read: null, chats: 0, last_error: null, failing_since: null, paged: false };
  let { seen = null } = readState();
  let busy = false; // something is being typed into WeChat: the reader waits
  const searches = { lookup: [], add: [] }; // times, last hour
  const sends = []; // { at, chat_id, text } of the last hour

  const tick = async () => {
    if (busy) { setTimeout(tick, POLL_MS); return; }
    try {
      build("wxread");
      const reading = await capture();
      if (busy) { setTimeout(tick, POLL_MS); return; } // typing began meanwhile; read again after it
      if (!reading.ok) throw new Error(reading.error);
      const rows = parseList(reading);
      if (!looksLikeList(reading, rows)) throw new Error("no chat list in WeChat's window (logged out, or another view is open)");
      const d = diffRows(seen, rows);
      for (const r of d.fresh.reverse()) {
        const entry = inboxEntry(r);
        appendFileSync(INBOX, JSON.stringify(entry) + "\n", { mode: 0o600 });
        log(`message chat=${entry.chat_id} from_me=${entry.from_me} (inferred)`);
        queueAlert({ channel: "wechat", message: entry, recent: recentFromInbox(INBOX, "chat_id", entry.chat_id), log });
      }
      if (JSON.stringify(d.seen) !== JSON.stringify(seen)) writeState({ seen: d.seen });
      seen = d.seen;
      Object.assign(status, { ok: true, last_read: new Date().toISOString(), chats: rows.length, last_error: null, failing_since: null, paged: false });
    } catch (err) {
      if (status.last_error !== err.message) log(`read failed: ${err.message}`);
      status.ok = false;
      status.last_error = err.message;
      status.failing_since ??= Date.now();
      if (!status.paged && Date.now() - status.failing_since > FAIL_PAGE_AFTER_MS) {
        status.paged = true;
        page(`⚠️ wechat-channel has not read WeChat for 15+ minutes (${err.message}). New WeChat messages are not being logged.`);
      }
    }
    setTimeout(tick, POLL_MS);
  };
  tick();

  const send = async ({ to, text, dry_run: dryRun = false, search = false, originating_task: task = null }) => {
    const now = Date.now();
    while (sends.length && now - sends[0].at > 3600e3) sends.shift();
    const no = (error) => ({ ok: false, state: "not-sent", error });
    if (busy) return no("another WeChat message is being sent");
    if (!dryRun) {
      if (sends.length && now - sends.at(-1).at < SEND_GAP_MS) return no("too soon after the last WeChat message; wait 15 seconds");
      if (sends.length >= SEND_PER_HOUR) return no(`${SEND_PER_HOUR} WeChat messages in the last hour is the limit`);
      if (sends.some((s) => s.to === String(to) && s.text === String(text) && now - s.at < SAME_TEXT_MS)) return no("the same text was already sent (or tried) to this chat in the last 10 minutes");
    }
    busy = true;
    markBusy();
    try {
      build("wxread");
      build("wxact");
      const { reading, ...r } = await sendMessage({ to, text, dryRun, search: search === true }, { ...io, open: (name) => openBySearch(name, io) });
      if (r.state === "sent" || r.state === "unconfirmed") try {
        const ts = new Date().toISOString();
        sends.push({ at: now, to: String(to), text: String(text) });
        const row = { ts, logged_at: ts, message_id: `${r.chat_id}:sent:${now}`, chat_id: r.chat_id, chat_name: r.chat, is_group: false, text: String(text).trim(), originating_task: task };
        appendFileSync(SENT_LOG, JSON.stringify({ ...row, kind: "sent", state: r.state }) + "\n", { mode: 0o600 });
        if (r.state === "sent") {
          appendFileSync(INBOX, JSON.stringify({ ...row, kind: "sent", from_me: true }) + "\n", { mode: 0o600 });
          // The list now previews this message: remember it, so it is not logged twice.
          const mine = parseList(reading).filter((x) => x.id === r.chat_id);
          if (seen && mine.length) { seen = diffRows(seen, mine).seen; writeState({ seen }); }
        }
      } catch (err) {
        log(`send ${r.state} but could not be logged: ${err.message}`);
      }
      log(`send chat=${r.chat_id || "?"} state=${r.state}${r.error ? ` (${r.error})` : ""}`);
      return r;
    } catch (err) {
      return no(err.message);
    } finally {
      busy = false;
      markBusy(); // the 5 quiet minutes count from when the typing ended
    }
  };

  // /lookup and /add: one at a time with sends, spaced, and capped per hour.
  const contact = async (kind, q) => {
    const now = Date.now(), times = searches[kind];
    const no = (error) => ({ ok: false, state: kind === "add" ? "not-added" : "not-done", error });
    while (times.length && now - times[0] > 3600e3) times.shift();
    if (busy) return no("WeChat is busy with another action");
    if (now - Math.max(0, ...searches.lookup, ...searches.add) < SEND_GAP_MS) return no("too soon after the last search; wait 15 seconds");
    if (times.length >= (kind === "add" ? ADDS_PER_HOUR : LOOKUPS_PER_HOUR)) return no("that is the limit for this hour");
    busy = true;
    markBusy();
    try {
      build("wxread");
      build("wxact");
      times.push(now);
      const r = kind === "add" ? await addContact(q, io) : await lookupNumber(q, io);
      if (kind === "add" && ["requested", "added", "unconfirmed"].includes(r.state)) {
        try {
          appendFileSync(SENT_LOG, JSON.stringify({ ts: new Date().toISOString(), kind: "contact-add", state: r.state, phone: String(q.phone), chat_name: String(q.name), text: String(q.greeting) }) + "\n", { mode: 0o600 });
        } catch (err) {
          log(`add ${r.state} but could not be logged: ${err.message}`);
        }
      }
      log(`${kind} state=${r.state}${r.error ? ` (${r.error})` : ""}`);
      return r;
    } catch (err) {
      return no(err.message);
    } finally {
      busy = false;
      markBusy(); // the 5 quiet minutes count from when the typing ended
    }
  };
  const posts = {
    "/send": (q) => (q?.to && q?.text ? send(q) : { ok: false, state: "not-sent", error: "to and text are required" }),
    "/lookup": (q) => (q?.phone ? contact("lookup", q) : { ok: false, state: "not-done", error: "phone is required" }),
    "/add": (q) => (q?.phone && q?.name && q?.greeting ? contact("add", q) : { ok: false, state: "not-added", error: "phone, name and greeting are required" }),
  };

  const server = createServer((req, res) => {
    // Sends as the user with no login: only this machine, and not through a web
    // page (a DNS-rebinding page fails the Host check).
    if (!netTrust.isLoopback(req.socket.remoteAddress) || !netTrust.isTrustedHost(req.headers.host)) { res.writeHead(403); res.end(); return; }
    if (req.method === "POST" && Object.hasOwn(posts, req.url)) {
      // JSON only: a web page cannot post that here without a preflight, which gets a 404.
      if (!String(req.headers["content-type"] || "").startsWith("application/json")) { res.writeHead(415); res.end(); return; }
      let body = "";
      req.on("data", (c) => { body += c; if (body.length > 20000) req.destroy(); });
      req.on("end", async () => {
        let q = null;
        try { q = JSON.parse(body); } catch { /* answered below */ }
        const r = await posts[req.url](q);
        res.writeHead(r.ok ? 200 : 409, { "Content-Type": "application/json" });
        res.end(JSON.stringify(r));
      });
      return;
    }
    const health = req.method === "GET" && req.url === "/health";
    res.writeHead(health ? 200 : 404, { "Content-Type": "application/json" });
    // api 2: /lookup, /add, and /send with `search` (exact name, opened by search).
    res.end(health ? JSON.stringify({ ...status, api: 2, port: PORT }) : "{}");
  });
  server.listen(PORT, "127.0.0.1", () => log(`health on :${PORT}`));
  for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => { server.close(); process.exit(0); });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) start();
