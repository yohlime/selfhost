import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MAX_JSON_BYTES,
  PRODUCTION_PATHS,
  evaluateAvailability,
  loadAvailabilityFixture,
  parseStrictJson,
  readJsonFile,
  statusFor,
} from '../availability.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TRUSTED_DIR = path.resolve(HERE, '..');
const HOLIDAYS_PATH = path.join(TRUSTED_DIR, 'holidays-ph.json');
const HOLIDAYS = JSON.parse(fs.readFileSync(HOLIDAYS_PATH, 'utf8'));

const VACATION = {
  schema: 'availability-overrides.v1',
  tz: 'Asia/Manila',
  overrides: [
    {
      id: 'vacation-2026-12-approval',
      type: 'vacation',
      start: null,
      start_note: 'synthetic fixture: already active before capture',
      end_inclusive: '2027-01-03',
      expires_at: '2027-01-04T00:00:00+08:00',
      source: 'synthetic test fixture',
      created_at: '2026-12-21T20:11:00+08:00',
      note: 'Synthetic vacation boundary fixture; no live data.',
    },
  ],
};

const EMPTY = { schema: 'availability-overrides.v1', tz: 'Asia/Manila', overrides: [] };

function clone(value) {
  return structuredClone(value);
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-trusted-availability-'));
  fs.chmodSync(dir, 0o700);
  t.after(() => {
    try {
      fs.chmodSync(dir, 0o700);
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        try { fs.chmodSync(path.join(dir, entry.name), 0o700); } catch {}
      }
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* best effort cleanup */ }
  });
  return dir;
}

function writeJson(dir, name, value, mode = 0o600) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n', { mode });
  fs.chmodSync(file, mode);
  return file;
}

function writePair(dir, overrides = VACATION, holidays = HOLIDAYS) {
  writeJson(dir, 'holidays-ph.json', holidays, 0o600);
  writeJson(dir, 'availability-overrides.json', overrides, 0o600);
}

function loadTemp(dir) {
  return loadAvailabilityFixture({
    holidaysPath: path.join(dir, 'holidays-ph.json'),
    overridesPath: path.join(dir, 'availability-overrides.json'),
    holidaysDir: dir,
    overridesDir: dir,
  });
}

function evalAt(iso, overrides = VACATION, holidays = HOLIDAYS) {
  return evaluateAvailability(new Date(iso), holidays, overrides);
}

function manilaDate(iso) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function windowFire(iso, from = '2027-01-04', to = '2027-01-08', overrides = VACATION) {
  const state = evalAt(iso, overrides);
  const date = manilaDate(iso);
  return Boolean(date >= from && date <= to && state.user_available && !state.quiet_hours);
}

