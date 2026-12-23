// wechat-channel sender: types one approved message into WeChat's window and
// presses Return at most once. WeChat offers no send API and no Accessibility
// tree, so every step is checked by reading the window again. Anything that does
// not match stops the send before Return, and what was typed is cleared.
//
// With `search` (a dated send) the chat is never picked from the visible list:
// it is opened through WeChat's search by the contact's whole name (openBySearch
// below, passed in as `open`), which refuses when two contacts share it.
//
// Outcomes: { ok:true, state:"sent" } seen in the conversation;
//           { ok:false, state:"not-sent", error } Return was never pressed;
//           { ok:false, state:"unconfirmed", error } Return was pressed but the
//           message was not seen: never retry, a person has to look.

import { LIST, chatId, fold, looksLikeList, parseList } from "./core.mjs";

export const MAX_CHARS = 240; // more scrolls the input box, so it could not be read back
export const IDLE_S = 5;
const PANE_LEFT = 305;
const HEADER_BOTTOM = 50;
const draftBox = (r) => ({ top: r.height - 142, bottom: r.height - 52 });
// WeChat's own grey hint in an empty input box.
const EMPTY_HINTS = ["holdmousetoinputbyvoice"];
const PARK = ["filetransfer", "文件传输助手"];

export const joined = (ls) => [...ls].sort((a, b) => (Math.abs(a.y - b.y) < 6 ? a.x - b.x : a.y - b.y)).map((l) => l.text).join(" ");
export const headerText = (r) => joined(r.lines.filter((l) => l.x >= PANE_LEFT && l.x < r.width - 90 && l.y < HEADER_BOTTOM));
export const draftText = (r) => {
  const b = draftBox(r);
  const t = joined(r.lines.filter((l) => l.x >= PANE_LEFT && l.y >= b.top && l.y < b.bottom));
  return EMPTY_HINTS.includes(fold(t)) ? "" : t;
};
export const paneText = (r) => joined(r.lines.filter((l) => l.x >= PANE_LEFT && l.y >= HEADER_BOTTOM && l.y < draftBox(r).top));

const nameFits = (shown, want) => shown === want || (want.length >= 6 && shown.startsWith(want));

/** The one chat in the list with this name: exact, else a unique longer name starting with it. */
export function findChat(rows, to) {
  const want = fold(to);
  if (!want) return { error: "empty name" };
  const exact = rows.filter((r) => fold(r.name) === want);
  const hits = exact.length ? exact : rows.filter((r) => nameFits(fold(r.name), want));
  if (hits.length > 1) return { error: `"${to}" fits ${hits.length} chats: ${hits.map((r) => r.name).join(", ")}` };
  if (!hits.length) return { error: `no chat named "${to}" in the visible list` };
  return { row: hits[0] };
}

function distance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
const digits = (s) => s.split("").filter((c) => c >= "0" && c <= "9").join("");

/** Does the text read back from the screen match what was typed (reading slips allowed, digits not)? */
export function typedMatches(read, text) {
  const a = fold(read), b = fold(text);
  return b.length > 0 && digits(a) === digits(b) && distance(a, b) <= Math.floor(b.length * 0.1);
}

export function checkText(text) {
  const t = String(text || "").trim();
  if (!t) return "empty message";
  if (t.includes("\n") || t.includes("\r")) return "line breaks are not supported; send one paragraph";
  if ([...t].length > MAX_CHARS) return `longer than ${MAX_CHARS} characters; split it into separate approved messages`;
  if (fold(t).length < 2) return "too little readable text to check on screen (emoji only?)";
  return null;
}

/**
 * Send (or, with dryRun, type and clear). `read()` returns a window reading,
 * `act(args, input)` runs one wxact step and resolves its JSON, `sleep(ms)`.
 */
