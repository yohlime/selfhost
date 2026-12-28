import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  FITNESS_DB_PATH,
  FITNESS_WRITER_LOCK_PATH,
  GARMIN_MCP_URL,
  MAX_PROJECTION_AGE_MS,
  MAX_PROJECTION_BYTES,
  PROJECTION_PATH,
  acquireWriterLock,
  atomicPublishFile,
} from '../lib/trusted.mjs';
import { LOOKBACK_DAYS, runSync } from '../sync.mjs';
import { runSyncSets } from '../sync-sets.mjs';
import { computeRemainingLine, defaultManilaDate } from '../remaining.mjs';
import {
  PROJECTION_SCHEMA,
  computeRemainingFromProjection,
  publishNutritionProjection,
  readNutritionProjection,
} from '../nutrition-projection.mjs';
import {
  SYNC_MORNING_ID,
  SYNC_EVENING_ID,
  WEEKLY_SUMMARY_ID,
  PROTEIN_CHECK_ID,
  compareJobSnapshots,
} from '../compare-jobs.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TRUSTED_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(TRUSTED_DIR, '../../..');
const FIXTURE_DIR = path.join(HERE, 'fixtures');
const GARMIN_FIXTURE = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'garmin-fixture.json'), 'utf8'));
const NUTRITION_FIXTURE = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'nutrition-fixture.json'), 'utf8'));
const ORIGINAL_REMAINING = path.join(
  REPO_ROOT, 'openclaw/.openclaw/workspace-fitness/scripts/remaining.mjs',
);

function makeTempDir(t, prefix = 'openclaw-trusted-fitness-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  t.after(() => {
    try {
      const walk = (p) => {
        try { fs.chmodSync(p, 0o700); } catch { /* ignore */ }
        const st = fs.lstatSync(p);
        if (st.isDirectory() && !st.isSymbolicLink()) {
          for (const name of fs.readdirSync(p)) walk(path.join(p, name));
        }
      };
      walk(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* best effort */ }
  });
  return dir;
}

function createSqliteFile(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(filePath);
  db.close();
  fs.chmodSync(filePath, 0o600);
}

function writeSyntheticRemainingDb(filePath, rows = null) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(filePath);
  db.exec(`
CREATE TABLE meals (id TEXT PRIMARY KEY, local_date TEXT NOT NULL);
CREATE TABLE meal_items (
  id TEXT PRIMARY KEY,
  meal_id TEXT NOT NULL,
  protein_g REAL,
  kcal_min REAL,
  kcal_max REAL
);
`);
  const seed = rows || {
    meals: NUTRITION_FIXTURE.meals,
    items: NUTRITION_FIXTURE.items,
  };
  const im = db.prepare('INSERT INTO meals (id, local_date) VALUES (?,?)');
  for (const m of seed.meals) im.run(m.id, m.local_date);
  const ii = db.prepare('INSERT INTO meal_items (id, meal_id, protein_g, kcal_min, kcal_max) VALUES (?,?,?,?,?)');
  for (const i of seed.items) ii.run(i.id, i.meal_id, i.protein_g, i.kcal_min, i.kcal_max);
  db.close();
  fs.chmodSync(filePath, 0o600);
}

function makeGarminMock({ failTool = null } = {}) {
  const urls = [];
  const authHeaders = [];
  return {
    urls,
    authHeaders,
    fetchImpl: async (url, opts) => {
      urls.push(String(url));
      const body = JSON.parse(opts.body);
      if (opts.headers?.Authorization) authHeaders.push(opts.headers.Authorization);
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'synthetic-session' },
        });
      }
      const name = body.params?.name;
      if (failTool && name === failTool) {
        return new Response('synthetic failure', { status: 503 });
      }
      const args = body.params?.arguments || {};
      let result;
      if (name === 'get_activities_by_date') result = GARMIN_FIXTURE.get_activities_by_date;
      else if (name === 'get_activity_exercise_sets') result = GARMIN_FIXTURE.get_activity_exercise_sets[args.activity_id];
      else result = GARMIN_FIXTURE.dates[args.date]?.[name];
      const text = result === undefined || result === null ? 'No data found' : JSON.stringify(result);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text }] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
}

