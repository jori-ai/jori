// bin/newsletter-digest-run — which mail it reads. The query is built from the
// local config; with nothing configured the job is off (no query, no Gmail).
import { SYNTHETIC, writeLocalConfig } from "./synthetic-instance.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildQuery, loadConfig, DEFAULTS } from "../bin/newsletter-digest-run";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "newsletter-digest-run");

test("no senders configured → no query (the job is off)", () => {
  assert.deepEqual(loadConfig(), { ...DEFAULTS });
  assert.equal(buildQuery(DEFAULTS), null);
});

test("the query ORs senders and aliases, drops spam and the agent's own mail", () => {
  const q = buildQuery({ from: ["letters.example", "news@paper.example"], delivered_to: ["owner+news@example.com"], window: "2d" });
  assert.equal(q, `newer_than:2d -in:spam -label:spam -from:${SYNTHETIC.agent_email} (from:letters.example OR from:news@paper.example OR deliveredto:owner+news@example.com)`);
  assert.equal(buildQuery({ from: ["a.example"] }, { own: [] }), "newer_than:1d -in:spam -label:spam (from:a.example)");
});

test("the local config overrides the defaults", () => {
  writeLocalConfig("newsletter-digest", { from: ["letters.example"], max_messages: 5 });
  const c = loadConfig();
  assert.deepEqual(c.from, ["letters.example"]);
  assert.equal(c.max_messages, 5);
  assert.equal(c.window, "1d");
});

test("run with nothing configured: exits 0 without touching Gmail", () => {
  const r = spawnSync(process.execPath, [BIN, "--dry-run"], { encoding: "utf8", env: { ...process.env, JORI_LOCAL_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "nl-digest-")) } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /no newsletter senders configured/);
});

// ─── the email itself (2026-12-09: a Gmail sign-in card, a story card twice,
// and the final check's findings in a yellow box above it) ──────────────────
import { renderHtml } from "../bin/newsletter-digest-run";
import { applyReportFixes, htmlToText } from "../lib/report-fixes.mjs";

const card = (title, site) => `<a href="https://${site}/x" style="display:block"><table role="presentation"><tr><td><div>${title}</div><div>${site}</div></td></tr></table></a>`;
const SECTIONS = [
  { name: "Daily Letter", summary: "Rates rose.\n\nGold rose too.", gmail: "https://mail.google.com/mail/u/0/#all/abc", links: [{ url: "https://letters.example/a1" }, { url: "https://letters.example/a2" }] },
  { name: "Tech Notes", summary: "A chip shipped late.", gmail: "https://mail.google.com/mail/u/0/#all/def", links: [{ url: "https://tech.example/chip" }] },
];
const CARDS = [card("Daily Letter Commentary", "letters.example"), card("Daily Letter Commentary", "letters.example"), card("The chip that shipped late", "tech.example")];

test("the Gmail link is a plain line, never a card; a story card that reads like another shows once", () => {
  const html = renderHtml(SECTIONS, CARDS);
  const text = htmlToText(html);
  assert.equal(text.split("Daily Letter Commentary").length - 1, 1);
  assert.ok(text.includes("The chip that shipped late"));
  assert.ok(html.includes('href="https://mail.google.com/mail/u/0/#all/abc"') && text.includes("Open the newsletter in Gmail"));
  assert.ok(html.includes("<p style=\"margin:0 0 10px 0\">Rates rose.</p><p style=\"margin:0 0 10px 0\">Gold rose too.</p>"), "paragraphs are well formed");
});

test("the final check's removal of a card lands in the email, and nothing is put above it", () => {
  const html = renderHtml(SECTIONS, CARDS);
  const r = applyReportFixes(html, "Daily Letter Commentary →\nletters.example is not a story →", { html: true });
  const text = htmlToText(r.body);
  assert.ok(!text.includes("Daily Letter Commentary"), "the card is gone");
  assert.ok(text.includes("Rates rose.") && text.includes("The chip that shipped late"), "the rest stays");
  assert.equal(r.noted.length, 1, "the line that cannot be placed is reported back");
  assert.ok(!r.body.includes("Corrections from the final check") && !r.body.includes("Disregard"), "and is not in the email");
});
