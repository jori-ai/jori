// agent/wechat-channel/sender.mjs against a pretend WeChat window: sends, then
// contacts (the search popup, Add Contacts and friend-request windows).
import { test } from "node:test";
import assert from "node:assert/strict";
import { addContact, checkText, findChat, lookupNumber, normalizePhone, openBySearch, sendMessage, typedMatches } from "../agent/wechat-channel/sender.mjs";

const line = (text, x, y) => ({ text, conf: 1, x, y, w: 80, h: 13 });

function fake({ chats = ["File Transfer", "Driver", "Sam"], drafts = {}, opens = null, garble = null, idle = 99, delivers = true, open = null } = {}) {
  const s = { open, draft: { ...drafts }, pane: {}, returns: 0, steps: [] };
  const read = async () => ({ ok: true, width: 880, height: 640, badges: [], lines: [line("Search", 96, 23), ...chats.map((c, i) => line(c, 118, 70 + i * 65)),
    ...(s.open ? [line(s.open, 316, 22), ...(s.pane[s.open] || []).map((t, i) => line(t, 600, 100 + i * 40)), line(s.draft[s.open] || "Hold mouse to input by voice", 320, 512)] : [])] });
  const act = async ([a, x, y], input) => {
    s.steps.push(a);
    if (a === "idle") return { ok: true, idle };
    if (a === "front") return { ok: true, was: "com.example.other" };
    if (a === "click" && Number(x) < 300) { const c = opens || chats[Math.floor((Number(y) - 60) / 65)]; s.open = c === s.open ? null : c; }
    if (a === "type") s.draft[s.open] = garble ?? input;
    if (a === "clear") s.draft[s.open] = "";
    if (a === "return") { s.returns++; if (delivers) (s.pane[s.open] ||= []).push(s.draft[s.open]); s.draft[s.open] = ""; }
    return { ok: true };
  };
  return { s, io: { read, act, sleep: async () => {} } };
}
const go = (f, o = {}) => sendMessage({ to: "Driver", text: "See you at 8:45 tomorrow", ...o }, f.io);

test("sends once, to the named chat, and sees it there", async () => {
  const f = fake();
  const r = await go(f);
  assert.equal(r.state, "sent");
  assert.equal(f.s.returns, 1);
  assert.deepEqual(f.s.pane.Driver, ["See you at 8:45 tomorrow"]);
  assert.equal(f.s.open, "File Transfer", "a person's chat is not left open");
});

test("Return is never pressed when anything does not match, and typed text is cleared", async () => {
  for (const [opts, o, why] of [
    [{ opens: "Sam" }, {}, "open chat reads"], [{ drafts: { Driver: "half a thought" } }, {}, "unsent draft"],
    [{ garble: "See you at 8:4 tomorrow" }, {}, "read back"], [{ idle: 1 }, {}, "using the Mac"],
    [{}, { to: "Nobody" }, "no chat named"], [{ chats: ["Driver", "Driver"] }, {}, "fits 2 chats"]]) {
    const f = fake(opts);
    const r = await go(f, o);
    assert.equal(r.state, "not-sent", why);
    assert.ok(r.error.includes(why), `${r.error} / ${why}`);
    assert.equal(f.s.returns, 0);
    if (opts.garble) assert.equal(f.s.draft.Driver, "");
    if (opts.drafts) assert.equal(f.s.draft.Driver, "half a thought", "someone's draft is left alone");
  }
});

test("a chat that is already open is not clicked shut", async () => {
  const f = fake({ open: "Driver" });
  assert.equal((await go(f)).state, "sent");
});

test("a dry run types, checks and clears without Return", async () => {
  const f = fake();
  assert.equal((await go(f, { dryRun: true })).state, "dry-run");
  assert.equal(f.s.returns, 0);
  assert.equal(f.s.draft.Driver, "");
});

test("pressed but not seen is unconfirmed, with one Return only", async () => {
  const f = fake({ delivers: false });
  assert.equal((await go(f)).state, "unconfirmed");
  assert.equal(f.s.returns, 1);
});

test("names, text limits and read-back", () => {
  const rows = ["Gordon Li 2026", "Sam", "Sam Park"].map((name, index) => ({ name, index }));
  assert.equal(findChat(rows, "Gordon Li").row.index, 0);
  assert.equal(findChat(rows, "sam").row.index, 1, "an exact name wins");
  assert.ok(checkText("a\nb") && checkText("x".repeat(241)) && checkText("🙂") && !checkText("好的，谢谢"));
  assert.ok(typedMatches("See you at 8:45 tomorow", "See you at 8:45 tomorrow"));
  assert.ok(!typedMatches("See you at 8:46 tomorrow", "See you at 8:45 tomorrow"));
});

// ── contacts and dated sends. Names and numbers are made up. ──