export async function sendMessage({ to, text, dryRun = false, search = false }, { read, act, sleep, open: openChat }) {
  const msg = String(text || "").trim();
  const no = (error) => ({ ok: false, state: "not-sent", error });
  const bad = checkText(msg);
  if (bad) return no(bad);
  const step = async (args, input) => { const r = await act(args, input); if (!r?.ok) throw new Error(r?.error || `${args[0]} failed`); return r; };
  const look = async () => { const r = await read(); if (!r?.ok) throw new Error(r?.error || "window not readable"); return r; };
  let was = null, typed = false, pressed = false, row = null;
  try {
    const { idle } = await step(["idle"]);
    if (idle < IDLE_S) return no("someone is using the Mac right now; try again in a minute");
    const byName = (r) => findChat(parseList(r), to);
    // A dated send never picks from the visible list: search finds the saved
    // contact by its whole name and refuses when two share it.
    if (search && !openChat) return no("search is not available");
    let hit = search ? {} : byName(await look());
    if (hit.error) return no(hit.error);
    was = (await step(["front"])).was;
    await sleep(700);
    // The list may have moved while WeChat came forward: find the chat again.
    let r1 = await look();
    hit = search ? await openChat(String(to)) : byName(r1);
    if (search && !hit.error) r1 = await look();
    if (hit.error) return no(hit.error);
    row = hit.row;
    const isOpen = (r) => { const h = fold(headerText(r)); return search ? h === fold(row.name) : nameFits(h, fold(row.name)) || nameFits(fold(row.name), h); };
    // Clicking the chat that is already open would close it. (One opened by search has no list row.)
    if (row.index !== null && !isOpen(r1)) { await step(["click", "180", String(LIST.top + row.index * LIST.row + 33)]); await sleep(1200); }
    const open = await look();
    if (!isOpen(open)) return no(`the open chat reads "${headerText(open)}", not "${row.name}"`);
    if (fold(draftText(open))) return no("that chat already has an unsent draft; left as it is");
    const before = fold(paneText(open));
    await step(["click", String(Math.round((PANE_LEFT + open.width) / 2)), String(draftBox(open).top + 35)]);
    await sleep(300);
    typed = true;
    await step(["type"], msg);
    await sleep(600);
    const ready = await look();
    if (fold(headerText(ready)) !== fold(headerText(open))) throw new Error("the open chat changed while typing");
    if (!typedMatches(draftText(ready), msg)) throw new Error("the typed text did not read back correctly");
    if (dryRun) {
      await step(["clear"]);
      typed = false;
      await sleep(400);
      if (fold(draftText(await look()))) return no(`the test text could not be cleared from "${row.name}"; it was not sent`);
      return { ok: true, state: "dry-run", chat: row.name, chat_id: row.id };
    }
    pressed = true;
    await step(["return"]);
    typed = false;
    const head = fold(msg).slice(0, 12);
    for (let i = 0; i < 5; i++) {
      await sleep(1200);
      const r = await look();
      const pane = fold(paneText(r));
      if (!fold(draftText(r)) && pane !== before && pane.includes(head)) return { ok: true, state: "sent", chat: row.name, chat_id: row.id, reading: r };
    }
    return { ok: false, state: "unconfirmed", chat: row.name, chat_id: row.id, error: "Return was pressed but the message was not seen in the chat; check WeChat, do not send it again" };
  } catch (err) {
    if (pressed) return { ok: false, state: "unconfirmed", chat: row?.name, chat_id: row?.id, error: `${err.message}; Return was pressed, check WeChat, do not send it again` };
    if (typed) { const c = await act(["clear"]).catch(() => null); if (!c?.ok) return no(`${err.message}; unsent text may be left in the chat "${row?.name}"`); }
    return no(err.message);
  } finally {
    // Leave a person's chat: while one is open its new messages get no badge.
    try {
      const now = await read();
      const park = parseList(now).find((r) => PARK.includes(fold(r.name)));
      if (was && park && !PARK.includes(fold(headerText(now)))) await act(["click", "180", String(LIST.top + park.index * LIST.row + 33)]);
      if (was && was !== "com.tencent.xinWeChat") await act(["back", was]);
    } catch { /* best effort */ }
  }
}

