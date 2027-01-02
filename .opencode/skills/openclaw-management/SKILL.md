---
name: OpenClaw Management
description: Use for OpenClaw Gateway config, agents, tools/sandbox policy, maintenance windows, backups, upgrades, verification, or rollback on selfhost.
---

# OpenClaw Management

Run from the repository root. Read `AGENTS.md`, `README.md`,
`openshell/README.md`, and the relevant trusted-boundary README/runbook under
`openclaw/trusted/` before changing configuration. OpenClaw runs live agents,
scheduled jobs, and sandboxed tools; avoid unintended turns, job triggers, or
config drift.

## Discover safely

```sh
git status --short
docker compose config --quiet
docker compose ps openclaw-gateway openshell-gateway
docker exec openclaw-gateway openclaw config validate
docker exec openclaw-gateway openclaw sandbox list
docker exec openclaw-gateway openclaw mcp status
```

- Inspect `openclaw/.openclaw/openclaw.json` with targeted JSON queries. Print
  only the needed agent/tool/sandbox/plugin keys; never print provider keys,
  tokens, channel credentials, or secret env values.
- Discover configured agents from `agents.entries`, MCP servers from
  `mcp.servers`, and scheduled jobs with read-only CLI/config metadata. Do not
  hardcode counts, model names, image tags, or sandbox IDs.
- Agent workspace files (`openclaw/.openclaw/workspace*/AGENTS.md`, skills,
  memory, `SOUL.md`, etc.) are runtime copies/state. Reviewed instructions and
  skills are authoritative in sibling `../openclaw`; do not edit live reviewed
  files directly except during an approved deployment/reconciliation. Preserve
  runtime-only files (`USER.md`, `MEMORY*`, `DREAMS.md`, `GOALS.md`, `memory/`,
  `data/`, `scripts/`, media, personal files).

## Configuration model

- `openclaw/.openclaw/openclaw.json` holds the live runtime config (agents,
  models/providers, MCP registrations, tool policies, sandbox settings,
  channels/bindings, plugins) and is mutated by OpenClaw (`auth.profiles`,
  `meta`, `wizard`, CLI changes). The authoritative reviewed config is sibling
  `../openclaw/config/openclaw.json`; deploy reviewed deltas manually, never by
  mounting the repo file over live config. Keep edits minimal and preserve
  unrelated entries, ACLs, runtime state, and jobs.
- Per-agent sandbox settings live under `agents.entries.<agent>.sandbox`
  (`mode`, `backend`, `scope`, `workspaceAccess`). OpenShell is configured in
  this stack; read `openshell/README.md` before changing backend/policy/mounts.
- Tool authority has layers: `tools.allow`/`deny` (agent-wide) and
  `tools.sandbox.tools` (`allow`/`alsoAllow`/`deny`, second gate for sandboxed
  runs, including MCP tools). Exec placement is explicit: some agents run
  `exec` in the sandbox (`host: "sandbox"`); others use a Gateway-hosted
  allowlist (`mode: "allowlist"`, `host: "gateway"`). Do not move a tool outside
  its sandbox without reviewing the security boundary.
- Secrets come from `openclaw/.env` or environment references, and sensitive
  host files; keep permissions private and never echo them. Root `.env` is only
  for Compose interpolation/shared pins.
- Gateway mounts are security boundaries: config/workspace, read-only trusted
  code and availability data, Gateway-only data mounts, and OpenShell client
  registration/policy mounts. Do not add writable host mounts or runtime sockets
  to the Gateway or sandboxes.
- Historical phase runbooks contain dated hashes/counts and completed commands;
  treat them as references and verify the live state before any write.

## Reviewed deployment and reconciliation (yohpenclaw → live)

Use the sibling `../openclaw` skills (`openclaw-management`,
`agent-skills-management`, `automation-management`) to author and commit reviewed
agent config/instructions/skills/automations; use this skill and
`selfhost-operations` for the live deployment. No new sync scripts, daemons,
direct mounts, or automatic copies.

1. **Reconcile first:** compare the reviewed yohpenclaw commit/working tree with
   live `openclaw/.openclaw/` files and automation definitions. Review live-only
   edits and merge accepted changes (including security fixes) into yohpenclaw
   before deploying; do not blind-overwrite live instructions.
2. **Preflight/backup:** check scheduled-job/turn state, choose a maintenance
   window, and use the existing backup procedure (`scripts/backup-tier1.sh` /
   runbook) with restrictive permissions. Do not trigger jobs or agent turns.
