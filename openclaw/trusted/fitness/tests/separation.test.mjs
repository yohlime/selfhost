import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  HEALTH_DOMAIN_TABLES,
  HEALTH_REPORT_MAX_AGE_MS,
  HEALTH_REPORT_SCHEMA,
  MEAL_DOMAIN_TABLES,
  openTrustedDatabase,
  secureAtomicPublishFile,
} from '../lib/trusted.mjs';
import {
  inspectHealthReportSnapshot,
  publishHealthReportSnapshot,
  readPublicationStatus,
  REPORT_TABLE_COLUMNS,
  sanitizeDiagnostic,
} from '../health-report-snapshot.mjs';
import {
  computeRemainingLine,
  defaultManilaDate,
  detectCalorieSchema,
} from '../remaining.mjs';
import { runSync } from '../sync.mjs';
import { runSyncSets } from '../sync-sets.mjs';
import { runImportWeight } from '../import-weight.mjs';
import {
  createConsistentSnapshot,
  discoverSchema,
  migrateSplit,
  recoverSplitMigration,
  sha256FileSync,
  tableDigest,
  verifyDomainCandidate,
} from '../migration/split-databases.mjs';
import { mergeSplitDatabases } from '../migration/merge-databases.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TRUSTED_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(TRUSTED_DIR, '../../..');
const WORKSPACE_FITNESS = path.join(REPO_ROOT, 'openclaw/.openclaw/workspace-fitness');
const ORIGINAL_REMAINING = path.join(WORKSPACE_FITNESS, 'scripts/remaining.mjs');
const FIXTURE_DIR = path.join(HERE, 'fixtures');

function makeTempDir(t, prefix = 'openclaw-fitness-separation-') {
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
    } catch { /* ignore */ }
  });
  return dir;
}

function openDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return new DatabaseSync(file, { timeout: 5000 });
}

function copyStagedWorkspace(t, root) {
  const ws = path.join(root, 'workspace');
  const dirs = [
    'scripts',
    'data',
    'skills/food-lookup/scripts',
  ];
  for (const d of dirs) fs.mkdirSync(path.join(ws, d), { recursive: true, mode: 0o700 });
  fs.copyFileSync(path.join(TRUSTED_DIR, 'remaining.mjs'), path.join(ws, 'scripts/remaining.mjs'));
  fs.copyFileSync(
    path.join(TRUSTED_DIR, 'workspace/skills/food-lookup/scripts/food.mjs'),
    path.join(ws, 'skills/food-lookup/scripts/food.mjs'),
  );
  fs.copyFileSync(
    path.join(TRUSTED_DIR, 'workspace/skills/food-lookup/scripts/import-history.mjs'),
    path.join(ws, 'skills/food-lookup/scripts/import-history.mjs'),
  );
  return ws;
}

function runNode(args, opts = {}) {
  return spawnSync(process.execPath, args, {
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, TZ: 'UTC' },
    ...opts,
  });
}

function createCombinedSyntheticDb(file, { kcalOnly = false } = {}) {
  const db = openDb(file);
  const mealCalCols = kcalOnly
    ? 'kcal REAL,'
    : 'kcal REAL, kcal_min REAL, kcal_max REAL,';
  const extraCols = kcalOnly ? '' : `quantity TEXT, unit TEXT, kcal_min REAL, kcal_max REAL, ext_id TEXT, estimate_status TEXT, source_reference TEXT,`;
  // Note: for canonical schema kcal_min/kcal_max are declared once below.
  const mealItemsSql = kcalOnly
    ? `CREATE TABLE meal_items (
        id TEXT PRIMARY KEY, meal_id TEXT NOT NULL, name TEXT NOT NULL, grams REAL,
        protein_g REAL, kcal REAL, carbs_g REAL, fat_g REAL,
        source TEXT NOT NULL, confidence TEXT NOT NULL, food_id TEXT, created_at TEXT NOT NULL
      )`
    : `CREATE TABLE meal_items (
        id TEXT PRIMARY KEY, meal_id TEXT NOT NULL, name TEXT NOT NULL, grams REAL,
        protein_g REAL, kcal REAL, kcal_min REAL, kcal_max REAL, carbs_g REAL, fat_g REAL,
        source TEXT NOT NULL, confidence TEXT NOT NULL, food_id TEXT, created_at TEXT NOT NULL,
        quantity TEXT, unit TEXT, ext_id TEXT, estimate_status TEXT, source_reference TEXT
      )`;
  db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA user_version = 7;
PRAGMA application_id = 424242;
CREATE TABLE observations (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, metric TEXT NOT NULL, observed_at TEXT NOT NULL,
  local_date TEXT NOT NULL, value REAL NOT NULL, unit TEXT NOT NULL,
  provisional INTEGER NOT NULL DEFAULT 0, raw TEXT, fetched_at TEXT NOT NULL
);
CREATE INDEX idx_obs_metric_date ON observations(metric, local_date);
CREATE TABLE daily (
  local_date TEXT NOT NULL, metric TEXT NOT NULL, source TEXT NOT NULL, value REAL NOT NULL,
  unit TEXT NOT NULL, provisional INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
  PRIMARY KEY (local_date, metric, source)
);
CREATE TABLE workouts (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, started_at TEXT NOT NULL, local_date TEXT NOT NULL,
  activity_type TEXT, duration_s REAL, distance_m REAL, avg_hr REAL, raw TEXT, fetched_at TEXT NOT NULL
);
CREATE TABLE sync_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_at TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
  added INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL DEFAULT 0,
  workouts_added INTEGER NOT NULL DEFAULT 0, window_start TEXT, window_end TEXT, error TEXT
);
CREATE TABLE sync_state (
  metric TEXT PRIMARY KEY, last_success TEXT, last_attempt TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0, note TEXT
);
CREATE TABLE exercise_sets (
  id TEXT PRIMARY KEY, activity_id TEXT NOT NULL, local_date TEXT NOT NULL, activity_name TEXT,
  exercise TEXT NOT NULL, set_index INTEGER NOT NULL, reps INTEGER, weight_kg REAL,
  duration_s REAL, rest_s REAL, reviewed INTEGER NOT NULL DEFAULT 0, fetched_at TEXT NOT NULL
);
CREATE INDEX idx_sets_exercise_date ON exercise_sets(exercise, local_date);
CREATE INDEX idx_sets_activity ON exercise_sets(activity_id);