test('trusted policy preserves vacation expiry, holidays, weekends, quiet hours and precedence', () => {
  const startVacation = evalAt('2026-12-23T09:00:00+08:00');
  assert.equal(startVacation.schema, 'openclaw.availability.v1');
  assert.equal(startVacation.tz, 'Asia/Manila');
  assert.equal(startVacation.status, 'vacation');
  assert.equal(startVacation.reason, 'override:vacation-2026-12-approval');
  assert.equal(startVacation.user_available, false);
  assert.equal(startVacation.workday, true);
  assert.equal(startVacation.quiet_hours, false);
  assert.equal(startVacation.personal_continue, true);
  assert.equal(statusFor(startVacation), false);
  assert.match(startVacation.holidays_provenance, /Proclamation No\. 1006/);

  const vacationHoliday = evalAt('2026-12-25T09:00:00+08:00');
  assert.equal(vacationHoliday.status, 'vacation');
  assert.equal(vacationHoliday.holiday, true);
  assert.equal(vacationHoliday.workday, false);

  const lastVacationNight = evalAt('2027-01-03T23:59:00+08:00');
  assert.equal(lastVacationNight.status, 'vacation');
  assert.equal(lastVacationNight.quiet_hours, true);
  assert.equal(lastVacationNight.workday, false); // 2027-01-03 is Sunday

  const expiryInstant = evalAt('2027-01-04T00:00:00+08:00');
  assert.equal(expiryInstant.status, 'quiet_hours');
  assert.equal(expiryInstant.reason, 'quiet_hours');
  assert.equal(expiryInstant.user_available, true);
  assert.equal(expiryInstant.override, null);
  assert.equal(expiryInstant.holiday, false);
  assert.equal(expiryInstant.workday, true);
  assert.equal(expiryInstant.quiet_hours, true);
  assert.equal(statusFor(expiryInstant), false);

  const firstWorkInstant = evalAt('2027-01-04T07:00:00+08:00');
  assert.equal(firstWorkInstant.status, 'available');
  assert.equal(firstWorkInstant.reason, 'available');
  assert.equal(firstWorkInstant.user_available, true);
  assert.equal(firstWorkInstant.quiet_hours, false);
  assert.equal(statusFor(firstWorkInstant), true);

  for (const day of ['04', '05', '06', '07', '08']) {
    assert.equal(windowFire(`2027-01-${day}T07:00:00+08:00`), true, day);
  }
  assert.equal(windowFire('2027-01-03T07:00:00+08:00'), false);
  assert.equal(windowFire('2027-01-09T07:00:00+08:00'), false);
  assert.equal(windowFire('2027-01-04T00:00:00+08:00'), false);

  const holiday = evalAt('2026-12-25T09:00:00+08:00', EMPTY);
  assert.equal(holiday.status, 'holiday');
  assert.equal(holiday.reason, 'national_holiday');
  assert.equal(holiday.holiday, true);
  assert.equal(holiday.workday, false);
  assert.equal(statusFor(holiday), false);

  const weekend = evalAt('2026-12-26T09:00:00+08:00', EMPTY);
  assert.equal(weekend.status, 'weekend');
  assert.equal(weekend.workday, false);

  const quiet = evalAt('2026-12-23T23:00:00+08:00', EMPTY);
  assert.equal(quiet.status, 'quiet_hours');
  assert.equal(quiet.quiet_hours, true);
  assert.equal(statusFor(quiet), false);

  const available = evalAt('2026-12-23T07:00:00+08:00', EMPTY);
  assert.equal(available.status, 'available');
  assert.equal(available.workday, true);
  assert.equal(statusFor(available), true);

  const newYearHoliday = evalAt('2027-01-01T09:00:00+08:00', EMPTY);
  assert.equal(newYearHoliday.status, 'holiday');
  assert.equal(newYearHoliday.reason, 'national_holiday');
});

