#!/usr/bin/env node
/**
 * Trusted operator CLI to publish an initial/refreshed non-authoritative health
 * report snapshot without running synchronization or making health API calls.
 *
 * Usage: node /opt/openclaw-trusted/fitness/publish-report-snapshot.mjs
 */
import {
  FITNESS_DATA_DIR,
  FITNESS_DB_PATH,
  FITNESS_WRITER_LOCK_PATH,
  HEALTH_REPORT_DB_PATH,
  HEALTH_REPORT_STATUS_PATH,
  acquireWriterLock,
  isMainModule,
} from './lib/trusted.mjs';
import {
  publishHealthReportSnapshot,
  sanitizeDiagnostic,
} from './health-report-snapshot.mjs';

async function main() {
  let release;
  try {
    release = acquireWriterLock(FITNESS_WRITER_LOCK_PATH);
    const result = await publishHealthReportSnapshot({
      sourceDbPath: FITNESS_DB_PATH,
      destPath: HEALTH_REPORT_DB_PATH,
      stagingDir: FITNESS_DATA_DIR,
      statusPath: HEALTH_REPORT_STATUS_PATH,
    });
    // Only structural metadata/counts; no health records are printed.
    console.log(JSON.stringify({
      published: true,
      schema: result.metadata.schema,
      generated_at: result.metadata.generated_at,
      partial_sync: result.metadata.partial_sync === 'true',
      size_bytes: result.size,
      source_table_counts: JSON.parse(result.metadata.source_table_counts),
    }));
  } catch (err) {
    console.error(JSON.stringify({
      published: false,
      code: typeof err?.code === 'string' ? err.code : 'REPORT_SNAPSHOT_FAILED',
      message: sanitizeDiagnostic(err),
    }));
    process.exitCode = 2;
  } finally {
    if (release) {
      try { release(); } catch { /* ignore */ }
    }
  }
}

if (isMainModule(import.meta.url)) await main();