// ── Contacts: the other things typed into WeChat's window ───────────────────
// Same rule as a send: read the screen between steps and stop on any doubt.
//
//   lookupNumber  search a phone number and read the account card. Adds nothing.
//   addContact    add that account, only when its name reads exactly as approved.
//   openBySearch  open a saved contact's chat that has scrolled out of the list.
//
// The search results, "Add Contacts" and the friend-request screen are separate
// windows, so these read every WeChat window (`wxread --all`). Outcomes of an
// add: "requested" (they have to accept), "added", "already" (a contact);
// "not-added" (nothing was sent); "unconfirmed" (something may have been sent:
// never retry, a person has to look).

export const MAX_GREETING = 50;
const SEARCH_BOX = [140, 30];
const BLANK_HEADER = [600, 22]; // empty header space: closes the search popup and empties the box
const CLOSE_BUTTON = [18, 21]; // a secondary window's red button
const CARD_NAME_LEFT = 125; // the account name sits right of the avatar

// WeChat's own labels, folded. English and Chinese interfaces.
const ADD = ["addtocontacts", "添加到通讯录"];
const MESSAGE = ["messages", "sendmessage", "发消息"];
const ADD_TITLE = ["addcontacts", "添加朋友"];
const REQUEST_TITLE = ["sendfriendrequest", "申请添加朋友", "发送添加朋友申请", "发送好友申请"];
const CONFIRM = ["ok", "send", "confirm", "确定", "发送"];
// The search popup lists a saved contact under one of these.
const CONTACTS_HEADER = ["contacts", "mostused", "联系人", "最常使用"];
const OTHER_HEADERS = ["more", "chathistory", "groupchats", "officialaccounts", "miniprograms", "internetsearchresults", "更多", "聊天记录", "群聊", "公众号", "小程序"];
// A section that shows only its first few rows offers a link like these (or a
// "More" on its own heading's row; a "More" on the left is the next section's
// heading, as seen live): the contacts shown are then not all that match.
const MORE = ["viewmore", "showmore", "seemore", "查看更多", "查看全部"];
const MORE_HEADING = ["more", "更多"];
const PREFILL = ["I'm ", "I’m ", "I am ", "我是"];

const has = (win, labels) => labels.includes(fold(win.title)) || (win.lines || []).some((l) => labels.includes(fold(l.text)));
const centre = (win, l) => ["click", String(Math.round(l.x + l.w / 2)), String(Math.round(l.y + l.h / 2)), String(win.id)];
const isMain = (w) => w.width >= 500 && w.height >= 400 && !has(w, ADD_TITLE) && !has(w, REQUEST_TITLE);
const extras = (windows) => windows.filter((w) => !isMain(w));
const shown = (win) => joined(win.lines || []).slice(0, 300);

/** "+86 138-0000-0000" → "+8613800000000"; null when it is not a phone number. */
export function normalizePhone(value) {
  const s = String(value || "").trim();
  const plus = s.startsWith("+");
  const rest = [...(plus ? s.slice(1) : s)].filter((c) => !" -().".includes(c));
  if (!rest.every((c) => c >= "0" && c <= "9") || rest.length < 6 || rest.length > 15) return null;
  return (plus ? "+" : "") + rest.join("");
}

export function checkGreeting(text) {
  const t = String(text || "").trim();
  if (!t) return "a greeting is required: WeChat would otherwise send its own";
  if (t.includes("\n") || t.includes("\r")) return "line breaks are not supported in a greeting";
  if ([...t].length > MAX_GREETING) return `the greeting is longer than ${MAX_GREETING} characters`;
  if (fold(t).length < 2) return "too little readable text to check on screen";
  return null;
}

