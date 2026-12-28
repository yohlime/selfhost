#!/usr/bin/env node
/**
 * Proposed projection-backed nutrition calculation. NOT wired to the live
 * Protein and calorie check during staging. The current notification job is an
 * agent turn inside the future Fitness OpenShell sandbox, and the trusted
 * fitness mount is not visible inside that sandbox; a separate approved
 * scheduler/data-interface change is required before activation.
 *
 * Usage: node /opt/openclaw-trusted/fitness/remaining-projection.mjs [YYYY-MM-DD]
 */
import { PROJECTION_PATH, isMainModule } from './lib/trusted.mjs';
import { computeRemainingFromProjection } from './nutrition-projection.mjs';

async function main() {
  try {
    const line = computeRemainingFromProjection({
      projectionPath: PROJECTION_PATH,
      dateArg: process.argv[2],
    });
    console.log(line);
  } catch (err) {
    console.error(JSON.stringify({ error: String(err?.message || err).slice(0, 1000) }));
    process.exitCode = 2;
  }
}

if (isMainModule(import.meta.url)) {
  await main();
}