CREATE TABLE foods (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, brand TEXT, basis TEXT NOT NULL DEFAULT 'as_sold',
  per_g REAL NOT NULL DEFAULT 100, protein_g REAL, kcal REAL, carbs_g REAL, fat_g REAL,
  grams_per_piece REAL, source TEXT NOT NULL, source_ref TEXT, confidence TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0, notes TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_foods_name ON foods(name COLLATE NOCASE);
CREATE TABLE food_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, food_id TEXT NOT NULL, protein_g REAL, kcal REAL,
  carbs_g REAL, fat_g REAL, per_g REAL NOT NULL DEFAULT 100, source TEXT, source_ref TEXT,
  note TEXT, recorded_at TEXT NOT NULL
);
CREATE TABLE meals (
  id TEXT PRIMARY KEY, eaten_at TEXT NOT NULL, local_date TEXT NOT NULL, label TEXT, note TEXT,
  created_at TEXT NOT NULL
);
${mealItemsSql};
CREATE INDEX idx_items_meal ON meal_items(meal_id);
CREATE TABLE api_cache (key TEXT PRIMARY KEY, fetched_at TEXT NOT NULL, payload TEXT NOT NULL);
CREATE TABLE nutrition_totals (
  ext_id TEXT NOT NULL, local_date TEXT NOT NULL, kind TEXT NOT NULL, meal TEXT,
  protein_g REAL, kcal_min REAL, kcal_max REAL, carbs_g REAL, fat_g REAL,
  status TEXT, day_status TEXT, note TEXT, source TEXT, imported_at TEXT NOT NULL,
  PRIMARY KEY (ext_id, local_date, kind)
);
CREATE TABLE nutrition_notes (
  ext_id TEXT NOT NULL, local_date TEXT NOT NULL, note TEXT, status TEXT, source TEXT,
  imported_at TEXT NOT NULL, PRIMARY KEY (ext_id, local_date)
);
`);
  if (!kcalOnly) {
    db.exec("CREATE UNIQUE INDEX idx_items_ext ON meal_items(ext_id)");
  } else {
    db.exec("CREATE UNIQUE INDEX idx_items_ext ON meal_items(id)");
  }

  const obs = db.prepare(`INSERT INTO observations
    (id,source,metric,observed_at,local_date,value,unit,provisional,raw,fetched_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  obs.run('garmin:synthetic:2026-01-15T07:00:00+08:00:70.5', 'garmin', 'synthetic_metric',
    '2026-01-15T07:00:00+08:00', '2026-01-15', 70.5, 'kg', 0, '{"marker":"HEALTH_DOMAIN_SECRET_MARKER"}', '2026-01-15T01:00:00.000Z');
  obs.run('reported:synthetic:2026-01-14T07:00:00+08:00:70.0', 'reported', 'weight_kg',
    '2026-01-14T07:00:00+08:00', '2026-01-14', 70, 'kg', 0, null, '2026-01-14T01:00:00.000Z');
  db.prepare(`INSERT INTO daily (local_date,metric,source,value,unit,provisional,updated_at)
    VALUES (?,?,?,?,?,?,?)`).run('2026-01-15', 'synthetic_metric', 'garmin', 70.5, 'kg', 0, '2026-01-15T01:00:00.000Z');
  db.prepare(`INSERT INTO workouts (id,source,started_at,local_date,activity_type,duration_s,distance_m,avg_hr,raw,fetched_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run('syn-workout-1', 'garmin', '2026-01-15T18:00:00+08:00', '2026-01-15',
    'strength_training', 1800, null, 110, '{"name":"Synthetic Strength"}', '2026-01-15T11:00:00.000Z');
  db.prepare(`INSERT INTO sync_runs (run_at,kind,status,added,updated,workouts_added,window_start,window_end,error)
    VALUES (?,?,?,?,?,?,?,?,?)`).run('2026-01-15T01:00:00.000Z', 'morning', 'ok', 1, 0, 1, '2026-01-01', '2026-01-15', null);
  db.prepare(`INSERT INTO sync_state (metric,last_success,last_attempt,consecutive_failures,note)
    VALUES (?,?,?,?,?)`).run('source:garmin', '2026-01-15T01:00:00.000Z', '2026-01-15T01:00:00.000Z', 0, 'ok');
  db.prepare(`INSERT INTO exercise_sets (id,activity_id,local_date,activity_name,exercise,set_index,reps,weight_kg,duration_s,rest_s,reviewed,fetched_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run('syn-workout-1:0', 'syn-workout-1', '2026-01-15', 'Synthetic Strength',
    'BARBELL_BENCH_PRESS', 0, 8, 40, 35.5, null, 1, '2026-01-15T11:00:00.000Z');

  db.prepare(`INSERT INTO foods (id,name,brand,basis,per_g,protein_g,kcal,carbs_g,fat_g,grams_per_piece,source,source_ref,confidence,verified,notes,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('food-syn-1', 'Synthetic Oats', 'Test Brand', 'as_sold', 100,
    12, 380, 60, 7, null, 'label', 'synthetic label', 'label', 1, 'MEAL_DOMAIN_SECRET_MARKER food note',
    '2026-01-15T00:00:00.000Z', '2026-01-15T00:00:00.000Z');
  db.prepare(`INSERT INTO food_versions (food_id,protein_g,kcal,carbs_g,fat_g,per_g,source,source_ref,note,recorded_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run('food-syn-1', 11.5, 375, 60, 7, 100, 'label', 'synthetic old label', 'synthetic version', '2026-01-14T00:00:00.000Z');
  db.prepare(`INSERT INTO meals (id,eaten_at,local_date,label,note,created_at) VALUES (?,?,?,?,?,?)`).run(
    'meal-syn-1', '2026-01-15T08:00:00+08:00', '2026-01-15', 'breakfast', 'MEAL_DOMAIN_SECRET_MARKER meal note', '2026-01-15T00:00:00.000Z');
  if (kcalOnly) {
    db.prepare(`INSERT INTO meal_items (id,meal_id,name,grams,protein_g,kcal,carbs_g,fat_g,source,confidence,food_id,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run('item-syn-1', 'meal-syn-1', 'Synthetic Oats', 50, 6.0, 190.5, 30, 3.5,
      'label', 'label', 'food-syn-1', '2026-01-15T00:00:00.000Z');
  } else {
    db.prepare(`INSERT INTO meal_items
      (id,meal_id,name,grams,protein_g,kcal,kcal_min,kcal_max,carbs_g,fat_g,source,confidence,food_id,created_at,
       quantity,unit,ext_id,estimate_status,source_reference)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('item-syn-1', 'meal-syn-1', 'Synthetic Oats', 50,
      6.0, 190.5, 180, 200, 30, 3.5, 'label', 'label', 'food-syn-1', '2026-01-15T00:00:00.000Z',
      50, 'g', 'ext-syn-1', 'measured', 'MEAL_DOMAIN_SECRET_MARKER item ref');
    db.prepare(`INSERT INTO meal_items
      (id,meal_id,name,grams,protein_g,kcal,kcal_min,kcal_max,carbs_g,fat_g,source,confidence,food_id,created_at,
       quantity,unit,ext_id,estimate_status,source_reference)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('item-syn-2', 'meal-syn-1', 'Synthetic Legacy Point', null,
      4.25, 100, null, null, 10, null, 'estimate', 'estimate', null, '2026-01-15T00:00:00.000Z',
      null, null, null, 'estimated', null);
  }
  db.prepare(`INSERT INTO api_cache (key,fetched_at,payload) VALUES (?,?,?)`).run('synthetic-cache-key',
    '2026-01-15T00:00:00.000Z', '{"marker":"MEAL_DOMAIN_SECRET_MARKER cache"}');
  db.prepare(`INSERT INTO nutrition_totals (ext_id,local_date,kind,meal,protein_g,kcal_min,kcal_max,carbs_g,fat_g,status,day_status,note,source,imported_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('syn-total-1', '2026-01-15', 'day', 'ALL', 10.25, 280, 300,
    40, 3.5, 'estimated', 'partial', 'MEAL_DOMAIN_SECRET_MARKER total note', 'synthetic', '2026-01-15T00:00:00.000Z');
  db.prepare(`INSERT INTO nutrition_notes (ext_id,local_date,note,status,source,imported_at) VALUES (?,?,?,?,?,?)`).run(
    'syn-note-1', '2026-01-15', 'MEAL_DOMAIN_SECRET_MARKER note row', 'unknown', 'synthetic', '2026-01-15T00:00:00.000Z');
  db.close();
  fs.chmodSync(file, 0o600);
}

function createMealOnlyDb(file, variant = 'canonical', rows = []) {
  const db = openDb(file);
  if (variant === 'kcal-only') {
    db.exec(`
CREATE TABLE meals (id TEXT PRIMARY KEY, eaten_at TEXT NOT NULL, local_date TEXT NOT NULL, label TEXT, note TEXT, created_at TEXT NOT NULL);
CREATE TABLE meal_items (
  id TEXT PRIMARY KEY, meal_id TEXT NOT NULL, name TEXT NOT NULL, grams REAL,
  protein_g REAL, kcal REAL, carbs_g REAL, fat_g REAL,
  source TEXT NOT NULL, confidence TEXT NOT NULL, food_id TEXT, created_at TEXT NOT NULL
);`);
  } else if (variant === 'range-only') {
    db.exec(`
CREATE TABLE meals (id TEXT PRIMARY KEY, eaten_at TEXT NOT NULL, local_date TEXT NOT NULL, label TEXT, note TEXT, created_at TEXT NOT NULL);
CREATE TABLE meal_items (id TEXT PRIMARY KEY, meal_id TEXT NOT NULL, protein_g REAL, kcal_min REAL, kcal_max REAL);`);
  } else {
    db.exec(`
CREATE TABLE meals (id TEXT PRIMARY KEY, eaten_at TEXT NOT NULL, local_date TEXT NOT NULL, label TEXT, note TEXT, created_at TEXT NOT NULL);
CREATE TABLE meal_items (
  id TEXT PRIMARY KEY, meal_id TEXT NOT NULL, name TEXT, grams REAL,
  protein_g REAL, kcal REAL, kcal_min REAL, kcal_max REAL, carbs_g REAL, fat_g REAL,
  source TEXT, confidence TEXT, food_id TEXT, created_at TEXT
);`);
  }
  const mealStmt = db.prepare('INSERT INTO meals (id,eaten_at,local_date,label,note,created_at) VALUES (?,?,?,?,?,?)');
  mealStmt.run('m-1', '2026-01-15T12:00:00+08:00', '2026-01-15', 'synthetic', null, '2026-01-15T00:00:00.000Z');
  if (variant === 'kcal-only') {
    const stmt = db.prepare('INSERT INTO meal_items (id,meal_id,name,grams,protein_g,kcal,carbs_g,fat_g,source,confidence,food_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const r of rows) stmt.run(r.id, 'm-1', r.name || 'synthetic', r.grams ?? null, r.protein_g, r.kcal, null, null, 'estimate', 'estimate', null, '2026-01-15T00:00:00.000Z');
  } else if (variant === 'range-only') {
    const stmt = db.prepare('INSERT INTO meal_items (id,meal_id,protein_g,kcal_min,kcal_max) VALUES (?,?,?,?,?)');
    for (const r of rows) stmt.run(r.id, 'm-1', r.protein_g, r.kcal_min, r.kcal_max);
  } else {
    const stmt = db.prepare('INSERT INTO meal_items (id,meal_id,name,grams,protein_g,kcal,kcal_min,kcal_max,carbs_g,fat_g,source,confidence,food_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const r of rows) stmt.run(r.id, 'm-1', r.name || 'synthetic', null, r.protein_g, r.kcal ?? null, r.kcal_min ?? null, r.kcal_max ?? null, null, null, 'estimate', 'estimate', null, '2026-01-15T00:00:00.000Z');
  }
  db.close();
  fs.chmodSync(file, 0o600);
}

function makeGarminSyncMock() {
  const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'garmin-fixture.json'), 'utf8'));
  const urls = [];
  return {
    urls,
    fetchImpl: async (url, opts) => {
      urls.push(String(url));
      const body = JSON.parse(opts.body);
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 's' } });
      }
      const name = body.params.name;
      const args = body.params.arguments || {};
      let result;
      if (name === 'get_activities_by_date') result = fixture.get_activities_by_date;
      else if (name === 'get_activity_exercise_sets') result = fixture.get_activity_exercise_sets[args.activity_id];
      else result = fixture.dates[args.date]?.[name];
      const text = result === undefined || result === null ? 'No data found' : JSON.stringify(result);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text }] } }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    googleOut: JSON.stringify(fixture.google_weight_cli),
  };
}

test('static ownership boundary: trusted health scripts never reference meals.db; workspace meal scripts never reference health.db', () => {
  assert.deepEqual([...HEALTH_DOMAIN_TABLES], ['daily', 'exercise_sets', 'observations', 'sync_runs', 'sync_state', 'workouts']);
  assert.deepEqual([...MEAL_DOMAIN_TABLES], ['api_cache', 'food_versions', 'foods', 'meal_items', 'meals', 'nutrition_notes', 'nutrition_totals']);
  for (const rel of ['sync.mjs', 'sync-sets.mjs', 'import-weight.mjs']) {
    const src = fs.readFileSync(path.join(TRUSTED_DIR, rel), 'utf8');
    assert.doesNotMatch(src, /meals\.db/, rel);
    assert.doesNotMatch(src, /nutrition_totals|meal_items|food_versions/, rel);
    assert.doesNotMatch(src, /process\.env\.(HEALTH_DB|GARMIN_MCP_URL)/, rel);
    assert.match(src, /FITNESS_DB_PATH/, rel);
  }
  const trustedLib = fs.readFileSync(path.join(TRUSTED_DIR, 'lib/trusted.mjs'), 'utf8');
  assert.doesNotMatch(trustedLib, /process\.env\.(HEALTH_DB|GARMIN_MCP_URL)/);
  assert.match(trustedLib, /FITNESS_DB_PATH = '\/opt\/openclaw-fitness-data\/health\.db'/);
  for (const rel of [
    'remaining.mjs',
    'workspace/skills/food-lookup/scripts/food.mjs',
    'workspace/skills/food-lookup/scripts/import-history.mjs',
  ]) {
    const src = fs.readFileSync(path.join(TRUSTED_DIR, rel), 'utf8');
    assert.doesNotMatch(src, /health\.db/, rel);
    assert.doesNotMatch(src, /process\.env\.HEALTH_DB/, rel);
    assert.match(src, /meals\.db/, rel);
  }
  const remainingSrc = fs.readFileSync(path.join(TRUSTED_DIR, 'remaining.mjs'), 'utf8');
  assert.match(remainingSrc, /new URL\('\.\.\/data\/meals\.db', import\.meta\.url\)/);
  const foodSrc = fs.readFileSync(path.join(TRUSTED_DIR, 'workspace/skills/food-lookup/scripts/food.mjs'), 'utf8');
  assert.match(foodSrc, /new URL\('\.\.\/\.\.\/\.\.\/data\/meals\.db', import\.meta\.url\)/);
  assert.match(foodSrc, /kcal_min REAL, kcal_max REAL/);
  assert.match(foodSrc, /ALTER TABLE meal_items ADD COLUMN kcal_min REAL/);
});