/** What the Add Contacts window says about the searched number. */
export function readCard(win) {
  const all = fold(joined(win.lines || []));
  if (["usernotfound", "用户不存在"].some((x) => all.includes(x))) return { state: "none" };
  if (["toofrequent", "操作过于频繁", "操作频繁"].some((x) => all.includes(x))) return { state: "busy" };
  const add = (win.lines || []).find((l) => ADD.includes(fold(l.text)));
  const message = (win.lines || []).find((l) => MESSAGE.includes(fold(l.text)));
  const button = add || message;
  if (!button) return { state: "doubt" };
  const card = (win.lines || []).filter((l) => l.x >= CARD_NAME_LEFT && l.y > 90 && l.y < button.y - 5).sort((a, b) => a.y - b.y || a.x - b.x);
  if (!card.length) return { state: "doubt" };
  const name = joined(card.filter((l) => Math.abs(l.y - card[0].y) < 8)).trim();
  if (!fold(name)) return { state: "doubt" };
  const details = card.filter((l) => Math.abs(l.y - card[0].y) >= 8).map((l) => l.text);
  return { state: add ? "found" : "contact", name, details, button: add };
}

// Window plumbing shared by the three flows.
function tools({ read, readAll, act, sleep }) {
  const step = async (args, input) => { const r = await act(args, input); if (!r?.ok) throw new Error(r?.error || `${args[0]} failed`); return r; };
  const look = async () => { const r = await read(); if (!r?.ok) throw new Error(r?.error || "window not readable"); return r; };
  const windows = async () => { const r = await readAll(); if (!r?.ok) throw new Error(r?.error || "windows not readable"); return r.windows || []; };
  const click = (xy) => step(["click", String(xy[0]), String(xy[1])]);
  // Screens take from under a second to several: look until it is there.
  const waitFor = async (find, tries = 6) => {
    for (let i = 0; i < tries; i++) {
      await sleep(1000);
      const hit = find(extras(await windows()));
      if (hit) return hit;
    }
    return null;
  };
  // The search box shows its grey placeholder, or nothing, when empty.
  const searchText = (all) => (all.find(isMain)?.lines || []).filter((l) => l.x < 250 && l.y < 50 && !["search", "搜索", "q"].includes(fold(l.text))).length > 0;
  // Close whatever is open beside the main window. The search popup covers the
  // search box, so it is dismissed from blank header space, which also empties
  // the box (seen live); nothing is ever selected and deleted to do it.
  const tidy = async () => {
    try {
      for (let i = 0; i < 3; i++) {
        const all = await windows();
        const left = extras(all);
        if (!left.length && !searchText(all)) break;
        const titled = left.find((w) => has(w, ADD_TITLE) || has(w, REQUEST_TITLE));
        if (titled) await step(["click", ...CLOSE_BUTTON.map(String), String(titled.id)]);
        else await click(BLANK_HEADER);
        await sleep(800);
      }
    } catch { /* best effort: the next step checks the screen again */ }
  };
  // No select-all here: had the click missed the box, it would wipe a chat draft.
  // Leftover search text just makes the results not match.
  const type = async (text) => {
    await click(SEARCH_BOX);
    await sleep(400);
    await step(["type"], text);
  };
  return { step, look, windows, click, tidy, type, waitFor, sleep };
}

// Bring WeChat forward, run `fn`, and put the screen back however it ends.
async function inWeChat(io, fn) {
  const t = tools(io);
  let was = null;
  try {
    const { idle } = await t.step(["idle"]);
    if (idle < IDLE_S) return { ok: false, state: "not-done", error: "someone is using the Mac right now; try again in a minute" };
    const first = await t.look();
    if (!looksLikeList(first, parseList(first))) return { ok: false, state: "not-done", error: "WeChat is not showing its chat list (logged out, or another view is open)" };
    was = (await t.step(["front"])).was;
    await t.sleep(700);
    await t.tidy();
    return await fn(t);
  } finally {
    if (was) {
      await t.tidy();
      if (was !== "com.tencent.xinWeChat") await io.act(["back", was]).catch(() => null);
    }
  }
}

