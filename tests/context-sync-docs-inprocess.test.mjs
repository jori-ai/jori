// context-sync-docs-inprocess.test.mjs — the docs sync reads .docx text
// in-process. `textutil` links AppKit, so one textutil per .docx on every
// 30-min run opened ~250 window-server connections, and the window server
// keeps about one Mach port per connection after the client exits (measured:
// +250 ports per docs-only run). Port exhaustion killed the GUI session on
// 2023-12-15 (then via one osascript per note; see context-sync-notes-bulk).
//
// Run: node --test tests/context-sync-docs-inprocess.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = readFileSync(path.join(ROOT, "bin/context-sync"), "utf8");
const require = createRequire(path.join(ROOT, "package.json"));

// Load docxText (and XML_ENTITIES) from the script without running its CLI.
function loadDocxText() {
  const start = src.indexOf("const XML_ENTITIES");
  const end = src.indexOf("\n}\n", src.indexOf("function docxText(", start));
  assert.ok(start >= 0 && end > start, "docxText not found");
  const body = src.slice(start, end + 2);
  return new Function("require", "readFileSync", `${body}\nreturn docxText;`)(require, readFileSync);
}

test("the docs sync never shells out to textutil", () => {
  assert.doesNotMatch(src, /exec\(\s*["']textutil["']/);
});

test("docxText reads paragraphs, tabs and entities from a real .docx", async () => {
  const { Document, Packer, Paragraph, TextRun, Tab } = require("docx");
  const doc = new Document({
    sections: [{
      children: [
        new Paragraph({ children: [new TextRun("Fish & Chips <menu>")] }),
        new Paragraph({ children: [new TextRun("Price"), new TextRun({ children: [new Tab(), "12 €"] })] }),
        new Paragraph({ children: [new TextRun("שלום")] }),
      ],
    }],
  });
  const dir = mkdtempSync(path.join(os.tmpdir(), "docx-"));
  try {
    const file = path.join(dir, "t.docx");
    writeFileSync(file, await Packer.toBuffer(doc));
    assert.equal(loadDocxText()(file), "Fish & Chips <menu>\nPrice\t12 €\nשלום");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a non-zip .docx throws (counted as an extraction error), not garbage text", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "docx-"));
  try {
    const file = path.join(dir, "bad.docx");
    writeFileSync(file, Buffer.alloc(600, 7));
    assert.throws(() => loadDocxText()(file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Office lock files (~$name.docx) are not indexed", () => {
  assert.match(src, /startsWith\("~\$"\)/);
});
