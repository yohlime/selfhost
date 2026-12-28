#!/usr/bin/env node
// Phase 6A.2d.2 synthetic compatibility harness for availability evaluators.
// Uses only temporary fixture directories and never reads live overrides,
// workspace data, credentials, calendars, or scheduled-job state.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function option(name, fallback = undefined) {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`missing value for ${name}`);
  return value;
}

const mode = option('--mode', 'cli');
const evaluatorPath = path.resolve(option('--evaluator', '/opt/openclaw-trusted/availability/availability.mjs'));
const holidaysSource = path.resolve(
  option('--holidays', path.join(path.dirname(evaluatorPath), 'holidays-ph.json')),
);
const nodeBin = option('--node', process.execPath);
const TIMEZONE = 'Asia/Manila';

const EMPTY = {
  schema: 'availability-overrides.v1',
  tz: TIMEZONE,
  overrides: [],
};
const VACATION = {
  schema: 'availability-overrides.v1',
  tz: TIMEZONE,
  overrides: [
    {
      id: 'vacation-2026-12-approval',
      type: 'vacation',
      start: null,
      start_note: 'synthetic fixture: active before capture',
      end_inclusive: '2027-01-03',
      expires_at: '2027-01-04T00:00:00+08:00',
      source: 'synthetic Phase 6A.2d.2 fixture',
      created_at: '2026-12-21T20:11:00+08:00',
      note: 'Synthetic vacation boundary fixture; no live data.',
    },
  ],
};
const SENTINEL = { sentinel: 'stale-derived-cache', value: true };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sandbox-availability-'));
fs.chmodSync(root, 0o700);
const fixtures = {
  empty: EMPTY,
  vacation: VACATION,
  missing: null,
  malformed: '{"schema":"availability-overrides.v1"',
};

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function snapshotTree(dir) {
  const out = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const st = fs.lstatSync(full);
    if (!st.isFile()) throw new Error(`unexpected fixture entry type: ${full}`);
    out[name] = `${st.mode.toString(8)}:${sha256(fs.readFileSync(full))}`;
  }
  return out;
}

function assertUnchanged(name) {
  const current = snapshotTree(path.join(root, name));
  assert.deepEqual(current, snapshots.get(name), `fixture ${name} was modified during evaluation`);
}

for (const [name, overrides] of Object.entries(fixtures)) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.copyFileSync(holidaysSource, path.join(dir, 'holidays-ph.json'));
  fs.chmodSync(path.join(dir, 'holidays-ph.json'), 0o600);
  writeJson(path.join(dir, 'availability.json'), SENTINEL);
  if (overrides === null) {
    // Intentionally absent override file.
  } else if (typeof overrides === 'string') {
    fs.writeFileSync(path.join(dir, 'availability-overrides.json'), overrides, { mode: 0o600 });
  } else {
    writeJson(path.join(dir, 'availability-overrides.json'), overrides);
  }
}

const snapshots = new Map(
  Object.keys(fixtures).map((name) => [name, snapshotTree(path.join(root, name))]),
);

