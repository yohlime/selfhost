#!/usr/bin/env node
/**
 * Staged rollback merge helper: reconstruct a single workspace health.db from
 * current split health.db and meals.db, preserving post-migration records.
 *
 * The original pre-migration backup supplies the authoritative user_version
 * and application_id. Table/index/view/trigger schemas and data come from the
 * current split databases, so additive schema changes made after migration are
 * preserved. This script only operates on operator-supplied copies/fixtures.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  HEALTH_DOMAIN_TABLES,
  MEAL_DOMAIN_TABLES,
  isMainModule,
} from '../lib/trusted.mjs';
import {
  createConsistentSnapshot,
  discoverSchema,
  quoteIdent,
  readDatabaseMeta,
  schemaObjects,
  sha256FileSync,
  sqlString,
  tableDigest,
} from './split-databases.mjs';

const HEALTH_TABLES = new Set(HEALTH_DOMAIN_TABLES);
const MEAL_TABLES = new Set(MEAL_DOMAIN_TABLES);

function fail(message) { throw new Error(message); }
function removeIfExists(p) { try { fs.unlinkSync(p); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
function assertRealDir(dir) {
  const n = path.resolve(dir);
  const st = fs.lstatSync(n);
  if (!st.isDirectory() || st.isSymbolicLink()) fail(`not a real directory: ${n}`);
  if (fs.realpathSync(n) !== n) fail(`directory traverses symlink: ${n}`);
  return n;
}

function snapshotTableNames(snapshotPath) {
  const db = new DatabaseSync(snapshotPath, { readOnly: true, timeout: 5000 });
  try {
    const cls = discoverSchema(db);
    return { cls, objects: schemaObjects(db) };
  } finally { db.close(); }
}

function verifySingleDomainSnapshot(snapshotPath, expectedDomain, tablesExpected) {
  const db = new DatabaseSync(snapshotPath, { readOnly: true, timeout: 5000 });
  try {
    const cls = discoverSchema(db);
    if (expectedDomain === 'health' && cls.tables.meal.length !== 0) fail('health snapshot contains meal tables');
    if (expectedDomain === 'meal' && cls.tables.health.length !== 0) fail('meal snapshot contains health tables');
    if (JSON.stringify(cls.tables[expectedDomain]) !== JSON.stringify([...tablesExpected].sort())) {
      fail(`${expectedDomain} snapshot table set mismatch`);
    }
    return { cls, objects: schemaObjects(db), meta: cls.metadata };
  } finally { db.close(); }
}

export async function mergeSplitDatabases({
  templatePath,
  healthPath,
  mealsPath,
  outputPath,
  now = () => new Date(),
} = {}) {
  if (!templatePath || !healthPath || !mealsPath || !outputPath) {
    fail('templatePath, healthPath, mealsPath and outputPath are required');
  }
  const outputFinal = path.resolve(outputPath);
  assertRealDir(path.dirname(outputFinal));
  if (fs.existsSync(outputFinal)) fail(`merge output already exists: ${outputFinal}`);
  const id = `${Date.now()}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const tempPaths = {
    template: path.join(path.dirname(outputFinal), `.merge-template-${id}.db`),
    health: path.join(path.dirname(outputFinal), `.merge-health-${id}.db`),
    meals: path.join(path.dirname(outputFinal), `.merge-meals-${id}.db`),
    candidate: path.join(path.dirname(outputFinal), `.merge-candidate-${id}.db`),
  };
  let published = false;
  try {
    const templateSnap = await createConsistentSnapshot(templatePath, tempPaths.template);
    const healthSnap = await createConsistentSnapshot(healthPath, tempPaths.health);
    const mealsSnap = await createConsistentSnapshot(mealsPath, tempPaths.meals);
    const templateMeta = (() => {
      const db = new DatabaseSync(tempPaths.template, { readOnly: true, timeout: 5000 });
      try { return readDatabaseMeta(db); } finally { db.close(); }
    })();
    const healthInfo = verifySingleDomainSnapshot(tempPaths.health, 'health', HEALTH_TABLES);
    const mealsInfo = verifySingleDomainSnapshot(tempPaths.meals, 'meal', MEAL_TABLES);
    const templateTables = snapshotTableNames(tempPaths.template).cls.tables;
    // Template metadata only; table schemas can be newer (additive columns/tables).
    const missingTemplateHealth = healthInfo.cls.tables.health.filter((t) => !templateTables.health.includes(t) && !templateTables.meal.includes(t));
    const missingTemplateMeal = mealsInfo.cls.tables.meal.filter((t) => !templateTables.health.includes(t) && !templateTables.meal.includes(t));
    // Newly created tables after migration are allowed; tables absent from template are noted in result.

    // Build candidate from current split schemas and data.
    const out = new DatabaseSync(tempPaths.candidate);
    try {
      out.exec(`PRAGMA foreign_keys = OFF; PRAGMA user_version = ${Number(templateMeta.user_version)}; PRAGMA application_id = ${Number(templateMeta.application_id)};`);
      out.exec(`ATTACH DATABASE ${sqlString(tempPaths.health)} AS h`);
      out.exec(`ATTACH DATABASE ${sqlString(tempPaths.meals)} AS m`);
      const sourceObjects = (alias) => out.prepare(
        `SELECT type,name,tbl_name,sql FROM ${alias}.sqlite_schema
         WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
         ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 WHEN 'trigger' THEN 3 ELSE 4 END, name`,
      ).all().map((r) => ({ type: r.type, name: r.name, tbl_name: r.tbl_name, sql: r.sql }));
      const hObjects = sourceObjects('h');
      const mObjects = sourceObjects('m');
      const names = new Set();
      for (const obj of [...hObjects, ...mObjects]) {
        const key = `${obj.type}:${obj.name}`;
        if (names.has(key)) fail(`schema object name collision: ${key}`);
        names.add(key);
      }
      out.exec('BEGIN IMMEDIATE');
      try {
        for (const obj of [...hObjects, ...mObjects]) {
          out.exec(obj.sql);
        }
        for (const [alias, tables] of [['h', healthInfo.cls.tables.health], ['m', mealsInfo.cls.tables.meal]]) {
          for (const table of tables) {
            const cols = out.prepare(`PRAGMA ${alias}.table_info(${quoteIdent(table)})`).all().map((c) => c.name);
            if (!cols.length) fail(`missing columns for ${table}`);
            const colSql = cols.map(quoteIdent).join(', ');
            out.exec(`INSERT INTO main.${quoteIdent(table)} (${colSql}) SELECT ${colSql} FROM ${alias}.${quoteIdent(table)}`);
          }
        }
        // Preserve any explicit sequence values for copied tables.
        const hasMainSeq = out.prepare("SELECT count(*) n FROM main.sqlite_schema WHERE type='table' AND name='sqlite_sequence'").get().n > 0;
        if (hasMainSeq) {
          for (const [alias, tables] of [['h', healthInfo.cls.tables.health], ['m', mealsInfo.cls.tables.meal]]) {
            const hasSourceSeq = out.prepare(`SELECT count(*) n FROM ${alias}.sqlite_schema WHERE type='table' AND name='sqlite_sequence'`).get().n > 0;
            if (!hasSourceSeq) continue;
            const seqRows = out.prepare(`SELECT name, seq FROM ${alias}.sqlite_sequence`).all();
            const del = out.prepare('DELETE FROM main.sqlite_sequence WHERE name = ?');
            const ins = out.prepare('INSERT INTO main.sqlite_sequence (name, seq) VALUES (?, ?)');
            for (const row of seqRows) {
              if (!tables.includes(row.name)) continue;
              del.run(row.name);
              ins.run(row.name, row.seq);
            }
          }
        }
        out.exec('COMMIT');
      } catch (err) {
        try { out.exec('ROLLBACK'); } catch { /* ignore */ }
        throw err;
      }
      out.exec('DETACH DATABASE h; DETACH DATABASE m;');
      const fk = out.prepare('PRAGMA foreign_key_check').all();
      if (fk.length) fail('merged foreign_key_check failed');
      const ic = out.prepare('PRAGMA integrity_check').all().map((r) => String(Object.values(r)[0]));
      if (ic.length !== 1 || ic[0] !== 'ok') fail(`merged integrity_check failed: ${ic.join(',')}`);
      out.exec('VACUUM;');
      out.exec('PRAGMA journal_mode = WAL;');
    } finally {
      out.close();
    }
    for (const suffix of ['-wal', '-shm']) {
      const side = `${tempPaths.candidate}${suffix}`;
      if (fs.existsSync(side)) {
        if (fs.statSync(side).size !== 0) fail('non-empty merge candidate sidecar');
        fs.unlinkSync(side);
      }
    }
    fs.chmodSync(tempPaths.candidate, 0o600);

    // Verify merged candidate schema/data against current split snapshots.
    const verify = new DatabaseSync(tempPaths.candidate, { readOnly: true, timeout: 5000 });
    let resultHealth;
    let resultMeals;
    try {
      const meta = readDatabaseMeta(verify);
      if (meta.user_version !== templateMeta.user_version) fail('merged user_version mismatch');
      if (meta.application_id !== templateMeta.application_id) fail('merged application_id mismatch');
      if (meta.journal_mode.toLowerCase() !== 'wal') fail('merged journal_mode is not WAL');
      const expectedObjects = [...healthInfo.objects, ...mealsInfo.objects]
        .sort((a, b) => `${a.type}:${a.name}`.localeCompare(`${b.type}:${b.name}`));
      const actualObjects = schemaObjects(verify)
        .sort((a, b) => `${a.type}:${a.name}`.localeCompare(`${b.type}:${b.name}`));
      if (JSON.stringify(expectedObjects) !== JSON.stringify(actualObjects)) fail('merged schema objects mismatch');
      const ic = verify.prepare('PRAGMA integrity_check').all().map((r) => String(Object.values(r)[0]));
      if (ic.length !== 1 || ic[0] !== 'ok') fail(`merged integrity_check failed: ${ic.join(',')}`);
      if (verify.prepare('PRAGMA foreign_key_check').all().length) fail('merged foreign_key_check failed');
      const hdb = new DatabaseSync(tempPaths.health, { readOnly: true, timeout: 5000 });
      const mdb = new DatabaseSync(tempPaths.meals, { readOnly: true, timeout: 5000 });
      try {
        resultHealth = {};
        for (const table of healthInfo.cls.tables.health) {
          const a = tableDigest(hdb, table);
          const b = tableDigest(verify, table);
          if (a.count !== b.count || a.sha256 !== b.sha256) fail(`merged health table mismatch: ${table}`);
          resultHealth[table] = { count: b.count, sha256: b.sha256 };
        }
        resultMeals = {};
        for (const table of mealsInfo.cls.tables.meal) {
          const a = tableDigest(mdb, table);
          const b = tableDigest(verify, table);
          if (a.count !== b.count || a.sha256 !== b.sha256) fail(`merged meal table mismatch: ${table}`);
          resultMeals[table] = { count: b.count, sha256: b.sha256 };
        }
      } finally {
        hdb.close();
        mdb.close();
      }
    } finally {
      verify.close();
    }

    fs.renameSync(tempPaths.candidate, outputFinal);
    published = true;
    return {
      status: 'merged',
      output: outputFinal,
      output_sha256: sha256FileSync(outputFinal),
      generated_at: now().toISOString(),
      template_sha256: templateSnap.snapshot_sha256,
      health_source_sha256: healthSnap.snapshot_sha256,
      meals_source_sha256: mealsSnap.snapshot_sha256,
      user_version: templateMeta.user_version,
      application_id: templateMeta.application_id,
      new_tables_after_migration: [...missingTemplateHealth, ...missingTemplateMeal],
      health_tables: resultHealth,
      meal_tables: resultMeals,
    };
  } catch (err) {
    if (!published) removeIfExists(tempPaths.candidate);
    throw err;
  } finally {
    for (const p of Object.values(tempPaths)) removeIfExists(p);
  }
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) fail(`unexpected argument: ${a}`);
    const key = a.slice(2);
    const val = argv[++i];
    if (val === undefined) fail(`missing value for --${key}`);
    args[key] = val;
  }
  return args;
}

async function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    const result = await mergeSplitDatabases({
      templatePath: args.template,
      healthPath: args.health,
      mealsPath: args.meals,
      outputPath: args.output,
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(JSON.stringify({ error: String(err?.message || err).slice(0, 1000) }));
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) {
  await main();
}
