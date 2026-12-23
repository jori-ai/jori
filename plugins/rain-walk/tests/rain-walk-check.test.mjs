// rain-walk-check.test.mjs — configured walk windows against a stub forecast;
// off (exit 0, no ping) on a fresh install.
//
// Run: node --test tests/rain-walk-check.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "bin/rain-walk-check");

function todayIn(tz) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

// A fake install: bin/apple-weather prints a forecast with rain at 15:00–16:00
// local; bin/jori-send-curl records what it was asked to send.
function fakeInstall() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rainwalk-home-"));
  fs.mkdirSync(path.join(home, "bin"));
  const tz = "UTC";
  const day = todayIn(tz);
  const hours = [];
  for (let h = 0; h < 24; h++) {
    hours.push({
      forecastStart: `${day}T${String(h).padStart(2, "0")}:00:00Z`,
      precipitationChance: h === 15 ? 0.7 : 0.05,
      precipitationType: h === 15 ? "rain" : "clear",
    });
  }
  const forecast = { forecastHourly: { metadata: { timezone: tz }, hours } };
  fs.writeFileSync(path.join(home, "forecast.json"), JSON.stringify(forecast));
  fs.writeFileSync(path.join(home, "bin/apple-weather"), `#!/bin/sh\ncat "${path.join(home, "forecast.json")}"\n`, { mode: 0o755 });
  const sent = path.join(home, "sent.txt");
  fs.writeFileSync(path.join(home, "bin/jori-send-curl"), `#!/bin/sh\nprintf '%s' "$1" > "${sent}"\n`, { mode: 0o755 });
  return { home, sent };
}

function localWith(windows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rainwalk-local-"));
  if (windows) {
    fs.mkdirSync(path.join(dir, "config"));
    fs.mkdirSync(path.join(dir, "rain-walk"));
    fs.writeFileSync(path.join(dir, "config/rain-walk.json"), JSON.stringify({ windows_file: "rain-walk/windows.json" }));
    fs.writeFileSync(path.join(dir, "rain-walk/windows.json"), JSON.stringify(windows));
  }
  return dir;
}

function run(args, home, local) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, JORI_HOME: home, JORI_LOCAL_DIR: local }, encoding: "utf8",
  });
}

const WINDOWS = {
  heading: "Rain vs walks today:",
  order: ["morning", "afternoon"],
  windows: {
    morning: { label: "morning walk", start_h: 8, end_h: 9 },
    afternoon: { label: "afternoon walk", start_h: 15, end_h: 16 },
  },
};

test("a fresh install checks nothing and sends nothing", () => {
  const { home, sent } = fakeInstall();
  const r = run(["--summary"], home, localWith(null));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /no walk windows configured/);
  assert.equal(fs.existsSync(sent), false);
});

test("the summary names only the window the rain overlaps", () => {
  const { home, sent } = fakeInstall();
  const r = run(["--summary"], home, localWith(WINDOWS));
  assert.equal(r.status, 0, r.stderr);
  const msg = fs.readFileSync(sent, "utf8");
  assert.match(msg, /^Rain vs walks today:/);  // lang-regex-ok: checks the code-composed alert text
  assert.match(msg, /afternoon walk \(3pm–4pm\): rain likely, starts ~3pm \(peak 70%\)/);  // lang-regex-ok: checks the code-composed alert text
  assert.doesNotMatch(msg, /morning walk/);
});

test("a dry window stays silent; a wet one pings with the prewalk wording", () => {
  const dry = fakeInstall();
  assert.equal(run(["--window", "morning", "--prewalk"], dry.home, localWith(WINDOWS)).status, 0);
  assert.equal(fs.existsSync(dry.sent), false);
  const wet = fakeInstall();
  assert.equal(run(["--window", "afternoon", "--prewalk"], wet.home, localWith(WINDOWS)).status, 0);
  assert.match(fs.readFileSync(wet.sent, "utf8"), /^Heads up — rain expected during afternoon walk/);
});

