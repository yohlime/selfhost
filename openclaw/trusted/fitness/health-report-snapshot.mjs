#!/usr/bin/env node
/**
 * Minimal non-authoritative health reporting snapshot publication.
 *
 * Source of truth remains /opt/openclaw-fitness-data/health.db. This module
 * reads the four report-needed source tables inside one read-only transaction
 * and publishes a self-contained SQLite derivative to the Fitness workspace:
 *   daily, sync_runs, sync_state, exercise_sets + report_meta.
 *
 * Excludes observations, workouts, raw payloads, tokens, sync error text and
 * unrelated identifiers. Publication uses an operator staging directory and
 * pinned-directory atomic publication against symlink/hardlink/parent races.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  FITNESS_DATA_DIR,
  FITNESS_DB_PATH,
  HEALTH_REPORT_DB_PATH,
  HEALTH_REPORT_MAX_AGE_MS,
  HEALTH_REPORT_SCHEMA,
  HEALTH_REPORT_STATUS_PATH,
  MAX_HEALTH_REPORT_BYTES,
  assertRealDirectory,
  assertRegularFileOrAbsent,
  atomicPublishFile,
  readBoundedRegularFile,
  secureAtomicPublishFile,
} from './lib/trusted.mjs';

export const REPORT_STATUS_SCHEMA = 'openclaw.health-report-publication.v1';
export const REPORT_SOURCE_TABLES = Object.freeze(['daily', 'exercise_sets', 'sync_runs', 'sync_state']);
export const REPORT_TABLE_COLUMNS = Object.freeze({
  daily: ['local_date', 'metric', 'source', 'value', 'unit', 'provisional'],
  exercise_sets: ['activity_id', 'local_date', 'activity_name', 'exercise', 'set_index', 'reps', 'weight_kg', 'duration_s', 'rest_s', 'reviewed'],
  sync_runs: ['run_at', 'kind', 'status', 'added', 'updated', 'workouts_added', 'window_start', 'window_end', 'has_error'],
  sync_state: ['metric', 'last_success', 'last_attempt', 'consecutive_failures', 'state'],
});
const REQUIRED_META_KEYS = [
  'schema',
  'generated_at',
  'coverage_start',
  'coverage_end',
  'last_sync_success_at',
  'latest_sync_run_at',
  'latest_sync_status',
  'partial_sync',
  'source_tables',
  'source_table_counts',
  'missing_source_tables',
  'freshness_max_age_seconds',
  'publication_status',
];

export function sanitizeDiagnostic(value) {
  let s = String(value?.message || value || '');
  s = s.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  s = s.replace(/\b(bearer|token|api[_-]?key|secret|password)\s*[:=]?\s*\S+/gi, '$1 [redacted]');
  s = s.replace(/\s+/g, ' ').trim();
  return s.slice(0, 240);
}

function errorCode(err) {
  if (err && typeof err.code === 'string' && /^[A-Z0-9_]+$/.test(err.code)) return err.code;
  return 'REPORT_SNAPSHOT_FAILED';
}

function tableExists(db, table) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table));
}

function readSourceRecords(sourceDbPath) {
  const normalized = path.resolve(sourceDbPath);
  assertRealDirectory(path.dirname(normalized));
  const st = assertRegularFileOrAbsent(normalized);
  if (!st) throw new Error(`source database missing: ${normalized}`);
  const db = new DatabaseSync(normalized, { readOnly: true, timeout: 5000 });
  try {
    db.exec('BEGIN');
    try {
      const missing = [];
      const present = (name) => {
        const ok = tableExists(db, name);
        if (!ok) missing.push(name);
        return ok;
      };
      const daily = present('daily')
        ? db.prepare(`SELECT local_date, metric, source, value, unit, provisional
            FROM daily ORDER BY local_date, metric, source`).all()
        : [];
      const exerciseSets = present('exercise_sets')
        ? db.prepare(`SELECT activity_id, local_date, activity_name, exercise, set_index,
              reps, weight_kg, duration_s, rest_s, reviewed
            FROM exercise_sets ORDER BY local_date, activity_id, set_index`).all()
        : [];
      const syncRuns = present('sync_runs')
        ? db.prepare(`SELECT run_at, kind, status, added, updated, workouts_added,
              window_start, window_end,
              CASE WHEN error IS NOT NULL AND error <> '' THEN 1 ELSE 0 END AS has_error
            FROM sync_runs ORDER BY run_at, id`).all()
        : [];
      const syncState = present('sync_state')
        ? db.prepare(`SELECT metric, last_success, last_attempt, consecutive_failures,
              CASE
                WHEN note = 'ok' THEN 'ok'
                WHEN note = 'source had failures' THEN 'source_failed'
                ELSE 'failed'
              END AS state
            FROM sync_state ORDER BY metric`).all()
        : [];
      db.exec('COMMIT');
      return { daily, exerciseSets, syncRuns, syncState, missing };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
}

function latestTimestamp(values) {
  let best = null;
  let bestMs = -Infinity;
  for (const value of values) {
    if (!value || typeof value !== 'string') continue;
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) continue;
    if (ms > bestMs) { bestMs = ms; best = value; }
  }
  return best || '';
}

function buildMetadata(records, now) {
  const dates = [
    ...records.daily.map((r) => r.local_date),
    ...records.exerciseSets.map((r) => r.local_date),
  ].filter((d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  const latestRun = records.syncRuns.length ? records.syncRuns[records.syncRuns.length - 1] : null;
  const latestStatus = latestRun ? latestRun.status : 'unknown';
  const partialSync = latestStatus === 'ok' ? 'false' : (latestStatus === 'unknown' ? 'unknown' : 'true');
  const lastSuccess = latestTimestamp([
    ...records.syncRuns.filter((r) => r.status === 'ok').map((r) => r.run_at),
    ...records.syncState.map((r) => r.last_success),
  ]);
  const counts = {
    daily: records.daily.length,
    exercise_sets: records.exerciseSets.length,
    sync_runs: records.syncRuns.length,
    sync_state: records.syncState.length,
  };
  return {
    schema: HEALTH_REPORT_SCHEMA,
    generated_at: now().toISOString(),
    coverage_start: dates.length ? dates[0] : '',
    coverage_end: dates.length ? dates[dates.length - 1] : '',
    last_sync_success_at: lastSuccess,
    latest_sync_run_at: latestRun?.run_at || '',
    latest_sync_status: latestStatus,
    partial_sync: partialSync,
    source_tables: REPORT_SOURCE_TABLES.join(','),
    source_table_counts: JSON.stringify(counts),
    missing_source_tables: records.missing.join(','),
    freshness_max_age_seconds: String(Math.floor(HEALTH_REPORT_MAX_AGE_MS / 1000)),
    publication_status: 'complete',
  };
}

function writeSnapshotDatabase({ records, metadata, outputPath }) {
  const out = path.resolve(outputPath);
  if (fs.existsSync(out)) throw new Error(`staging snapshot already exists: ${out}`);
  const db = new DatabaseSync(out);
  try {
    db.exec('PRAGMA journal_mode = DELETE;');
    db.exec(`
CREATE TABLE report_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE daily (
  local_date TEXT NOT NULL,
  metric TEXT NOT NULL,
  source TEXT NOT NULL,
  value REAL NOT NULL,
  unit TEXT NOT NULL,
  provisional INTEGER NOT NULL,
  PRIMARY KEY (local_date, metric, source)
);
CREATE TABLE exercise_sets (
  activity_id TEXT NOT NULL,
  local_date TEXT NOT NULL,
  activity_name TEXT,
  exercise TEXT NOT NULL,
  set_index INTEGER NOT NULL,
  reps INTEGER,
  weight_kg REAL,
  duration_s REAL,
  rest_s REAL,
  reviewed INTEGER NOT NULL,
  PRIMARY KEY (activity_id, set_index)
);
CREATE TABLE sync_runs (
  run_at TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  added INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  workouts_added INTEGER NOT NULL,
  window_start TEXT,
  window_end TEXT,
  has_error INTEGER NOT NULL
);
CREATE TABLE sync_state (
  metric TEXT PRIMARY KEY,
  last_success TEXT,
  last_attempt TEXT,
  consecutive_failures INTEGER NOT NULL,
  state TEXT NOT NULL
);
`);
    db.exec('BEGIN IMMEDIATE');
    try {
      const metaIns = db.prepare('INSERT INTO report_meta (key, value) VALUES (?, ?)');
      for (const key of REQUIRED_META_KEYS) metaIns.run(key, String(metadata[key]));
      const dailyIns = db.prepare(`INSERT INTO daily
        (local_date, metric, source, value, unit, provisional) VALUES (?,?,?,?,?,?)`);
      for (const r of records.daily) dailyIns.run(r.local_date, r.metric, r.source, r.value, r.unit, r.provisional);
      const setsIns = db.prepare(`INSERT INTO exercise_sets
        (activity_id, local_date, activity_name, exercise, set_index, reps, weight_kg, duration_s, rest_s, reviewed)
        VALUES (?,?,?,?,?,?,?,?,?,?)`);
      for (const r of records.exerciseSets) {
        setsIns.run(r.activity_id, r.local_date, r.activity_name, r.exercise, r.set_index,
          r.reps, r.weight_kg, r.duration_s, r.rest_s, r.reviewed);
      }
      const runsIns = db.prepare(`INSERT INTO sync_runs
        (run_at, kind, status, added, updated, workouts_added, window_start, window_end, has_error)
        VALUES (?,?,?,?,?,?,?,?,?)`);
      for (const r of records.syncRuns) {
        runsIns.run(r.run_at, r.kind, r.status, r.added, r.updated, r.workouts_added,
          r.window_start, r.window_end, r.has_error);
      }
      const stateIns = db.prepare(`INSERT INTO sync_state
        (metric, last_success, last_attempt, consecutive_failures, state) VALUES (?,?,?,?,?)`);
      for (const r of records.syncState) {
        stateIns.run(r.metric, r.last_success, r.last_attempt, r.consecutive_failures, r.state);
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    db.exec('VACUUM;');
    db.exec('PRAGMA user_version = 1;');
  } finally {
    db.close();
  }
  fs.chmodSync(out, 0o600);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (fs.existsSync(`${out}${suffix}`)) {
      throw new Error(`snapshot left sidecar ${suffix} after close`);
    }
  }
}

function verifySnapshotFile(filePath, { maxBytes = MAX_HEALTH_REPORT_BYTES } = {}) {
  const normalized = path.resolve(filePath);
  const st = assertRegularFileOrAbsent(normalized, { maxBytes });
  if (!st) throw new Error(`snapshot missing: ${normalized}`);
  if (fs.existsSync(`${normalized}-wal`) || fs.existsSync(`${normalized}-shm`) || fs.existsSync(`${normalized}-journal`)) {
    throw new Error('snapshot has live sidecar files');
  }
  const db = new DatabaseSync(normalized, { readOnly: true, timeout: 5000 });
  try {
    const ic = db.prepare('PRAGMA integrity_check').all().map((r) => String(Object.values(r)[0]));
    if (ic.length !== 1 || ic[0] !== 'ok') throw new Error('snapshot integrity_check failed');
    const journal = String(db.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase();
    if (journal !== 'delete') throw new Error(`snapshot journal_mode must be delete, got ${journal}`);
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
    const expectedTables = ['daily', 'exercise_sets', 'report_meta', 'sync_runs', 'sync_state'];
    if (JSON.stringify(tables) !== JSON.stringify(expectedTables)) {
      throw new Error(`snapshot tables incompatible: ${tables.join(',')}`);
    }
    for (const [table, cols] of Object.entries(REPORT_TABLE_COLUMNS)) {
      const actual = db.prepare(`PRAGMA table_info("${table}")`).all().map((r) => r.name);
      if (JSON.stringify(actual) !== JSON.stringify(cols)) throw new Error(`snapshot columns incompatible for ${table}`);
    }
    const metaRows = db.prepare('SELECT key, value FROM report_meta ORDER BY key').all();
    const meta = Object.fromEntries(metaRows.map((r) => [r.key, r.value]));
    if (JSON.stringify(Object.keys(meta).sort()) !== JSON.stringify([...REQUIRED_META_KEYS].sort())) {
      throw new Error('snapshot metadata keys incompatible');
    }
    if (meta.schema !== HEALTH_REPORT_SCHEMA) throw new Error('snapshot schema mismatch');
    if (!Number.isFinite(Date.parse(meta.generated_at))) throw new Error('snapshot generated_at invalid');
    const counts = JSON.parse(meta.source_table_counts);
    for (const table of REPORT_SOURCE_TABLES) {
      const actualCount = db.prepare(`SELECT count(*) n FROM "${table}"`).get().n;
      if (!counts || counts[table] !== actualCount) throw new Error(`snapshot count metadata mismatch for ${table}`);
    }
    return { metadata: meta, size: st.size };
  } finally {
    db.close();
  }
}

export function inspectHealthReportSnapshot({
  reportPath = HEALTH_REPORT_DB_PATH,
  now = () => new Date(),
  maxAgeMs = HEALTH_REPORT_MAX_AGE_MS,
} = {}) {
  const normalized = path.resolve(reportPath);
  if (!fs.existsSync(normalized)) return { status: 'missing', partial: false, metadata: null };
  let verified;
  try {
    verified = verifySnapshotFile(normalized);
  } catch (err) {
    const msg = String(err?.message || err);
    const incompatible = /incompatible|schema mismatch|tables incompatible|columns incompatible|metadata keys/.test(msg);
    return { status: incompatible ? 'incompatible' : 'invalid', partial: false, metadata: null, reason: sanitizeDiagnostic(msg) };
  }
  const { metadata } = verified;
  const generatedMs = Date.parse(metadata.generated_at);
  const nowMs = now().getTime();
  if (generatedMs > nowMs + 5 * 60 * 1000) {
    return { status: 'invalid', partial: false, metadata, reason: 'generated_at in future' };
  }
  const ageMs = nowMs - generatedMs;
  const partial = metadata.partial_sync === 'true';
  if (ageMs > maxAgeMs) {
    return { status: 'stale', partial, metadata, age_ms: ageMs, sync_status: metadata.latest_sync_status };
  }
  return { status: 'current', partial, metadata, age_ms: ageMs, sync_status: metadata.latest_sync_status };
}

export function readPublicationStatus(statusPath = HEALTH_REPORT_STATUS_PATH) {
  try {
    const st = assertRegularFileOrAbsent(path.resolve(statusPath), { maxBytes: 4096 });
    if (!st) return null;
    const bytes = readBoundedRegularFile(path.resolve(statusPath), { maxBytes: 4096 });
    const parsed = JSON.parse(bytes.toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writePublicationStatus({
  statusPath = HEALTH_REPORT_STATUS_PATH,
  status,
  now = () => new Date(),
  metadata = null,
  error = null,
}) {
  if (!statusPath) return;
  const normalized = path.resolve(statusPath);
  assertRealDirectory(path.dirname(normalized));
  const previous = readPublicationStatus(normalized) || {};
  const record = {
    schema: REPORT_STATUS_SCHEMA,
    last_attempt_at: now().toISOString(),
    last_status: status,
    last_published_at: status === 'published'
      ? metadata.generated_at
      : (typeof previous.last_published_at === 'string' ? previous.last_published_at : null),
    snapshot_schema: metadata?.schema ?? (typeof previous.snapshot_schema === 'string' ? previous.snapshot_schema : null),
    error: error ? { code: error.code || errorCode(error), message: sanitizeDiagnostic(error) } : null,
  };
  const bytes = Buffer.from(JSON.stringify(record, null, 2) + '\n', 'utf8');
  atomicPublishFile(normalized, bytes, { mode: 0o600 });
}

export async function publishHealthReportSnapshot({
  sourceDbPath = FITNESS_DB_PATH,
  destPath = HEALTH_REPORT_DB_PATH,
  stagingDir = FITNESS_DATA_DIR,
  statusPath = null,
  now = () => new Date(),
  maxBytes = MAX_HEALTH_REPORT_BYTES,
  testHooks = null,
} = {}) {
  let stageDir = null;
  let metadata = null;
  try {
    const stagingRoot = assertRealDirectory(path.resolve(stagingDir));
    stageDir = fs.mkdtempSync(path.join(stagingRoot, '.health-report-stage-'));
    fs.chmodSync(stageDir, 0o700);
    const records = readSourceRecords(sourceDbPath);
    metadata = buildMetadata(records, now);
    const stageDb = path.join(stageDir, 'health-report.db');
    writeSnapshotDatabase({ records, metadata, outputPath: stageDb });
    const verified = verifySnapshotFile(stageDb, { maxBytes });
    metadata = verified.metadata;
    const bytes = fs.readFileSync(stageDb);
    if (bytes.length !== verified.size || bytes.length > maxBytes) throw new Error('staged snapshot size verification failed');
    const published = secureAtomicPublishFile({
      destPath,
      bytes,
      maxBytes,
      mode: 0o600,
      testHooks,
    });
    if (statusPath) {
      try { writePublicationStatus({ statusPath, status: 'published', now, metadata }); } catch { /* status diagnostic best effort */ }
    }
    return { ...verified, published };
  } catch (err) {
    const code = errorCode(err);
    const wrapped = err instanceof Error ? err : new Error(String(err));
    if (!wrapped.code) wrapped.code = code;
    if (statusPath) {
      try {
        writePublicationStatus({ statusPath, status: 'failed', now, metadata, error: { code: wrapped.code, message: sanitizeDiagnostic(wrapped) } });
      } catch { /* diagnostic best effort */ }
    }
    throw wrapped;
  } finally {
    if (stageDir) {
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}