const PHONE = "13800000000", SHOP = "茶楼13800000000";

// `form`: what "Add to Contacts" opens: "request" (the normal screen), "added"
// (no verification), "odd" (a screen we do not know), "stuck" (nothing happens).
function fakeContacts({ card = SHOP, form = "request", nickname = null, saved = ["Kim Tea"], idle = 99, garble = null, closes = true, heading = "Contacts", clear = "all" } = {}) {
  const s = { box: "", popup: false, add: false, request: false, greeting: "I'm Alex", open: "File Transfer", draft: {}, pane: {}, added: false, confirms: 0, adds: 0, steps: [] };
  const main = () => ({ id: 1, title: "Weixin", width: 880, height: 640, badges: [], lines: [line(s.box || "Search", 96, 23), line("File Transfer", 118, 70),
    ...(s.open ? [line(s.open, 316, 22), ...(s.pane[s.open] || []).map((t, i) => line(t, 600, 100 + i * 40)), line(s.draft[s.open] || "Hold mouse to input by voice", 320, 512)] : [])] });
  const windows = () => {
    const w = [main()];
    if (s.popup) {
      const hit = saved.filter((n) => n === s.box);
      w.push({ id: 2, title: "", width: 368, height: 290, lines: /^[0-9+]+$/.test(s.box)
        ? [line(`Search mobile/QQ ID:${s.box}`, 80, 32), line(`Q ${s.box}`, 37, 115)]
        : [...(hit.length ? [line(heading, 35, 19), ...hit.map((n, i) => line(n, 80, 65 + i * 40))] : []), line("More", 36, 115), line(`Search WeChat ID${s.box}`, 80, 161), line("Internet search results", 59, 212), line(s.box, 37, 243)] });
    }
    if (s.add) w.push({ id: 3, title: "Add Contacts", width: 360, height: 560, lines: [line("Add Contacts", 133, 14), line(`${PHONE}|`, 56, 59), line("Search", 280, 61),
      ...(card ? [line(card, 138, 132), line(s.added ? "Messages" : "Add to Contacts", 126, 269)] : [line("User not found. Check and try again.", 90, 150)])] });
    if (s.request) w.push({ id: 4, title: "", width: 360, height: 500, lines: form === "odd"
      ? [line("Send Friend Request", 100, 14), line("Tell them who you are", 30, 70), line("Next", 150, 440)]
      : [line("Send Friend Request", 100, 14), line(s.greeting, 30, 80), ...(nickname ? [line(nickname, 30, 120)] : []), line("Set Remark", 30, 160), line("OK", 120, 450), line("Cancel", 220, 450)] });
    return w;
  };
  const act = async ([a, x, y, id], input) => {
    s.steps.push(a);
    if (a === "idle") return { ok: true, idle };
    if (a === "front") return { ok: true, was: "com.example.other" };
    if (a === "click") {
      const win = Number(id) || 1;
      if (win === 2) { s.popup = false; if (/^[0-9+]+$/.test(s.box)) s.add = true; else s.open = s.box; s.box = ""; }
      else if (win === 3 && x === "18") s.add = false;
      else if (win === 3) { s.adds++; if (form === "added") s.added = true; else if (form !== "stuck") s.request = true; }
      else if (win === 4 && x === "18") s.request = false;
      else if (win === 4 && Number(y) > 400) { s.confirms++; if (closes) s.request = false; }
      else if (win === 1 && x === "600") { s.popup = false; s.box = ""; }
    }
    if (a === "type") { if (s.request) s.greeting = garble ?? s.greeting + input; else if (input === saved.find((n) => n === input) || /^[0-9+]+$/.test(input) || !s.open) { s.box = input; s.popup = true; } else if (s.typingMessage) s.draft[s.open] = input; else { s.box = input; s.popup = true; } }
    if (a === "clear") { if (s.request) s.greeting = clear === "all" ? "" : clear === "one" ? s.greeting.slice(0, -1) : s.greeting; else s.draft[s.open] = ""; }
    if (a === "return") { (s.pane[s.open] ||= []).push(s.draft[s.open]); s.draft[s.open] = ""; }
    return { ok: true };
  };
  const io = { read: async () => ({ ok: true, ...main() }), readAll: async () => ({ ok: true, windows: windows() }), act, sleep: async () => {} };
  return { s, io };
}
const add = (f, o = {}) => addContact({ phone: PHONE, name: SHOP, greeting: "Hello, a table question", ...o }, f.io);

test("phone numbers", () => {
  assert.equal(normalizePhone("+86 138-0000-0000"), "+8613800000000");
  assert.equal(normalizePhone("Kim"), null);
  assert.equal(normalizePhone("12"), null);
});

