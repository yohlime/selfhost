---
name: Selfhost Operations
description: Use for day-to-day work on the selfhost Docker Compose stack: service layout, network boundaries, secrets, upgrades, verification, backups, and rollback.
---

# Selfhost Operations

Run commands from the repository root (`/data/yoh268/docker/selfhost` or the
current checkout). Read `AGENTS.md` and `README.md` first; this skill is a
working checklist, not a replacement for the full runbooks.

## Discover before changing

```sh
git status --short
docker compose config --quiet
docker compose config --services
docker compose ps
ls -1A | sed -n '1,120p'
cut -d= -f1 .env | sort          # key names only; never print secret values
```

- Root `docker-compose.yml` explicitly includes service files and defines shared
  services/networks. `mcp.yml` and `bridges.yml` include files under `mcps/` and
  `bridges/` with `project_directory: .`. Add a service file to the appropriate
  include list; a new file alone is not deployed.
- Use `docker compose config --quiet` for validation. Avoid plain
  `docker compose config`: it renders interpolated secrets.
- Current counts (services, agents, MCP registrations, jobs, sandboxes) are
  discovered from files/CLI, never assumed from old runbooks.

## Network and trust conventions

- `yohnet` is the shared application network. Traefik discovers routes from
  labels on `websecure`; services need the `traefik.http.services.<name>.loadbalancer.server.port`
  label in addition to router/TLS labels.
- Keep sensitive connectors on dedicated networks. MCP connectors use
  `openclaw-guard` for callers and `yohnet` only when they need an app backend.
  Internal guard/workload networks (for example `openclaw-guard` and
  `opencode-guard`) must stay internal. `openshell-backend` is a dedicated
  non-internal bridge because Docker needs a published loopback port for
  supervisors; keep its gateway publication loopback-only.
- Do not add host ports, public ingress, or a Docker/Podman socket to a service
  that does not already need it. Existing runtime-socket access is limited to
  `traefik` (Docker socket read-only), `dockhand` (read-write, existing), and
  the trusted `openshell-gateway` (rootless Podman socket, isolated container).
- Changes to Traefik labels or shared networks affect other services; prefer
  service-local networks and verify with `docker compose config --quiet`.

## Secrets and configuration

- Root `.env` holds Compose interpolation and shared values; `.env.example` is
  the tracked template.
- Per-service `.env` and host secret files stay ignored and least-privileged
  (normally directories `0700`, files `0600`). Read only the keys needed; never
  print values, paste them into docs, or copy them into container command lines.
- In tracked config use variable references (`${VAR}`, `{env:VAR}`, file paths
  for secret mounts) rather than literal credentials.
- Respect the `.gitignore` allowlist. New tracked docs/config require narrow
  explicit `!path` rules; check with `git status --short`, and never allowlist
  secrets, runtime state, personal data, backups, or migration evidence.
- Reviewed OpenClaw agent config/instructions/skills/automations are
  authoritative in sibling `../openclaw`; live `openclaw/.openclaw/` copies and
  scheduler state are runtime only. Deploy/reconcile via the yohpenclaw README
  workflow and `openclaw-management` skill; no direct mounts or sync scripts.

## Change workflow

1. Inspect the affected service file(s), `README.md`, and the relevant runbook.
2. Snapshot files that will change into `backups/<purpose>-<timestamp>/` with
   restrictive permissions. For SQLite/state backups, use the documented
   SQLite-aware procedure and Gateway maintenance rules; do not copy a live
   SQLite file as a backup or hand-edit OpenClaw state databases.
3. Make the smallest targeted edit. Preserve unrelated services, mounts,
   networks, jobs, MCP registrations, ACLs, and agent workspaces.
4. Validate with `docker compose config --quiet` and service-specific read-only
   checks before applying.
