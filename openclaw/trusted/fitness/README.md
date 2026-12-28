# Trusted Fitness execution boundary + two-database staging

This directory holds staged, unapplied Fitness execution-boundary artifacts.
Nothing here has been deployed; no live script, scheduler job, database,
permission, skill, MCP registration or sandbox runtime was changed.

The current design (Phase 6A.4c2) is **two databases with distinct ownership plus
a disposable reporting snapshot**:

| Store | Path | Owner / integrity |
| --- | --- | --- |
| Authoritative health DB | host `openclaw/fitness-data/health.db` → Gateway `/opt/openclaw-fitness-data/health.db` | Operator-managed; mounted RW only into Gateway, never into a sandbox/mirror. Written only by trusted sync and operator commands. |
| Workspace meal DB | `openclaw/.openclaw/workspace-fitness/data/meals.db` → `/sandbox/workspace/data/meals.db` | Agent/workspace-writable by design inside the OpenShell mirror. Contains meal/nutrition data only; never an authoritative health input. |
| Reporting snapshot (non-authoritative) | `openclaw/.openclaw/workspace-fitness/data/health-report.db` → `/sandbox/workspace/data/health-report.db` | Disposable derivative published atomically by trusted sync; agent-writable, tamper affects reports only, never read by sync. |
| Trusted code | `openclaw/trusted/fitness/` → `/opt/openclaw-trusted/fitness:ro` | Operator-owned read-only mount for Gateway command jobs. |

See `PHASE6A4C2-REPORT.md` for the snapshot protocol, scheduler cutover ordering,
mirror test plan, rollback and verdict. `PHASE6A4C1-REPORT.md` records the
database split; earlier projection files remain historical/superseded.

## Current staged files

| File | Purpose |
| --- | --- |
| `lib/trusted.mjs` | Fixed trusted health paths, path/link checks, SQLite opener, writer lock, domain table sets. |
| `health-report-snapshot.mjs` | Minimal non-authoritative reporting snapshot builder, verifier, freshness/metadata reader, secure publication and publication status diagnostics. |
| `publish-report-snapshot.mjs` | Operator CLI to create initial/refresh reporting snapshot locally without health API/sync. |
| `sync.mjs`, `sync-sets.mjs` | Trusted health synchronization against `/opt/openclaw-fitness-data/health.db`; `sync.mjs` also publishes reporting snapshot after commit. |
| `import-weight.mjs` | Trusted operator-only reported-weight importer into the authoritative health DB (must not run in the workspace). |
| `remaining.mjs` | Sandbox-local read-only meal calculation; portable `../data/meals.db` resolution and kcal/range schema compatibility. Deploy to workspace `scripts/remaining.mjs`. |
| `workspace/skills/food-lookup/scripts/food.mjs` | Workspace meal logging against `data/meals.db`; additive `kcal_min`/`kcal_max` schema support and point-range writes. |
| `workspace/skills/food-lookup/scripts/import-history.mjs` | Workspace meal history import against `data/meals.db`. |
| `workspace/skills/food-lookup/scripts/import-weight.mjs` | Fail-closed workspace stub pointing operators to trusted weight import. |
| `migration/split-databases.mjs` | Transactionally staged split migration with verification, manifests, resume/rollback and idempotent repeat. |
| `migration/merge-databases.mjs` | Rollback merge reconstructing a single workspace DB without discarding post-migration updates. |
| `migration/inspect-schema-metadata.nu` | Read-only production schema metadata gate (never run against production during staging). |
| `migration/OPENSHELL_SQLITE_MIRROR_TEST_PLAN.md` | Prepared-only actual mirror consistency plan (not executed; separate approval). |
| `docs-patches/*.patch` | Separate unapplied path/skill documentation patches, including restored `health-range-report` snapshot/dual-DB instructions. |
| `scheduler-migration-6a4c2.nu` | Unapplied fail-closed scheduler cutover commands with disable/enabled-state preservation and rollback. |
| `openclaw.yml.fitness-mount.patch` | Unapplied Compose patch for trusted code + operator data mounts. |
| `scheduler-migration.nu`, `nutrition-job-path.proposed.diff`, `nutrition-job-message.*.txt` | Unapplied scheduler path migration artifacts. |
| `tests/fitness.test.mjs`, `tests/separation.test.mjs`, `tests/sandbox-image-tests.sh`, `tests/fixtures/*` | Synthetic tests and invented fixtures only. |

## Staged verification commands

```bash
node --test openclaw/trusted/fitness/tests/separation.test.mjs
node --test openclaw/trusted/fitness/tests/fitness.test.mjs
bash openclaw/trusted/fitness/tests/sandbox-image-tests.sh
```

## Future approved deployment ownership

```sh
sudo chown -R root:root openclaw/trusted/fitness
sudo chmod -R u=rwX,go=rX openclaw/trusted/fitness
sudo install -d -o root -g 1000 -m 0770 openclaw/fitness-data
# health.db / sidecars: root:1000 0660, verified via sqlite3 backup/split.
# Workspace meals.db remains owned by the workspace identity (1000:1000) mode 0600/0644.
```

The code mount is read-only/root-owned; the health data mount is RW only into
Gateway and never into OpenShell. The meal DB and its calculation script are
agent-writable by design and are not described as immutable/tamper-proof.