test("lookup reads the account card, adds nothing and closes the window", async () => {
  const f = fakeContacts();
  const r = await lookupNumber({ phone: PHONE }, f.io);
  assert.deepEqual([r.ok, r.state, r.name], [true, "found", SHOP]);
  assert.equal(f.s.adds, 0);
  assert.equal(f.s.add, false);
  assert.equal((await lookupNumber({ phone: PHONE }, fakeContacts({ card: null }).io)).state, "none");
});

test("add sends one request with the approved greeting", async () => {
  const f = fakeContacts();
  assert.equal((await add(f)).state, "requested");
  assert.deepEqual([f.s.adds, f.s.confirms, f.s.greeting], [1, 1, "Hello, a table question"]);
});

test("an account that needs no request is reported as added", async () => {
  assert.equal((await add(fakeContacts({ form: "added" }))).state, "added");
});

test("any doubt means nothing is sent", async () => {
  for (const [opts, o, why, adds] of [
    [{ card: "Someone Else" }, {}, "account shown", 0],
    [{ card: null }, {}, "no account", 0],
    [{ idle: 1 }, {}, "using the Mac", 0],
    [{}, { greeting: "" }, "greeting is required", 0],
    [{}, { greeting: "x".repeat(51) }, "longer than", 0],
    [{}, { name: "" }, "look the number up", 0],
    [{ form: "odd" }, {}, "did not look as expected", 1],
    [{ form: "stuck" }, {}, "did nothing", 1],
    [{ garble: "Hello, a tab" }, {}, "did not read back", 1],
    [{ clear: "none" }, {}, "did not read back", 1],
    [{ clear: "one" }, {}, "did not read back", 1],
    [{ nickname: "我是小明" }, {}, "did not look as expected", 1]]) {
    const f = fakeContacts(opts);
    const r = await add(f, o);
    assert.equal(r.state, "not-added", why);
    assert.ok(r.error.includes(why), `${r.error} / ${why}`);
    assert.equal(f.s.confirms, 0, why);
    assert.equal(f.s.adds, adds, why);
    assert.equal(f.s.add || f.s.request, false, "windows are closed again");
  }
});

test("confirmed but the screen stayed is unconfirmed, confirmed once", async () => {
  const f = fakeContacts({ closes: false });
  assert.equal((await add(f)).state, "unconfirmed");
  assert.equal(f.s.confirms, 1);
});

test("a name that differs only in punctuation or an emoji is not the same contact", async () => {
  for (const saved of ["Kim-Tea", "Kim Tea!"]) assert.ok((await openBySearch("Kim Tea", fakeContacts({ saved: [saved] }).io)).error, saved);
});

test("search opens only the contact with exactly that name", async () => {
  for (const heading of ["Contacts", "Most used"]) {
    const f = fakeContacts({ heading });
    const r = await openBySearch("Kim Tea", f.io);
    assert.equal(r.row?.name, "Kim Tea", heading);
    assert.equal(f.s.popup, false);
  }
  const f = fakeContacts();
  const r = await openBySearch("Kim", f.io);
  assert.ok(r.error.includes("no contact named"));
  assert.equal(f.s.popup, false, "the popup is dismissed");
  assert.ok((await openBySearch("Kim Tea", fakeContacts({ saved: ["Kim Tea", "Kim Tea"] }).io)).error.includes("2 contacts"));
  // A contacts section cut short (a "View More" link, or "More" on its own heading's row) may hide a namesake.
  for (const more of [["View More", 80, 105], ["More", 300, 19], ["查看更多", 80, 105]]) {
    const g = fakeContacts();
    const read = g.io.readAll;
    g.io.readAll = async () => {
      const r = await read();
      for (const w of r.windows) if (w.lines.some((l) => l.text === "Contacts")) w.lines.push({ text: more[0], conf: 1, x: more[1], y: more[2], w: 40, h: 12 });
      return r;
    };
    const cut = await openBySearch("Kim Tea", g.io);
    assert.ok(cut.error?.includes("only some of the contacts"), more[0]);
    assert.notEqual(g.s.open, "Kim Tea", "nothing was opened");
  }
});

test("a dated send reaches a chat that is not in the visible list, and only by exact name", async () => {
  const f = fakeContacts();
  const io = { ...f.io, open: (name) => openBySearch(name, f.io) };
  const open = io.open;
  io.open = async (name) => { const r = await open(name); f.s.typingMessage = true; return r; };
  const r = await sendMessage({ to: "Kim Tea", text: "A table for two on Monday?", search: true }, io);
  assert.equal(r.state, "sent");
  assert.deepEqual(f.s.pane["Kim Tea"], ["A table for two on Monday?"]);
  const g = fakeContacts();
  const miss = await sendMessage({ to: "Kim", text: "A table for two on Monday?", search: true }, { ...g.io, open: (name) => openBySearch(name, g.io) });
  assert.equal(miss.state, "not-sent");
  assert.ok(!g.s.steps.includes("return"));
});
