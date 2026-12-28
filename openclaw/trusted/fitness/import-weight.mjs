#!/usr/bin/env node
/**
 * Trusted operator-only import-weight.mjs — import reported weight history CSV
 * into the operator-managed authoritative health.db as source='reported'.
 *
 * Weight belongs to the health synchronization domain, not the workspace meal
 * database. It must never be redirected to the meal database or executed from
 * an agent-writable script copy. Preserves original CSV rules, body-fat parsing,
 * idempotency keys, output fields and dry-run behavior.
 *
 * Usage (operator/Gateway):
 *   node /opt/openclaw-trusted/fitness/import-weight.mjs <file.csv> [--dry-run]
 */
import fs from 'node:fs';
import {
  FITNESS_DB_PATH,
  FITNESS_WRITER_LOCK_PATH,
  acquireWriterLock,
  isMainModule,
  openTrustedDatabase,
} from './lib/trusted.mjs';

function parseCsv(text) {
  const rows = []; let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim() !== ''));
}

export function runImportWeight({
  dbPath = FITNESS_DB_PATH,
  file,
  dryRun = false,
  now = () => new Date(),
  log = console.log,
} = {}) {
  if (!file) throw new Error('usage: import-weight.mjs <file.csv> [--dry-run]');
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const table = parseCsv(raw);
  const headers = table.shift().map((h) => h.trim());
  const idx = Object.fromEntries(headers.map((h, i) => [h, i]));
  const col = (r, k) => (idx[k] === undefined ? '' : (r[idx[k]] ?? '').trim());

  const db = openTrustedDatabase(dbPath, { readOnly: false });
  try {
    db.exec('PRAGMA journal_mode = WAL;');

    const insObs = db.prepare(`INSERT INTO observations
  (id, source, metric, observed_at, local_date, value, unit, provisional, raw, fetched_at)
  VALUES (?,?,?,?,?,?,?,0,?,?)
  ON CONFLICT(id) DO NOTHING`);
    const upDaily = db.prepare(`INSERT INTO daily (local_date, metric, source, value, unit, provisional, updated_at)
  VALUES (?,?,?,?,?,0,?)
  ON CONFLICT(local_date, metric, source) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`);

    let weights = 0;
    let bodyFat = 0;
    let skipped = 0;
    const nowIso = () => now().toISOString();
    const issues = [];

    for (const r of table) {
      const mid = col(r, 'measurement_id');
      const date = col(r, 'date');
      const w = col(r, 'weight_kg');
      if (!mid || !date) { skipped++; issues.push('row without measurement_id/date'); continue; }
      if (w === '') { skipped++; issues.push(`${mid}: empty weight`); continue; }
      const time = col(r, 'time_local') || '07:00:00';
      const t = time.length === 5 ? `${time}:00` : time;
      const at = `${date}T${t}+08:00`;
      const value = Number(w);
      if (!Number.isFinite(value)) { skipped++; issues.push(`${mid}: unparsable weight "${w}"`); continue; }

      const context = col(r, 'measurement_context');
      const srcType = col(r, 'source_type');
      const srcRef = col(r, 'source_reference');
      const notes = col(r, 'notes');

      if (!dryRun) {
        insObs.run(`reported:weight_kg:${mid}`, 'reported', 'weight_kg', at, date, value, 'kg',
          JSON.stringify({ measurement_id: mid, context, source_type: srcType, source_reference: srcRef, notes }), nowIso());
        upDaily.run(date, 'weight_kg', 'reported', value, 'kg', nowIso());
      }
      weights++;

      const bf = notes.match(/body fat\s*~?\s*([\d.]+)\s*%/i);
      if (bf) {
        const bfv = Number(bf[1]);
        if (Number.isFinite(bfv)) {
          if (!dryRun) {
            insObs.run(`reported:body_fat_pct:${mid}`, 'reported', 'body_fat_pct', at, date, bfv, '%',
              JSON.stringify({ measurement_id: mid, source_type: srcType, note: 'reported alongside weight' }), nowIso());
            upDaily.run(date, 'body_fat_pct', 'reported', bfv, '%', nowIso());
          }
          bodyFat++;
        }
      }
    }

    return {
      dry_run: dryRun,
      weights,
      body_fat: bodyFat,
      skipped,
      range: table.length ? [col(table[0], 'date'), col(table[table.length - 1], 'date')] : null,
      issues,
    };
  } finally {
    db.close();
  }
}

async function main() {
  const file = process.argv[2];
  const dryRun = process.argv.includes('--dry-run');
  let release;
  try {
    if (!file) {
      console.error('usage: import-weight.mjs <file.csv> [--dry-run]');
      process.exitCode = 2;
      return;
    }
    release = acquireWriterLock(FITNESS_WRITER_LOCK_PATH);
    const summary = runImportWeight({ dbPath: FITNESS_DB_PATH, file, dryRun });
    console.log(JSON.stringify(summary, null, 2));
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
