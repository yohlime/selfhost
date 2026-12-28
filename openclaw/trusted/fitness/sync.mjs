#!/usr/bin/env node
/**
 * Trusted Fitness health sync — Garmin (primary) + Google Health (weight only).
 *
 * Staged copy of the existing workspace sync with operator-controlled path
 * hardening:
 * - runs from /opt/openclaw-trusted/fitness (read-only mount);
 * - database is fixed to /opt/openclaw-fitness-data/health.db;
 * - GARMIN_MCP_URL and HEALTH_DB environment overrides are ignored;
 * - GARMIN_MCP_HTTP_TOKEN is preserved as the existing credential mechanism.
 *
 * Usage: node /opt/openclaw-trusted/fitness/sync.mjs [morning|evening|window]
 *
 * Rolling lookback: today plus the previous 14 calendar days on every run.
 *  - Idempotent: observations keyed by source+metric+observed_at+value.
 *  - Today's daily summaries stay provisional until the next morning's run.
 *  - Missing metrics are skipped, never written as 0; valid rows are never replaced by null.
 *  - Older history is left untouched and not re-fetched.
 *  - Timestamps stored as ISO 8601 with +08:00 (Asia/Manila).
 */
import { execFileSync } from 'node:child_process';
import {
  FITNESS_DATA_DIR,
  FITNESS_DB_PATH,
  FITNESS_WRITER_LOCK_PATH,
  GARMIN_MCP_URL,
  HEALTH_REPORT_DB_PATH,
  HEALTH_REPORT_STATUS_PATH,
  MANILA_TZ,
  acquireWriterLock,
  isMainModule,
  openTrustedDatabase,
} from './lib/trusted.mjs';
import { publishHealthReportSnapshot, sanitizeDiagnostic } from './health-report-snapshot.mjs';

export const LOOKBACK_DAYS = 14;
export const FIXED_NPX_PATH = '/usr/local/bin/npx';