// Search the number and open its account card. Leaves the card window open.
async function openCard(t, phone) {
  const want = digits(phone);
  await t.type(phone);
  const offers = (l) => digits(l.text) === want && (fold(l.text).startsWith("search") || fold(l.text).includes("搜索"));
  const popup = await t.waitFor((ws) => ws.find((w) => (w.lines || []).some(offers)));
  if (!popup) return { error: "WeChat did not offer a number search for this" };
  await t.step(centre(popup, popup.lines.find(offers)));
  // The window opens first and fills in after: wait for a readable card, then take what is there.
  const opened = await t.waitFor((ws) => ws.find((w) => has(w, ADD_TITLE) && readCard(w).state !== "doubt"));
  const win = opened || extras(await t.windows()).find((w) => has(w, ADD_TITLE));
  if (!win) return { error: "the Add Contacts window did not open" };
  if (!win.lines.some((l) => l.y < 90 && digits(l.text) === want)) return { error: "the Add Contacts window does not show the number that was typed" };
  return { win, card: readCard(win) };
}

const CARD_PROBLEM = {
  none: "WeChat has no account for that number",
  busy: "WeChat says searches are too frequent; try again later",
  doubt: "what came up could not be read as an account card",
};

/** Read-only: which account WeChat shows for a number. */
export async function lookupNumber({ phone }, io) {
  const number = normalizePhone(phone);
  if (!number) return { ok: false, state: "not-done", error: "that is not a phone number" };
  try {
    return await inWeChat(io, async (t) => {
      const { error, win, card } = await openCard(t, number);
      if (error) return { ok: false, state: "not-done", error };
      if (card.state === "found" || card.state === "contact") return { ok: true, state: card.state, phone: number, name: card.name, details: card.details };
      return { ok: false, state: card.state === "none" ? "none" : "not-done", error: `${CARD_PROBLEM[card.state]}${card.state === "doubt" ? ` (it read: ${shown(win)})` : ""}` };
    });
  } catch (err) {
    return { ok: false, state: "not-done", error: err.message };
  }
}

/**
 * Add the account behind a number. `name` is the account name exactly as
 * lookupNumber read it and the user approved it; `greeting` is the approved
 * request message. Anything else on screen means nothing is sent.
 */
export async function addContact({ phone, name, greeting }, io) {
  const no = (error) => ({ ok: false, state: "not-added", error });
  const number = normalizePhone(phone);
  if (!number) return no("that is not a phone number");
  if (!fold(name)) return no("the account name to expect is required (look the number up first)");
  const msg = String(greeting || "").trim();
  const bad = checkGreeting(msg);
  if (bad) return no(bad);
  let pressed = false, confirmed = false;
  const unsure = (error) => ({ ok: false, state: "unconfirmed", error: `${error}; check WeChat, do not try again` });
  try {
    const result = await inWeChat(io, async (t) => {
      const { error, win, card } = await openCard(t, number);
      if (error) return no(error);
      if (card.state !== "found" && card.state !== "contact") return no(CARD_PROBLEM[card.state]);
      if (fold(card.name) !== fold(name)) return no(`the account shown is "${card.name}", not "${name}"`);
      if (card.state === "contact") return { ok: true, state: "already", name: card.name };
      pressed = true;
      await t.step(centre(win, card.button));
      const changed = (ws) => ws.some((w) => has(w, REQUEST_TITLE)) || ws.some((w) => has(w, ADD_TITLE) && readCard(w).state === "contact");
      await t.waitFor((ws) => changed(ws), 5);
      const after = extras(await t.windows());
      const form = after.find((w) => has(w, REQUEST_TITLE));
      if (!form) {
        const again = after.find((w) => has(w, ADD_TITLE));
        const now = again ? readCard(again) : null;
        if (now?.state === "contact") return { ok: true, state: "added", name: card.name };
        if (now?.state === "found" && after.length === 1) return no("pressing Add to Contacts did nothing");
        return unsure("Add to Contacts was pressed and what came next was not recognised");
      }
      // Two lines that look prefilled mean the greeting field is not certain.
      const prefilled = form.lines.filter((l) => PREFILL.some((p) => l.text.startsWith(p)));
      const prefill = prefilled.length === 1 ? prefilled[0] : null;
      const buttons = form.lines.filter((l) => CONFIRM.includes(fold(l.text)));
      if (!prefill || buttons.length !== 1) return no(`the friend-request screen did not look as expected (it read: ${shown(form)})`);
      await t.step(centre(form, prefill));
      await t.sleep(300);
      await t.step(["clear"]);
      await t.step(["type"], msg);
      await t.sleep(900);
      const ready = (await t.windows()).find((w) => w.id === form.id);
      // What typing changed on the screen must be the approved greeting and
      // nothing more: anything left of the prefilled text is a refusal.
      const already = new Set(form.lines.map((l) => l.text));
      const typed = joined((ready?.lines || []).filter((l) => !already.has(l.text)));
      const extra = fold(typed).length > fold(msg).length || PREFILL.some((p) => typed.includes(p.trim()) && !msg.includes(p.trim()));
      const lines = ready?.lines || [];
      const landed = lines.some((l) => !already.has(l.text) && Math.abs(l.y - prefill?.y) < 10);
      const kept = lines.some((l) => l.text === prefill.text && !msg.includes(prefill.text));
      if (!ready || !landed || kept || extra || !typedMatches(typed, msg)) return no(`the greeting did not read back correctly (it read: "${typed}")`);
      const button = ready.lines.filter((l) => CONFIRM.includes(fold(l.text)));
      if (button.length !== 1) return no("the confirm button could not be picked out");
      confirmed = true;
      await t.step(centre(ready, button[0]));
      await t.sleep(3000);
      if ((await t.windows()).some((w) => has(w, REQUEST_TITLE))) return unsure("the request was confirmed but its screen stayed open");
      return { ok: true, state: "requested", name: card.name };
    });
    return result.state === "not-done" ? no(result.error) : result;
  } catch (err) {
    // Only the Add press and the confirm can send anything.
    if (confirmed || pressed) return unsure(err.message);
    return no(err.message);
  }
}