test("an unknown window is a usage error naming the configured keys", () => {
  const { home } = fakeInstall();
  const r = run(["--window", "noon"], home, localWith(WINDOWS));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /<morning\|afternoon>/);
});

// A failing phone lookup: bin/apple-weather fails with --findme `failFindme`
// times, then succeeds; by coordinates it succeeds unless `failCoords`;
// bin/whereami prints `fix` (or fails when it is null).
function flakyInstall({ failFindme = 2, failCoords = false, fix = { lat: 12.35, lon: -65.43, age_minutes: 30 } } = {}) {
  const { home, sent } = fakeInstall();
  const forecast = path.join(home, "forecast.json");
  const calls = path.join(home, "calls.txt");
  const count = path.join(home, "findme-count");
  fs.writeFileSync(path.join(home, "bin/apple-weather"), `#!/bin/sh
echo "$*" >> "${calls}"
if [ "$1" = "--findme" ]; then
  n=$(cat "${count}" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "${count}"
  if [ $n -le ${failFindme} ]; then
    echo "ERROR: ('Failed to initiate srp authentication.', PyiCloudAPIResponseException(' (400)'))" >&2
    echo "Command failed: bin/findme locate me --json" >&2
    exit 1
  fi
  cat "${forecast}"; exit 0
fi
${failCoords ? 'echo "WeatherKit 401: {\\"reason\\": \\"NOT_ENABLED\\"}" >&2; exit 1' : `cat "${forecast}"`}
`, { mode: 0o755 });
  fs.writeFileSync(path.join(home, "bin/whereami"), fix
    ? `#!/bin/sh\nprintf '%s' '${JSON.stringify({ location: fix })}'\n`
    : "#!/bin/sh\necho 'whereami: no signal' >&2\nexit 1\n", { mode: 0o755 });
  return { home, sent, calls };
}

function runFast(args, home, local) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, JORI_HOME: home, JORI_LOCAL_DIR: local, RAIN_WALK_RETRY_MS: "0" }, encoding: "utf8",
  });
}

test("a lookup that fails once is retried and the forecast is used", () => {
  const f = flakyInstall({ failFindme: 1 });
  const r = runFast(["--window", "afternoon", "--prewalk"], f.home, localWith(WINDOWS));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readFileSync(f.calls, "utf8").trim().split("\n"), ["--findme --json", "--findme --json"]);
  assert.ok(fs.existsSync(f.sent), "the wet window still pings");
});

test("two failed lookups fall back to the app's last location, with no stack trace", () => {
  const f = flakyInstall({ failFindme: 2 });
  const r = runFast(["--window", "afternoon", "--prewalk"], f.home, localWith(WINDOWS));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(f.calls, "utf8").trim().split("\n")[2], "12.35 -65.43 --json");
  assert.ok(fs.existsSync(f.sent), "the forecast from the app's location still pings");
  assert.equal(r.stderr.includes("    at "), false, "no stack trace");
});

test("no location at all logs one line and exits 0 without a ping", () => {
  for (const fix of [null, { lat: 12.35, lon: -65.43, age_minutes: 9999 }]) {
    const f = flakyInstall({ failFindme: 2, fix });
    const r = runFast(["--summary"], f.home, localWith(WINDOWS));
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stderr.includes("skipping this run"), r.stderr);
    assert.equal(r.stderr.includes("    at "), false, "no stack trace");
    assert.equal(fs.existsSync(f.sent), false);
  }
});

test("a location but no forecast is still a failure, in one line", () => {
  const f = flakyInstall({ failFindme: 2, failCoords: true });
  const r = runFast(["--summary"], f.home, localWith(WINDOWS));
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes("forecast failed for the app's last location too"), r.stderr);
  assert.equal(r.stderr.includes("    at "), false, "no stack trace");
  assert.equal(fs.existsSync(f.sent), false);
});