test('strict schema validation rejects malformed, ambiguous, non-canonical and overlapping data', () => {
  assert.deepEqual(PRODUCTION_PATHS, {
    trustedDir: '/opt/openclaw-trusted/availability',
    holidays: '/opt/openclaw-trusted/availability/holidays-ph.json',
    overridesDir: '/home/node/.openclaw/workspace/scripts',
    overrides: '/home/node/.openclaw/workspace/scripts/availability-overrides.json',
  });
  assert.equal(MAX_JSON_BYTES, 64 * 1024);

  const badOverrides = [];
  let d;

  d = clone(VACATION); d.overrides[0].end_inclusive = '2027-02-30'; badOverrides.push(['bad calendar date', d]);
  d = clone(VACATION); d.overrides[0].end_inclusive = '2027-1-3'; badOverrides.push(['non-canonical date', d]);
  d = clone(VACATION); d.overrides[0].expires_at = '2027-01-05T00:00:00+08:00'; badOverrides.push(['wrong expiry', d]);
  d = clone(VACATION); delete d.overrides[0].expires_at; badOverrides.push(['missing expiry', d]);
  d = clone(VACATION); d.tz = 'UTC'; badOverrides.push(['bad timezone', d]);
  d = clone(VACATION); d.extra = true; badOverrides.push(['unknown top field', d]);
  d = clone(VACATION); d.overrides[0].extra = true; badOverrides.push(['unknown override field', d]);
  d = clone(VACATION); d.overrides[0].type = 'sick'; badOverrides.push(['invalid type', d]);
  d = clone(VACATION); d.overrides[0].source = '   '; badOverrides.push(['empty source', d]);
  d = clone(VACATION); d.overrides[0].created_at = '2026-12-21T20:11:00'; badOverrides.push(['timestamp without offset', d]);
  d = clone(VACATION); d.overrides[0].id = '../evil'; badOverrides.push(['bad id', d]);
  d = clone(VACATION); delete d.overrides[0].start; badOverrides.push(['missing start', d]);
  d = clone(VACATION); d.overrides.push(clone(d.overrides[0])); badOverrides.push(['duplicate id and overlap', d]);
  d = clone(VACATION); d.overrides.push({
    id: 'overlap', type: 'ooo', start: '2027-01-03', end_inclusive: '2027-01-05',
    expires_at: '2027-01-06T00:00:00+08:00', source: 'fixture', created_at: '2026-12-21T20:11:00+08:00',
  }); badOverrides.push(['overlap', d]);

  for (const [name, doc] of badOverrides) {
    assert.throws(() => evaluateAvailability(new Date('2026-12-23T09:00:00+08:00'), HOLIDAYS, doc), /availability-overrides\.json/, name);
  }

  const badHolidays = [];
  d = clone(HOLIDAYS); d.extra = 1; badHolidays.push(['unknown top', d]);
  d = clone(HOLIDAYS); delete d.provenance['2026']; badHolidays.push(['missing provenance', d]);
  d = clone(HOLIDAYS); d.holidays['2026'].regular.push('2026-02-30'); badHolidays.push(['invalid holiday date', d]);
  d = clone(HOLIDAYS); d.holidays['2026'].regular.push('2027-01-01'); badHolidays.push(['wrong year holiday', d]);
  d = clone(HOLIDAYS); d.holidays['2026'].special_nonworking.push('2026-12-25'); badHolidays.push(['overlapping holiday sets', d]);
  d = clone(HOLIDAYS); d.schema = 'wrong'; badHolidays.push(['wrong schema', d]);
  for (const [name, doc] of badHolidays) {
    assert.throws(() => evaluateAvailability(new Date('2026-12-23T09:00:00+08:00'), doc, EMPTY), /holidays-ph\.json/, name);
  }

  assert.throws(() => parseStrictJson('{"schema":"x","schema":"y"}', 'fixture'), /fixture: invalid JSON/);
  assert.throws(() => parseStrictJson('{"a":{"b":1,"b":2}}', 'fixture'), /fixture: invalid JSON/);
  assert.throws(() => parseStrictJson('{"n":1e999}', 'fixture'), /fixture: invalid JSON/);
  assert.throws(() => parseStrictJson('{"a":1,}', 'fixture'), /fixture: invalid JSON/);

  const writeAttempt = spawnSync(process.execPath, [path.join(TRUSTED_DIR, 'availability.mjs'), '--write'], {
    cwd: TRUSTED_DIR, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(writeAttempt.status, 2);
  assert.match(writeAttempt.stderr, /availability caches are not published/);

  // Unlisted future years fail closed (no fabricated holiday source).
  assert.throws(
    () => evaluateAvailability(new Date('2028-01-03T09:00:00+08:00'), HOLIDAYS, EMPTY),
    /holiday provenance is unavailable/,
  );
});

test('bounded loader rejects missing, malformed, oversized, symlinked, hard-linked and wrong-path inputs', (t) => {
  const dir = makeTempDir(t);
  writePair(dir);
  const loaded = loadTemp(dir);
  assert.equal(loaded.overrides.overrides.length, 1);
  assert.equal(fs.existsSync(path.join(dir, 'availability.json')), false);

  const overridesPath = path.join(dir, 'availability-overrides.json');
  const holidaysPath = path.join(dir, 'holidays-ph.json');
  const originalOverrides = fs.readFileSync(overridesPath, 'utf8');

  assert.throws(() => {
    fs.unlinkSync(overridesPath);
    loadTemp(dir);
  }, /missing, unreadable, symlinked, or special file/);
  writeJson(dir, 'availability-overrides.json', originalOverrides);

  writeJson(dir, 'availability-overrides.json', '{"schema":');
  assert.throws(() => loadTemp(dir), /invalid JSON/);
  writeJson(dir, 'availability-overrides.json', '{"schema":"availability-overrides.v1","schema":"duplicate"}');
  assert.throws(() => loadTemp(dir), /invalid JSON/);
  writeJson(dir, 'availability-overrides.json', originalOverrides);

  writeJson(dir, 'availability-overrides.json', originalOverrides + ' '.repeat(MAX_JSON_BYTES));
  assert.throws(() => loadTemp(dir), /exceeds size limit/);
  writeJson(dir, 'availability-overrides.json', originalOverrides);
  assert.throws(() => readJsonFile(overridesPath, {
    allowedDir: dir, allowedName: 'availability-overrides.json', maxBytes: 32, label: 'test',
  }), /exceeds size limit/);

  const outside = path.join(dir, 'outside.json');
  writeJson(dir, 'outside.json', originalOverrides);
  fs.unlinkSync(overridesPath);
  fs.symlinkSync(outside, overridesPath);
  assert.throws(() => loadTemp(dir), /missing, unreadable, symlinked, or special file/);
  fs.unlinkSync(overridesPath);
  writeJson(dir, 'availability-overrides.json', originalOverrides);

  const realDir = path.join(dir, 'real');
  fs.mkdirSync(realDir, { mode: 0o700 });
  writeJson(realDir, 'holidays-ph.json', HOLIDAYS);
  const linkDir = path.join(dir, 'linked');
  fs.symlinkSync(realDir, linkDir);
  assert.throws(() => readJsonFile(path.join(linkDir, 'holidays-ph.json'), {
    allowedDir: linkDir, allowedName: 'holidays-ph.json', label: 'test',
  }), /only real directories/);

  const hardlink = path.join(dir, 'hardlink.json');
  fs.linkSync(overridesPath, hardlink);
  assert.throws(() => loadTemp(dir), /hard-linked/);
  fs.unlinkSync(hardlink);

  fs.unlinkSync(overridesPath);
  fs.mkdirSync(overridesPath, { mode: 0o700 });
  assert.throws(() => loadTemp(dir), /must be a regular file|missing, unreadable, symlinked, or special file/);
  fs.rmdirSync(overridesPath);
  writeJson(dir, 'availability-overrides.json', originalOverrides);

  assert.throws(() => readJsonFile(path.join(dir, 'other.json'), {
    allowedDir: dir, allowedName: 'holidays-ph.json', label: 'test',
  }), /outside the fixed location/);
  assert.throws(() => readJsonFile(path.join(dir, 'availability-overrides.json'), {
    allowedDir: realDir, allowedName: 'availability-overrides.json', label: 'test',
  }), /outside the fixed location/);
  assert.throws(() => loadAvailabilityFixture({
    holidaysPath, overridesPath, holidaysDir: dir, overridesDir: realDir,
  }), /outside the fixed location/);
  assert.ok(fs.existsSync(holidaysPath));
});

test('special socket override file is rejected', async (t) => {
  const dir = makeTempDir(t);
  writePair(dir);
  const overridePath = path.join(dir, 'availability-overrides.json');
  fs.unlinkSync(overridePath);
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(overridePath, resolve);
  });
  await new Promise((resolve) => server.close(resolve));
  try {
    assert.throws(() => loadTemp(dir), /must be a regular file|missing, unreadable, symlinked, or special file/);
  } finally {
    try { fs.unlinkSync(overridePath); } catch {}
  }
});

