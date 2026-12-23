import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const streak = require('../lib/exercise-calendar-fail-streak.js');

// Regression guard — exercise-calendar-silent-outage: weeks of consecutive days
// with no exercise event and no alert. These cases pin the day on which that
// becomes audible.

test('a single bad day stays quiet', () => {
  let s = streak.recordFailure(streak.emptyState(), '2023-08-26', 'boom');
  assert.equal(s.consecutive_days, 1);
  assert.equal(streak.shouldEscalate(s, '2023-08-26'), false);
});

test('three consecutive days escalates once', () => {
  let s = streak.emptyState();
  for (const d of ['2023-08-26', '2023-08-27', '2023-08-28']) s = streak.recordFailure(s, d, 'boom');
  assert.equal(s.consecutive_days, 3);
  assert.equal(s.first_failed_date, '2023-08-26');
  assert.equal(streak.shouldEscalate(s, '2023-08-28'), true);
  s.last_alerted_date = '2023-08-28';
  assert.equal(streak.shouldEscalate(s, '2023-08-28'), false, 'same day never re-pages');
  s = streak.recordFailure(s, '2023-08-29', 'boom');
  assert.equal(streak.shouldEscalate(s, '2023-08-29'), false, 'day 4 rides the weekly cooldown');
});

test('a persistent outage re-pages weekly, not daily', () => {
  let s = streak.emptyState();
  for (const d of ['2023-08-26', '2023-08-27', '2023-08-28']) s = streak.recordFailure(s, d, 'boom');
  s.last_alerted_date = '2023-08-28';
  s = streak.recordFailure(s, '2023-09-04', 'boom');
  assert.equal(streak.shouldEscalate(s, '2023-09-04'), true);
});

test('two runs on the same date count as one day', () => {
  let s = streak.recordFailure(streak.emptyState(), '2023-08-26', 'first');
  s = streak.recordFailure(s, '2023-08-26', 'second');
  assert.equal(s.consecutive_days, 1);
  assert.equal(s.last_error, 'second');
});

test('the message quotes the observed error and diagnoses nothing', () => {
  let s = streak.emptyState();
  const real = 'failed to get primary calendar: Post "https://oauth2.googleapis.com/token": tls: failed to verify certificate: x509: OSStatus -26276';
  for (const d of ['2023-09-14', '2023-09-15', '2023-09-16']) s = streak.recordFailure(s, d, real);
  const msg = streak.escalationMessage(s);
  assert.match(msg, /OSStatus -26276/);  // lang-regex-ok: checks the code-composed alert text
  assert.match(msg, /3 days running/);  // lang-regex-ok: checks the code-composed alert text
  // An earlier page asserted a cause the evidence does not support.
  assert.doesNotMatch(msg, /OAuth token refresh may be needed/i);
  // Job-scoped: must never read as a machine-wide outage claim
  // (bin/jori-send-curl's fabricated-outage gate).
  assert.doesNotMatch(msg, /crontab empty|no scheduled jobs|supervisors unreachable|manual restart/i);
});

test('a missing or corrupt state file reads as an empty streak', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exstreak-'));
  const f = path.join(dir, 'state.json');
  assert.equal(streak.readState(f).consecutive_days, 0);
  fs.writeFileSync(f, 'not json');
  assert.equal(streak.readState(f).consecutive_days, 0);
  streak.writeState(f, streak.recordFailure(streak.emptyState(), '2023-09-16', 'boom'));
  assert.equal(streak.readState(f).consecutive_days, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});