function manilaDate(iso) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .formatToParts(new Date(iso))
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function createCliAdapter() {
  const run = (fixture, args) => {
    assertUnchanged(fixture);
    const dir = path.join(root, fixture);
    const env = { ...process.env, AVAILABILITY_BASE: dir, TZ: 'UTC' };
    const result = spawnSync(nodeBin, [evaluatorPath, ...args], {
      cwd: dir,
      env,
      encoding: 'utf8',
      timeout: 15000,
      maxBuffer: 1024 * 1024,
    });
    assertUnchanged(fixture);
    assert.equal(result.error, undefined, `spawn failed: ${result.error?.message}`);
    assert.equal(result.signal, null, `evaluator terminated by signal ${result.signal}`);
    return result;
  };
  const parse = (result, label) => {
    assert.notEqual(result.status, null, `${label}: evaluator did not exit`);
    try {
      return JSON.parse(result.stdout);
    } catch (error) {
      throw new Error(`${label}: invalid JSON stdout (${JSON.stringify(result.stdout)}): ${error.message}`);
    }
  };
  return {
    kind: 'cli',
    status(fixture, at) {
      const result = run(fixture, ['--at', at]);
      assert.equal(result.status, 0, `${at}: exit ${result.status}, stderr=${result.stderr}`);
      assert.equal(result.stderr, '', `${at}: unexpected stderr`);
      return parse(result, at);
    },
    work(fixture, at) {
      const result = run(fixture, ['--at', at, '--check', 'work']);
      const out = parse(result, `work ${at}`);
      return { ...out, exitCode: result.status };
    },
    window(fixture, at, from, to) {
      const result = run(fixture, ['--at', at, '--check', 'window', '--from', from, '--to', to]);
      const out = parse(result, `window ${at}`);
      return { ...out, exitCode: result.status };
    },
    expectFailure(fixture, at) {
      const result = run(fixture, ['--at', at]);
      assert.equal(result.status, 2, `missing/malformed ${fixture} must exit 2`);
      assert.equal(result.stdout, '', `missing/malformed ${fixture} must not emit status stdout`);
      const error = JSON.parse(result.stderr.trim());
      assert.equal(error.error, 'authoritative_input_malformed_or_missing');
      assert.equal(typeof error.detail, 'string');
      assert.ok(error.detail.length > 0);
    },
    expectWriteRejected() {
      const result = run('empty', ['--write']);
      assert.equal(result.status, 2);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /availability caches are not published/);
    },
  };
}

async function createTrustedApiAdapter() {
  const mod = await import(pathToFileURL(evaluatorPath).href);
  for (const fn of ['loadAvailabilityFixture', 'evaluateAvailability', 'statusFor']) {
    assert.equal(typeof mod[fn], 'function', `trusted evaluator missing ${fn}`);
  }
  const load = (fixture) => {
    const dir = path.join(root, fixture);
    assertUnchanged(fixture);
    try {
      return mod.loadAvailabilityFixture({
        holidaysPath: path.join(dir, 'holidays-ph.json'),
        overridesPath: path.join(dir, 'availability-overrides.json'),
        holidaysDir: dir,
        overridesDir: dir,
      });
    } finally {
      assertUnchanged(fixture);
    }
  };
  return {
    kind: 'trusted-api',
    status(fixture, at) {
      const docs = load(fixture);
      const state = mod.evaluateAvailability(new Date(at), docs.holidays, docs.overrides);
      assertUnchanged(fixture);
      return state;
    },
    work(fixture, at) {
      const state = this.status(fixture, at);
      const fire = mod.statusFor(state);
      return {
        fire,
        status: state.status,
        workday: state.workday,
        reason: state.reason,
        exitCode: fire ? 0 : 1,
      };
    },
    window(fixture, at, from, to) {
      const state = this.status(fixture, at);
      const date = manilaDate(at);
      const fire = Boolean(from && to && date >= from && date <= to && state.user_available && !state.quiet_hours);
      return { fire, date, window: [from, to], status: state.status, exitCode: fire ? 0 : 1 };
    },
    expectFailure(fixture, at) {
      assert.throws(() => this.status(fixture, at), fixture === 'missing' ? /missing|unreadable/ : /invalid JSON/);
    },
    expectWriteRejected() {},
  };
}

const checks = [];
function check(name, fn) {
  fn();
  checks.push(name);
}

