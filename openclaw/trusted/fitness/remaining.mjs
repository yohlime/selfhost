#!/usr/bin/env node
/**
 * Sandbox-local remaining.mjs — how much protein and calories are still needed today.
 *
 * Phase 6A.4c1 two-database model:
 * - Reads ONLY the Fitness workspace meal database `data/meals.db`.
 * - Resolves the database relative to this script, so the same file works at:
 *     /home/node/.openclaw/workspace-fitness/scripts/remaining.mjs  (Gateway/host)
 *     /sandbox/workspace/scripts/remaining.mjs                       (OpenShell mirror)
 * - Opens the meal database read-only.
 * - Supports the source-supported calorie schema variants without mutating data:
 *     1. kcal-only meal_items (original food.mjs schema): uses kcal as point value.
 *     2. kcal + kcal_min + kcal_max (import-history / manual range schema): uses
 *        range columns; rows with both range columns NULL fall back to kcal so
 *        legacy point rows are not silently ignored.
 *     3. range-only test/legacy schema: uses kcal_min/kcal_max directly.
 * - Preserves original query/rounding/targets/line/no-reply semantics exactly,
 *   including the existing over-target clamp behavior.
 *
 * This script is workspace-resident/agent-writable by design. It is not trusted
 * for authoritative health synchronization and has no access to the
 * authoritative health database.
 *
 * Usage: node scripts/remaining.mjs [YYYY-MM-DD]
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MANILA_TZ = 'Asia/Manila';
export const DEFAULT_MEALS_DB_PATH = fileURLToPath(new URL('../data/meals.db', import.meta.url));

export function defaultManilaDate(now = () => new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: MANILA_TZ }).format(now());
}

export function detectCalorieSchema(columnNames) {
  const cols = new Set(columnNames);
  if (!cols.has('protein_g')) throw new Error('meal_items schema missing protein_g');
  const hasKcal = cols.has('kcal');
  const hasMin = cols.has('kcal_min');
  const hasMax = cols.has('kcal_max');
  if (hasMin && hasMax) return hasKcal ? 'range-with-kcal' : 'range-only';
  if (hasKcal && !hasMin && !hasMax) return 'kcal-only';
  if (hasMin !== hasMax) throw new Error('meal_items has only one of kcal_min/kcal_max');
  throw new Error('meal_items schema has no supported calorie column');
}

function openMealDatabase(dbPath) {
  const normalized = path.resolve(dbPath);
  let stat;
  try {
    stat = fs.lstatSync(normalized);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`database file missing: ${normalized}`);
    throw new Error(`cannot stat database ${normalized}: ${error.code || error.message}`);
  }
  if (stat.isSymbolicLink()) throw new Error(`symlink rejected: ${normalized}`);
  if (!stat.isFile()) throw new Error(`not a regular file: ${normalized}`);
  if (stat.nlink !== 1) throw new Error(`hard-linked file rejected: ${normalized}`);
  return new DatabaseSync(normalized, { readOnly: true, timeout: 5000 });
}

export function computeRemainingLine({
  dbPath = DEFAULT_MEALS_DB_PATH,
  dateArg,
  now = () => new Date(),
} = {}) {
  const date = dateArg || defaultManilaDate(now);
  const db = openMealDatabase(dbPath);
  try {
    const columnRows = db.prepare("PRAGMA table_info('meal_items')").all();
    const columns = columnRows.map((r) => r.name);
    const variant = detectCalorieSchema(columns);
    let kminExpr;
    let kmaxExpr;
    if (variant === 'kcal-only') {
      kminExpr = 'kcal';
      kmaxExpr = 'kcal';
    } else if (variant === 'range-with-kcal') {
      kminExpr = '(CASE WHEN kcal_min IS NULL AND kcal_max IS NULL THEN kcal ELSE kcal_min END)';
      kmaxExpr = '(CASE WHEN kcal_min IS NULL AND kcal_max IS NULL THEN kcal ELSE kcal_max END)';
    } else {
      kminExpr = 'kcal_min';
      kmaxExpr = 'kcal_max';
    }
    const row = db.prepare(
      `select round(sum(protein_g),1) p, round(sum(${kminExpr}),0) kmin, round(sum(${kmaxExpr}),0) kmax
   from meal_items i join meals m on m.id=i.meal_id where m.local_date=?`,
    ).get(date);

    if (!row || !row.p || row.p === 0) {
      return `NO_LOG ${date}`;
    }

    const proteinTarget = 100;
    const kcalTarget = 1900;
    const pLeft = Math.max(0, Math.round(proteinTarget - row.p));
    const kLeft = Math.max(0, Math.round(kcalTarget - ((row.kmin + row.kmax) / 2)));

    const parts = [`${pLeft} g protein`];
    if (kLeft > 0) parts.push(`${kLeft} kcal`);
    else if (kLeft < 0) parts.push(`${Math.abs(kLeft)} kcal over`);
    else parts.push('calories on target');
    return `SO_FAR ${row.p} g protein, ${Math.round((row.kmin + row.kmax) / 2)} kcal — still need ${parts.join(', ')}`;
  } finally {
    db.close();
  }
}

async function main() {
  try {
    const line = computeRemainingLine({
      dbPath: DEFAULT_MEALS_DB_PATH,
      dateArg: process.argv[2],
    });
    console.log(line);
  } catch (err) {
    console.error(JSON.stringify({ error: String(err?.message || err).slice(0, 1000) }));
    process.exitCode = 2;
  }
}

const isDirect = process.argv[1] && (
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href ||
  import.meta.url === pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href
);
if (isDirect) await main();