function makeSyncSetsMock() {
  const urls = [];
  const authHeaders = [];
  return {
    urls,
    authHeaders,
    fetchImpl: async (url, opts) => {
      urls.push(String(url));
      if (opts.headers?.Authorization) authHeaders.push(opts.headers.Authorization);
      const body = JSON.parse(opts.body);
      const name = body.params?.name;
      if (name !== 'get_activity_exercise_sets') throw new Error(`unexpected tool ${name}`);
      const id = body.params.arguments.activity_id;
      const result = GARMIN_FIXTURE.get_activity_exercise_sets[id] || null;
      const text = result ? JSON.stringify(result) : '';
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text }] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
}

function runOriginalRemaining(scriptPath, dateArgs = []) {
  return spawnSync(process.execPath, [scriptPath, ...dateArgs], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, TZ: 'UTC' },
  });
}

test('static boundary: fixed production paths and no env/workspace path overrides in trusted code', () => {
  assert.equal(FITNESS_DB_PATH, '/opt/openclaw-fitness-data/health.db');
  assert.equal(FITNESS_WRITER_LOCK_PATH, '/opt/openclaw-fitness-data/writer.lock');
  assert.equal(PROJECTION_PATH, '/home/node/.openclaw/workspace-fitness/trusted-projection/nutrition-projection.json');
  assert.equal(GARMIN_MCP_URL, 'http://garmin-mcp:8000/mcp');
  assert.equal(LOOKBACK_DAYS, 14);

  const codeFiles = [
    'sync.mjs', 'sync-sets.mjs', 'remaining.mjs', 'nutrition-projection.mjs',
    'publish-nutrition-projection.mjs', 'remaining-projection.mjs', 'lib/trusted.mjs', 'compare-jobs.mjs',
  ];
  for (const rel of codeFiles) {
    const full = path.join(TRUSTED_DIR, rel);
    const source = fs.readFileSync(full, 'utf8');
    assert.doesNotMatch(source, /process\.env\.(HEALTH_DB|GARMIN_MCP_URL|OPENCLAW_FITNESS)/, rel);
    assert.doesNotMatch(source, /openclaw\/\.openclaw\/workspace-fitness\/scripts/, rel);
    const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const spec of imports) {
      if (!spec.startsWith('.')) continue;
      const resolved = path.resolve(path.dirname(full), spec);
      assert.ok(resolved.startsWith(TRUSTED_DIR + path.sep), `${rel} import escapes trusted tree: ${spec}`);
      assert.ok(fs.existsSync(resolved), `${rel} import missing: ${spec}`);
    }
  }
  const syncSource = fs.readFileSync(path.join(TRUSTED_DIR, 'sync.mjs'), 'utf8');
  assert.doesNotMatch(syncSource, /sync-sets/);
  assert.match(syncSource, /env\.GARMIN_MCP_HTTP_TOKEN/);
});

