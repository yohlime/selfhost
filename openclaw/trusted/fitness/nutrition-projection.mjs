/**
 * Proposed minimal nutrition data projection for the Fitness nutrition check.
 *
 * The authoritative database stays in /opt/openclaw-fitness-data. This module
 * publishes a tiny, per-date aggregate summary into a workspace projection
 * file so a sandboxed calculation does not need the authoritative database.
 *
 * Integrity limitation: the workspace projection is in agent-writable storage.
 * A compromised Fitness session can alter the displayed remaining-calculation
 * result or delete the projection, but cannot alter the authoritative database.
 * The reader rejects missing, stale, malformed, oversized, linked or wrong-date
 * projections and fails closed.
 */
import path from 'node:path';
import {
  FITNESS_DB_PATH,
  FITNESS_WRITER_LOCK_PATH,
  MANILA_TZ,
  MAX_PROJECTION_AGE_MS,
  MAX_PROJECTION_BYTES,
  PROJECTION_PATH,
  acquireWriterLock,
  atomicPublishFile,
  openTrustedDatabase,
  readBoundedRegularFile,
} from './lib/trusted.mjs';
import { defaultManilaDate } from './remaining.mjs';

export const PROJECTION_SCHEMA = 'openclaw.fitness.nutrition-projection.v1';

const TOP_KEYS = [
  'schema',
  'tz',
  'local_date',
  'generated_at',
  'logged',
  'protein_g',
  'kcal_min',
  'kcal_max',
].sort();

function isCanonicalDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  if (y < 2000 || y > 9999 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function isIsoTimestamp(value) {
  if (typeof value !== 'string') return false;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  return Number.isFinite(Date.parse(value));
}

export function buildNutritionProjection({
  dbPath = FITNESS_DB_PATH,
  now = () => new Date(),
  dateArg,
} = {}) {
  const localDate = dateArg || defaultManilaDate(now);
  if (!isCanonicalDate(localDate)) throw new Error(`invalid projection date: ${String(localDate)}`);
  const db = openTrustedDatabase(path.resolve(dbPath), { readOnly: true });
  try {
    const row = db.prepare(
      `select round(sum(protein_g),1) p, round(sum(kcal_min),0) kmin, round(sum(kcal_max),0) kmax
   from meal_items i join meals m on m.id=i.meal_id where m.local_date=?`,
    ).get(localDate);
    const logged = Boolean(row && row.p && row.p !== 0);
    const projection = {
      schema: PROJECTION_SCHEMA,
      tz: MANILA_TZ,
      local_date: localDate,
      generated_at: now().toISOString(),
      logged,
      protein_g: logged ? Number(row.p) : null,
      kcal_min: logged ? Number(row.kmin) : null,
      kcal_max: logged ? Number(row.kmax) : null,
    };
    validateProjection(projection, { expectedDate: localDate });
    return projection;
  } finally {
    db.close();
  }
}

export function validateProjection(value, { expectedDate = null } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('projection must be a JSON object');
  }
  const keys = Object.keys(value).sort();
  if (keys.length !== TOP_KEYS.length || keys.some((k, i) => k !== TOP_KEYS[i])) {
    throw new Error('projection has unexpected fields');
  }
  if (value.schema !== PROJECTION_SCHEMA) throw new Error('projection schema mismatch');
  if (value.tz !== MANILA_TZ) throw new Error('projection timezone mismatch');
  if (!isCanonicalDate(value.local_date)) throw new Error('projection local_date invalid');
  if (!isIsoTimestamp(value.generated_at)) throw new Error('projection generated_at invalid');
  if (typeof value.logged !== 'boolean') throw new Error('projection logged must be boolean');
  if (expectedDate !== null && value.local_date !== expectedDate) {
    throw new Error(`projection date mismatch: expected ${expectedDate}, got ${value.local_date}`);
  }
  if (value.logged) {
    for (const key of ['protein_g', 'kcal_min', 'kcal_max']) {
      if (typeof value[key] !== 'number' || !Number.isFinite(value[key])) {
        throw new Error(`projection ${key} must be a finite number`);
      }
    }
    if (value.protein_g <= 0) throw new Error('projection protein_g must be positive when logged');
  } else {
    for (const key of ['protein_g', 'kcal_min', 'kcal_max']) {
      if (value[key] !== null) throw new Error(`projection ${key} must be null when not logged`);
    }
  }
  return value;
}

export function readNutritionProjection({
  projectionPath = PROJECTION_PATH,
  now = () => new Date(),
  expectedDate = null,
  maxAgeMs = MAX_PROJECTION_AGE_MS,
} = {}) {
  const bytes = readBoundedRegularFile(projectionPath, { maxBytes: MAX_PROJECTION_BYTES });
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('projection is not valid JSON');
  }
  validateProjection(parsed, { expectedDate });
  const generatedAt = Date.parse(parsed.generated_at);
  const nowMs = now().getTime();
  const ageMs = nowMs - generatedAt;
  if (!Number.isFinite(ageMs) || ageMs < -60_000) throw new Error('projection generated_at is in the future');
  if (ageMs > maxAgeMs) throw new Error(`projection is stale (${Math.round(ageMs / 1000)}s > ${Math.round(maxAgeMs / 1000)}s)`);
  return parsed;
}

export function computeRemainingFromProjection({
  projectionPath = PROJECTION_PATH,
  dateArg,
  now = () => new Date(),
  maxAgeMs = MAX_PROJECTION_AGE_MS,
} = {}) {
  const date = dateArg || defaultManilaDate(now);
  const projection = readNutritionProjection({
    projectionPath,
    now,
    expectedDate: date,
    maxAgeMs,
  });
  if (!projection.logged) return `NO_LOG ${date}`;
  const row = {
    p: projection.protein_g,
    kmin: projection.kcal_min,
    kmax: projection.kcal_max,
  };
  const proteinTarget = 100;
  const kcalTarget = 1900;
  const pLeft = Math.max(0, Math.round(proteinTarget - row.p));
  const kLeft = Math.max(0, Math.round(kcalTarget - ((row.kmin + row.kmax) / 2)));

  const parts = [`${pLeft} g protein`];
  if (kLeft > 0) parts.push(`${kLeft} kcal`);
  else if (kLeft < 0) parts.push(`${Math.abs(kLeft)} kcal over`);
  else parts.push('calories on target');
  return `SO_FAR ${row.p} g protein, ${Math.round((row.kmin + row.kmax) / 2)} kcal — still need ${parts.join(', ')}`;
}

export function publishNutritionProjection({
  dbPath = FITNESS_DB_PATH,
  projectionPath = PROJECTION_PATH,
  now = () => new Date(),
  dateArg,
  lockPath = null,
} = {}) {
  let release;
  if (lockPath !== null) {
    release = acquireWriterLock(lockPath);
  }
  try {
    const projection = buildNutritionProjection({ dbPath, now, dateArg });
    const bytes = Buffer.from(JSON.stringify(projection, null, 2) + '\n', 'utf8');
    if (bytes.length > MAX_PROJECTION_BYTES) {
      throw new Error(`projection exceeds size limit: ${bytes.length}`);
    }
    atomicPublishFile(projectionPath, bytes, { mode: 0o600 });
    return projection;
  } finally {
    if (release) release();
  }
}

export { FITNESS_WRITER_LOCK_PATH };