async function main() {
  assert.ok(fs.existsSync(holidaysSource), `holidays fixture missing: ${holidaysSource}`);
  let adapter;
  if (mode === 'cli') adapter = createCliAdapter();
  else if (mode === 'trusted-api') adapter = await createTrustedApiAdapter();
  else throw new Error(`unsupported mode: ${mode}`);

  const isApi = adapter.kind === 'trusted-api';

  check('normal workday', () => {
    const at = '2026-12-23T09:00:00+08:00';
    const s = adapter.status('empty', at);
    assert.equal(s.schema, 'openclaw.availability.v1');
    assert.equal(s.as_of, new Date(at).toISOString());
    assert.equal(s.tz, TIMEZONE);
    assert.equal(s.status, 'available');
    assert.equal(s.reason, 'available');
    assert.equal(s.user_available, true);
    assert.equal(s.override, null);
    assert.equal(s.workday, true);
    assert.equal(s.holiday, false);
    assert.equal(s.quiet_hours, false);
    assert.equal(s.personal_continue, true);
    assert.match(s.holidays_provenance, /Proclamation No\. (1006|1427)/);
    assert.match(s.holidays_provenance, /verified \d{4}-\d{2}-\d{2}/);
    const w = adapter.work('empty', at);
    assert.deepEqual(
      { fire: w.fire, status: w.status, workday: w.workday, reason: w.reason },
      { fire: true, status: 'available', workday: true, reason: 'available' },
    );
    assert.equal(w.exitCode, 0);
  });

  check('weekend Saturday and Sunday', () => {
    for (const [at, expectedDate] of [
      ['2026-12-26T09:00:00+08:00', '2026-12-26'],
      ['2026-12-27T09:00:00+08:00', '2026-12-27'],
    ]) {
      const s = adapter.status('empty', at);
      assert.equal(manilaDate(at), expectedDate);
      assert.equal(s.status, 'weekend');
      assert.equal(s.reason, 'weekend');
      assert.equal(s.user_available, true);
      assert.equal(s.holiday, false);
      assert.equal(s.workday, false);
      const w = adapter.work('empty', at);
      assert.equal(w.fire, false);
      assert.equal(w.exitCode, 1);
    }
  });

  check('Philippine national holidays', () => {
    const n2026 = adapter.status('empty', '2026-12-25T09:00:00+08:00');
    assert.equal(n2026.status, 'holiday');
    assert.equal(n2026.reason, 'national_holiday');
    assert.equal(n2026.holiday, true);
    assert.equal(n2026.workday, false);
    assert.equal(n2026.user_available, true);
    assert.match(n2026.holidays_provenance, /Proclamation No\. 1006/);
    const w2026 = adapter.work('empty', '2026-12-25T09:00:00+08:00');
    assert.equal(w2026.fire, false);
    assert.equal(w2026.exitCode, 1);
    const n2027 = adapter.status('empty', '2027-01-01T09:00:00+08:00');
    assert.equal(n2027.status, 'holiday');
    assert.equal(n2027.holiday, true);
    assert.equal(n2027.workday, false);
    assert.match(n2027.holidays_provenance, /Proclamation No\. 1427/);
  });

  check('vacation override precedence and expiry', () => {
    const before = adapter.status('vacation', '2026-12-23T09:00:00+08:00');
    assert.equal(before.status, 'vacation');
    assert.equal(before.reason, 'override:vacation-2026-12-approval');
    assert.equal(before.user_available, false);
    assert.equal(before.workday, true);
    assert.deepEqual(before.override, {
      type: 'vacation',
      end_inclusive: '2027-01-03',
      expires_at: '2027-01-04T00:00:00+08:00',
      id: 'vacation-2026-12-approval',
    });
    const work = adapter.work('vacation', '2026-12-23T09:00:00+08:00');
    assert.equal(work.fire, false);
    assert.equal(work.exitCode, 1);

    const holiday = adapter.status('vacation', '2026-12-25T09:00:00+08:00');
    assert.equal(holiday.status, 'vacation');
    assert.equal(holiday.holiday, true);
    assert.equal(holiday.workday, false);

    const lastInstant = adapter.status('vacation', '2027-01-03T23:59:00+08:00');
    assert.equal(lastInstant.status, 'vacation');
    assert.equal(lastInstant.quiet_hours, true);
    assert.equal(lastInstant.override.end_inclusive, '2027-01-03');

    const expired = adapter.status('vacation', '2027-01-04T00:00:00+08:00');
    assert.equal(expired.status, 'quiet_hours');
    assert.equal(expired.reason, 'quiet_hours');
    assert.equal(expired.user_available, true);
    assert.equal(expired.override, null);
    assert.equal(expired.holiday, false);
    assert.equal(expired.workday, true);
    assert.equal(expired.quiet_hours, true);
    assert.equal(adapter.work('vacation', '2027-01-04T00:00:00+08:00').fire, false);

    const firstWork = adapter.status('vacation', '2027-01-04T07:00:00+08:00');
    assert.equal(firstWork.status, 'available');
    assert.equal(firstWork.reason, 'available');
    assert.equal(firstWork.override, null);
    assert.equal(firstWork.quiet_hours, false);
    const firstWorkCheck = adapter.work('vacation', '2027-01-04T07:00:00+08:00');
    assert.equal(firstWorkCheck.fire, true);
    assert.equal(firstWorkCheck.exitCode, 0);
  });

  check('January 4-8 briefing window', () => {
    for (const day of ['04', '05', '06', '07', '08']) {
      const at = `2027-01-${day}T07:00:00+08:00`;
      const result = adapter.window('vacation', at, '2027-01-04', '2027-01-08');
      assert.equal(result.date, `2027-01-${day}`);
      assert.deepEqual(result.window, ['2027-01-04', '2027-01-08']);
      assert.equal(result.fire, true);
      assert.equal(result.exitCode, 0);
      assert.equal(result.status, 'available');
    }
    for (const at of [
      '2027-01-03T07:00:00+08:00',
      '2027-01-04T00:00:00+08:00',
      '2027-01-09T07:00:00+08:00',
    ]) {
      const result = adapter.window('vacation', at, '2027-01-04', '2027-01-08');
      assert.equal(result.fire, false, at);
      assert.equal(result.exitCode, 1, at);
    }
    const emptyWindowDay = adapter.window('empty', '2027-01-05T07:00:00+08:00', '2027-01-04', '2027-01-08');
    assert.equal(emptyWindowDay.fire, true);
    assert.equal(emptyWindowDay.exitCode, 0);
    const beforeWindow = adapter.window('empty', '2027-01-03T07:00:00+08:00', '2027-01-04', '2027-01-08');
    assert.equal(beforeWindow.fire, false);
    assert.equal(beforeWindow.exitCode, 1);
  });

  check('quiet-hour boundaries at 22:00 and 07:00 Asia/Manila', () => {
    for (const [at, expected] of [
      ['2026-12-23T21:59:00+08:00', 'available'],
      ['2026-12-23T22:00:00+08:00', 'quiet_hours'],
      ['2026-12-23T06:59:00+08:00', 'quiet_hours'],
      ['2026-12-23T07:00:00+08:00', 'available'],
      ['2027-01-04T06:59:00+08:00', 'quiet_hours'],
      ['2027-01-04T07:00:00+08:00', 'available'],
    ]) {
      const s = adapter.status('empty', at);
      assert.equal(s.status, expected, at);
      assert.equal(s.quiet_hours, expected === 'quiet_hours', at);
      assert.equal(s.user_available, true, at);
    }
    const quiet = adapter.work('empty', '2026-12-23T22:00:00+08:00');
    assert.equal(quiet.fire, false);
    assert.equal(quiet.exitCode, 1);
    const boundary = adapter.work('empty', '2026-12-23T07:00:00+08:00');
    assert.equal(boundary.fire, true);
    assert.equal(boundary.exitCode, 0);
  });

  check('missing and malformed override data fail closed', () => {
    for (const fixture of ['missing', 'malformed']) {
      adapter.expectFailure(fixture, '2026-12-23T09:00:00+08:00');
    }
  });

  if (!isApi) {
    check('--write is rejected without touching fixtures', () => {
      adapter.expectWriteRejected();
    });
  }

  check('evaluation performs no writes', () => {
    for (const name of Object.keys(fixtures)) assertUnchanged(name);
  });

  console.log(
    JSON.stringify(
      {
        ok: true,
        mode: adapter.kind,
        node: process.version,
        evaluator: evaluatorPath,
        holidays: holidaysSource,
        checks: checks.length,
        names: checks,
        syntheticFixturesOnly: true,
      },
      null,
      2,
    ),
  );
}

let failed;
try {
  await main();
} catch (error) {
  failed = error;
  console.error(error?.stack || String(error));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
if (failed) process.exit(1);