// A name compared for a dated send: only width, case and spacing may differ.
const tight = (s) => String(s || "").normalize("NFKC").toLowerCase().split(" ").join("");

/**
 * With WeChat already in front: open the chat of the one contact whose name is
 * exactly `name`, through the search box. Returns { row } or { error }.
 */
export async function openBySearch(name, io) {
  const t = tools(io);
  const want = tight(name);
  try {
    await t.type(name);
    const popup = await t.waitFor((ws) => ws.find((w) => has(w, CONTACTS_HEADER)));
    if (!popup) return { error: `no contact named "${name}" in WeChat` };
    // Only rows under a contacts heading count, not chat history or web results.
    // A "more" in or beside the contacts section means some matches are hidden,
    // and one of them could carry the same name: that is a refusal.
    let inContacts = false, cut = false;
    const hits = [];
    const lines = [...popup.lines].sort((a, b) => a.y - b.y);
    for (const l of lines) {
      const f = fold(l.text);
      const onHeader = lines.some((h) => h !== l && CONTACTS_HEADER.includes(fold(h.text)) && Math.abs(h.y - l.y) < 8);
      if (CONTACTS_HEADER.includes(f)) inContacts = true;
      else if (MORE.includes(f) || (MORE_HEADING.includes(f) && onHeader)) { if (inContacts || onHeader) cut = true; }
      else if (OTHER_HEADERS.includes(f)) inContacts = false;
      else if (inContacts && tight(l.text) === want) hits.push(l);
    }
    if (cut) return { error: `WeChat shows only some of the contacts matching "${name}", so it cannot be told apart; give the contact a remark name no other contact shares` };
    if (hits.length !== 1) return { error: hits.length ? `"${name}" fits ${hits.length} contacts` : `no contact named "${name}" in WeChat` };
    await t.step(centre(popup, hits[0]));
    await t.sleep(1500);
    const opened = headerText(await t.look());
    if (tight(opened) !== want) return { error: `the chat that opened reads "${opened}", not "${name}"` };
    return { row: { name: opened, id: chatId(opened), index: null } };
  } finally {
    await t.tidy();
  }
}
