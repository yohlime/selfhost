#!/usr/bin/env node
/**
 * Staged transactionally-safe split migration for Fitness SQLite databases.
 *
 * Source-derived domain mapping:
 *   health domain: observations, daily, workouts, exercise_sets, sync_runs, sync_state
 *   meal domain:   foods, food_versions, meals, meal_items, api_cache,
 *                  nutrition_totals, nutrition_notes
 *
 * Safety properties:
 * - Source is opened read-only and first copied via SQLite `VACUUM INTO`
 *   (consistent snapshot including committed WAL state).
 * - Candidates are built in destination filesystem temp paths, verified, then
 *   atomically renamed; a state manifest records every publication step.
 * - Split candidates are VACUUMed to purge dropped-domain pages from the file.
 * - Unknown tables or cross-domain FKs/views/triggers fail closed.
 * - Destination schema, metadata, table data digests and FK integrity are
 *   verified before publication. Production data is never printed.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import {
  HEALTH_DOMAIN_TABLES,
  MEAL_DOMAIN_TABLES,
  isMainModule,
} from '../lib/trusted.mjs';

export const MIGRATION_SCHEMA = 'openclaw.fitness.split-migration.v1';
export const HEALTH_TABLES = new Set(HEALTH_DOMAIN_TABLES);
export const MEAL_TABLES = new Set(MEAL_DOMAIN_TABLES);
export const ALL_DOMAIN_TABLES = new Set([...HEALTH_TABLES, ...MEAL_TABLES]);

function fail(message) {
  throw new Error(message);
}

export function quoteIdent(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

export function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

export function sha256FileSync(filePath) {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY);
  try {
    const hash = crypto.createHash('sha256');
    const buf = Buffer.alloc(1024 * 1024);
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

function assertRealDirectory(dirPath) {
  const normalized = path.resolve(dirPath);
  const st = fs.lstatSync(normalized);
  if (!st.isDirectory() || st.isSymbolicLink()) fail(`not a real directory: ${normalized}`);
  if (fs.realpathSync(normalized) !== normalized) fail(`directory traverses symlink: ${normalized}`);
  return normalized;
}

function assertSourceFile(filePath) {
  const normalized = path.resolve(filePath);
  let st;
  try { st = fs.lstatSync(normalized); } catch (e) { fail(`source unavailable: ${normalized}: ${e.code || e.message}`); }
  if (st.isSymbolicLink()) fail(`source symlink rejected: ${normalized}`);
  if (!st.isFile()) fail(`source not a regular file: ${normalized}`);
  if (st.nlink !== 1) fail(`source hard-linked file rejected: ${normalized}`);
  return normalized;
}

function assertDestinationPath(filePath) {
  const normalized = path.resolve(filePath);
  assertRealDirectory(path.dirname(normalized));
  try {
    const st = fs.lstatSync(normalized);
    if (st.isSymbolicLink()) fail(`destination symlink rejected: ${normalized}`);
    if (!st.isFile()) fail(`destination not a regular file: ${normalized}`);
    if (st.nlink !== 1) fail(`destination hard-linked file rejected: ${normalized}`);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  return normalized;
}

function removeIfExists(filePath) {
  try { fs.unlinkSync(filePath); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

export function readDatabaseMeta(db) {
  const one = (sql) => {
    const row = db.prepare(sql).get();
    return row ? Object.values(row)[0] : null;
  };
  return {
    user_version: Number(one('PRAGMA user_version')),
    application_id: Number(one('PRAGMA application_id')),
    journal_mode: String(one('PRAGMA journal_mode')),
  };
}

export async function createConsistentSnapshot(sourcePath, destPath) {
  const source = assertSourceFile(sourcePath);
  const dest = path.resolve(destPath);
  assertRealDirectory(path.dirname(dest));
  if (fs.existsSync(dest)) fail(`snapshot destination already exists: ${dest}`);
  const db = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
  let meta;
  try {
    // SQLite online backup works with a read-only source connection and a live
    // WAL/shm pair, producing a single consistent destination file.
    meta = readDatabaseMeta(db);
    await backup(db, dest);
  } finally {
    db.close();
  }
  fs.chmodSync(dest, 0o600);
  const ro = new DatabaseSync(dest, { readOnly: true, timeout: 5000 });
  try {
    const ic = ro.prepare('PRAGMA integrity_check').all().map((r) => String(Object.values(r)[0]));
    if (ic.length !== 1 || ic[0] !== 'ok') fail(`snapshot integrity_check failed: ${ic.join(',')}`);
  } finally {
    ro.close();
  }
  return { ...meta, snapshot_path: dest, snapshot_sha256: sha256FileSync(dest) };
}

export function schemaObjects(db) {
  return db.prepare(
    "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
  ).all().map((r) => ({ type: r.type, name: r.name, tbl_name: r.tbl_name, sql: r.sql }));
}

function userTables(db) {
  return schemaObjects(db).filter((o) => o.type === 'table').map((o) => o.name);
}

function regexEscape(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function referencedKnownTables(sql, knownTables) {
  const found = new Set();
  if (!sql) return found;
  for (const name of knownTables) {
    if (new RegExp(`\\b${regexEscape(name)}\\b`, 'i').test(sql)) found.add(name);
  }
  return found;
}

export function discoverSchema(db) {
  const objects = schemaObjects(db);
  const tables = objects.filter((o) => o.type === 'table');
  const tableNames = tables.map((o) => o.name);
  for (const name of tableNames) {
    if (!ALL_DOMAIN_TABLES.has(name)) fail(`unknown source table requires operator classification: ${name}`);
  }
  const classification = {
    tables: {
      health: [...tableNames.filter((n) => HEALTH_TABLES.has(n))].sort(),
      meal: [...tableNames.filter((n) => MEAL_TABLES.has(n))].sort(),
    },
    objects: {
      health: { views: [], triggers: [], indexes: [] },
      meal: { views: [], triggers: [], indexes: [] },
    },
    metadata: readDatabaseMeta(db),
  };
  const domainOfTable = (name) => HEALTH_TABLES.has(name) ? 'health' : MEAL_TABLES.has(name) ? 'meal' : null;
  for (const table of tableNames) {
    const domain = domainOfTable(table);
    const fks = db.prepare(`PRAGMA foreign_key_list(${quoteIdent(table)})`).all();
    for (const fk of fks) {
      const targetDomain = domainOfTable(fk.table);
      if (!targetDomain) fail(`foreign key from ${table} references unknown table ${fk.table}`);
      if (targetDomain !== domain) fail(`cross-domain foreign key rejected: ${table} -> ${fk.table}`);
    }
  }
  for (const obj of objects) {
    if (obj.type === 'table') continue;
    if (obj.type === 'index') {
      const domain = domainOfTable(obj.tbl_name);
      if (!domain) fail(`index ${obj.name} has unknown table ${obj.tbl_name}`);
      classification.objects[domain].indexes.push(obj);
      continue;
    }
    if (obj.type === 'view' || obj.type === 'trigger') {
      const refs = referencedKnownTables(obj.sql, tableNames);
      const domains = new Set([...refs].map(domainOfTable).filter(Boolean));
      if (domains.size === 0) {
        const fallback = domainOfTable(obj.tbl_name);
        if (!fallback) fail(`cannot classify ${obj.type} ${obj.name}`);
        domains.add(fallback);
      }
      if (domains.size > 1) fail(`cross-domain ${obj.type} rejected: ${obj.name}`);
      const [domain] = [...domains];
      if (obj.type === 'view') classification.objects[domain].views.push(obj);
      else classification.objects[domain].triggers.push(obj);
    }
  }
  return classification;
}

function normalizeRowsValue(value) {
  if (value instanceof Uint8Array) return { __blob_b64: Buffer.from(value).toString('base64') };
  if (typeof value === 'bigint') return { __bigint: value.toString() };
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return 0;
    if (Number.isNaN(value)) return { __number: 'NaN' };
    if (!Number.isFinite(value)) return { __number: value > 0 ? 'Infinity' : '-Infinity' };
  }
  return value;
}

export function tableDigest(db, table) {
  const info = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all();
  if (!info.length) fail(`table missing: ${table}`);
  const cols = info.map((r) => r.name);
  const pks = info.filter((r) => Number(r.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map((r) => r.name);
  const orderCols = pks.length ? pks : cols;
  const orderSql = orderCols.map(quoteIdent).join(', ');
  const rows = db.prepare(`SELECT ${cols.map(quoteIdent).join(', ')} FROM ${quoteIdent(table)} ORDER BY ${orderSql}`).all();
  const hash = crypto.createHash('sha256');
  hash.update(JSON.stringify({ table, columns: cols, order: orderCols }) + '\n');
  for (const row of rows) {
    hash.update(JSON.stringify(cols.map((c) => normalizeRowsValue(row[c]))) + '\n');
  }
  return { table, count: rows.length, sha256: hash.digest('hex'), columns: cols };
}

function expectedDomainObjects(sourceSnapshot, classification, domain) {
  const tables = new Set(classification.tables[domain]);
  const expected = [];
  for (const obj of schemaObjects(sourceSnapshot)) {
    if (obj.type === 'table' && tables.has(obj.name)) expected.push(obj);
    else if (obj.type === 'index' && tables.has(obj.tbl_name)) expected.push(obj);
  }
  for (const obj of classification.objects[domain].views) expected.push(obj);
  for (const obj of classification.objects[domain].triggers) expected.push(obj);
  const unique = new Map(expected.map((o) => [`${o.type}:${o.name}`, o]));
  return [...unique.values()].sort((a, b) => `${a.type}:${a.name}`.localeCompare(`${b.type}:${b.name}`));
}

function candidateDomainObjects(db, domain) {
  const tables = new Set(domain === 'health' ? HEALTH_TABLES : MEAL_TABLES);
  return schemaObjects(db).filter((o) => {
    if (o.type === 'table') return tables.has(o.name);
    if (o.type === 'index' || o.type === 'trigger') return tables.has(o.tbl_name);
    if (o.type === 'view') return true;
    return false;
  }).sort((a, b) => `${a.type}:${a.name}`.localeCompare(`${b.type}:${b.name}`));
}

export function verifyDomainCandidate(sourceSnapshotPath, candidatePath, domain, classification) {
  const source = new DatabaseSync(sourceSnapshotPath, { readOnly: true, timeout: 5000 });
  const cand = new DatabaseSync(candidatePath, { readOnly: true, timeout: 5000 });
  try {
    const expectedTables = classification.tables[domain];
    const actualTables = userTables(cand).sort();
    if (JSON.stringify(actualTables) !== JSON.stringify(expectedTables)) {
      fail(`${domain} candidate table coverage mismatch: ${actualTables.join(',')}`);
    }
    const expectedObjs = expectedDomainObjects(source, classification, domain);
    const actualObjs = candidateDomainObjects(cand, domain);
    if (JSON.stringify(expectedObjs) !== JSON.stringify(actualObjs)) {
      fail(`${domain} candidate schema objects mismatch`);
    }
    const expectedMeta = classification.metadata;
    const actualMeta = readDatabaseMeta(cand);
    if (actualMeta.user_version !== expectedMeta.user_version) fail(`${domain} candidate user_version mismatch`);
    if (actualMeta.application_id !== expectedMeta.application_id) fail(`${domain} candidate application_id mismatch`);
    if (actualMeta.journal_mode.toLowerCase() !== 'wal') fail(`${domain} candidate journal_mode is not WAL`);
    const ic = cand.prepare('PRAGMA integrity_check').all().map((r) => String(Object.values(r)[0]));
    if (ic.length !== 1 || ic[0] !== 'ok') fail(`${domain} candidate integrity_check failed: ${ic.join(',')}`);
    const fkRows = cand.prepare('PRAGMA foreign_key_check').all();
    if (fkRows.length) fail(`${domain} candidate foreign_key_check failed`);
    const digests = {};
    for (const table of expectedTables) {
      const srcDigest = tableDigest(source, table);
      const dstDigest = tableDigest(cand, table);
      if (srcDigest.count !== dstDigest.count || srcDigest.sha256 !== dstDigest.sha256) {
        fail(`${domain} candidate data digest mismatch for table ${table}`);
      }
      digests[table] = { count: dstDigest.count, sha256: dstDigest.sha256 };
    }
    return {
      domain,
      tables: actualTables,
      digests,
      metadata: actualMeta,
    };
  } finally {
    source.close();
    cand.close();
  }
}

function purgeOppositeDomain(candidatePath, domain, classification) {
  const dropTables = domain === 'health' ? classification.tables.meal : classification.tables.health;
  const dropObjects = domain === 'health' ? classification.objects.meal : classification.objects.health;
  const db = new DatabaseSync(candidatePath, { timeout: 5000 });
  try {
    db.exec('PRAGMA foreign_keys = OFF;');
    for (const obj of dropObjects.triggers) db.exec(`DROP TRIGGER IF EXISTS ${quoteIdent(obj.name)};`);
    for (const obj of dropObjects.views) db.exec(`DROP VIEW IF EXISTS ${quoteIdent(obj.name)};`);
    for (const table of [...dropTables].reverse()) db.exec(`DROP TABLE IF EXISTS ${quoteIdent(table)};`);
    db.exec('VACUUM;');
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    db.close();
  }
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${candidatePath}${suffix}`;
    if (fs.existsSync(sidecar)) {
      const st = fs.statSync(sidecar);
      if (st.size !== 0) fail(`unexpected non-empty sidecar after candidate close: ${sidecar}`);
      fs.unlinkSync(sidecar);
    }
  }
  fs.chmodSync(candidatePath, 0o600);
}

function buildCandidate(snapshotPath, candidatePath, domain, classification) {
  assertRealDirectory(path.dirname(candidatePath));
  removeIfExists(candidatePath);
  removeIfExists(`${candidatePath}-wal`);
  removeIfExists(`${candidatePath}-shm`);
  fs.copyFileSync(snapshotPath, candidatePath);
  fs.chmodSync(candidatePath, 0o600);
  purgeOppositeDomain(candidatePath, domain, classification);
  return verifyDomainCandidate(snapshotPath, candidatePath, domain, classification);
}

function writeStateAtomic(statePath, state) {
  const normalized = path.resolve(statePath);
  assertRealDirectory(path.dirname(normalized));
  const tmp = `${normalized}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const bytes = Buffer.from(JSON.stringify(state, null, 2) + '\n', 'utf8');
  const fd = fs.openSync(tmp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, normalized);
}

function readState(statePath) {
  const state = JSON.parse(fs.readFileSync(path.resolve(statePath), 'utf8'));
  if (!state || state.schema !== MIGRATION_SCHEMA) fail('invalid migration state schema');
  return state;
}

function destinationMatchesExpected(destPath, snapshotPath, domain, classification) {
  if (!fs.existsSync(destPath)) return false;
  try {
    verifyDomainCandidate(snapshotPath, destPath, domain, classification);
    return true;
  } catch {
    return false;
  }
}

export async function migrateSplit({
  sourcePath,
  healthDest,
  mealsDest,
  statePath,
  now = () => new Date(),
  failAfter = 'none',
} = {}) {
  if (!sourcePath || !healthDest || !mealsDest || !statePath) {
    fail('sourcePath, healthDest, mealsDest and statePath are required');
  }
  const source = assertSourceFile(sourcePath);
  const healthFinal = assertDestinationPath(healthDest);
  const mealsFinal = assertDestinationPath(mealsDest);
  if (healthFinal === mealsFinal) fail('health and meal destinations must differ');
  const stateFinal = path.resolve(statePath);
  assertRealDirectory(path.dirname(stateFinal));
  const migrationId = `${Date.now()}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const snapshotPath = path.join(path.dirname(healthFinal), `.fitness-split-snapshot-${migrationId}.db`);
  const healthCandidate = path.join(path.dirname(healthFinal), `.${path.basename(healthFinal)}.split-${migrationId}.tmp`);
  const mealsCandidate = path.join(path.dirname(mealsFinal), `.${path.basename(mealsFinal)}.split-${migrationId}.tmp`);

  let sourceHash;
  let snapshotMeta;
  let classification;
  let preserveArtifacts = false;
  try {
    sourceHash = sha256FileSync(source);
    snapshotMeta = await createConsistentSnapshot(source, snapshotPath);
    const snapDb = new DatabaseSync(snapshotPath, { readOnly: true, timeout: 5000 });
    try { classification = discoverSchema(snapDb); } finally { snapDb.close(); }

    // Repeated migration: if both destinations already exist and match the
    // source split exactly, perform a verified no-op (no duplicate records).
    const healthExists = fs.existsSync(healthFinal);
    const mealsExists = fs.existsSync(mealsFinal);
    if (healthExists || mealsExists) {
      if (healthExists && mealsExists
          && destinationMatchesExpected(healthFinal, snapshotPath, 'health', classification)
          && destinationMatchesExpected(mealsFinal, snapshotPath, 'meal', classification)) {
        removeIfExists(snapshotPath);
        return {
          status: 'already-migrated',
          source_sha256: sourceHash,
          snapshot_sha256: snapshotMeta.snapshot_sha256,
          health: { path: healthFinal, tables: classification.tables.health },
          meals: { path: mealsFinal, tables: classification.tables.meal },
          changed: false,
        };
      }
      fail('destination exists and does not match this source split; refusing to overwrite');
    }

    const healthVerification = buildCandidate(snapshotPath, healthCandidate, 'health', classification);
    const mealsVerification = buildCandidate(snapshotPath, mealsCandidate, 'meal', classification);
    const state = {
      schema: MIGRATION_SCHEMA,
      migration_id: migrationId,
      created_at: now().toISOString(),
      source_path: source,
      source_sha256: sourceHash,
      snapshot_path: snapshotPath,
      snapshot_sha256: snapshotMeta.snapshot_sha256,
      source_metadata: classification.metadata,
      health_dest: healthFinal,
      meals_dest: mealsFinal,
      health_candidate: healthCandidate,
      meals_candidate: mealsCandidate,
      health_candidate_sha256: sha256FileSync(healthCandidate),
      meals_candidate_sha256: sha256FileSync(mealsCandidate),
      health_tables: classification.tables.health,
      meals_tables: classification.tables.meal,
      verification: { health: healthVerification, meals: mealsVerification },
      published: { health: false, meals: false },
      stage: 'staged',
    };
    writeStateAtomic(stateFinal, state);
    preserveArtifacts = true;

    try {
      fs.renameSync(healthCandidate, healthFinal);
      state.published.health = true;
      state.stage = 'published-health';
      writeStateAtomic(stateFinal, state);
      if (failAfter === 'health') fail('synthetic failure after publishing health candidate');
      fs.renameSync(mealsCandidate, mealsFinal);
      state.published.meals = true;
      state.stage = 'completed';
      state.completed_at = now().toISOString();
      writeStateAtomic(stateFinal, state);
      removeIfExists(snapshotPath);
      return {
        status: 'published',
        migration_id: migrationId,
        source_sha256: sourceHash,
        health: { path: healthFinal, ...healthVerification },
        meals: { path: mealsFinal, ...mealsVerification },
        changed: true,
      };
    } catch (err) {
      // Keep manifest and any remaining candidate/snapshot for recoverSplitMigration.
      if (state.stage === 'staged') {
        removeIfExists(healthCandidate);
        removeIfExists(healthCandidate + '-wal');
        removeIfExists(healthCandidate + '-shm');
        removeIfExists(mealsCandidate);
        removeIfExists(mealsCandidate + '-wal');
        removeIfExists(mealsCandidate + '-shm');
        removeIfExists(snapshotPath);
        removeIfExists(stateFinal);
        preserveArtifacts = false;
      }
      throw err;
    }
  } catch (err) {
    if (!preserveArtifacts) {
      for (const f of [healthCandidate, mealsCandidate, snapshotPath]) {
        removeIfExists(f);
        removeIfExists(`${f}-wal`);
        removeIfExists(`${f}-shm`);
      }
    }
    throw err;
  }
}

export function recoverSplitMigration({ statePath, action } = {}) {
  if (!['resume', 'rollback'].includes(action)) fail('action must be resume or rollback');
  const state = readState(statePath);
  const snapshotPath = state.snapshot_path;
  const candidates = [
    ['health', state.health_dest, state.health_candidate, state.health_candidate_sha256],
    ['meals', state.meals_dest, state.meals_candidate, state.meals_candidate_sha256],
  ];
  if (action === 'rollback') {
    const removed = [];
    for (const [domain, dest, candidate, candHash] of candidates) {
      if (fs.existsSync(dest)) {
        const actual = sha256FileSync(dest);
        if (actual !== candHash) {
          fail(`${domain} destination changed since publication; preserving it (use merge rollback)`);
        }
        // Only remove if it was published in this manifest or candidate is gone and stage not staged.
        if (!state.published[domain] && fs.existsSync(candidate)) {
          fail(`${domain} destination exists but manifest marks it unpublished`);
        }
        fs.unlinkSync(dest);
        for (const suffix of ['-wal', '-shm']) removeIfExists(`${dest}${suffix}`);
        removed.push(domain);
      }
      removeIfExists(candidate);
      for (const suffix of ['-wal', '-shm']) removeIfExists(`${candidate}${suffix}`);
    }
    removeIfExists(snapshotPath);
    state.published = { health: false, meals: false };
    state.stage = 'rolled-back';
    state.rolled_back_at = new Date().toISOString();
    writeStateAtomic(path.resolve(statePath), state);
    return { status: 'rolled-back', removed, source_untouched: state.source_path };
  }

  // resume
  for (const [domain, dest, candidate, candHash] of candidates) {
    const destExists = fs.existsSync(dest);
    const candExists = fs.existsSync(candidate);
    if (destExists) {
      if (sha256FileSync(dest) !== candHash) fail(`${domain} destination differs from staged candidate; refusing resume`);
      state.published[domain] = true;
      removeIfExists(candidate);
      continue;
    }
    if (!candExists) fail(`${domain} destination and candidate are both missing; cannot resume`);
    if (sha256FileSync(candidate) !== candHash) fail(`${domain} candidate hash mismatch`);
    fs.renameSync(candidate, dest);
    state.published[domain] = true;
    if (domain === 'health') state.stage = 'published-health';
  }
  // Both destinations match candidate hashes already verified before state write.
  if (!fs.existsSync(state.health_dest) || !fs.existsSync(state.meals_dest)) {
    fail('one or both destinations missing after resume');
  }
  if (sha256FileSync(state.health_dest) !== state.health_candidate_sha256
      || sha256FileSync(state.meals_dest) !== state.meals_candidate_sha256) {
    fail('destination hash mismatch after resume');
  }
  removeIfExists(snapshotPath);
  state.stage = 'completed';
  state.completed_at = new Date().toISOString();
  writeStateAtomic(path.resolve(statePath), state);
  return {
    status: 'resumed-complete',
    migration_id: state.migration_id,
    health: state.health_dest,
    meals: state.meals_dest,
  };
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
    let result;
    if (args.recover) {
      result = recoverSplitMigration({ statePath: args.recover, action: args.action || 'resume' });
    } else {
      result = await migrateSplit({
        sourcePath: args.source,
        healthDest: args['health-dest'],
        mealsDest: args['meals-dest'],
        statePath: args.state,
      });
    }
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(JSON.stringify({ error: String(err?.message || err).slice(0, 1000) }));
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) {
  await main();
}