test('remaining.mjs: schema variants, original parity on canonical ranges, kcal fallback and timezone boundaries', (t) => {
  const dir = makeTempDir(t);
  // Canonical fixture copy for the original script (original expects ../data/health.db).
  const fixture = path.join(dir, 'fixture');
  fs.mkdirSync(path.join(fixture, 'scripts'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(fixture, 'data'), { recursive: true, mode: 0o700 });
  const originalCopy = path.join(fixture, 'scripts/remaining.mjs');
  fs.copyFileSync(ORIGINAL_REMAINING, originalCopy);
  const canonicalDb = path.join(fixture, 'data/health.db');
  createMealOnlyDb(canonicalDb, 'canonical', [
    { id: 'a1', protein_g: 30.25, kcal: 500, kcal_min: 500, kcal_max: 600 },
    { id: 'a2', protein_g: 55, kcal: 980, kcal_min: 910.4, kcal_max: 1050.6 },
  ]);
  for (const date of ['2026-01-15', '2026-01-19']) {
    const orig = runNode([originalCopy, date]);
    assert.equal(orig.status, 0, orig.stderr);
    assert.equal(computeRemainingLine({ dbPath: canonicalDb, dateArg: date }), orig.stdout.trim());
  }
  assert.equal(
    computeRemainingLine({ dbPath: canonicalDb, dateArg: '2026-01-15' }),
    'SO_FAR 85.3 g protein, 1531 kcal — still need 15 g protein, 370 kcal',
  );

  // kcal-only schema: original fails with missing kcal_min; proposed works using point kcal.
  const kcalOnlyDb = path.join(dir, 'kcal-only.db');
  createMealOnlyDb(kcalOnlyDb, 'kcal-only', [
    { id: 'k1', protein_g: 40.25, kcal: 550.4 },
    { id: 'k2', protein_g: 10, kcal: 100 },
  ]);
  const cols = new DatabaseSync(kcalOnlyDb, { readOnly: true });
  try {
    assert.equal(detectCalorieSchema(cols.prepare('PRAGMA table_info(meal_items)').all().map((r) => r.name)), 'kcal-only');
  } finally { cols.close(); }
  assert.equal(
    computeRemainingLine({ dbPath: kcalOnlyDb, dateArg: '2026-01-15' }),
    'SO_FAR 50.3 g protein, 650 kcal — still need 50 g protein, 1250 kcal',
  );
  const origOnKcalOnly = runNode([originalCopy, '2026-01-15'], {
    env: { ...process.env, TZ: 'UTC' },
  });
  // Original copy points at canonical fixture DB; run a copy with kcal-only data DB.
  const kcalRoot = path.join(dir, 'kcal-original');
  fs.mkdirSync(path.join(kcalRoot, 'scripts'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(kcalRoot, 'data'), { recursive: true, mode: 0o700 });
  fs.copyFileSync(ORIGINAL_REMAINING, path.join(kcalRoot, 'scripts/remaining.mjs'));
  fs.copyFileSync(kcalOnlyDb, path.join(kcalRoot, 'data/health.db'));
  const origKcal = runNode([path.join(kcalRoot, 'scripts/remaining.mjs'), '2026-01-15']);
  assert.notEqual(origKcal.status, 0);
  assert.match(origKcal.stderr, /kcal_min|no such column/i);
  void origOnKcalOnly;

  // range-with-kcal: canonical range rows unchanged; legacy point rows fall back explicitly.
  const mixedDb = path.join(dir, 'mixed.db');
  createMealOnlyDb(mixedDb, 'canonical', [
    { id: 'r1', protein_g: 20, kcal: 350, kcal_min: 300, kcal_max: 400 },
    { id: 'r2', protein_g: 10, kcal: 200, kcal_min: null, kcal_max: null },
  ]);
  const mixedCols = new DatabaseSync(mixedDb, { readOnly: true });
  try {
    assert.equal(detectCalorieSchema(mixedCols.prepare('PRAGMA table_info(meal_items)').all().map((r) => r.name)), 'range-with-kcal');
  } finally { mixedCols.close(); }
  assert.equal(
    computeRemainingLine({ dbPath: mixedDb, dateArg: '2026-01-15' }),
    'SO_FAR 30 g protein, 550 kcal — still need 70 g protein, 1350 kcal',
  );

  // range-only compatibility (old synthetic schema supporting existing tests).
  const rangeOnlyDb = path.join(dir, 'range-only.db');
  createMealOnlyDb(rangeOnlyDb, 'range-only', [{ id: 'o1', protein_g: 20, kcal_min: 300, kcal_max: 400 }]);
  assert.equal(
    computeRemainingLine({ dbPath: rangeOnlyDb, dateArg: '2026-01-15' }),
    'SO_FAR 20 g protein, 350 kcal — still need 80 g protein, 1550 kcal',
  );

  // Missing/unsupported schema variants fail predictably; symlink rejected.
  const badDb = path.join(dir, 'bad.db');
  const bad = openDb(badDb);
  bad.exec('CREATE TABLE meals (id TEXT PRIMARY KEY, local_date TEXT); CREATE TABLE meal_items (id TEXT PRIMARY KEY, meal_id TEXT, protein_g REAL, kcal_min REAL);');
  bad.close();
  assert.throws(() => computeRemainingLine({ dbPath: badDb, dateArg: '2026-01-15' }), /only one of kcal_min\/kcal_max/);
  const link = path.join(dir, 'meals-link.db');
  fs.symlinkSync(canonicalDb, link);
  assert.throws(() => computeRemainingLine({ dbPath: link, dateArg: '2026-01-15' }), /symlink rejected/);
  assert.throws(() => computeRemainingLine({ dbPath: path.join(dir, 'missing.db'), dateArg: '2026-01-15' }), /database file missing/);

  assert.equal(defaultManilaDate(() => new Date('2026-01-15T15:59:59Z')), '2026-01-15');
  assert.equal(defaultManilaDate(() => new Date('2026-01-15T16:00:00Z')), '2026-01-16');
  assert.equal(computeRemainingLine({ dbPath: canonicalDb, now: () => new Date('2026-01-15T15:59:59Z') }), computeRemainingLine({ dbPath: canonicalDb, dateArg: '2026-01-15' }));
});

test('workspace meal scripts: label history, offline meal logging, totals, legacy schema upgrade, import-history, correction', (t) => {
  const dir = makeTempDir(t);
  const ws = copyStagedWorkspace(t, dir);
  const food = path.join(ws, 'skills/food-lookup/scripts/food.mjs');
  const importHistory = path.join(ws, 'skills/food-lookup/scripts/import-history.mjs');
  const remaining = path.join(ws, 'scripts/remaining.mjs');
  const dbPath = path.join(ws, 'data/meals.db');

  let r = runNode([food, 'label', '--name', 'Synthetic Whey', '--brand', 'Test Brand', '--protein', '76', '--kcal', '380', '--carbs', '8', '--fat', '5']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /"created"/);
  assert.ok(fs.existsSync(dbPath));
  r = runNode([food, 'label', '--name', 'Synthetic Whey', '--brand', 'Test Brand', '--protein', '80', '--kcal', '390', '--carbs', '7', '--fat', '5']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /"updated"/);
  let db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(db.prepare('select count(*) n from foods where name=?').get('Synthetic Whey').n, 1);
  } finally { db.close(); }
  db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const f = db.prepare('select protein_g,kcal,verified from foods where name=?').get('Synthetic Whey');
    assert.equal(f.protein_g, 80);
    assert.equal(f.kcal, 390);
    assert.equal(f.verified, 1);
    const v = db.prepare('select protein_g,kcal from food_versions where food_id=(select id from foods where name=?)').all('Synthetic Whey');
    assert.equal(v.length, 1);
    assert.equal(v[0].protein_g, 76);
    const cols = db.prepare('PRAGMA table_info(meal_items)').all().map((x) => x.name);
    assert.ok(cols.includes('kcal_min') && cols.includes('kcal_max'));
  } finally { db.close(); }

  r = runNode([food, 'log', '50 g Synthetic Whey', '--meal', 'breakfast', '--date', '2026-01-15']);
  assert.equal(r.status, 0, r.stderr);
  const logged = JSON.parse(r.stdout);
  assert.equal(logged.logged, true);
  assert.equal(logged.totals.protein_g, 40);
  assert.equal(logged.totals.kcal, 195);
  db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const item = db.prepare('select kcal,kcal_min,kcal_max,protein_g from meal_items').get();
    assert.equal(item.kcal, 195);
    assert.equal(item.kcal_min, 195);
    assert.equal(item.kcal_max, 195);
    assert.equal(item.protein_g, 40);
  } finally { db.close(); }
  r = runNode([food, 'totals', '--date', '2026-01-15']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).protein_g, 40);
  assert.equal(JSON.parse(r.stdout).kcal, 195);
  r = runNode([remaining, '2026-01-15']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'SO_FAR 40 g protein, 195 kcal — still need 60 g protein, 1705 kcal');

  // Import-history into meals.db, idempotent repeat, range/null preservation.
  r = runNode([importHistory, path.join(FIXTURE_DIR, 'nutrition-import.csv')]);
  assert.equal(r.status, 0, r.stderr);
  const summary = JSON.parse(r.stdout);
  assert.equal(summary.foods, 3);
  assert.equal(summary.daily_totals, 1);
  assert.equal(summary.day_notes, 1);
  db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const imported = db.prepare("select protein_g,kcal,kcal_min,kcal_max from meal_items where ext_id='syn-food-1'").get();
    assert.equal(imported.protein_g, 9.6);
    assert.equal(imported.kcal, 280);
    assert.equal(imported.kcal_min, 280);
    assert.equal(imported.kcal_max, 300);
    const blank = db.prepare("select kcal,kcal_min,kcal_max from meal_items where ext_id='syn-food-2'").get();
    assert.equal(blank.kcal, null);
    assert.equal(blank.kcal_min, null);
    assert.equal(blank.kcal_max, null);
    assert.equal(db.prepare("select count(*) n from nutrition_totals where ext_id='syn-dt-1'").get().n, 1);
    assert.equal(db.prepare("select count(*) n from nutrition_notes where ext_id='syn-dn-1'").get().n, 1);
  } finally { db.close(); }
  const countsBefore = (() => {
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try { return ['meals', 'meal_items', 'nutrition_totals', 'nutrition_notes'].map((t) => ro.prepare(`select count(*) n from ${t}`).get().n); } finally { ro.close(); }
  })();
  r = runNode([importHistory, path.join(FIXTURE_DIR, 'nutrition-import.csv')]);
  assert.equal(r.status, 0, r.stderr);
  const countsAfter = (() => {
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try { return ['meals', 'meal_items', 'nutrition_totals', 'nutrition_notes'].map((t) => ro.prepare(`select count(*) n from ${t}`).get().n); } finally { ro.close(); }
  })();
  assert.deepEqual(countsAfter, countsBefore);

  // Simulated correction workflow: edit item and verify remaining calculation changes.
  db = new DatabaseSync(dbPath);
  db.prepare("update meal_items set grams=100, protein_g=80, kcal=390, kcal_min=390, kcal_max=390 where meal_id in (select id from meals where local_date='2026-01-15') and name='Synthetic Whey'").run();
  db.close();
  r = runNode([remaining, '2026-01-15']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^SO_FAR /);

  // Legacy kcal-only meal DB: additive column upgrade without rewriting old row; remaining fallback works.
  const dir2 = makeTempDir(t);
  const ws2 = copyStagedWorkspace(t, dir2);
  const legacyDb = path.join(ws2, 'data/meals.db');
  createMealOnlyDb(legacyDb, 'kcal-only', [{ id: 'old1', protein_g: 15, kcal: 300 }]);
  const beforeHash = sha256FileSync(legacyDb);
  r = runNode([path.join(ws2, 'skills/food-lookup/scripts/food.mjs'), 'totals', '--date', '2026-01-15']);
  assert.equal(r.status, 0, r.stderr);
  const cols2 = (() => { const ro = new DatabaseSync(legacyDb, { readOnly: true }); try { return ro.prepare('PRAGMA table_info(meal_items)').all().map((x) => x.name); } finally { ro.close(); } })();
  assert.ok(cols2.includes('kcal_min') && cols2.includes('kcal_max'));
  db = new DatabaseSync(legacyDb, { readOnly: true });
  try {
    const old = db.prepare("select protein_g,kcal,kcal_min,kcal_max from meal_items where id='old1'").get();
    assert.deepEqual({ ...old }, { protein_g: 15, kcal: 300, kcal_min: null, kcal_max: null });
  } finally { db.close(); }
  const remaining2 = path.join(ws2, 'scripts/remaining.mjs');
  r = runNode([remaining2, '2026-01-15']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'SO_FAR 15 g protein, 300 kcal — still need 85 g protein, 1600 kcal');
  void beforeHash;
});