test('sync: synthetic Garmin/Google fixture writes expected DB and ignores env overrides', async (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'health.db');
  createSqliteFile(dbPath);
  const evilPath = path.join(dir, 'evil.db');
  const mock = makeGarminMock();
  let npxCalls = 0;
  const result = await runSync({
    dbPath,
    kind: 'morning',
    now: () => new Date('2026-01-15T09:00:00+08:00'),
    fetchImpl: mock.fetchImpl,
    execFileSyncImpl: (cmd, args) => {
      npxCalls++;
      assert.equal(cmd, '/usr/local/bin/npx');
      assert.deepEqual(args.slice(0, 2), ['-y', 'google-health-mcp-unofficial']);
      return JSON.stringify(GARMIN_FIXTURE.google_weight_cli);
    },
    env: {
      GARMIN_MCP_HTTP_TOKEN: 'synthetic-fitness-token',
      HEALTH_DB: evilPath,
      GARMIN_MCP_URL: 'http://evil.invalid/mcp',
    },
  });
  assert.equal(npxCalls, 1);
  assert.equal(fs.existsSync(evilPath), false);
  assert.ok(mock.urls.length > 0);
  assert.ok(mock.urls.every((u) => u === 'http://garmin-mcp:8000/mcp'));
  assert.ok(mock.authHeaders.includes('Bearer synthetic-fitness-token'));
  assert.deepEqual(result.window, ['2026-01-01', '2026-01-15']);
  assert.equal(result.errors.length, 0);
  assert.equal(result.kind, 'morning');
  assert.equal(result.workouts, 1);
  assert.ok(result.added > 0);

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const sleep15 = db.prepare("select value, unit, provisional from daily where local_date='2026-01-15' and metric='sleep_hours' and source='garmin'").get();
    assert.equal(sleep15.value, 7.25);
    assert.equal(sleep15.provisional, 1);
    const sleep14 = db.prepare("select value, provisional from daily where local_date='2026-01-14' and metric='sleep_hours' and source='garmin'").get();
    assert.equal(sleep14.value, 6.75);
    assert.equal(sleep14.provisional, 0);
    const weight = db.prepare("select value, provisional from daily where local_date='2026-01-15' and metric='weight_kg' and source='google-health'").get();
    assert.equal(weight.value, 70.5);
    assert.equal(weight.provisional, 1);
    const oldWeight = db.prepare("select count(*) n from observations where metric='weight_kg' and local_date='2025-12-01'").get();
    assert.equal(oldWeight.n, 0);
    const workouts = db.prepare('select count(*) n from workouts').get();
    assert.equal(workouts.n, 1);
    const run = db.prepare('select kind, status, window_start, window_end, workouts_added from sync_runs order by id desc limit 1').get();
    assert.equal(run.kind, 'morning');
    assert.equal(run.status, 'ok');
    assert.equal(run.window_start, '2026-01-01');
    assert.equal(run.window_end, '2026-01-15');
    assert.equal(run.workouts_added, 1);
    const state = db.prepare("select note from sync_state where metric='source:google-health'").get();
    assert.equal(state.note, 'ok');
  } finally {
    db.close();
  }

  const obsBefore = (() => {
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try { return ro.prepare('select count(*) n from observations').get().n; } finally { ro.close(); }
  })();
  const second = await runSync({
    dbPath,
    kind: 'evening',
    now: () => new Date('2026-01-15T21:00:00+08:00'),
    fetchImpl: mock.fetchImpl,
    execFileSyncImpl: () => JSON.stringify(GARMIN_FIXTURE.google_weight_cli),
    env: { GARMIN_MCP_HTTP_TOKEN: 'synthetic-fitness-token' },
  });
  assert.equal(second.errors.length, 0);
  assert.equal(second.added, 0);
  const obsAfter = (() => {
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try { return ro.prepare('select count(*) n from observations').get().n; } finally { ro.close(); }
  })();
  assert.equal(obsAfter, obsBefore);
});

test('sync: partial failure records sync_state/error and keeps successful data', async (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'health.db');
  createSqliteFile(dbPath);
  const mock = makeGarminMock({ failTool: 'get_stats' });
  const result = await runSync({
    dbPath,
    kind: 'window',
    now: () => new Date('2026-01-15T09:00:00+08:00'),
    fetchImpl: mock.fetchImpl,
    execFileSyncImpl: () => JSON.stringify(GARMIN_FIXTURE.google_weight_cli),
    env: { GARMIN_MCP_HTTP_TOKEN: 'synthetic-fitness-token' },
  });
  assert.ok(result.errors.some((e) => e.includes('HTTP 503')));
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const run = db.prepare('select status, error from sync_runs order by id desc limit 1').get();
    assert.equal(run.status, 'partial');
    assert.match(run.error, /stats:/);
    const garminSource = db.prepare("select last_success, note from sync_state where metric='source:garmin'").get();
    assert.equal(garminSource.last_success, null);
    const obs = db.prepare('select count(*) n from observations').get();
    assert.ok(obs.n > 0);
  } finally {
    db.close();
  }
});