5. Apply only the affected service (`docker compose up -d --no-deps <service>`
   or the runbook's exact command). Avoid global recreate and avoid triggering
   scheduled jobs or agent turns.
6. Verify health/logs with targeted checks; redact secrets.
7. On failure, stop and restore only the affected backed-up files/services.
   Preserve state/data unless the runbook explicitly requires a restore.

## Upgrades and maintenance

### Image version management

- Active Compose images must use explicit immutable pins:
  `registry/repo:exact-tag@sha256:<digest>` (or bare `repo@sha256:<digest>` only
  when no version tag exists). Do not leave `:latest`, untagged, `:release`, or
  major/minor-only tags in active service files. Shared images use one variable
  in `.env`/`.env.example`; local builds get an explicit image tag (commit or
  package version), never untagged or `staged`.
- Audit active declarations and running drift:

  ```sh
  docker compose --profile '*' config --images | sort -u
  docker ps --format '{{.Names}}\t{{.Image}}' | sort
  ```

  `--profile '*'` is required because some services (for example `cloudflared`)
  are profiled. Investigate any container whose running image digest differs
  from its declared pin, even if both show the same tag.

- Check upgrades through Dockhand's API (read-only; never call Dockhand
  update/batch-update endpoints or enable auto-update):

  ```sh
  DOCKHAND=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' dockhand)
  ENV_ID=$(curl -fsS "http://$DOCKHAND:3000/api/environments" | jq -r '.[] | select(.name == "Local") | .id')

  # Cached results (no registry check):
  curl -fsS "http://$DOCKHAND:3000/api/containers/pending-updates?env=$ENV_ID" | jq .

  # Fresh registry digest + advisory SemVer check (rewrites Dockhand's cache):
  curl -fsS -X POST -H 'Accept: application/json' \
    "http://$DOCKHAND:3000/api/containers/check-updates?env=$ENV_ID" \
    | jq -r '.results[] | select(.hasUpdate or .newerVersion)
        | [.containerName, .imageName, (.hasUpdate // false),
           (.pinnedToDigest // false), (.newerVersion.tag // ""),
           (.newerVersion.bump // "")] | @tsv'
  ```

  `hasUpdate` reports digest drift for floating tags or moved digests behind
  pinned tags. `newerVersion` is the advisory release tag for pinned versions
  and is available only when global SemVer detection is enabled; verify:

  ```sh
  curl -fsS "http://$DOCKHAND:3000/api/settings/semver" | jq .
  ```

  Required advisory config: `enabled=true`, `maxBump=major`, `matchFlavor=true`,
  `includePrerelease=false`, `rejectOlderImages=true`. Suggestions are advisory
  only (Dockhand never rewrites Compose). Bare digest pins have no tag for SemVer
  release discovery; tag them with a version when upgrading. Report local images
  and `Registry denied access (401)` results separately, not as upgrades. If
  Dockhand API auth is enabled later, pass a bearer token from a secret without
  printing or committing it.

- Update workflow:
  1. Back up files/config/state the change touches.
  2. Triage Dockhand results into patch/minor/major bumps and service risk;
     review release notes and migrations before touching databases, auth,
     ingress, storage, or `*arr` services.
  3. Update all containers sharing an image or version variable together; set
     the target `repo:tag@sha256:<digest>` pin.
  4. Validate with `docker compose --profile '*' config --quiet`.
  5. Recreate only affected services (`docker compose up -d --no-deps <service>`,
     adding `--profile tunnel` where required); check dependent services when
     `network_mode: service:*` or shared state is involved (for example
     `gluetun_*` with `qbit`/`slskd`, `dawarich_app` with `dawarich_sidekiq`).
  6. Verify health, logs, and core endpoints; then commit the pin changes.
  7. Roll back with the previous pins/backup if verification fails.

- Version pins live in `.env` (`OPENCLAW_*`, `OPENSHELL_*`, `REDIS_IMAGE`, image
  tags, etc.) and are consumed by Compose, `scripts/upgrade-openclaw-openshell.sh`,
  and image definitions. Do not hardcode versions or let images float silently.
- Start with `scripts/upgrade-openclaw-openshell.sh check` (read-only; validates
  selfhost + sibling yohpenclaw pins). With the Gateway stopped/drained, run
  quiescent `snapshot` (SQLite-consistent workspace/state backups and
  non-secret baselines) before upgrades/recreation. After the upgrade is healthy
  run read-only fail-closed `verify <snapshot-dir>`; it distinguishes normal
  stopped/suspended/pruned runtimes from failed/incompatible ones and labels the
  disposable Podman image probe as not OpenShell mirror verification. `sync`
  also requires Gateway stopped and reconciles version-bound config in both
  selfhost and sibling yohpenclaw; review/commit the yohpenclaw diff separately.
  For failed/incompatible runtimes only, stop the Gateway and use
  `recreate --dry-run` then `recreate` (remote-sync check first, snapshot,
  explicit `--session ... --force`, no `--all`). Follow
  `openshell/README.md` for rebuilds, plugin updates, verification, and rollback.
- Before stopping `openclaw-gateway`, check scheduled-job state and choose a
  safe window from `openclaw/trusted/fitness/PHASE6A4C5-CUTOVER.md`. Gateway stop
  drain can take several minutes (`stop_grace_period` in `openclaw.yml`).
- Never run `openclaw automations run`/`--due`, trigger production agent turns
  or health synchronization, or use `sandbox recreate --all` outside an
  approved runbook.

## Verification and rollback references

- General: `docker compose config --quiet`, `docker compose ps`, targeted
  `docker logs --tail ... <service>`, `scripts/upgrade-openclaw-openshell.sh check`
  (and `verify <snapshot-dir>` after OpenClaw/OpenShell upgrades).
- Task-specific checks are in the matching skill (`mcp-management`,
  `openclaw-management`, `openshell-management`) and existing docs:
  `README.md`, `openshell/README.md`, `opencode-mcp-guard/README.md`, and the
  trusted runbooks under `openclaw/trusted/`.
- Default rollback: restore the backup of the changed file(s), validate, and
  recreate only the affected service. Preserve current OpenClaw state and
  unrelated services; use full state restore only when explicitly approved.