test('health-domain import-weight works only on trusted health DB and preserves existing semantics', (t) => {
  const dir = makeTempDir(t);
  const healthDb = path.join(dir, 'health.db');
  const db = openDb(healthDb);
  db.exec(`
CREATE TABLE observations (id TEXT PRIMARY KEY, source TEXT, metric TEXT, observed_at TEXT, local_date TEXT, value REAL, unit TEXT, provisional INTEGER, raw TEXT, fetched_at TEXT);
CREATE TABLE daily (local_date TEXT, metric TEXT, source TEXT, value REAL, unit TEXT, provisional INTEGER, updated_at TEXT, PRIMARY KEY(local_date,metric,source));
`);
  db.close();
  const file = path.join(FIXTURE_DIR, 'weight-import.csv');
  const summary1 = runImportWeight({ dbPath: healthDb, file, now: () => new Date('2026-01-18T00:00:00Z') });
  assert.equal(summary1.weights, 2);
  assert.equal(summary1.body_fat, 1);
  assert.equal(summary1.skipped, 1);
  const before = (() => { const ro = new DatabaseSync(healthDb, { readOnly: true }); try { return ro.prepare('select count(*) n from observations').get().n; } finally { ro.close(); } })();
  const summary2 = runImportWeight({ dbPath: healthDb, file, now: () => new Date('2026-01-18T00:00:00Z') });
  assert.equal(summary2.weights, 2);
  const after = (() => { const ro = new DatabaseSync(healthDb, { readOnly: true }); try { return ro.prepare('select count(*) n from observations').get().n; } finally { ro.close(); } })();
  assert.equal(after, before);
  const dry = runImportWeight({ dbPath: healthDb, file, dryRun: true });
  assert.equal(dry.weights, 2);
  const ro = new DatabaseSync(healthDb, { readOnly: true });
  try {
    assert.equal(ro.prepare("select count(*) n from observations where source='reported'").get().n, 3);
    assert.equal(ro.prepare("select value from daily where metric='weight_kg' and local_date='2026-01-15'").get().value, 70.5);
  } finally { ro.close(); }
  const link = path.join(dir, 'health-link.db');
  fs.symlinkSync(healthDb, link);
  assert.throws(() => openTrustedDatabase(link, { readOnly: true }), /symlink rejected/);
  assert.throws(() => runImportWeight({ dbPath: link, file }), /symlink rejected/);
});

test('split migration: lossless separation, schema/index/defaults/meta preservation, page purge, idempotent repeat', async (t) => {
  const dir = makeTempDir(t);
  const source = path.join(dir, 'source-health.db');
  createCombinedSyntheticDb(source);
  const sourceHashBefore = sha256FileSync(source);
  const healthDir = path.join(dir, 'health-data');
  const mealsDir = path.join(dir, 'meals-data');
  fs.mkdirSync(healthDir, { mode: 0o700 });
  fs.mkdirSync(mealsDir, { mode: 0o700 });
  const healthDest = path.join(healthDir, 'health.db');
  const mealsDest = path.join(mealsDir, 'meals.db');
  const statePath = path.join(dir, 'state.json');

  const result = await migrateSplit({ sourcePath: source, healthDest, mealsDest, statePath });
  assert.equal(result.status, 'published');
  assert.equal(sha256FileSync(source), sourceHashBefore);
  assert.equal(result.health.tables.join(','), [...HEALTH_DOMAIN_TABLES].join(','));
  assert.equal(result.meals.tables.join(','), [...MEAL_DOMAIN_TABLES].join(','));

  // Table coverage, metadata, WAL, data digests vs source.
  for (const [dbPath, expectedTables, metadata] of [
    [healthDest, HEALTH_DOMAIN_TABLES, result.health.metadata],
    [mealsDest, MEAL_DOMAIN_TABLES, result.meals.metadata],
  ]) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
      assert.deepEqual(tables, [...expectedTables]);
      assert.equal(metadata.user_version, 7);
      assert.equal(metadata.application_id, 424242);
      assert.equal(String(db.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(), 'wal');
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
    } finally { db.close(); }
  }
  const srcRo = new DatabaseSync(source, { readOnly: true });
  try {
    for (const table of HEALTH_DOMAIN_TABLES) {
      const cand = new DatabaseSync(healthDest, { readOnly: true });
      try {
        assert.deepEqual(tableDigest(cand, table), tableDigest(srcRo, table), table);
      } finally { cand.close(); }
    }
    for (const table of MEAL_DOMAIN_TABLES) {
      const cand = new DatabaseSync(mealsDest, { readOnly: true });
      try {
        assert.deepEqual(tableDigest(cand, table), tableDigest(srcRo, table), table);
      } finally { cand.close(); }
    }
    const srcSchema = srcRo.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
    const healthSchema = new DatabaseSync(healthDest, { readOnly: true });
    const mealSchema = new DatabaseSync(mealsDest, { readOnly: true });
    try {
      const hObjs = healthSchema.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
      const mObjs = mealSchema.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
      assert.equal(hObjs.length + mObjs.length, srcSchema.length);
      assert.ok(!hObjs.some((o) => MEAL_DOMAIN_TABLES.includes(o.tbl_name)));
      assert.ok(!mObjs.some((o) => HEALTH_DOMAIN_TABLES.includes(o.tbl_name)));
    } finally { healthSchema.close(); mealSchema.close(); }
  } finally { srcRo.close(); }

  // VACUUM scrubbed opposite-domain marker pages from both files.
  const healthBytes = fs.readFileSync(healthDest);
  const mealBytes = fs.readFileSync(mealsDest);
  assert.equal(healthBytes.includes(Buffer.from('MEAL_DOMAIN_SECRET_MARKER')), false);
  assert.equal(mealBytes.includes(Buffer.from('HEALTH_DOMAIN_SECRET_MARKER')), false);
  assert.equal(healthBytes.includes(Buffer.from('HEALTH_DOMAIN_SECRET_MARKER')), true);
  assert.equal(mealBytes.includes(Buffer.from('MEAL_DOMAIN_SECRET_MARKER')), true);

  // Specific values/null/ranges/identifiers preserved.
  const hdb = new DatabaseSync(healthDest, { readOnly: true });
  const mdb = new DatabaseSync(mealsDest, { readOnly: true });
  try {
    assert.equal(hdb.prepare("select value from daily where local_date='2026-01-15'").get().value, 70.5);
    assert.equal(hdb.prepare("select local_date from observations where raw is null").get().local_date, '2026-01-14');
    assert.equal(hdb.prepare("select reviewed from exercise_sets where id='syn-workout-1:0'").get().reviewed, 1);
    const item = mdb.prepare("select kcal_min,kcal_max from meal_items where id='item-syn-1'").get();
    assert.equal(item.kcal_min, 180);
    assert.equal(item.kcal_max, 200);
    const legacy = mdb.prepare("select protein_g,kcal,kcal_min,kcal_max from meal_items where id='item-syn-2'").get();
    assert.deepEqual({ ...legacy }, { protein_g: 4.25, kcal: 100, kcal_min: null, kcal_max: null });
  } finally { hdb.close(); mdb.close(); }

  // Repeated migration into identical destinations is verified no-op; no duplicates.
  const beforeCounts = {
    h: (() => { const d = new DatabaseSync(healthDest, { readOnly: true }); try { return d.prepare('select count(*) n from observations').get().n; } finally { d.close(); } })(),
    m: (() => { const d = new DatabaseSync(mealsDest, { readOnly: true }); try { return d.prepare('select count(*) n from meal_items').get().n; } finally { d.close(); } })(),
  };
  const repeat = await migrateSplit({ sourcePath: source, healthDest, mealsDest, statePath: path.join(dir, 'state2.json') });
  assert.equal(repeat.status, 'already-migrated');
  assert.equal(repeat.changed, false);
  assert.equal((() => { const d = new DatabaseSync(healthDest, { readOnly: true }); try { return d.prepare('select count(*) n from observations').get().n; } finally { d.close(); } })(), beforeCounts.h);
  assert.equal((() => { const d = new DatabaseSync(mealsDest, { readOnly: true }); try { return d.prepare('select count(*) n from meal_items').get().n; } finally { d.close(); } })(), beforeCounts.m);
});

