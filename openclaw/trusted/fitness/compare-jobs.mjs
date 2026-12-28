#!/usr/bin/env node
/**
 * Compare before/after `openclaw automations list --all --json` snapshots.
 * Proves that all nine jobs remain and only the approved Fitness job definition
 * fields changed. Runtime state fields are ignored; credentials/recipient IDs
 * are never printed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from './lib/trusted.mjs';

export const SYNC_MORNING_ID = '2f221a6e-35f8-44af-8d58-0b65a8b11958';
export const SYNC_EVENING_ID = '4febcce6-f620-4d82-8845-541fbdf0231e';
export const WEEKLY_SUMMARY_ID = 'f0d7d2bb-8bb4-4d81-8761-697c13ed40c6';
export const PROTEIN_CHECK_ID = 'ef6d304d-df04-4c52-891d-366a2c2c1148';

const EXPECTED_IDS = new Set([
  SYNC_MORNING_ID,
  SYNC_EVENING_ID,
  WEEKLY_SUMMARY_ID,
  PROTEIN_CHECK_ID,
  'b0d28bac-805c-4b62-be07-7ccab3af04b2',
  '1ff7712b-3b3d-4f22-b5c6-30e8b8772c05',
  '36a2c3ef-7c26-48a7-86d3-856c6891f8ae',
  'd9017301-b660-47ae-8abe-238d7a5a3150',
  'f9eb71b4-491d-4e0a-a1aa-f650964ca2c2',
]);

const VOLATILE_TOP_KEYS = new Set([
  'state',
  'updatedAtMs',
  'configRevision',
  'status',
  'nextRunAtMs',
  'lastRunAtMs',
  'lastRunStatus',
  'lastDelivered',
  'lastDeliveryStatus',
  'lastFailureNotificationDeliveryStatus',
  'consecutiveErrors',
  'consecutiveSkipped',
]);

function extractJobs(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.jobs)) return raw.jobs;
  throw new Error('snapshot must be an array or an object with jobs[]');
}

function stripVolatile(job) {
  const out = {};
  for (const [key, value] of Object.entries(job)) {
    if (VOLATILE_TOP_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

function diffLeaves(a, b, prefix = '') {
  const diffs = [];
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  if (isObj(a) && isObj(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of [...keys].sort()) {
      const next = prefix ? `${prefix}.${key}` : key;
      diffs.push(...diffLeaves(a[key], b[key], next));
    }
  } else if (Array.isArray(a) && Array.isArray(b)) {
    if (JSON.stringify(a) !== JSON.stringify(b)) diffs.push(prefix);
  } else if (a !== b) {
    diffs.push(prefix);
  }
  return diffs;
}

export function compareJobSnapshots(beforeRaw, afterRaw, { allowProteinMessage = false, allowEnabledTransition = false } = {}) {
  const before = extractJobs(beforeRaw);
  const after = extractJobs(afterRaw);
  if (before.length !== 9 || after.length !== 9) {
    throw new Error(`expected 9 jobs before and after, got ${before.length} and ${after.length}`);
  }
  const bmap = new Map(before.map((j) => [j.id, j]));
  const amap = new Map(after.map((j) => [j.id, j]));
  if (bmap.size !== 9 || amap.size !== 9) throw new Error('duplicate job IDs in snapshot');
  if ([...bmap.keys()].some((id) => !EXPECTED_IDS.has(id))) throw new Error('unexpected job ID before');
  if ([...amap.keys()].some((id) => !EXPECTED_IDS.has(id))) throw new Error('unexpected job ID after');
  for (const id of EXPECTED_IDS) {
    if (!bmap.has(id) || !amap.has(id)) throw new Error(`job missing before/after: ${id}`);
  }

  const allowed = new Map([
    [SYNC_MORNING_ID, ['payload.argv', 'payload.cwd']],
    [SYNC_EVENING_ID, ['payload.argv', 'payload.cwd']],
  ]);
  if (allowProteinMessage) allowed.set(PROTEIN_CHECK_ID, ['payload.message']);
  if (allowEnabledTransition) {
    for (const id of [SYNC_MORNING_ID, SYNC_EVENING_ID, WEEKLY_SUMMARY_ID, PROTEIN_CHECK_ID]) {
      const paths = allowed.get(id) || [];
      paths.push('enabled');
      allowed.set(id, paths);
    }
  }

  const changed = {};
  for (const id of [...EXPECTED_IDS].sort()) {
    const beforeJob = stripVolatile(bmap.get(id));
    const afterJob = stripVolatile(amap.get(id));
    const diffs = diffLeaves(beforeJob, afterJob);
    if (diffs.length === 0) continue;
    const allowedPaths = allowed.get(id) || [];
    const unexpected = diffs.filter((p) => !allowedPaths.includes(p));
    if (unexpected.length) {
      throw new Error(`unexpected change in job ${id}: ${unexpected.join(', ')}`);
    }
    changed[id] = diffs;
  }

  // Explicitly assert the four Fitness identifiers remain unchanged and the
  // weekly summary is byte-identical after volatile-state stripping.
  for (const id of [SYNC_MORNING_ID, SYNC_EVENING_ID, WEEKLY_SUMMARY_ID, PROTEIN_CHECK_ID]) {
    if (!amap.has(id)) throw new Error(`Fitness job missing after: ${id}`);
  }
  if (JSON.stringify(stripVolatile(bmap.get(WEEKLY_SUMMARY_ID))) !== JSON.stringify(stripVolatile(amap.get(WEEKLY_SUMMARY_ID)))) {
    throw new Error('weekly summary job changed');
  }
  return { totalBefore: before.length, totalAfter: after.length, changed };
}

function main() {
  const args = process.argv.slice(2);
  const allowProteinMessage = args.includes('--allow-protein-message');
  const allowEnabledTransition = args.includes('--allow-enabled-transition');
  const files = args.filter((a) => !a.startsWith('--'));
  if (files.length !== 2) {
    console.error('usage: compare-jobs.mjs <before.json> <after.json> [--allow-protein-message] [--allow-enabled-transition]');
    process.exitCode = 2;
    return;
  }
  try {
    const beforeRaw = JSON.parse(fs.readFileSync(path.resolve(files[0]), 'utf8'));
    const afterRaw = JSON.parse(fs.readFileSync(path.resolve(files[1]), 'utf8'));
    const result = compareJobSnapshots(beforeRaw, afterRaw, { allowProteinMessage, allowEnabledTransition });
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(JSON.stringify({ error: String(err?.message || err).slice(0, 1000) }));
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) main();