test('lock: fail-closed exclusive writer lock prevents concurrent sync/publication', (t) => {
  const dir = makeTempDir(t);
  const lockPath = path.join(dir, 'writer.lock');
  const release = acquireWriterLock(lockPath);
  assert.equal(fs.statSync(lockPath).mode & 0o777, 0o600);
  assert.throws(() => acquireWriterLock(lockPath), /already held/);
  release();
  assert.equal(fs.existsSync(lockPath), false);
  const release2 = acquireWriterLock(lockPath);
  release2();

  const target = path.join(dir, 'target');
  fs.writeFileSync(target, 'synthetic');
  const link = path.join(dir, 'link.lock');
  fs.symlinkSync(target, link);
  assert.throws(() => acquireWriterLock(link), /already held/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'synthetic');
});

test('sync-sets: synthetic sets, bodyweight mapping, idempotency and no-activity behavior', async (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'health.db');
  createSqliteFile(dbPath);
  let db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE workouts (
    id TEXT PRIMARY KEY, local_date TEXT NOT NULL, activity_type TEXT, raw TEXT
  )`);
  db.prepare('INSERT INTO workouts (id, local_date, activity_type, raw) VALUES (?,?,?,?)').run(
    'syn-act-1', '2026-01-14', 'strength_training', JSON.stringify({ name: 'Strength' }),
  );
  db.close();

  const mock = makeSyncSetsMock();
  const result = await runSyncSets({
    dbPath,
    daysArg: '30',
    nowMs: () => Date.parse('2026-01-15T09:00:00+08:00'),
    fetchImpl: mock.fetchImpl,
    env: { GARMIN_MCP_HTTP_TOKEN: 'synthetic-fitness-token', GARMIN_MCP_URL: 'http://evil.invalid/mcp', HEALTH_DB: '/evil' },
    error: () => {},
  });
  assert.equal(result.noActivities, false);
  assert.deepEqual(result.window, ['2025-12-16', '2026-01-15']);
  assert.equal(result.activities, 1);
  assert.equal(result.sets, 3);
  assert.equal(result.stored, 3);
  assert.ok(mock.urls.every((u) => u === 'http://garmin-mcp:8000/mcp'));
  assert.ok(mock.authHeaders.includes('Bearer synthetic-fitness-token'));

  db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare('select id, activity_name, exercise, set_index, reps, weight_kg, rest_s, reviewed from exercise_sets order by set_index').all();
    assert.equal(rows.length, 3);
    assert.equal(rows[0].id, 'syn-act-1:0');
    assert.equal(rows[0].activity_name, 'Strength');
    assert.equal(rows[0].exercise, 'BARBELL_BENCH_PRESS');
    assert.equal(rows[0].weight_kg, 40);
    assert.equal(rows[0].rest_s, null);
    assert.equal(rows[0].reviewed, 0);
    assert.equal(rows[1].exercise, 'PUSH_UP');
    assert.equal(rows[1].weight_kg, null);
    assert.equal(rows[1].rest_s, 90);
    assert.equal(rows[2].weight_kg, 20.5);
    assert.equal(rows[2].rest_s, 75);
  } finally {
    db.close();
  }

  // Rerun is idempotent.
  const second = await runSyncSets({
    dbPath,
    daysArg: '30',
    nowMs: () => Date.parse('2026-01-15T09:00:00+08:00'),
    fetchImpl: mock.fetchImpl,
    env: { GARMIN_MCP_HTTP_TOKEN: 'synthetic-fitness-token' },
    error: () => {},
  });
  assert.equal(second.stored, 3);

  // Invalid days argument fails closed.
  await assert.rejects(() => runSyncSets({ dbPath, daysArg: '../bad' }), /invalid days argument/);

  // Empty strength set returns original no-activity shape.
  const emptyDb = path.join(dir, 'empty.db');
  createSqliteFile(emptyDb);
  db = new DatabaseSync(emptyDb);
  db.exec('CREATE TABLE workouts (id TEXT PRIMARY KEY, local_date TEXT, activity_type TEXT, raw TEXT)');
  db.close();
  const none = await runSyncSets({
    dbPath: emptyDb, daysArg: '30', nowMs: () => Date.parse('2026-01-15T09:00:00+08:00'),
    fetchImpl: mock.fetchImpl, env: {},
  });
  assert.equal(none.noActivities, true);
});

test('SQLite WAL: consistent reader snapshot during uncommitted write and read-only enforcement', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'wal.db');
  const writer = new DatabaseSync(dbPath);
  writer.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
  writer.prepare('INSERT INTO t (v) VALUES (?)').run('committed');
  const reader = new DatabaseSync(dbPath, { readOnly: true });
  try {
    writer.exec('BEGIN IMMEDIATE');
    writer.prepare('INSERT INTO t (v) VALUES (?)').run('uncommitted');
    assert.equal(reader.prepare('SELECT COUNT(*) n FROM t').get().n, 1);
    writer.exec('COMMIT');
    assert.equal(reader.prepare('SELECT COUNT(*) n FROM t').get().n, 2);
    assert.throws(() => reader.exec("INSERT INTO t (v) VALUES ('nope')"), /readonly/i);
  } finally {
    reader.close();
    writer.close();
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(dbPath + suffix); } catch { /* ignore */ }
    }
  }
});

test('remaining: original vs proposed parity on identical synthetic DBs and dates', (t) => {
  const dir = makeTempDir(t);
  const fixtureRoot = path.join(dir, 'fixture');
  const fixtureScripts = path.join(fixtureRoot, 'scripts');
  const fixtureData = path.join(fixtureRoot, 'data');
  fs.mkdirSync(fixtureScripts, { recursive: true, mode: 0o700 });
  fs.mkdirSync(fixtureData, { recursive: true, mode: 0o700 });
  const originalCopy = path.join(fixtureScripts, 'remaining.mjs');
  fs.copyFileSync(ORIGINAL_REMAINING, originalCopy);
  const dbPath = path.join(fixtureData, 'health.db');
  writeSyntheticRemainingDb(dbPath, {
    meals: [
      ...NUTRITION_FIXTURE.meals,
      { id: 'm-partial', local_date: '2026-01-20' },
      { id: 'm-zero', local_date: '2026-01-21' },
    ],
    items: [
      ...NUTRITION_FIXTURE.items,
      { id: 'i-partial', meal_id: 'm-partial', protein_g: 20.0, kcal_min: null, kcal_max: null },
      { id: 'i-zero', meal_id: 'm-zero', protein_g: 0.0, kcal_min: 50.0, kcal_max: 100.0 },
    ],
  });

  const dates = ['2026-01-15', '2026-01-16', '2026-01-17', '2026-01-18', '2026-01-19', '2026-01-20', '2026-01-21'];
  for (const date of dates) {
    const orig = runOriginalRemaining(originalCopy, [date]);
    assert.equal(orig.status, 0, `${date} original failed: ${orig.stderr}`);
    const proposed = computeRemainingLine({ dbPath, dateArg: date });
    assert.equal(proposed, orig.stdout.trim(), `parity mismatch for ${date}`);
  }

  // Explicit expectations for formula/threshold/rounding preservation.
  assert.equal(computeRemainingLine({ dbPath, dateArg: '2026-01-15' }), 'SO_FAR 85.3 g protein, 1531 kcal — still need 15 g protein, 370 kcal');
  // Preserve existing calculation even where the original clamps negative kLeft:
  // over-target calories report "calories on target" (documented in the report).
  assert.equal(computeRemainingLine({ dbPath, dateArg: '2026-01-17' }), 'SO_FAR 130 g protein, 2200 kcal — still need 0 g protein, calories on target');
  assert.equal(computeRemainingLine({ dbPath, dateArg: '2026-01-18' }), 'SO_FAR 100 g protein, 1900 kcal — still need 0 g protein, calories on target');
  assert.equal(computeRemainingLine({ dbPath, dateArg: '2026-01-19' }), 'NO_LOG 2026-01-19');
  assert.equal(computeRemainingLine({ dbPath, dateArg: '2026-01-21' }), 'NO_LOG 2026-01-21');

  // Asia/Manila date boundary: 23:59:59 local stays on Jan 15; 00:00 next day rolls.
  assert.equal(defaultManilaDate(() => new Date('2026-01-15T15:59:59Z')), '2026-01-15');
  assert.equal(defaultManilaDate(() => new Date('2026-01-15T16:00:00Z')), '2026-01-16');

  // Read-only file works for proposed calculation.
  fs.chmodSync(dbPath, 0o444);
  assert.equal(
    computeRemainingLine({ dbPath, dateArg: '2026-01-18' }),
    'SO_FAR 100 g protein, 1900 kcal — still need 0 g protein, calories on target',
  );
  fs.chmodSync(dbPath, 0o600);

  // Missing/corrupt/missing-schema fail predictably (no stdout in original; throw in proposed).
  const missing = path.join(dir, 'missing.db');
  assert.throws(() => computeRemainingLine({ dbPath: missing, dateArg: '2026-01-15' }), /database file missing/);
  const missingRoot = path.join(dir, 'missing-fixture');
  fs.mkdirSync(path.join(missingRoot, 'scripts'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(missingRoot, 'data'), { recursive: true, mode: 0o700 });
  fs.copyFileSync(ORIGINAL_REMAINING, path.join(missingRoot, 'scripts/remaining.mjs'));
  const origMissing = runOriginalRemaining(path.join(missingRoot, 'scripts/remaining.mjs'), ['2026-01-15']);
  assert.notEqual(origMissing.status, 0);
  assert.equal(origMissing.stdout, '');

  const corruptPath = path.join(dir, 'corrupt.db');
  fs.writeFileSync(corruptPath, 'not a sqlite database — synthetic corrupt fixture');
  const corruptRoot = path.join(dir, 'corrupt-fixture');
  fs.mkdirSync(path.join(corruptRoot, 'scripts'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(corruptRoot, 'data'), { recursive: true, mode: 0o700 });
  fs.copyFileSync(ORIGINAL_REMAINING, path.join(corruptRoot, 'scripts/remaining.mjs'));
  fs.copyFileSync(corruptPath, path.join(corruptRoot, 'data/health.db'));
  const origCorrupt = runOriginalRemaining(path.join(corruptRoot, 'scripts/remaining.mjs'), ['2026-01-15']);
  assert.notEqual(origCorrupt.status, 0);
  assert.throws(() => computeRemainingLine({ dbPath: corruptPath, dateArg: '2026-01-15' }), /not a database|database disk image/i);
});

test('projection: minimal schema, atomic publish, parity and tamper-resistant authority boundary', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'health.db');
  writeSyntheticRemainingDb(dbPath);
  const projDir = path.join(dir, 'projection');
  fs.mkdirSync(projDir, { mode: 0o700 });
  const projectionPath = path.join(projDir, 'nutrition-projection.json');
  const lockPath = path.join(dir, 'writer.lock');
  const now = () => new Date('2026-01-15T18:00:00+08:00');
  const projection = publishNutritionProjection({
    dbPath, projectionPath, now, dateArg: '2026-01-15', lockPath,
  });
  assert.equal(projection.schema, PROJECTION_SCHEMA);
  assert.equal(projection.logged, true);
  assert.equal(fs.statSync(projectionPath).mode & 0o777, 0o600);
  const parsed = JSON.parse(fs.readFileSync(projectionPath, 'utf8'));
  assert.deepEqual(Object.keys(parsed).sort(), [
    'generated_at', 'kcal_max', 'kcal_min', 'local_date', 'logged', 'protein_g', 'schema', 'tz',
  ]);
  assert.equal(parsed.kcal_max, 1651);
  assert.equal(parsed.kcal_min, 1410);
  assert.equal(parsed.protein_g, 85.3);
  assert.equal(fs.readdirSync(projDir).some((n) => n.startsWith('.nutrition-projection.json.tmp-')), false);

  const expectedLine = computeRemainingLine({ dbPath, dateArg: '2026-01-15' });
  assert.equal(computeRemainingFromProjection({ projectionPath, dateArg: '2026-01-15', now }), expectedLine);

  // Not logged -> NO_LOG; fresh enough at 29m, stale after >30m.
  const notLogged = publishNutritionProjection({
    dbPath, projectionPath, now, dateArg: '2026-01-19', lockPath,
  });
  assert.equal(notLogged.logged, false);
  assert.equal(computeRemainingFromProjection({ projectionPath, dateArg: '2026-01-19', now }), 'NO_LOG 2026-01-19');
  assert.equal(
    computeRemainingFromProjection({
      projectionPath, dateArg: '2026-01-19', now: () => new Date(now().getTime() + MAX_PROJECTION_AGE_MS - 1000),
    }),
    'NO_LOG 2026-01-19',
  );
  assert.throws(() => computeRemainingFromProjection({
    projectionPath, dateArg: '2026-01-19', now: () => new Date(now().getTime() + MAX_PROJECTION_AGE_MS + 1000),
  }), /stale/);

  // Lock contention fails closed without overwriting existing projection.
  publishNutritionProjection({ dbPath, projectionPath, now, dateArg: '2026-01-15', lockPath });
  const beforeBytes = fs.readFileSync(projectionPath);
  const release = acquireWriterLock(lockPath);
  assert.throws(() => publishNutritionProjection({
    dbPath, projectionPath, now, dateArg: '2026-01-17', lockPath,
  }), /already held/);
  release();
  assert.deepEqual(fs.readFileSync(projectionPath), beforeBytes);

  // Failed publication (missing source DB) leaves old projection intact and no temp file.
  assert.throws(() => publishNutritionProjection({
    dbPath: path.join(dir, 'missing.db'), projectionPath, now, dateArg: '2026-01-17', lockPath,
  }), /database file missing/);
  assert.deepEqual(fs.readFileSync(projectionPath), beforeBytes);
  assert.equal(fs.readdirSync(projDir).some((n) => n.includes('.tmp-')), false);

  // Tampering with workspace projection changes only derived output, never authoritative DB.
  const dbHashBefore = spawnSync('sha256sum', [dbPath], { encoding: 'utf8' }).stdout.split(/\s+/)[0];
  const tampered = JSON.parse(beforeBytes.toString('utf8'));
  tampered.protein_g = 999;
  fs.writeFileSync(projectionPath, JSON.stringify(tampered));
  assert.match(computeRemainingFromProjection({ projectionPath, dateArg: '2026-01-15', now }), /^SO_FAR 999 g protein/);
  const dbHashAfter = spawnSync('sha256sum', [dbPath], { encoding: 'utf8' }).stdout.split(/\s+/)[0];
  assert.equal(dbHashAfter, dbHashBefore);
  assert.equal(computeRemainingLine({ dbPath, dateArg: '2026-01-15' }), expectedLine);
});

test('projection validation rejects missing/corrupt/oversized/wrong-schema/date/link inputs', (t) => {
  const dir = makeTempDir(t);
  const now = () => new Date('2026-01-15T18:00:00+08:00');
  const valid = {
    schema: PROJECTION_SCHEMA,
    tz: 'Asia/Manila',
    local_date: '2026-01-15',
    generated_at: now().toISOString(),
    logged: true,
    protein_g: 10,
    kcal_min: 100,
    kcal_max: 120,
  };
  const write = (name, value) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value));
    return p;
  };
  assert.throws(() => readNutritionProjection({ projectionPath: path.join(dir, 'missing.json'), now }), /file missing/);
  assert.throws(() => readNutritionProjection({ projectionPath: write('corrupt.json', '{bad'), now }), /not valid JSON/);
  assert.throws(() => readNutritionProjection({ projectionPath: write('schema.json', { ...valid, schema: 'v0' }), now }), /schema mismatch/);
  assert.throws(() => readNutritionProjection({ projectionPath: write('extra.json', { ...valid, extra: 1 }), now }), /unexpected fields/);
  assert.throws(() => readNutritionProjection({ projectionPath: write('date.json', valid), now, expectedDate: '2026-01-16' }), /date mismatch/);
  assert.throws(() => readNutritionProjection({ projectionPath: write('future.json', { ...valid, generated_at: '2026-01-15T20:00:00+08:00' }), now }), /future/);

  const big = write('big.json', 'x'.repeat(MAX_PROJECTION_BYTES + 1));
  assert.throws(() => readNutritionProjection({ projectionPath: big, now }), /exceeds size limit/);

  const target = write('target.json', valid);
  const symlink = path.join(dir, 'symlink.json');
  fs.symlinkSync(target, symlink);
  assert.throws(() => readNutritionProjection({ projectionPath: symlink, now }), /symlink rejected/);
  const hardlink = path.join(dir, 'hardlink.json');
  fs.linkSync(target, hardlink);
  assert.throws(() => readNutritionProjection({ projectionPath: hardlink, now }), /hard-linked file rejected/);

  // atomicPublishFile also rejects a symlink destination and avoids temp leftovers.
  assert.throws(() => atomicPublishFile(symlink, Buffer.from('x')), /symlink rejected/);
  assert.equal(fs.readFileSync(target, 'utf8'), JSON.stringify(valid));
});

test('job snapshot comparison allows only targeted sync payload changes and preserves all nine jobs', () => {
  function baseJobs() {
    const ids = [
      SYNC_MORNING_ID, SYNC_EVENING_ID, WEEKLY_SUMMARY_ID, PROTEIN_CHECK_ID,
      'b0d28bac-805c-4b62-be07-7ccab3af04b2',
      '1ff7712b-3b3d-4f22-b5c6-30e8b8772c05',
      '36a2c3ef-7c26-48a7-86d3-856c6891f8ae',
      'd9017301-b660-47ae-8abe-238d7a5a3150',
      'f9eb71b4-491d-4e0a-a1aa-f650964ca2c2',
    ];
    return ids.map((id) => ({
      id,
      name: `synthetic-${id}`,
      agentId: id.includes('finance') ? 'finance' : 'fitness',
      enabled: true,
      sessionTarget: 'isolated',
      schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'Asia/Manila' },
      payload: { kind: id === SYNC_MORNING_ID || id === SYNC_EVENING_ID ? 'command' : 'agentTurn', argv: ['node', '/old'], message: 'old' },
      delivery: { mode: 'none' },
      state: { lastRunAtMs: 1 },
      updatedAtMs: 1,
    }));
  }
  const before = { jobs: baseJobs() };
  const same = { jobs: baseJobs() };
  same.jobs[0].state = { lastRunAtMs: 999 };
  same.jobs[0].updatedAtMs = 999;
  assert.deepEqual(compareJobSnapshots(before, same), { totalBefore: 9, totalAfter: 9, changed: {} });

  const after = { jobs: baseJobs() };
  after.jobs[0].payload.argv = ['node', '/opt/openclaw-trusted/fitness/sync.mjs', 'morning'];
  after.jobs[0].payload.cwd = '/opt/openclaw-trusted/fitness';
  after.jobs[1].payload.argv = ['node', '/opt/openclaw-trusted/fitness/sync.mjs', 'evening'];
  after.jobs[1].payload.cwd = '/opt/openclaw-trusted/fitness';
  const diff = compareJobSnapshots(before, after);
  assert.deepEqual(diff.changed[SYNC_MORNING_ID], ['payload.argv', 'payload.cwd']);
  assert.deepEqual(diff.changed[SYNC_EVENING_ID], ['payload.argv', 'payload.cwd']);

  const bad = { jobs: baseJobs() };
  bad.jobs[0].schedule.expr = '0 10 * * *';
  assert.throws(() => compareJobSnapshots(before, bad), /unexpected change/);
  const weekly = { jobs: baseJobs() };
  weekly.jobs.find((j) => j.id === WEEKLY_SUMMARY_ID).payload.message = 'changed';
  assert.throws(() => compareJobSnapshots(before, weekly), /unexpected change/);
  const protein = { jobs: baseJobs() };
  protein.jobs.find((j) => j.id === PROTEIN_CHECK_ID).payload.message = 'adapted';
  assert.throws(() => compareJobSnapshots(before, protein), /unexpected change/);
  assert.equal(
    compareJobSnapshots(before, protein, { allowProteinMessage: true }).changed[PROTEIN_CHECK_ID][0],
    'payload.message',
  );
  const disabled = { jobs: baseJobs() };
  disabled.jobs[0].enabled = false;
  assert.throws(() => compareJobSnapshots(before, disabled), /unexpected change/);
  const disabledAllowed = compareJobSnapshots(before, disabled, { allowEnabledTransition: true });
  assert.deepEqual(disabledAllowed.changed[SYNC_MORNING_ID], ['enabled']);
  const missing = { jobs: baseJobs().slice(1) };
  assert.throws(() => compareJobSnapshots(before, missing), /expected 9 jobs/);
});
