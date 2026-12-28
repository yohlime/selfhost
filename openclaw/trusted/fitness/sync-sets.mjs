#!/usr/bin/env node
/**
 * Trusted sync-sets.mjs — pull per-set strength data (exercise, reps, weight)
 * from Garmin into the operator-managed health.db `exercise_sets` table.
 *
 * Staged from the existing workspace script with fixed production paths:
 * - database: /opt/openclaw-fitness-data/health.db (HEALTH_DB ignored)
 * - Garmin MCP URL: fixed http://garmin-mcp:8000/mcp (GARMIN_MCP_URL ignored)
 * - credential: existing GARMIN_MCP_HTTP_TOKEN environment mechanism
 *
 * Usage: node /opt/openclaw-trusted/fitness/sync-sets.mjs [days]
 *   days: how far back to look for strength activities (default 180, 1..3650)
 */
import {
  FITNESS_DB_PATH,
  FITNESS_WRITER_LOCK_PATH,
  GARMIN_MCP_URL,
  acquireWriterLock,
  isMainModule,
  openTrustedDatabase,
} from './lib/trusted.mjs';

export const DEFAULT_DAYS = 180;
export const MAX_DAYS = 3650;

function parseDays(rawDays) {
  const raw = rawDays === undefined ? String(DEFAULT_DAYS) : String(rawDays);
  if (!/^\d+$/.test(raw)) throw new Error(`invalid days argument: ${raw.slice(0, 40)}`);
  const days = Number(raw);
  if (!Number.isSafeInteger(days) || days < 1 || days > MAX_DAYS) {
    throw new Error(`days argument out of range 1..${MAX_DAYS}: ${raw.slice(0, 40)}`);
  }
  return days;
}

export async function runSyncSets({
  dbPath = FITNESS_DB_PATH,
  daysArg,
  nowMs = () => Date.now(),
  fetchImpl = globalThis.fetch,
  env = process.env,
  log = console.log,
  error = console.error,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch implementation unavailable');
  const GARMIN_TOKEN = env.GARMIN_MCP_HTTP_TOKEN || '';
  const days = parseDays(daysArg);
  const db = openTrustedDatabase(dbPath, { readOnly: false });
  try {
    db.exec(`
CREATE TABLE IF NOT EXISTS exercise_sets (
  id TEXT PRIMARY KEY,
  activity_id TEXT NOT NULL,
  local_date TEXT NOT NULL,
  activity_name TEXT,
  exercise TEXT NOT NULL,
  set_index INTEGER NOT NULL,
  reps INTEGER,
  weight_kg REAL,
  duration_s REAL,
  rest_s REAL,
  fetched_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sets_exercise_date ON exercise_sets(exercise, local_date);
CREATE INDEX IF NOT EXISTS idx_sets_activity ON exercise_sets(activity_id);
`);

    // Garmin auto-detects a session and gives it a generic title. A generic
    // title means "not yet checked against Hevy" and exercise names are
    // unreliable. Named titles passed through review.
    const GENERIC_TITLES = ['Strength', 'Workout', 'Morning Workout', 'Evening Workout',
      'Strength Training', 'Indoor Cardio', 'Cardio', 'Other', 'Unknown'];
    const isReviewed = (name) => !!name && !GENERIC_TITLES.includes(name);

    if (!db.prepare("select name from pragma_table_info('exercise_sets')").all().map((r) => r.name).includes('reviewed')) {
      db.exec('ALTER TABLE exercise_sets ADD COLUMN reviewed INTEGER NOT NULL DEFAULT 0');
    }

    const nowMsValue = nowMs();
    const since = new Date(nowMsValue + 8 * 3600e3 - days * 86400e3).toISOString().slice(0, 10);
    const today = new Date(nowMsValue + 8 * 3600e3).toISOString().slice(0, 10);

    const acts = db.prepare(
      "select id, local_date, activity_type, raw from workouts where activity_type='strength_training' and local_date >= ? order by local_date",
    ).all(since);
    if (!acts.length) {
      return { noActivities: true, window: [since, today] };
    }

    const upsert = db.prepare(`
INSERT INTO exercise_sets (id, activity_id, local_date, activity_name, exercise, set_index, reps, weight_kg, duration_s, rest_s, reviewed, fetched_at)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
ON CONFLICT(id) DO UPDATE SET
  local_date=excluded.local_date, activity_name=excluded.activity_name,
  exercise=excluded.exercise, set_index=excluded.set_index,
  reps=excluded.reps, weight_kg=excluded.weight_kg, duration_s=excluded.duration_s,
  rest_s=excluded.rest_s, reviewed=excluded.reviewed, fetched_at=excluded.fetched_at`);

    async function rpc(body) {
      const res = await fetchImpl(GARMIN_MCP_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(GARMIN_TOKEN ? { Authorization: `Bearer ${GARMIN_TOKEN}` } : {}),
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      const i = text.indexOf('data:');
      const payload = i >= 0 ? text.slice(i + 5).trim() : text;
      try { return JSON.parse(payload); } catch { return null; }
    }

    async function tool(name, args = {}) {
      const r = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } });
      const txt = (r?.result?.content || []).map((c) => c.text).filter(Boolean).join('\n');
      if (!txt) return null;
      try { return JSON.parse(txt); } catch { return txt; }
    }

    let total = 0;
    let activities = 0;
    const now = new Date(nowMsValue).toISOString();

    for (const a of acts) {
      const res = await tool('get_activity_exercise_sets', { activity_id: String(a.id) });
      const sets = (res?.exerciseSets || []).filter((s) => s.setType === 'ACTIVE');
      if (!sets.length) continue;
      const name = JSON.parse(a.raw || '{}')?.name || null;
      let idx = 0;
      let pendingRest = null;
      db.exec('BEGIN');
      try {
        for (const s of res.exerciseSets) {
          if (s.setType === 'REST') { pendingRest = s.duration; continue; }
          if (s.setType !== 'ACTIVE') continue;
          const ex = s.exercises?.[0]?.name || 'UNKNOWN';
          const w = s.weight != null && s.weight > 0 ? s.weight / 1000 : null;
          const id = `${a.id}:${idx}`;
          upsert.run(id, String(a.id), a.local_date, name, ex, idx, s.repetitionCount ?? null, w,
            s.duration ?? null, pendingRest, isReviewed(name) ? 1 : 0, now);
          pendingRest = null;
          idx++;
        }
        db.exec('COMMIT');
        activities++; total += idx;
      } catch (e) {
        db.exec('ROLLBACK');
        error('fail', a.id, e.message);
      }
    }

    return {
      noActivities: false,
      window: [since, today],
      activities,
      sets: total,
      stored: db.prepare('select count(*) n from exercise_sets').get().n,
    };
  } finally {
    db.close();
  }
}

async function main() {
  let release;
  try {
    release = acquireWriterLock(FITNESS_WRITER_LOCK_PATH);
    const result = await runSyncSets({ dbPath: FITNESS_DB_PATH, daysArg: process.argv[2] });
    if (result.noActivities) console.log('no strength activities in window');
    else console.log(JSON.stringify({
      window: result.window,
      activities: result.activities,
      sets: result.sets,
      stored: result.stored,
    }));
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
