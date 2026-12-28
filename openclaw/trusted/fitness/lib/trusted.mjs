/**
 * Shared operator-controlled path, database and lock helpers for the Fitness
 * trusted execution boundary.
 *
 * Production paths are fixed constants. Tests may pass explicit temp fixture
 * paths to exported functions; no production entrypoint accepts a path from
 * the environment or from an agent-writable workspace.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

export const TRUSTED_FITNESS_ROOT = '/opt/openclaw-trusted/fitness';
export const FITNESS_DATA_DIR = '/opt/openclaw-fitness-data';
export const FITNESS_DB_PATH = '/opt/openclaw-fitness-data/health.db';
export const FITNESS_WRITER_LOCK_PATH = '/opt/openclaw-fitness-data/writer.lock';

export const WORKSPACE_FITNESS_DIR = '/home/node/.openclaw/workspace-fitness';
export const MEALS_DB_RELATIVE_PATH = '../data/meals.db';
export const MEALS_DB_NAME = 'meals.db';
export const HEALTH_REPORT_DB_PATH = '/home/node/.openclaw/workspace-fitness/data/health-report.db';
export const HEALTH_REPORT_STATUS_PATH = '/opt/openclaw-fitness-data/report-publication-status.json';
export const HEALTH_REPORT_SCHEMA = 'openclaw.health-report.v1';
// Twice-daily schedule (09:00/21:00 Asia/Manila = 12h max interval) + 2h grace.
export const HEALTH_REPORT_MAX_AGE_MS = 14 * 60 * 60 * 1000;
export const MAX_HEALTH_REPORT_BYTES = 32 * 1024 * 1024;

// Source-derived table ownership for the two-database separation.
export const HEALTH_DOMAIN_TABLES = Object.freeze([
  'daily',
  'exercise_sets',
  'observations',
  'sync_runs',
  'sync_state',
  'workouts',
]);
export const MEAL_DOMAIN_TABLES = Object.freeze([
  'api_cache',
  'food_versions',
  'foods',
  'meal_items',
  'meals',
  'nutrition_notes',
  'nutrition_totals',
]);

// Superseded Phase 6A.4c projection artifacts (kept for historical staging only).
export const PROJECTION_DIR = '/home/node/.openclaw/workspace-fitness/trusted-projection';
export const PROJECTION_PATH = '/home/node/.openclaw/workspace-fitness/trusted-projection/nutrition-projection.json';

export const GARMIN_MCP_URL = 'http://garmin-mcp:8000/mcp';
export const MANILA_TZ = 'Asia/Manila';

export const MAX_PROJECTION_BYTES = 16 * 1024;
export const MAX_PROJECTION_AGE_MS = 30 * 60 * 1000;

/** Resolve and validate a real directory path with no symlink components. */
export function assertRealDirectory(dirPath) {
  if (typeof dirPath !== 'string' || !path.isAbsolute(dirPath)) {
    throw new Error(`directory path must be absolute: ${String(dirPath)}`);
  }
  const normalized = path.resolve(dirPath);
  let stat;
  try {
    stat = fs.lstatSync(normalized);
  } catch (error) {
    throw new Error(`directory unavailable: ${normalized}: ${error.code || error.message}`);
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`not a real directory: ${normalized}`);
  }
  const real = fs.realpathSync(normalized);
  if (real !== normalized) {
    throw new Error(`directory path traverses a symlink: ${normalized} -> ${real}`);
  }
  return normalized;
}

/** Validate an existing regular file or return null when absent. */
export function assertRegularFileOrAbsent(filePath, { maxBytes = null } = {}) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
    throw new Error(`file path must be absolute: ${String(filePath)}`);
  }
  const normalized = path.resolve(filePath);
  let stat;
  try {
    stat = fs.lstatSync(normalized);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`cannot stat file ${normalized}: ${error.code || error.message}`);
  }
  if (stat.isSymbolicLink()) throw new Error(`symlink rejected: ${normalized}`);
  if (!stat.isFile()) throw new Error(`not a regular file: ${normalized}`);
  if (stat.nlink !== 1) throw new Error(`hard-linked file rejected: ${normalized}`);
  if (maxBytes !== null && stat.size > maxBytes) {
    throw new Error(`file exceeds size limit (${stat.size} > ${maxBytes}): ${normalized}`);
  }
  return stat;
}

/**
 * Open the authoritative fitness SQLite database with fixed path semantics.
 * - Parent directory must exist and be a real, non-symlinked directory.
 * - A symlink/hardlink/special file is never accepted as the database or its
 *   sidecars.
 * - The database file must already exist; a missing operator data mount fails
 *   closed instead of silently creating an empty database in the container
 *   writable layer.
 */
