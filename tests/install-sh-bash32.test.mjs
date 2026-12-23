// macOS ships bash 3.2, where "${list[@]}" of an empty list is an "unbound
// variable" error under `set -u`. The installer runs with it on every new Mac.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";

const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

test("the installer never expands a possibly empty list bare", () => {
  for (const f of ["site/install.sh"]) {
    const src = read(f);
    const lists = [...src.matchAll(/(?:^|[\s;])([a-z_]+)=\(\)/g)].map((m) => m[1]);
    assert.ok(lists.includes("prefix"), f);
    for (const name of lists) {
      const rest = src.replaceAll(`\${${name}[@]+"\${${name}[@]}"}`, "");
      assert.ok(!rest.includes(`\${${name}[@]}`), `${f}: ${name}`);
    }
  }
});

test("the Claude Code step runs under this machine's /bin/bash with and without a prefix", () => {
  const line = read("site/install.sh").split("\n").find((l) => l.includes("npm install -g") && l.includes("prefix[@]"));
  const cmd = line.trim().split(" >/dev/null")[0].replace(/^npm/, "printf '<%s>'");
  for (const [set, want] of [["prefix=()", "<install><-g><@anthropic-ai/claude-code>"], ['prefix=(--prefix "/a b")', "<install><-g><--prefix></a b><@anthropic-ai/claude-code>"]]) {
    const r = spawnSync("/bin/bash", ["-c", `set -euo pipefail; ${set}; ${cmd}`], { encoding: "utf8" });
    assert.equal(r.stdout, want, r.stderr);
  }
});