export async function runSync({
  dbPath = FITNESS_DB_PATH,
  kind = 'window',
  now = () => new Date(),
  fetchImpl = globalThis.fetch,
  execFileSyncImpl = execFileSync,
  npxPath = FIXED_NPX_PATH,
  env = process.env,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch implementation unavailable');
  if (typeof execFileSyncImpl !== 'function') throw new Error('child process implementation unavailable');
  const GARMIN_TOKEN = env.GARMIN_MCP_HTTP_TOKEN || '';
  const TZ = MANILA_TZ;
  const clock = () => now();

  const db = openTrustedDatabase(dbPath, { readOnly: false });
  try {
    db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS observations (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  metric TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  local_date TEXT NOT NULL,
  value REAL NOT NULL,
  unit TEXT NOT NULL,
  provisional INTEGER NOT NULL DEFAULT 0,
  raw TEXT,
  fetched_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_obs_metric_date ON observations(metric, local_date);
CREATE TABLE IF NOT EXISTS daily (
  local_date TEXT NOT NULL,
  metric TEXT NOT NULL,
  source TEXT NOT NULL,
  value REAL NOT NULL,
  unit TEXT NOT NULL,
  provisional INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (local_date, metric, source)
);
CREATE TABLE IF NOT EXISTS workouts (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  started_at TEXT NOT NULL,
  local_date TEXT NOT NULL,
  activity_type TEXT,
  duration_s REAL,
  distance_m REAL,
  avg_hr REAL,
  raw TEXT,
  fetched_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_at TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  added INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL DEFAULT 0,
  workouts_added INTEGER NOT NULL DEFAULT 0,
  window_start TEXT,
  window_end TEXT,
  error TEXT
);
CREATE TABLE IF NOT EXISTS sync_state (
  metric TEXT PRIMARY KEY,
  last_success TEXT,
  last_attempt TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  note TEXT
);
`);

    // Additive migration for databases created before the lookback change.
    const runCols = db.prepare('PRAGMA table_info(sync_runs)').all().map((c) => c.name);
    if (!runCols.includes('window_start')) db.exec('ALTER TABLE sync_runs ADD COLUMN window_start TEXT');
    if (!runCols.includes('window_end')) db.exec('ALTER TABLE sync_runs ADD COLUMN window_end TEXT');

    const insObs = db.prepare(`INSERT INTO observations
  (id, source, metric, observed_at, local_date, value, unit, provisional, raw, fetched_at)
  VALUES (?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(id) DO UPDATE SET
    provisional = MIN(provisional, excluded.provisional),
    raw = excluded.raw, fetched_at = excluded.fetched_at
  WHERE excluded.value = observations.value`);

    const upDaily = db.prepare(`INSERT INTO daily (local_date, metric, source, value, unit, provisional, updated_at)
  VALUES (?,?,?,?,?,?,?)
  ON CONFLICT(local_date, metric, source) DO UPDATE SET
    value = excluded.value, unit = excluded.unit,
    provisional = excluded.provisional, updated_at = excluded.updated_at`);

    const insWorkout = db.prepare(`INSERT INTO workouts
  (id, source, started_at, local_date, activity_type, duration_s, distance_m, avg_hr, raw, fetched_at)
  VALUES (?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(id) DO UPDATE SET
    started_at=excluded.started_at, local_date=excluded.local_date,
    activity_type=excluded.activity_type, duration_s=excluded.duration_s,
    distance_m=excluded.distance_m, avg_hr=excluded.avg_hr,
    raw=excluded.raw, fetched_at=excluded.fetched_at`);

    let added = 0;
    let updated = 0;
    let wAdded = 0;
    const nowIso = () => clock().toISOString();

    /* ---------- local time helpers ---------- */
    function partsInTZ(d = clock()) {
      const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      });
      const o = {};
      for (const p of fmt.formatToParts(d)) if (p.type !== 'literal') o[p.type] = p.value;
      return o;
    }
    const localDate = (d = clock()) => {
      const p = partsInTZ(d);
      return `${p.year}-${p.month}-${p.day}`;
    };
    const addDays = (isoDate, n) => {
      const d = new Date(isoDate + 'T12:00:00+08:00');
      d.setUTCDate(d.getUTCDate() + n);
      return localDate(d);
    };
    function isoLocal(epochMs) {
      if (!epochMs) return null;
      const p = partsInTZ(new Date(epochMs));
      return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}+08:00`;
    }

    /* ---------- garmin MCP (streamable HTTP) ---------- */
    let garminSession = null;

    async function garminRpc(body) {
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${GARMIN_TOKEN}`,
      };
      if (garminSession) headers['Mcp-Session-Id'] = garminSession;
      const res = await fetchImpl(GARMIN_MCP_URL, {
        method: 'POST', headers, body: JSON.stringify(body),
      });
      const sid = res.headers?.get?.('mcp-session-id');
      if (sid) garminSession = sid;
      const text = await res.text();
      if (!res.ok) throw new Error(`garmin HTTP ${res.status}: ${text.slice(0, 200)}`);
      const payload = text.includes('data:')
        ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('')
        : text;
      const json = JSON.parse(payload);
      if (json.error) throw new Error(`garmin rpc error: ${JSON.stringify(json.error).slice(0, 200)}`);
      return json.result;
    }

    async function garminInit() {
      await garminRpc({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fitness-sync', version: '1.1' } },
      });
    }

    async function garminTool(name, args = {}) {
      const r = await garminRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } });
      const text = (r?.content || []).map((c) => c.text).filter(Boolean).join('\n');
      if (!text) return null;
      if (/^No .*found/i.test(text.trim())) return null;
      try { return JSON.parse(text); } catch { return text; }
    }

    /* ---------- google health (CLI, weight only) ---------- */
    function googleWeight() {
      const out = execFileSyncImpl(npxPath, [
        '-y', 'google-health-mcp-unofficial', 'call', 'google_health_list_data_points',
        '--json', JSON.stringify({ data_type: 'weight', page_size: 1000 }),
      ], { encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
      const start = out.indexOf('{');
      const parsed = JSON.parse(out.slice(start));
      const direct = parsed?.data?.dataPoints || parsed?.dataPoints || [];
      const structured = parsed?.structuredContent?.data?.dataPoints || [];
      return (direct.length ? direct : structured);
    }

    function record(source, metric, observedAt, localDateStr, value, unit, { provisional = 0, raw = null } = {}) {
      if (value === null || value === undefined || Number.isNaN(Number(value))) return false;
      const id = `${source}:${metric}:${observedAt}:${Number(value)}`;
      const before = db.prepare('SELECT id FROM observations WHERE id = ?').get(id);
      const res = insObs.run(id, source, metric, observedAt, localDateStr, Number(value), unit, provisional ? 1 : 0,
        raw ? JSON.stringify(raw).slice(0, 4000) : null, nowIso());
      if (res.changes > 0) { if (before) updated++; else added++; }
      return res.changes > 0;
    }

    function setDaily(localDateStr, metric, source, value, unit, provisional, isoAt) {
      if (value === null || value === undefined || Number.isNaN(Number(value))) return;
      upDaily.run(localDateStr, metric, source, Number(value), unit, provisional ? 1 : 0, isoAt);
    }

    /* ---------- garmin collectors ---------- */
    async function collectSleep(date, prov) {
      const s = await garminTool('get_sleep_summary', { date });
      if (!s || typeof s !== 'object') return;
      const at = isoLocal(s.sleep_end) || `${date}T07:00:00+08:00`;
      record('garmin', 'sleep_hours', at, date, s.sleep_hours, 'h', { provisional: prov, raw: s });
      record('garmin', 'sleep_score', at, date, s.sleep_score, 'score', { provisional: prov });
      record('garmin', 'sleep_deep_pct', at, date, s.deep_sleep_percent, '%', { provisional: prov });
      record('garmin', 'sleep_rem_pct', at, date, s.rem_sleep_percent, '%', { provisional: prov });
      record('garmin', 'sleep_awake_min', at, date, s.awake_seconds == null ? null : s.awake_seconds / 60, 'min', { provisional: prov });
      if (s.avg_overnight_hrv != null) record('garmin', 'hrv_ms', at, date, s.avg_overnight_hrv, 'ms', { provisional: prov });
      setDaily(date, 'sleep_hours', 'garmin', s.sleep_hours, 'h', prov, at);
      setDaily(date, 'sleep_score', 'garmin', s.sleep_score, 'score', prov, at);
      if (s.avg_overnight_hrv != null) setDaily(date, 'hrv_ms', 'garmin', s.avg_overnight_hrv, 'ms', prov, at);
    }

    async function collectHrv(date, prov) {
      const h = await garminTool('get_hrv_data', { date });
      if (!h || typeof h !== 'object') return;
      const v = h.hrvSummary?.lastNightAvg ?? h.lastNightAvg ?? h.hrv ?? h.averageHRV;
      if (v == null) return;
      const at = `${date}T07:00:00+08:00`;
      record('garmin', 'hrv_ms', at, date, v, 'ms', { provisional: prov, raw: h });
      setDaily(date, 'hrv_ms', 'garmin', v, 'ms', prov, at);
    }

    async function collectRestingHr(date, prov) {
      const hr = await garminTool('get_heart_rates_summary', { date });
      if (!hr || typeof hr !== 'object') return;
      const v = hr.resting_heart_rate_bpm ?? hr.restingHeartRate ?? hr.resting_heart_rate ?? hr.restingHR;
      if (v == null) return;
      const at = `${date}T23:59:00+08:00`;
      record('garmin', 'resting_hr', at, date, v, 'bpm', { provisional: prov, raw: hr });
      setDaily(date, 'resting_hr', 'garmin', v, 'bpm', prov, at);
    }

    async function collectStats(date, prov) {
      const st = await garminTool('get_stats', { date });
      if (!st || typeof st !== 'object') return;
      const at = `${date}T${prov ? '21:00' : '23:59'}:00+08:00`;
      const map = [
        ['steps', st.total_steps, 'count'],
        ['active_calories', st.active_calories, 'kcal'],
        ['stress_avg', st.avg_stress_level, 'score'],
        ['body_battery_max', st.body_battery_highest, 'score'],
        ['body_battery_min', st.body_battery_lowest, 'score'],
        ['body_battery_current', st.body_battery_current, 'score'],
      ];
      for (const [metric, value, unit] of map) {
        if (value == null) continue;
        record('garmin', metric, at, date, value, unit, { provisional: prov, raw: metric === 'steps' ? st : null });
        setDaily(date, metric, 'garmin', value, unit, prov, at);
      }
    }

    async function collectWorkouts(startDate, endDate) {
      const list = await garminTool('get_activities_by_date', { start_date: startDate, end_date: endDate, page_size: 50 });
      const arr = Array.isArray(list) ? list : (list?.activities || []);
      for (const a of arr) {
        const id = String(a.activityId ?? a.activity_id ?? a.id ?? '');
        if (!id) continue;
        const started = a.startTimeLocal || a.start_time_local || a.start_time || a.startTimeGMT || a.start_time_gmt;
        const at = started ? String(started).replace(' ', 'T') : `${startDate}T00:00:00+08:00`;
        const dur = a.duration_seconds ?? a.durationSeconds ?? a.duration ?? a.duration_s ?? null;
        const dist = a.distance_meters ?? a.distanceMeters ?? a.distance ?? a.distance_m ?? null;
        const hr = a.avg_hr_bpm ?? a.averageHR ?? a.avgHr ?? a.avg_hr ?? null;
        const type = a.type || a.activityType?.typeKey || a.activity_type || null;
        const wres = insWorkout.run(id, 'garmin', at, at.slice(0, 10),
          type ?? null,
          dur == null ? null : Number(dur),
          dist == null ? null : Number(dist),
          hr == null ? null : Number(hr),
          JSON.stringify(a).slice(0, 4000), nowIso());
        if (wres.changes > 0) wAdded++;
      }
    }

    function collectWeight(windowStart) {
      const points = googleWeight();
      for (const p of points) {
        const w = p.weight || p;
        const grams = w.weightGrams ?? w.weight_grams;
        const st = w.sampleTime || w.sample_time || {};
        const month = st.civilTime?.date?.month ?? st.civil_time?.date?.month;
        const day = st.civilTime?.date?.day ?? st.civil_time?.date?.day;
        const year = st.civilTime?.date?.year ?? st.civil_time?.date?.year;
        if (grams == null || !year) continue;
        const at = st.physicalTime || st.physical_time || `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T12:00:00+08:00`;
        const localDateStr = isoLocal(Date.parse(at))?.slice(0, 10) || `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        if (localDateStr < windowStart) continue; // leave older history untouched
        const kg = grams / 1000;
        record('google-health', 'weight_kg', isoLocal(Date.parse(at)) || at, localDateStr, kg, 'kg',
          { provisional: localDateStr === localDate(), raw: { platform: p.dataSource?.platform, method: p.dataSource?.recordingMethod, name: p.name } });
        setDaily(localDateStr, 'weight_kg', 'google-health', kg, 'kg', localDateStr === localDate(), nowIso());
      }
    }

    /* ---------- runner ---------- */
    async function run() {
      const started = nowIso();
      const today = localDate();
      const windowStart = addDays(today, -LOOKBACK_DAYS);
      const windowDates = [];
      for (let i = LOOKBACK_DAYS; i >= 0; i--) windowDates.push(addDays(today, -i));

      const errors = [];
      await garminInit();

      const tasks = [];
      for (const date of windowDates) {
        const prov = date === today ? 1 : 0; // today provisional until next morning
        tasks.push([`sleep:${date}`, () => collectSleep(date, prov)]);
        tasks.push([`hrv:${date}`, () => collectHrv(date, prov)]);
        tasks.push([`resting_hr:${date}`, () => collectRestingHr(date, prov)]);
        tasks.push([`stats:${date}`, () => collectStats(date, prov)]);
      }
      tasks.push(['workouts', () => collectWorkouts(windowStart, today)]);
      tasks.push(['weight', async () => collectWeight(windowStart)]);

      for (const [name, fn] of tasks) {
        try {
          await fn();
          db.prepare(`INSERT INTO sync_state (metric, last_success, last_attempt, consecutive_failures, note)
        VALUES (?,?,?,0,'ok') ON CONFLICT(metric) DO UPDATE SET last_success=excluded.last_success, last_attempt=excluded.last_attempt, consecutive_failures=0, note='ok'`)
            .run(name, nowIso(), nowIso());
        } catch (err) {
          const msg = String(err?.message || err).slice(0, 500);
          errors.push(`${name}: ${msg}`);
          db.prepare(`INSERT INTO sync_state (metric, last_success, last_attempt, consecutive_failures, note)
        VALUES (?,NULL,?,1,?) ON CONFLICT(metric) DO UPDATE SET last_attempt=excluded.last_attempt, consecutive_failures=sync_state.consecutive_failures+1, note=excluded.note`)
            .run(name, nowIso(), msg);
        }
      }

      // Per-source last success (only when that source had no failures this run).
      for (const source of ['garmin', 'google-health']) {
        const sourceFailed = errors.some((e) => source === 'google-health' ? e.startsWith('weight') : !e.startsWith('weight'));
        const key = `source:${source}`;
        if (sourceFailed) {
          db.prepare(`INSERT INTO sync_state (metric, last_success, last_attempt, consecutive_failures, note)
        VALUES (?,NULL,?,1,?) ON CONFLICT(metric) DO UPDATE SET last_attempt=excluded.last_attempt, consecutive_failures=sync_state.consecutive_failures+1, note=excluded.note`)
            .run(key, nowIso(), 'source had failures');
        } else {
          db.prepare(`INSERT INTO sync_state (metric, last_success, last_attempt, consecutive_failures, note)
        VALUES (?,?,?,0,'ok') ON CONFLICT(metric) DO UPDATE SET last_success=excluded.last_success, last_attempt=excluded.last_attempt, consecutive_failures=0, note='ok'`)
            .run(key, nowIso(), nowIso());
        }
      }

      db.prepare(`INSERT INTO sync_runs (run_at, kind, status, added, updated, workouts_added, window_start, window_end, error)
    VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(started, kind, errors.length ? 'partial' : 'ok', added, updated, wAdded, windowStart, today,
          errors.length ? errors.join(' | ') : null);

      return { kind, window: [windowStart, today], added, updated, workouts: wAdded, errors };
    }

    return await run();
  } finally {
    db.close();
  }
}

async function main() {
  const kind = process.argv[2] || 'window';
  let release;
  try {
    release = acquireWriterLock(FITNESS_WRITER_LOCK_PATH);
    const result = await runSync({ dbPath: FITNESS_DB_PATH, kind });
    // Publish the non-authoritative reporting derivative after synchronization
    // commits, while holding the writer lock. Publication failure never changes
    // the synchronization result or exit code; the previous valid snapshot stays.
    try {
      await publishHealthReportSnapshot({
        sourceDbPath: FITNESS_DB_PATH,
        destPath: HEALTH_REPORT_DB_PATH,
        stagingDir: FITNESS_DATA_DIR,
        statusPath: HEALTH_REPORT_STATUS_PATH,
      });
    } catch (pubErr) {
      console.error(JSON.stringify({
        event: 'health-report-publish-failed',
        code: typeof pubErr?.code === 'string' ? pubErr.code : 'REPORT_SNAPSHOT_FAILED',
        message: sanitizeDiagnostic(pubErr),
      }));
    }
    console.log(JSON.stringify(result));
    process.exitCode = result.errors.length && result.added === 0 && result.updated === 0 ? 1 : 0;
  } catch (err) {
    console.error(JSON.stringify({ error: String(err?.message || err).slice(0, 1000) }));
    process.exitCode = 2;
  } finally {
    if (release) {
      try { release(); } catch { /* best effort cleanup */ }
    }
  }
}

if (isMainModule(import.meta.url)) {
  await main();
}