export function openTrustedDatabase(dbPath, { readOnly = false } = {}) {
  const normalized = path.resolve(dbPath);
  assertRealDirectory(path.dirname(normalized));
  const dbStat = assertRegularFileOrAbsent(normalized);
  if (!dbStat) throw new Error(`database file missing: ${normalized}`);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    assertRegularFileOrAbsent(`${normalized}${suffix}`);
  }
  return new DatabaseSync(normalized, { readOnly, timeout: 5000 });
}

/** Acquire an exclusive, fail-closed writer lock in the operator data dir. */
export function acquireWriterLock(lockPath) {
  const normalized = path.resolve(lockPath);
  assertRealDirectory(path.dirname(normalized));
  let fd;
  try {
    fd = fs.openSync(
      normalized,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new Error(`writer lock already held: ${normalized}`);
    }
    throw new Error(`cannot acquire writer lock ${normalized}: ${error.code || error.message}`);
  }
  try {
    fs.writeFileSync(fd, JSON.stringify({
      pid: process.pid,
      acquired_at: new Date().toISOString(),
    }) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  let released = false;
  return function releaseWriterLock() {
    if (released) return;
    released = true;
    try {
      fs.unlinkSync(normalized);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  };
}

export function readBoundedRegularFile(filePath, { maxBytes }) {
  const normalized = path.resolve(filePath);
  assertRealDirectory(path.dirname(normalized));
  const before = assertRegularFileOrAbsent(normalized, { maxBytes });
  if (!before) throw new Error(`file missing: ${normalized}`);
  let fd;
  try {
    fd = fs.openSync(
      normalized,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    const openedStat = fs.fstatSync(fd);
    if (!openedStat.isFile()) throw new Error(`not a regular file: ${normalized}`);
    if (openedStat.nlink !== 1) throw new Error(`hard-linked file rejected: ${normalized}`);
    if (openedStat.dev !== before.dev || openedStat.ino !== before.ino) {
      throw new Error(`file changed during validation: ${normalized}`);
    }
    if (openedStat.size > maxBytes) {
      throw new Error(`file exceeds size limit (${openedStat.size} > ${maxBytes}): ${normalized}`);
    }
    const chunks = [];
    let total = 0;
    const buf = Buffer.alloc(Math.min(8192, maxBytes + 1));
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) throw new Error(`file exceeds size limit (> ${maxBytes}): ${normalized}`);
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const after = fs.lstatSync(normalized);
    if (!after.isFile() || after.nlink !== 1 || after.dev !== before.dev || after.ino !== before.ino) {
      throw new Error(`file changed while reading: ${normalized}`);
    }
    return Buffer.concat(chunks, total);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Atomically publish a bounded file into a validated directory.
 * The temp file is created exclusively with O_NOFOLLOW and renamed over the
 * destination; a symlink or hard-linked destination is rejected.
 */
export function atomicPublishFile(destPath, bytes, { mode = 0o600 } = {}) {
  const normalized = path.resolve(destPath);
  const dir = assertRealDirectory(path.dirname(normalized));
  const existing = assertRegularFileOrAbsent(normalized);
  if (existing && existing.isFile() && existing.nlink !== 1) {
    throw new Error(`hard-linked destination rejected: ${normalized}`);
  }
  const base = path.basename(normalized);
  const tmp = path.join(
    dir,
    `.${base}.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`,
  );
  let fd;
  try {
    fd = fs.openSync(
      tmp,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
      mode,
    );
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, normalized);
    try {
      const dirFd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch { /* directory fsync is best-effort on this platform */ }
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

/**
 * Open a directory using a pinned chain of O_DIRECTORY|O_NOFOLLOW components
 * under /proc/self/fd, rejecting symlink substitution and non-directories.
 */
export function openPinnedDirectoryPath(dirPath) {
  if (typeof dirPath !== 'string' || !path.isAbsolute(dirPath)) {
    throw new Error(`directory path must be absolute: ${String(dirPath)}`);
  }
  if (dirPath.includes('\0')) throw new Error('NUL byte rejected in directory path');
  const parts = dirPath.split('/').filter(Boolean);
  if (parts.some((p) => p === '.' || p === '..')) throw new Error(`path traversal rejected: ${dirPath}`);
  const C = fs.constants;
  const dirFlags = C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW | (C.O_CLOEXEC || 0);
  let fd = fs.openSync('/', C.O_RDONLY | C.O_DIRECTORY | (C.O_CLOEXEC || 0));
  try {
    for (const part of parts) {
      let next;
      try {
        next = fs.openSync(`/proc/self/fd/${fd}/${part}`, dirFlags);
      } catch (error) {
        throw new Error(`directory path rejected at component ${part}: ${error.code || error.message}`);
      }
      fs.closeSync(fd);
      fd = next;
    }
    const st = fs.fstatSync(fd);
    if (!st.isDirectory()) throw new Error(`not a directory: ${dirPath}`);
    let closed = false;
    return {
      fd,
      dev: st.dev,
      ino: st.ino,
      close() {
        if (closed) return;
        closed = true;
        try { fs.fsyncSync(fd); } catch { /* directory fsync best effort */ }
        fs.closeSync(fd);
      },
    };
  } catch (error) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    throw error;
  }
}

/**
 * Secure atomic publication into a potentially adversarial parent directory.
 * - pinned component traversal (no symlink/.. traversal);
 * - rejects existing symlink/hardlink/special destination;
 * - creates an exclusive temp file in the pinned dir, fsyncs, verifies bytes;
 * - atomic rename within same pinned dir;
 * - verifies the path still resolves to the same parent inode after rename.
 */
export function secureAtomicPublishFile({
  destPath,
  bytes,
  maxBytes = MAX_HEALTH_REPORT_BYTES,
  mode = 0o600,
  testHooks = null,
} = {}) {
  if (typeof destPath !== 'string' || !path.isAbsolute(destPath)) {
    throw new Error(`destination path must be absolute: ${String(destPath)}`);
  }
  if (destPath.includes('\0')) throw new Error('NUL byte rejected in destination path');
  const rawParts = destPath.split('/').filter(Boolean);
  if (rawParts.some((p) => p === '.' || p === '..')) throw new Error(`path traversal rejected: ${destPath}`);
  if (!Buffer.isBuffer(bytes)) throw new Error('publication bytes must be a Buffer');
  if (bytes.length > maxBytes) throw new Error(`publication exceeds size limit (${bytes.length} > ${maxBytes})`);
  const normalized = path.resolve(destPath);
  const parentDir = path.dirname(normalized);
  const base = path.basename(normalized);
  if (!base || base === '.' || base === '..' || base.includes('/')) {
    throw new Error(`invalid destination basename: ${base}`);
  }
  const C = fs.constants;
  const pinned = openPinnedDirectoryPath(parentDir);
  const dirFd = pinned.fd;
  const procPath = (name) => `/proc/self/fd/${dirFd}/${name}`;
  const tmpName = `.${base}.pub-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`;
  const tmpPath = procPath(tmpName);
  const destProcPath = procPath(base);
  let tmpCreated = false;
  try {
    // Reject adversarial existing destination entries; never follow/write through them.
    let existing = null;
    try { existing = fs.lstatSync(destProcPath); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (existing) {
      if (existing.isSymbolicLink()) throw new Error(`symlink destination rejected: ${normalized}`);
      if (!existing.isFile()) throw new Error(`special-file destination rejected: ${normalized}`);
      if (existing.nlink !== 1) throw new Error(`hard-linked destination rejected: ${normalized}`);
    }
    const tmpFd = fs.openSync(
      tmpPath,
      C.O_CREAT | C.O_EXCL | C.O_WRONLY | C.O_NOFOLLOW | (C.O_CLOEXEC || 0),
      mode,
    );
    tmpCreated = true;
    try {
      let offset = 0;
      while (offset < bytes.length) {
        const n = fs.writeSync(tmpFd, bytes, offset, bytes.length - offset);
        if (n <= 0) throw new Error('short write while staging report snapshot');
        offset += n;
      }
      fs.fsyncSync(tmpFd);
    } finally {
      fs.closeSync(tmpFd);
    }
    const tmpStat = fs.lstatSync(tmpPath);
    if (!tmpStat.isFile() || tmpStat.nlink !== 1 || tmpStat.size !== bytes.length) {
      throw new Error('staged publication verification failed');
    }
    if (testHooks && typeof testHooks.beforeRename === 'function') {
      testHooks.beforeRename({ dirPath: parentDir, tmpPath, destPath: destProcPath });
    }
    fs.renameSync(tmpPath, destProcPath);
    tmpCreated = false;
    fs.fsyncSync(dirFd);
    // Re-open parent path and verify it still addresses the same pinned inode.
    const verifyPinned = openPinnedDirectoryPath(parentDir);
    try {
      if (verifyPinned.dev !== pinned.dev || verifyPinned.ino !== pinned.ino) {
        try { fs.unlinkSync(destProcPath); } catch { /* ignore */ }
        throw new Error(`parent directory replaced during publication: ${parentDir}`);
      }
    } finally {
      verifyPinned.close();
    }
    const finalStat = fs.lstatSync(destProcPath);
    if (!finalStat.isFile() || finalStat.nlink !== 1 || finalStat.size !== bytes.length) {
      throw new Error('published destination verification failed');
    }
    return { path: normalized, size: bytes.length, mode: finalStat.mode & 0o777 };
  } catch (error) {
    if (tmpCreated) {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    }
    throw error;
  } finally {
    pinned.close();
  }
}

export function isMainModule(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const entry = path.resolve(argv1);
  const direct = pathToFileURL(entry).href;
  if (metaUrl === direct) return true;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(entry)).href;
  } catch {
    return false;
  }
}
