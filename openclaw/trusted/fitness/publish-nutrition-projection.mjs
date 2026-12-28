#!/usr/bin/env node
/**
 * Proposed operator-controlled publisher for the minimal nutrition projection.
 * NOT wired to any scheduler job during staging. Frontend/notification job
 * migration requires separate approval because the current Protein check runs
 * as an agent turn inside the future Fitness sandbox.
 *
 * Usage: node /opt/openclaw-trusted/fitness/publish-nutrition-projection.mjs
 */
import {
  FITNESS_DB_PATH,
  FITNESS_WRITER_LOCK_PATH,
  PROJECTION_PATH,
  isMainModule,
} from './lib/trusted.mjs';
import { publishNutritionProjection } from './nutrition-projection.mjs';

async function main() {
  try {
    const projection = publishNutritionProjection({
      dbPath: FITNESS_DB_PATH,
      projectionPath: PROJECTION_PATH,
      lockPath: FITNESS_WRITER_LOCK_PATH,
    });
    // Do not print nutrition totals to logs.
    console.log(JSON.stringify({
      published: true,
      local_date: projection.local_date,
      logged: projection.logged,
    }));
  } catch (err) {
    console.error(JSON.stringify({ error: String(err?.message || err).slice(0, 1000) }));
    process.exitCode = 2;
  }
}

if (isMainModule(import.meta.url)) {
  await main();
}