test('migration preserves same-domain FKs/triggers/views and rejects cross-domain objects/unknown tables', async (t) => {
  const dir = makeTempDir(t);
  const source = path.join(dir, 'extra-schema.db');
  let db = openDb(source);
  db.exec(`
PRAGMA foreign_keys = ON;
CREATE TABLE observations (id TEXT PRIMARY KEY, metric TEXT, value REAL);
CREATE TABLE daily (local_date TEXT, metric TEXT, observation_id TEXT REFERENCES observations(id), PRIMARY KEY(local_date,metric));
CREATE TABLE meals (id TEXT PRIMARY KEY, local_date TEXT, note TEXT);
CREATE TABLE meal_items (id TEXT PRIMARY KEY, meal_id TEXT NOT NULL REFERENCES meals(id), protein_g REAL, kcal REAL);
CREATE INDEX idx_meal_items_meal ON meal_items(meal_id);
CREATE VIEW health_obs_view AS SELECT metric, value FROM observations;
CREATE TRIGGER meal_note_touch AFTER INSERT ON meals BEGIN UPDATE meals SET note=note WHERE id=NEW.id; END;
INSERT INTO observations VALUES ('o1','weight',70);
INSERT INTO daily VALUES ('2026-01-15','weight','o1');
INSERT INTO meals VALUES ('m1','2026-01-15','synthetic');
INSERT INTO meal_items VALUES ('i1','m1',10,200);
`);
  db.close();
  const healthDest = path.join(dir, 'h/health.db');
  const mealsDest = path.join(dir, 'm/meals.db');
  fs.mkdirSync(path.dirname(healthDest), { mode: 0o700 });
  fs.mkdirSync(path.dirname(mealsDest), { mode: 0o700 });
  const res = await migrateSplit({ sourcePath: source, healthDest, mealsDest, statePath: path.join(dir, 's.json') });
  assert.equal(res.status, 'published');
  const h = new DatabaseSync(healthDest, { readOnly: true });
  const m = new DatabaseSync(mealsDest, { readOnly: true });
  try {
    assert.equal(h.prepare("select count(*) n from sqlite_schema where type='view' and name='health_obs_view'").get().n, 1);
    assert.equal(h.prepare("select count(*) n from sqlite_schema where type='trigger' and name='meal_note_touch'").get().n, 0);
    assert.equal(m.prepare("select count(*) n from sqlite_schema where type='trigger' and name='meal_note_touch'").get().n, 1);
    assert.equal(m.prepare("select count(*) n from sqlite_schema where type='view' and name='health_obs_view'").get().n, 0);
    assert.equal(m.prepare('PRAGMA foreign_key_list(meal_items)').all()[0].table, 'meals');
    assert.equal(h.prepare('PRAGMA foreign_key_list(daily)').all()[0].table, 'observations');
    assert.equal(m.prepare('PRAGMA foreign_key_check').all().length, 0);
    assert.equal(h.prepare('PRAGMA foreign_key_check').all().length, 0);
  } finally { h.close(); m.close(); }

  // Unknown table fails closed before publication.
  const unknown = path.join(dir, 'unknown.db');
  db = openDb(unknown);
  db.exec('CREATE TABLE observations (id TEXT PRIMARY KEY); CREATE TABLE mystery (x);');
  db.close();
  fs.mkdirSync(path.join(dir, 'uh'), { mode: 0o700 });
  fs.mkdirSync(path.join(dir, 'um'), { mode: 0o700 });
  await assert.rejects(() => migrateSplit({
    sourcePath: unknown,
    healthDest: path.join(dir, 'uh/health.db'),
    mealsDest: path.join(dir, 'um/meals.db'),
    statePath: path.join(dir, 'us.json'),
  }), /unknown source table/);
  assert.equal(fs.existsSync(path.join(dir, 'uh/health.db')), false);
  assert.equal(fs.existsSync(path.join(dir, 'um/meals.db')), false);

  // Cross-domain foreign key fails closed.
  const cross = path.join(dir, 'cross.db');
  db = openDb(cross);
  db.exec('CREATE TABLE observations (id TEXT PRIMARY KEY); CREATE TABLE meals (id TEXT PRIMARY KEY); CREATE TABLE meal_items (id TEXT PRIMARY KEY, meal_id TEXT REFERENCES meals(id), obs_id TEXT REFERENCES observations(id));');
  db.close();
  fs.mkdirSync(path.join(dir, 'ch'), { mode: 0o700 });
  fs.mkdirSync(path.join(dir, 'cm'), { mode: 0o700 });
  await assert.rejects(() => migrateSplit({
    sourcePath: cross,
    healthDest: path.join(dir, 'ch/health.db'),
    mealsDest: path.join(dir, 'cm/meals.db'),
    statePath: path.join(dir, 'cs.json'),
  }), /cross-domain foreign key/);

  // Cross-domain trigger fails closed.
  const crossTrigger = path.join(dir, 'cross-trigger.db');
  db = openDb(crossTrigger);
  db.exec(`CREATE TABLE observations (id TEXT PRIMARY KEY); CREATE TABLE meals (id TEXT PRIMARY KEY);
    CREATE TRIGGER bad_trg AFTER INSERT ON meals BEGIN INSERT INTO observations(id) VALUES (NEW.id); END;`);
  db.close();
  fs.mkdirSync(path.join(dir, 'th'), { mode: 0o700 });
  fs.mkdirSync(path.join(dir, 'tm'), { mode: 0o700 });
  await assert.rejects(() => migrateSplit({
    sourcePath: crossTrigger,
    healthDest: path.join(dir, 'th/health.db'),
    mealsDest: path.join(dir, 'tm/meals.db'),
    statePath: path.join(dir, 'ts.json'),
  }), /cross-domain trigger/);
});

test('migration WAL snapshot, interrupted publication recovery and partial rollback', async (t) => {
  const dir = makeTempDir(t);
  // WAL snapshot with active writer including committed uncheckpointed rows.
  const walSrc = path.join(dir, 'wal-live.db');
  const writer = new DatabaseSync(walSrc);
  writer.exec('PRAGMA journal_mode=WAL; CREATE TABLE observations (id TEXT PRIMARY KEY, value REAL); INSERT INTO observations VALUES (\'a\',1);');
  writer.prepare('INSERT INTO observations VALUES (?,?)').run('b', 2);
  assert.ok(fs.statSync(walSrc + '-wal').size > 0);
  const snap = path.join(dir, 'wal-snap.db');
  const meta = await createConsistentSnapshot(walSrc, snap);
  assert.equal(meta.user_version, 0);
  const snapRo = new DatabaseSync(snap, { readOnly: true });
  try { assert.equal(snapRo.prepare('SELECT count(*) n FROM observations').get().n, 2); } finally { snapRo.close(); }
  writer.close();

  // Interrupted after health publication -> resume completes.
  const source = path.join(dir, 'source.db');
  createCombinedSyntheticDb(source);
  const hDir = path.join(dir, 'h1'); const mDir = path.join(dir, 'm1');
  fs.mkdirSync(hDir, { mode: 0o700 }); fs.mkdirSync(mDir, { mode: 0o700 });
  const healthDest = path.join(hDir, 'health.db');
  const mealsDest = path.join(mDir, 'meals.db');
  const statePath = path.join(dir, 'resume-state.json');
  await assert.rejects(() => migrateSplit({
    sourcePath: source, healthDest, mealsDest, statePath, failAfter: 'health',
  }), /synthetic failure/);
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(state.stage, 'published-health');
  assert.equal(fs.existsSync(healthDest), true);
  assert.equal(fs.existsSync(mealsDest), false);
  assert.equal(fs.existsSync(state.meals_candidate), true);
  const resumed = recoverSplitMigration({ statePath, action: 'resume' });
  assert.equal(resumed.status, 'resumed-complete');
  assert.equal(fs.existsSync(mealsDest), true);
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).stage, 'completed');
  const cand = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const clsDb = new DatabaseSync(path.join(dir, 'snap-check.db'));
  clsDb.close();
  // Verify rows after resume.
  const mRo = new DatabaseSync(mealsDest, { readOnly: true });
  const hRo = new DatabaseSync(healthDest, { readOnly: true });
  try {
    assert.equal(mRo.prepare('select count(*) n from meal_items').get().n, 2);
    assert.equal(hRo.prepare('select count(*) n from observations').get().n, 2);
  } finally { mRo.close(); hRo.close(); }

  // Interrupted -> rollback removes only verified candidate-matching destination.
  const hDir2 = path.join(dir, 'h2'); const mDir2 = path.join(dir, 'm2');
  fs.mkdirSync(hDir2, { mode: 0o700 }); fs.mkdirSync(mDir2, { mode: 0o700 });
  const healthDest2 = path.join(hDir2, 'health.db');
  const mealsDest2 = path.join(mDir2, 'meals.db');
  const statePath2 = path.join(dir, 'rollback-state.json');
  await assert.rejects(() => migrateSplit({
    sourcePath: source, healthDest: healthDest2, mealsDest: mealsDest2, statePath: statePath2, failAfter: 'health',
  }), /synthetic failure/);
  const rollback = recoverSplitMigration({ statePath: statePath2, action: 'rollback' });
  assert.equal(rollback.status, 'rolled-back');
  assert.equal(fs.existsSync(healthDest2), false);
  assert.equal(fs.existsSync(mealsDest2), false);
  assert.equal(JSON.parse(fs.readFileSync(statePath2, 'utf8')).stage, 'rolled-back');

  // Partial rollback refuses/preserves a destination modified after publication.
  const hDir3 = path.join(dir, 'h3'); const mDir3 = path.join(dir, 'm3');
  fs.mkdirSync(hDir3, { mode: 0o700 }); fs.mkdirSync(mDir3, { mode: 0o700 });
  const healthDest3 = path.join(hDir3, 'health.db');
  const mealsDest3 = path.join(mDir3, 'meals.db');
  const statePath3 = path.join(dir, 'modified-state.json');
  await assert.rejects(() => migrateSplit({
    sourcePath: source, healthDest: healthDest3, mealsDest: mealsDest3, statePath: statePath3, failAfter: 'health',
  }), /synthetic failure/);
  const mod = new DatabaseSync(healthDest3);
  mod.prepare("INSERT INTO observations (id,source,metric,observed_at,local_date,value,unit,provisional,raw,fetched_at) VALUES ('new','reported','weight_kg','2026-01-16T07:00:00+08:00','2026-01-16',71,'kg',0,NULL,'2026-01-16T00:00:00.000Z')").run();
  mod.close();
  assert.throws(() => recoverSplitMigration({ statePath: statePath3, action: 'rollback' }), /destination changed/);
  assert.equal(fs.existsSync(healthDest3), true);
});