3. **Config:** back up live `openclaw/.openclaw/openclaw.json`; merge
   yohpenclaw's canonical `config/openclaw.json` with live runtime-managed
   `auth.profiles`, `meta`, and `wizard` without copying resolved secrets/state;
   apply the reviewed delta, validate with `openclaw config validate`, and
   restart only when the runbook requires it.
4. **Workspaces:** copy only reviewed tracked files from
   `../openclaw/workspaces/<agent>/` to existing live
   `openclaw/.openclaw/workspace*` paths (`main` → `workspace`; others →
   `workspace-<agent>`), preserving runtime-only files and existing container
   paths.
5. **Automations:** use production job IDs from
   `../openclaw/automations/README.md` with existing `openclaw automations
   edit <job-id>`/`add`; preserve IDs, history, and state; never edit SQLite.
6. **Verify/rollback:** read-only checks only; restore backups on failure.
   Promote later live-only accepted edits back into yohpenclaw; live copies stay
   derived runtime state.

## Maintenance, upgrades, and backups

- Before stopping `openclaw-gateway`, check scheduled-job state and use a safe
  maintenance window from `openclaw/trusted/fitness/PHASE6A4C5-CUTOVER.md`.
  Gateway drain can take up to its configured `stop_grace_period` (340s). Never
  trigger jobs manually (`automations run`/`--due`), agent turns, health
  synchronization, or `sandbox recreate --all` outside an approved runbook.
- Upgrade workflow: run `scripts/upgrade-openclaw-openshell.sh check`; before
  config/image/plugin changes take a workspace/baseline snapshot with
  `scripts/upgrade-openclaw-openshell.sh snapshot` (copies configured agent
  workspaces, verifies source/backup hashes, rejects symlinks/special files
  mirror mode cannot preserve, and records non-secret routing, delegation/tool
  policy, MCP, and scheduled-job definition hashes). After the upgrade is
  healthy, run `scripts/upgrade-openclaw-openshell.sh verify <snapshot-dir>`.
  Verification is read-only and fail-closed: it checks installed gateway/plugin/
  CLI/gateway-service/sandbox-image compatibility, sandbox readiness/registry/
  image matching, workspace preservation and path mounts, synthetic Node/SQLite
  compatibility, SQLite `quick_check`, agent routing/delegation, MCP
  availability, and scheduled job definitions. If it reports incompatible or
  unready runtimes, stop the Gateway and use
  `scripts/upgrade-openclaw-openshell.sh recreate --dry-run` then `recreate`;
  it snapshots workspaces first, recreates only affected sessions with explicit
  offline `--session ... --force`, and never touches healthy runtimes or uses
  `--all`. On any validation failure, fail closed and roll back only backed-up
  config/images/plugin per `openshell/README.md` §9; preserve state and
  backups, then re-verify. Preserve host workspaces as the mirror source of
  truth and never edit sandbox-only copies.
- For backups, stop the Gateway through Compose for a consistent SQLite state
  snapshot, use SQLite-aware backup commands (`.backup`) and preserve secrets/
  config copies with restrictive permissions. `scripts/backup-tier1.sh`
  documents the existing Tier-1 backup pattern; do not copy live SQLite files
  or edit OpenClaw state databases directly.
- Upgrade pins from `.env`; run `scripts/upgrade-openclaw-openshell.sh check`
  first. `sync` is a maintenance write; follow `openshell/README.md` for
  rebuilding images, installing the pinned plugin, and validating. Recreate only
  the affected service (`docker compose up -d --no-deps ...`) when approved.

## Verify and roll back

- Read-only checks: `docker compose config --quiet`, `openclaw config validate`,
  `openclaw sandbox explain --agent <agent>`, `openclaw sandbox list`,
  `openclaw mcp status`, `/usr/local/bin/openshell-openclaw status`, targeted
  logs, and `scripts/upgrade-openclaw-openshell.sh verify <snapshot-dir>` after
  upgrades. For synthetic runtime checks, use disposable workspaces/agents and
  clean them up; never touch personal/financial/health data or production jobs.
- Prefer config changes that preserve live state. For rollback, restore only the
  backed-up config/Compose files, then recreate only `openclaw-gateway` with
  `--no-deps` when approved. Preserve `openclaw/.openclaw/state` by default
  (restoring it is destructive and requires explicit approval); the default
  rollback reference is `openshell/README.md` §9.
- Trusted-code staging and controlled feature rollouts are documented in
  `openclaw/trusted/fitness/README.md`, `openclaw/trusted/librarian/README.md`,
  and `openclaw/trusted/availability/README.md`; follow those runbooks for
  deployment gates instead of improvising edits.