test('atomic override replacement yields only complete old/new documents', (t) => {
  const dir = makeTempDir(t);
  const second = clone(VACATION);
  second.overrides[0].end_inclusive = '2027-01-05';
  second.overrides[0].expires_at = '2027-01-06T00:00:00+08:00';
  writePair(dir, EMPTY);

  const overridePath = path.join(dir, 'availability-overrides.json');
  const snapshots = [];
  for (let i = 0; i < 80; i++) {
    const doc = i % 2 === 0 ? VACATION : second;
    const tmp = path.join(dir, `.mirror-${i}.json`);
    writeJson(dir, `.mirror-${i}.json`, doc, 0o600);
    fs.renameSync(tmp, overridePath);
    const loaded = loadTemp(dir);
    const state = evaluateAvailability(new Date('2027-01-04T09:00:00+08:00'), loaded.holidays, loaded.overrides);
    const active = state.override?.end_inclusive ?? null;
    assert.ok(active === null || active === '2027-01-03' || active === '2027-01-05');
    snapshots.push(active);
  }
  assert.ok(snapshots.includes(null));
  assert.ok(snapshots.includes('2027-01-05'));
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith('.mirror-')), []);

  // A torn/corrupt non-atomic write fails closed instead of yielding old status.
  fs.writeFileSync(overridePath, '{"schema":"availability-overrides.v1"', { mode: 0o600 });
  assert.throws(() => loadTemp(dir), /invalid JSON/);
});