test('post-migration health writes are isolated from workspace meal DB; rollback merge preserves both updates and additive schema', async (t) => {
  const dir = makeTempDir(t);
  const source = path.join(dir, 'source.db');
  createCombinedSyntheticDb(source);
  const hDir = path.join(dir, 'health'); const mDir = path.join(dir, 'meals');
  fs.mkdirSync(hDir, { mode: 0o700 }); fs.mkdirSync(mDir, { mode: 0o700 });
  const healthDest = path.join(hDir, 'health.db');
  const mealsDest = path.join(mDir, 'meals.db');
  await migrateSplit({ sourcePath: source, healthDest, mealsDest, statePath: path.join(dir, 'state.json') });

  // Run trusted sync + sync-sets against migrated health DB.
  const mock = makeGarminSyncMock();
  const healthBefore = sha256FileSync(healthDest);
  const mealsBefore = sha256FileSync(mealsDest);
  const syncRes = await runSync({
    dbPath: healthDest,
    kind: 'morning',
    now: () => new Date('2026-01-15T09:00:00+08:00'),
    fetchImpl: mock.fetchImpl,
    execFileSyncImpl: () => mock.googleOut,
    env: { GARMIN_MCP_HTTP_TOKEN: 'synthetic' },
  });
  assert.equal(syncRes.errors.length, 0);
  assert.ok(syncRes.added > 0);
  const setsRes = await runSyncSets({
    dbPath: healthDest,
    daysArg: '30',
    nowMs: () => Date.parse('2026-01-15T09:00:00+08:00'),
    fetchImpl: mock.fetchImpl,
    env: { GARMIN_MCP_HTTP_TOKEN: 'synthetic' },
    error: () => {},
  });
  assert.equal(setsRes.noActivities, false);
  assert.ok(setsRes.sets >= 3);
  assert.equal(sha256FileSync(mealsDest), mealsBefore, 'health sync must not modify meal DB');

  // Workspace meal DB writes (food.mjs/import-history) must not change health DB.
  const ws = copyStagedWorkspace(t, dir);
  fs.copyFileSync(mealsDest, path.join(ws, 'data/meals.db'));
  const healthAfterSync = sha256FileSync(healthDest);
  let r = runNode([path.join(ws, 'skills/food-lookup/scripts/food.mjs'), 'label', '--name', 'Synthetic Bar', '--protein', '20', '--kcal', '200']);
  assert.equal(r.status, 0, r.stderr);
  r = runNode([path.join(ws, 'skills/food-lookup/scripts/food.mjs'), 'log', '100 g Synthetic Bar', '--date', '2026-01-16']);
  assert.equal(r.status, 0, r.stderr);
  r = runNode([path.join(ws, 'skills/food-lookup/scripts/import-history.mjs'), path.join(FIXTURE_DIR, 'nutrition-import.csv')]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(sha256FileSync(healthDest), healthAfterSync, 'meal DB writes must not modify authoritative health DB');
  void healthBefore;

  // Simulate post-migration legitimate updates in both DBs + additive meal column.
  const hdb = new DatabaseSync(healthDest);
  hdb.prepare("INSERT INTO observations (id,source,metric,observed_at,local_date,value,unit,provisional,raw,fetched_at) VALUES ('post-mig-obs','reported','weight_kg','2026-01-17T07:00:00+08:00','2026-01-17',72,'kg',0,NULL,'2026-01-17T00:00:00.000Z')").run();
  hdb.close();
  const mdb = new DatabaseSync(mealsDest);
  mdb.exec('ALTER TABLE meal_items ADD COLUMN post_migration_note TEXT');
  mdb.prepare("UPDATE meal_items SET post_migration_note='kept' WHERE id='item-syn-1'").run();
  mdb.prepare("INSERT INTO meals (id,eaten_at,local_date,label,note,created_at) VALUES ('post-mig-meal','2026-01-17T12:00:00+08:00','2026-01-17','lunch','post migration meal','2026-01-17T00:00:00.000Z')").run();
  mdb.prepare("INSERT INTO meal_items (id,meal_id,name,grams,protein_g,kcal,kcal_min,kcal_max,carbs_g,fat_g,source,confidence,food_id,created_at,post_migration_note) VALUES ('post-mig-item','post-mig-meal','Post Meal',100,25,400,380,420,30,10,'estimate','estimate',NULL,'2026-01-17T00:00:00.000Z','kept2')").run();
  mdb.close();

  const mergedPath = path.join(dir, 'workspace-health-merged.db');
  const merged = await mergeSplitDatabases({
    templatePath: source,
    healthPath: healthDest,
    mealsPath: mealsDest,
    outputPath: mergedPath,
  });
  assert.equal(merged.status, 'merged');
  assert.equal(merged.user_version, 7);
  assert.equal(merged.application_id, 424242);
  const mergedDb = new DatabaseSync(mergedPath, { readOnly: true });
  try {
    assert.equal(mergedDb.prepare("select value from observations where id='post-mig-obs'").get().value, 72);
    assert.equal(mergedDb.prepare("select count(*) n from meals where id='post-mig-meal'").get().n, 1);
    assert.equal(mergedDb.prepare("select post_migration_note from meal_items where id='item-syn-1'").get().post_migration_note, 'kept');
    assert.equal(mergedDb.prepare("select kcal_min,kcal_max from meal_items where id='post-mig-item'").get().kcal_min, 380);
    const cols = mergedDb.prepare('PRAGMA table_info(meal_items)').all().map((x) => x.name);
    assert.ok(cols.includes('post_migration_note'));
    assert.equal(mergedDb.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(mergedDb.prepare('PRAGMA foreign_key_check').all().length, 0);
  } finally { mergedDb.close(); }
});

test('schema metadata gate script reports only structural metadata on synthetic DB', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'metadata.db');
  const db = openDb(dbPath);
  db.exec(`PRAGMA user_version=9; PRAGMA application_id=1234;
    CREATE TABLE observations (id TEXT PRIMARY KEY, metric TEXT, value REAL);
    CREATE TABLE meals (id TEXT PRIMARY KEY, local_date TEXT, note TEXT);
    CREATE TABLE meal_items (id TEXT PRIMARY KEY, meal_id TEXT REFERENCES meals(id), protein_g REAL, kcal REAL, kcal_min REAL, kcal_max REAL);
    CREATE INDEX idx_meal_items_meal ON meal_items(meal_id);
    CREATE VIEW v_obs AS SELECT metric, value FROM observations;
    CREATE TRIGGER meal_note_touch AFTER INSERT ON meals BEGIN UPDATE meals SET note=note WHERE id=NEW.id; END;
    INSERT INTO observations VALUES ('syn1','secret_metric','999');
    INSERT INTO meals VALUES ('m1','2026-01-15','SECRET_ROW_MARKER');
    INSERT INTO meal_items VALUES ('i1','m1',12,300,280,320);`);
  db.close();
  const r = spawnSync('nu', [path.join(TRUSTED_DIR, 'migration/inspect-schema-metadata.nu'), dbPath], { encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.metadata.user_version, 9);
  assert.equal(out.metadata.application_id, 1234);
  assert.deepEqual([...out.tables].sort(), ['meal_items', 'meals', 'observations']);
  assert.ok(out.table_xinfo.some((c) => c.table_name === 'meal_items' && c.column_name === 'kcal_min' && c.dflt_value === null));
  assert.ok(out.foreign_keys.some((f) => f.table_name === 'meal_items' && f.referenced_table === 'meals'));
  assert.ok(out.indexes.some((i) => i.index_name === 'idx_meal_items_meal' && i.column_name === 'meal_id'));
  assert.ok(out.schema_objects.some((o) => o.type === 'view' && o.name === 'v_obs'));
  assert.ok(out.schema_objects.some((o) => o.type === 'trigger' && o.name === 'meal_note_touch'));
  assert.equal(r.stdout.includes('SECRET_ROW_MARKER'), false);
  assert.equal(r.stdout.includes('secret_metric'), false);
});

function makeSnapshotDirs(t, dir) {
  const staging = path.join(dir, 'operator-staging');
  const destDir = path.join(dir, 'workspace-data');
  fs.mkdirSync(staging, { mode: 0o700 });
  fs.mkdirSync(destDir, { mode: 0o700 });
  return {
    staging,
    destDir,
    dest: path.join(destDir, 'health-report.db'),
  };
}

test('report snapshot: minimal schema/exposure, metadata, no raw credentials/data or sidecars', async (t) => {
  const dir = makeTempDir(t);
  const source = path.join(dir, 'authoritative.db');
  createCombinedSyntheticDb(source);
  let db = new DatabaseSync(source);
  db.prepare("UPDATE sync_runs SET error='BEARER SECRET_TOKEN_ABC raw provider payload'").run();
  db.prepare("UPDATE sync_state SET note='HTTP 500 BEARER SECRET_TOKEN_ABC' WHERE metric='source:garmin'").run();
  db.close();
  const { staging, dest, destDir } = makeSnapshotDirs(t, dir);
  const statusPath = path.join(dir, 'publication-status.json');
  const fixedNow = () => new Date('2026-01-15T21:05:00+08:00');
  const res = await publishHealthReportSnapshot({
    sourceDbPath: source,
    destPath: dest,
    stagingDir: staging,
    statusPath,
    now: fixedNow,
  });
  assert.equal(res.metadata.schema, HEALTH_REPORT_SCHEMA);
  assert.equal(res.metadata.generated_at, '2026-01-15T13:05:00.000Z');
  assert.equal(res.metadata.coverage_start, '2026-01-15');
  assert.equal(res.metadata.coverage_end, '2026-01-15');
  assert.equal(res.metadata.latest_sync_status, 'ok');
  assert.equal(res.metadata.partial_sync, 'false');
  assert.equal(res.metadata.freshness_max_age_seconds, String(HEALTH_REPORT_MAX_AGE_MS / 1000));
  assert.equal(res.metadata.publication_status, 'complete');
  assert.equal(res.metadata.missing_source_tables, '');
  assert.equal(fs.statSync(dest).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(`${dest}-wal`), false);
  assert.equal(fs.existsSync(`${dest}-shm`), false);
  assert.equal(fs.existsSync(`${dest}-journal`), false);
  assert.equal(fs.readdirSync(destDir).join(','), 'health-report.db');

  db = new DatabaseSync(dest, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
    assert.deepEqual(tables, ['daily', 'exercise_sets', 'report_meta', 'sync_runs', 'sync_state']);
    for (const [table, cols] of Object.entries(REPORT_TABLE_COLUMNS)) {
      assert.deepEqual(db.prepare(`PRAGMA table_info("${table}")`).all().map((r) => r.name), cols, table);
    }
    assert.equal(String(db.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(), 'delete');
    const meta = Object.fromEntries(db.prepare('SELECT key,value FROM report_meta').all().map((r) => [r.key, r.value]));
    const counts = JSON.parse(meta.source_table_counts);
    assert.deepEqual(counts, { daily: 1, exercise_sets: 1, sync_runs: 1, sync_state: 1 });
    assert.equal(db.prepare('select state from sync_state').get().state, 'failed');
  } finally { db.close(); }

  const bytes = fs.readFileSync(dest);
  for (const marker of [
    'HEALTH_DOMAIN_SECRET_MARKER',
    'MEAL_DOMAIN_SECRET_MARKER',
    'BEARER SECRET_TOKEN_ABC',
    'raw provider payload',
  ]) {
    assert.equal(bytes.includes(Buffer.from(marker)), false, `snapshot leaked marker: ${marker}`);
  }
  const status = readPublicationStatus(statusPath);
  assert.equal(status.last_status, 'published');
  assert.equal(status.error, null);
  assert.equal(status.last_published_at, res.metadata.generated_at);
  assert.equal(JSON.stringify(status).includes('SECRET_TOKEN'), false);

  // Freshness/inspection states.
  assert.equal(inspectHealthReportSnapshot({ reportPath: dest, now: fixedNow }).status, 'current');
  assert.equal(inspectHealthReportSnapshot({
    reportPath: dest,
    now: () => new Date(fixedNow().getTime() + 60 * 60 * 1000),
  }).status, 'current');
  assert.equal(inspectHealthReportSnapshot({
    reportPath: dest,
    now: () => new Date(fixedNow().getTime() + HEALTH_REPORT_MAX_AGE_MS + 1000),
  }).status, 'stale');
  assert.equal(inspectHealthReportSnapshot({
    reportPath: path.join(dir, 'missing-report.db'), now: fixedNow,
  }).status, 'missing');
});

test('report snapshot: partial sync metadata, missing source tables, and no error text leak', async (t) => {
  const dir = makeTempDir(t);
  const source = path.join(dir, 'authoritative.db');
  createCombinedSyntheticDb(source);
  const db = new DatabaseSync(source);
  db.exec('DROP TABLE exercise_sets');
  db.prepare(`INSERT INTO sync_runs (run_at,kind,status,added,updated,workouts_added,window_start,window_end,error)
    VALUES (?,?,?,?,?,?,?,?,?)`).run('2026-01-15T13:00:00.000Z', 'evening', 'partial', 2, 1, 0, '2026-01-01', '2026-01-15',
    'sleep:2026-01-15: BEARER SECRET_TOKEN_PARTIAL');
  db.prepare(`INSERT INTO sync_state (metric,last_success,last_attempt,consecutive_failures,note)
    VALUES (?,?,?,?,?) ON CONFLICT(metric) DO UPDATE SET last_success=NULL,last_attempt=excluded.last_attempt,consecutive_failures=1,note=excluded.note`)
    .run('source:garmin', null, '2026-01-15T13:00:00.000Z', 1, 'HTTP 502 BEARER SECRET_TOKEN_PARTIAL');
  db.close();
  const { staging, dest } = makeSnapshotDirs(t, dir);
  const res = await publishHealthReportSnapshot({
    sourceDbPath: source,
    destPath: dest,
    stagingDir: staging,
    now: () => new Date('2026-01-15T21:10:00+08:00'),
  });
  assert.equal(res.metadata.latest_sync_status, 'partial');
  assert.equal(res.metadata.partial_sync, 'true');
  assert.equal(res.metadata.missing_source_tables, 'exercise_sets');
  const inspected = inspectHealthReportSnapshot({
    reportPath: dest, now: () => new Date('2026-01-15T21:10:00+08:00'),
  });
  assert.equal(inspected.status, 'current');
  assert.equal(inspected.partial, true);
  assert.equal(inspected.sync_status, 'partial');
  const ro = new DatabaseSync(dest, { readOnly: true });
  try {
    const runs = ro.prepare('select status,has_error from sync_runs order by run_at').all();
    assert.equal(runs.at(-1).status, 'partial');
    assert.equal(runs.at(-1).has_error, 1);
    const states = Object.fromEntries(ro.prepare('select metric,state from sync_state').all().map((r) => [r.metric, r.state]));
    assert.equal(states['source:garmin'], 'failed');
  } finally { ro.close(); }
  const bytes = fs.readFileSync(dest);
  assert.equal(bytes.includes(Buffer.from('SECRET_TOKEN_PARTIAL')), false);
});

test('report snapshot: consistent read transaction during concurrent synthetic sync writes', async (t) => {
  const dir = makeTempDir(t);
  const source = path.join(dir, 'authoritative.db');
  createCombinedSyntheticDb(source);
  const { staging, dest } = makeSnapshotDirs(t, dir);
  const writer = new DatabaseSync(source);
  try {
    writer.exec('BEGIN IMMEDIATE');
    writer.prepare("UPDATE daily SET value=79.9 WHERE local_date='2026-01-15'").run();
    // Uncommitted update must not appear in snapshot.
    await publishHealthReportSnapshot({
      sourceDbPath: source,
      destPath: dest,
      stagingDir: staging,
      now: () => new Date('2026-01-15T21:15:00+08:00'),
    });
    let ro = new DatabaseSync(dest, { readOnly: true });
    try {
      assert.equal(ro.prepare("select value from daily where local_date='2026-01-15'").get().value, 70.5);
    } finally { ro.close(); }
    writer.exec('COMMIT');
    await publishHealthReportSnapshot({
      sourceDbPath: source,
      destPath: dest,
      stagingDir: staging,
      now: () => new Date('2026-01-15T21:16:00+08:00'),
    });
    ro = new DatabaseSync(dest, { readOnly: true });
    try {
      assert.equal(ro.prepare("select value from daily where local_date='2026-01-15'").get().value, 79.9);
    } finally { ro.close(); }
  } finally {
    writer.close();
  }
});

test('report snapshot: interrupted publication preserves prior snapshot/status; concurrent readers stay consistent', async (t) => {
  const dir = makeTempDir(t);
  const source = path.join(dir, 'authoritative.db');
  createCombinedSyntheticDb(source);
  const { staging, dest, destDir } = makeSnapshotDirs(t, dir);
  const statusPath = path.join(dir, 'status.json');
  await publishHealthReportSnapshot({
    sourceDbPath: source,
    destPath: dest,
    stagingDir: staging,
    statusPath,
    now: () => new Date('2026-01-15T21:05:00+08:00'),
  });
  const previousBytes = fs.readFileSync(dest);
  const previousHash = sha256FileSync(dest);
  const oldReader = new DatabaseSync(dest, { readOnly: true });
  let newNow;
  try {
    await assert.rejects(() => publishHealthReportSnapshot({
      sourceDbPath: source,
      destPath: dest,
      stagingDir: staging,
      statusPath,
      now: () => new Date('2026-01-15T21:20:00+08:00'),
      testHooks: { beforeRename: () => { throw new Error('synthetic interrupted publication'); } },
    }), /synthetic interrupted publication/);
    assert.equal(sha256FileSync(dest), previousHash);
    assert.deepEqual(fs.readFileSync(dest), previousBytes);
    assert.equal(fs.readdirSync(destDir).filter((n) => n.includes('.pub-')).length, 0);
    const failedStatus = readPublicationStatus(statusPath);
    assert.equal(failedStatus.last_status, 'failed');
    assert.equal(failedStatus.last_published_at, '2026-01-15T13:05:00.000Z');
    assert.match(failedStatus.error.code, /REPORT_SNAPSHOT_FAILED|synthetic_interrupted/);
    assert.equal(JSON.stringify(failedStatus).includes('SECRET_TOKEN'), false);
    // Old reader still sees old snapshot while replacement succeeds.
    assert.equal(oldReader.prepare('select value from report_meta where key=?').get('generated_at').value, '2026-01-15T13:05:00.000Z');
    newNow = () => new Date('2026-01-15T21:25:00+08:00');
    await publishHealthReportSnapshot({
      sourceDbPath: source,
      destPath: dest,
      stagingDir: staging,
      statusPath,
      now: newNow,
    });
    assert.equal(oldReader.prepare('select value from report_meta where key=?').get('generated_at').value, '2026-01-15T13:05:00.000Z');
    const newReader = new DatabaseSync(dest, { readOnly: true });
    try {
      assert.equal(newReader.prepare('select value from report_meta where key=?').get('generated_at').value, '2026-01-15T13:25:00.000Z');
    } finally { newReader.close(); }
    assert.equal(readPublicationStatus(statusPath).last_status, 'published');
  } finally {
    oldReader.close();
  }
});

test('report snapshot publication rejects symlink/hardlink/special/path-traversal/parent substitution/oversize', async (t) => {
  const dir = makeTempDir(t);
  const source = path.join(dir, 'authoritative.db');
  createCombinedSyntheticDb(source);
  const { staging, dest, destDir } = makeSnapshotDirs(t, dir);

  // Symlink destination.
  const target = path.join(dir, 'symlink-target.txt');
  fs.writeFileSync(target, 'do-not-touch');
  const symDest = path.join(destDir, 'symlink.db');
  fs.symlinkSync(target, symDest);
  assert.throws(() => secureAtomicPublishFile({ destPath: symDest, bytes: Buffer.from('new') }), /symlink destination rejected/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'do-not-touch');

  // Hardlink destination.
  const hardTarget = path.join(dir, 'hardlink-target.txt');
  fs.writeFileSync(hardTarget, 'hard-target');
  const hardDest = path.join(destDir, 'hardlink.db');
  fs.linkSync(hardTarget, hardDest);
  assert.throws(() => secureAtomicPublishFile({ destPath: hardDest, bytes: Buffer.from('new') }), /hard-linked destination rejected/);
  assert.equal(fs.readFileSync(hardTarget, 'utf8'), 'hard-target');

  // Special file destination (FIFO) when mkfifo is available.
  const mkfifo = spawnSync('mkfifo', [path.join(destDir, 'fifo.db')], { encoding: 'utf8' });
  if (mkfifo.status === 0) {
    assert.throws(() => secureAtomicPublishFile({
      destPath: path.join(destDir, 'fifo.db'), bytes: Buffer.from('new'),
    }), /special-file destination rejected/);
  }

  // Symlinked parent component.
  const realParent = path.join(dir, 'real-parent');
  fs.mkdirSync(realParent, { mode: 0o700 });
  const linkParent = path.join(dir, 'link-parent');
  fs.symlinkSync(realParent, linkParent);
  assert.throws(() => secureAtomicPublishFile({
    destPath: path.join(linkParent, 'report.db'), bytes: Buffer.from('new'),
  }), /directory path rejected at component/);
  assert.equal(fs.existsSync(path.join(realParent, 'report.db')), false);

  // Path traversal / relative path.
  assert.throws(() => secureAtomicPublishFile({
    destPath: `${destDir}/../escape.db`, bytes: Buffer.from('new'),
  }), /path traversal rejected/);
  assert.throws(() => secureAtomicPublishFile({
    destPath: 'relative/report.db', bytes: Buffer.from('new'),
  }), /must be absolute/);
  assert.equal(fs.existsSync(path.join(dir, 'escape.db')), false);

  // Parent-directory replacement race: hook renames parent and recreates it.
  const raceParent = path.join(dir, 'race-parent');
  fs.mkdirSync(raceParent, { mode: 0o700 });
  const movedParent = path.join(dir, 'race-parent-moved');
  assert.throws(() => secureAtomicPublishFile({
    destPath: path.join(raceParent, 'report.db'),
    bytes: Buffer.from('race-bytes'),
    testHooks: {
      beforeRename: () => {
        fs.renameSync(raceParent, movedParent);
        fs.mkdirSync(raceParent, { mode: 0o700 });
      },
    },
  }), /parent directory replaced/);
  assert.equal(fs.existsSync(path.join(raceParent, 'report.db')), false);
  assert.equal(fs.existsSync(path.join(movedParent, 'report.db')), false);

  // Oversized snapshot rejected while preserving previous valid snapshot.
  await publishHealthReportSnapshot({
    sourceDbPath: source, destPath: dest, stagingDir: staging,
    now: () => new Date('2026-01-15T21:05:00+08:00'),
  });
  const oldHash = sha256FileSync(dest);
  const statusPath = path.join(dir, 'oversize-status.json');
  await assert.rejects(() => publishHealthReportSnapshot({
    sourceDbPath: source, destPath: dest, stagingDir: staging,
    statusPath,
    maxBytes: 256,
    now: () => new Date('2026-01-15T21:06:00+08:00'),
  }), /exceeds size limit|size limit/);
  assert.equal(sha256FileSync(dest), oldHash);
  assert.equal(readPublicationStatus(statusPath).last_status, 'failed');
});

test('report snapshot tampering cannot alter authoritative source and republish repairs snapshot', async (t) => {
  const dir = makeTempDir(t);
  const source = path.join(dir, 'authoritative.db');
  createCombinedSyntheticDb(source);
  const { staging, dest } = makeSnapshotDirs(t, dir);
  const sourceHashBefore = sha256FileSync(source);
  await publishHealthReportSnapshot({
    sourceDbPath: source, destPath: dest, stagingDir: staging,
    now: () => new Date('2026-01-15T21:05:00+08:00'),
  });
  assert.equal(sha256FileSync(source), sourceHashBefore);
  const tamper = new DatabaseSync(dest);
  tamper.prepare("UPDATE daily SET value=999 WHERE local_date='2026-01-15'").run();
  tamper.prepare("DELETE FROM exercise_sets").run();
  tamper.close();
  assert.equal(sha256FileSync(source), sourceHashBefore);
  const sourceRo = new DatabaseSync(source, { readOnly: true });
  try {
    assert.equal(sourceRo.prepare("select value from daily where local_date='2026-01-15'").get().value, 70.5);
    assert.equal(sourceRo.prepare('select count(*) n from exercise_sets').get().n, 1);
  } finally { sourceRo.close(); }
  // Count metadata mismatch detects this tampering as invalid; republish repairs it.
  assert.equal(inspectHealthReportSnapshot({ reportPath: dest, now: () => new Date('2026-01-15T21:10:00+08:00') }).status, 'invalid');
  await publishHealthReportSnapshot({
    sourceDbPath: source, destPath: dest, stagingDir: staging,
    now: () => new Date('2026-01-15T21:20:00+08:00'),
  });
  const repaired = new DatabaseSync(dest, { readOnly: true });
  try {
    assert.equal(repaired.prepare("select value from daily where local_date='2026-01-15'").get().value, 70.5);
    assert.equal(repaired.prepare('select count(*) n from exercise_sets').get().n, 1);
  } finally { repaired.close(); }

  // Corrupt/incompatible states.
  const corrupt = path.join(dir, 'corrupt.db');
  fs.writeFileSync(corrupt, 'not sqlite');
  assert.equal(inspectHealthReportSnapshot({ reportPath: corrupt, now: () => new Date() }).status, 'invalid');
  const incompatible = path.join(dir, 'incompatible.db');
  const db = new DatabaseSync(incompatible);
  db.exec('CREATE TABLE report_meta (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE wrong (x)');
  db.close();
  assert.equal(inspectHealthReportSnapshot({ reportPath: incompatible, now: () => new Date() }).status, 'incompatible');
  assert.equal(sanitizeDiagnostic(new Error('Bearer SECRET_TOKEN_X\nline2')).includes('SECRET_TOKEN_X'), false);
});

test('combined reporting parity: original single DB vs health-report snapshot + meals DB, with missing/stale behavior', async (t) => {
  const dir = makeTempDir(t);
  const source = path.join(dir, 'combined.db');
  createCombinedSyntheticDb(source);
  // Add a second nutrition_totals row to compare meal DB query.
  let db = new DatabaseSync(source);
  db.prepare(`INSERT INTO nutrition_totals (ext_id,local_date,kind,meal,protein_g,kcal_min,kcal_max,carbs_g,fat_g,status,day_status,note,source,imported_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('syn-total-2', '2026-01-14', 'day', 'ALL', 40.5, 900, 1100, 120, 35, 'estimated', 'complete', 'synthetic', 'test', '2026-01-14T00:00:00.000Z');
  db.close();
  const hDir = path.join(dir, 'health');
  const mDir = path.join(dir, 'meals');
  const rDir = path.join(dir, 'report');
  fs.mkdirSync(hDir, { mode: 0o700 }); fs.mkdirSync(mDir, { mode: 0o700 }); fs.mkdirSync(rDir, { mode: 0o700 });
  await migrateSplit({
    sourcePath: source,
    healthDest: path.join(hDir, 'health.db'),
    mealsDest: path.join(mDir, 'meals.db'),
    statePath: path.join(dir, 'split-state.json'),
  });
  const reportPath = path.join(rDir, 'health-report.db');
  await publishHealthReportSnapshot({
    sourceDbPath: path.join(hDir, 'health.db'),
    destPath: reportPath,
    stagingDir: rDir,
    now: () => new Date('2026-01-15T21:30:00+08:00'),
  });
  const mealsPath = path.join(mDir, 'meals.db');

  const orig = new DatabaseSync(source, { readOnly: true });
  const report = new DatabaseSync(reportPath, { readOnly: true });
  const meals = new DatabaseSync(mealsPath, { readOnly: true });
  try {
    const dailySql = `SELECT local_date, metric, source, value, unit, provisional FROM daily
      WHERE local_date BETWEEN ? AND ? ORDER BY local_date, metric, source`;
    assert.deepEqual(report.prepare(dailySql).all('2026-01-14', '2026-01-16'),
      orig.prepare(dailySql).all('2026-01-14', '2026-01-16'));
    const runsSql = `SELECT run_at, kind, status, added, updated, workouts_added, window_start, window_end,
      CASE WHEN error IS NOT NULL AND error <> '' THEN 1 ELSE 0 END AS has_error FROM sync_runs ORDER BY run_at, id`;
    assert.deepEqual(report.prepare('SELECT run_at, kind, status, added, updated, workouts_added, window_start, window_end, has_error FROM sync_runs ORDER BY run_at').all(),
      orig.prepare(runsSql).all());
    const stateSql = `SELECT metric, last_success, last_attempt, consecutive_failures,
      CASE WHEN note='ok' THEN 'ok' WHEN note='source had failures' THEN 'source_failed' ELSE 'failed' END AS state
      FROM sync_state ORDER BY metric`;
    assert.deepEqual(report.prepare('SELECT metric, last_success, last_attempt, consecutive_failures, state FROM sync_state ORDER BY metric').all(),
      orig.prepare(stateSql).all());
    const setsSql = `SELECT activity_id, local_date, activity_name, exercise, set_index, reps, weight_kg, duration_s, rest_s, reviewed
      FROM exercise_sets WHERE local_date BETWEEN ? AND ? ORDER BY local_date, activity_id, set_index`;
    assert.deepEqual(report.prepare(setsSql).all('2026-01-14', '2026-01-16'),
      orig.prepare(setsSql).all('2026-01-14', '2026-01-16'));
    const nutritionSql = `SELECT local_date, kind, protein_g, kcal_min, kcal_max, carbs_g, fat_g
      FROM nutrition_totals WHERE local_date BETWEEN ? AND ? ORDER BY local_date, kind`;
    assert.deepEqual(meals.prepare(nutritionSql).all('2026-01-14', '2026-01-16'),
      orig.prepare(nutritionSql).all('2026-01-14', '2026-01-16'));
    // Combined reporting aggregation uses both databases without ATTACH.
    const reportWeight = report.prepare("SELECT round(avg(value),2) avg FROM daily WHERE metric='synthetic_metric' AND local_date BETWEEN '2026-01-14' AND '2026-01-15'").get().avg;
    const reportProtein = meals.prepare("SELECT round(sum(protein_g),1) total FROM nutrition_totals WHERE kind='day' AND local_date BETWEEN '2026-01-14' AND '2026-01-15'").get().total;
    const origWeight = orig.prepare("SELECT round(avg(value),2) avg FROM daily WHERE metric='synthetic_metric' AND local_date BETWEEN '2026-01-14' AND '2026-01-15'").get().avg;
    const origProtein = orig.prepare("SELECT round(sum(protein_g),1) total FROM nutrition_totals WHERE kind='day' AND local_date BETWEEN '2026-01-14' AND '2026-01-15'").get().total;
    assert.equal(reportWeight, origWeight);
    assert.equal(reportProtein, origProtein);
  } finally { orig.close(); report.close(); meals.close(); }

  // Missing snapshot does not prevent nutrition DB access; stale is identified.
  assert.equal(inspectHealthReportSnapshot({ reportPath: path.join(dir, 'no-snapshot.db'), now: () => new Date('2026-01-15T21:30:00+08:00') }).status, 'missing');
  assert.equal(inspectHealthReportSnapshot({
    reportPath, now: () => new Date(Date.parse('2026-01-15T21:30:00+08:00') + HEALTH_REPORT_MAX_AGE_MS + 1000),
  }).status, 'stale');
  const mealsRo = new DatabaseSync(mealsPath, { readOnly: true });
  try {
    assert.equal(mealsRo.prepare('select count(*) n from nutrition_totals').get().n, 2);
  } finally { mealsRo.close(); }

  // Snapshot builder has no network/API calls.
  const snapshotSource = fs.readFileSync(path.join(TRUSTED_DIR, 'health-report-snapshot.mjs'), 'utf8');
  assert.doesNotMatch(snapshotSource, /\bfetch\s*\(/);
  assert.doesNotMatch(snapshotSource, /https?:\/\//);
});