test('trusted evaluator ignores workspace executable/holiday copies and never executes override text', (t) => {
  const dir = makeTempDir(t);
  const trustedDir = path.join(dir, 'trusted');
  const workspace = path.join(dir, 'workspace');
  const scripts = path.join(workspace, 'scripts');
  fs.mkdirSync(trustedDir, { mode: 0o700 });
  fs.mkdirSync(scripts, { recursive: true, mode: 0o700 });
  writeJson(trustedDir, 'holidays-ph.json', HOLIDAYS);

  // Fake workspace holiday policy claims every date is a holiday.
  const fakeHolidays = clone(HOLIDAYS);
  fakeHolidays.holidays['2026'].regular = ['2026-12-23'];
  writeJson(scripts, 'holidays-ph.json', fakeHolidays);
  // Fake workspace executable and trigger files attempt to create a canary or throw.
  const canary = path.join(dir, 'workspace-executed-canary');
  fs.writeFileSync(path.join(workspace, 'availability.mjs'),
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(canary)}, 'executed'); throw new Error('untrusted');\n`, { mode: 0o644 });
  fs.writeFileSync(path.join(scripts, 'availability.mjs'),
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(canary)}, 'executed'); throw new Error('untrusted');\n`, { mode: 0o644 });

  const injected = clone(VACATION);
  injected.overrides[0].note = `$(touch ${canary}) && require('node:child_process').execSync('touch ${canary}')`;
  injected.overrides[0].source = `data only; no eval; touch ${canary}`;
  writeJson(scripts, 'availability-overrides.json', injected);

  const loaded = loadAvailabilityFixture({
    holidaysPath: path.join(trustedDir, 'holidays-ph.json'),
    overridesPath: path.join(scripts, 'availability-overrides.json'),
    holidaysDir: trustedDir,
    overridesDir: scripts,
  });
  assert.equal(loaded.holidays.holidays['2026'].regular.includes('2026-12-23'), false);
  const state = evaluateAvailability(new Date('2026-12-23T09:00:00+08:00'), loaded.holidays, { ...EMPTY });
  assert.equal(state.status, 'available');
  assert.equal(state.holiday, false);
  assert.equal(evalAt('2026-12-23T09:00:00+08:00', injected).status, 'vacation');
  assert.equal(fs.existsSync(canary), false);

  const source = fs.readFileSync(path.join(TRUSTED_DIR, 'availability.mjs'), 'utf8');
  assert.doesNotMatch(source, /process\.env|AVAILABILITY_BASE/);
  assert.doesNotMatch(source, /child_process|\bimport\s*\(|\beval\s*\(|new\s+Function/);
  assert.doesNotMatch(source, /writeFile|writeFileSync|mkdirSync|appendFile/);
  assert.doesNotMatch(source, /fetch\s*\(|https?:\/\/|node:(?:http|https|net)/);
  assert.match(source, /loadProductionDocuments\(\)/);
  assert.match(source, /\/opt\/openclaw-trusted\/availability\/holidays-ph\.json/);
  assert.match(source, /\/home\/node\/\.openclaw\/workspace\/scripts\/availability-overrides\.json/);

  const workTrigger = fs.readFileSync(path.join(TRUSTED_DIR, 'trigger-work-nudge.mjs'), 'utf8');
  assert.match(workTrigger, /node \/opt\/openclaw-trusted\/availability\/availability\.mjs --check work/);
  assert.doesNotMatch(workTrigger, /\/home\/node\/\.openclaw\/workspace\/scripts\/availability\.mjs|--write/);
  const briefingTrigger = fs.readFileSync(path.join(TRUSTED_DIR, 'trigger-briefing-window.mjs'), 'utf8');
  assert.match(briefingTrigger, /node \/opt\/openclaw-trusted\/availability\/availability\.mjs --check window --from 2027-01-04 --to 2027-01-08/);
  assert.doesNotMatch(briefingTrigger, /\/home\/node\/\.openclaw\/workspace\/scripts\/availability\.mjs|--write/);
});

test('production entrypoint ignores environment/base overrides and fixture API requires explicit paths', (t) => {
  const dir = makeTempDir(t);
  const injected = clone(EMPTY);
  injected.overrides.push({
    id: 'env-injection-marker',
    type: 'vacation',
    start: '2026-12-23',
    end_inclusive: '2026-12-23',
    expires_at: '2026-12-24T00:00:00+08:00',
    source: 'fixture',
    created_at: '2026-12-23T08:00:00+08:00',
  });
  writeJson(dir, 'holidays-ph.json', HOLIDAYS);
  writeJson(dir, 'availability-overrides.json', injected);

  const env = { ...process.env, AVAILABILITY_BASE: dir };
  const proc = spawnSync(process.execPath, [
    path.join(TRUSTED_DIR, 'availability.mjs'), '--at', '2026-12-23T09:00:00+08:00', '--check', 'work',
  ], { cwd: dir, env, encoding: 'utf8', timeout: 10000 });
  assert.notEqual(proc.status, null);
  assert.doesNotMatch(proc.stdout + proc.stderr, /env-injection-marker/);
  assert.equal(fs.existsSync(path.join(dir, 'availability.json')), false);

  assert.throws(() => loadAvailabilityFixture(), /requires explicit/);
  assert.throws(() => loadAvailabilityFixture({
    holidaysPath: path.join(dir, 'holidays-ph.json'),
  }), /requires explicit/);
});

test('semantic equivalence with the legacy workspace evaluator for valid inputs', { skip: !fs.existsSync(process.env.LEGACY_AVAILABILITY_PATH || '/home/node/.openclaw/workspace/scripts/availability.mjs') }, (t) => {
  const legacyPath = process.env.LEGACY_AVAILABILITY_PATH || '/home/node/.openclaw/workspace/scripts/availability.mjs';
  const dir = makeTempDir(t);
  fs.copyFileSync(legacyPath, path.join(dir, 'availability.mjs'));
  fs.chmodSync(path.join(dir, 'availability.mjs'), 0o755);
  writeJson(dir, 'holidays-ph.json', HOLIDAYS);
  writeJson(dir, 'availability-overrides.json', VACATION);

  const env = { ...process.env };
  delete env.AVAILABILITY_BASE;
  const times = [
    '2026-12-23T07:00:00+08:00',
    '2026-12-23T09:00:00+08:00',
    '2026-12-23T23:00:00+08:00',
    '2026-12-25T09:00:00+08:00',
    '2026-12-26T09:00:00+08:00',
    '2027-01-03T07:00:00+08:00',
    '2027-01-03T23:59:00+08:00',
    '2027-01-04T00:00:00+08:00',
    '2027-01-04T07:00:00+08:00',
    '2027-01-08T07:00:00+08:00',
    '2027-01-09T07:00:00+08:00',
  ];
  for (const at of times) {
    const oldProc = spawnSync(process.execPath, [path.join(dir, 'availability.mjs'), '--at', at], {
      cwd: dir, env, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(oldProc.status, 0, `${at}: ${oldProc.stderr}`);
    const oldState = JSON.parse(oldProc.stdout);
    const newState = evaluateAvailability(new Date(at), HOLIDAYS, VACATION);
    assert.deepEqual(newState, oldState, at);
  }

  for (const at of ['2026-12-23T09:00:00+08:00', '2026-12-25T09:00:00+08:00', '2027-01-04T00:00:00+08:00', '2027-01-04T07:00:00+08:00']) {
    const oldProc = spawnSync(process.execPath, [path.join(dir, 'availability.mjs'), '--at', at, '--check', 'work'], {
      cwd: dir, env, encoding: 'utf8', timeout: 10000,
    });
    const oldState = evaluateAvailability(new Date(at), HOLIDAYS, VACATION);
    const expected = { fire: statusFor(oldState), status: oldState.status, workday: oldState.workday, reason: oldState.reason };
    assert.deepEqual(JSON.parse(oldProc.stdout), expected, `work ${at}`);
    assert.equal(oldProc.status, expected.fire ? 0 : 1, `work exit ${at}`);
  }

  for (const at of ['2027-01-04T07:00:00+08:00', '2027-01-04T00:00:00+08:00', '2027-01-09T07:00:00+08:00']) {
    const oldProc = spawnSync(process.execPath, [
      path.join(dir, 'availability.mjs'), '--at', at, '--check', 'window', '--from', '2027-01-04', '--to', '2027-01-08',
    ], { cwd: dir, env, encoding: 'utf8', timeout: 10000 });
    const oldState = evaluateAvailability(new Date(at), HOLIDAYS, VACATION);
    const date = manilaDate(at);
    const fire = Boolean(date >= '2027-01-04' && date <= '2027-01-08' && oldState.user_available && !oldState.quiet_hours);
    const expected = { fire, date, window: ['2027-01-04', '2027-01-08'], status: oldState.status };
    assert.deepEqual(JSON.parse(oldProc.stdout), expected, `window ${at}`);
    assert.equal(oldProc.status, fire ? 0 : 1, `window exit ${at}`);
  }
});
