---
name: OpenShell Management
description: Use for OpenShell gateway, policy, images, client registration, sandbox lifecycle, verification, upgrades, or rollback on selfhost.
---

# OpenShell Management

Run from the repository root. Read `AGENTS.md` and `openshell/README.md` first;
that file is the authoritative architecture, compatibility, deployment, and
rollback reference. Also read the relevant image README/plan under
`openshell/image/` and trusted runbooks before changing trusted code or mounts.
OpenShell is a live security boundary; default to read-only inspection.

## Discover dynamically

```sh
cut -d= -f1 .env | grep -E 'OPENCLAW|OPENSHELL|SANDBOX' | sort
docker compose config --quiet
docker compose ps openclaw-gateway openshell-gateway
docker exec openclaw-gateway openclaw config validate
docker exec openclaw-gateway /usr/local/bin/openshell-openclaw status
docker exec openclaw-gateway /usr/local/bin/openshell-openclaw \
  --workspace <workspace> sandbox list
docker exec openclaw-gateway openclaw sandbox list
podman ps --format '{{.Names}}|{{.Image}}|{{.Status}}'
```

Read current versions from `.env` keys (`OPENCLAW_VERSION`, `OPENSHELL_VERSION`,
`OPENCLAW_OPENSHELL_PLUGIN_VERSION`, `OPENCLAW_AGENT_SANDBOX_IMAGE_TAG`,
`OPENSHELL_CLI_SHA256`) and the compatibility notes in `openshell/README.md`.
Never hardcode image tags, sandbox names/IDs, or resource counts into configs,
instructions, or docs. Never print client private keys, tokens, or state secrets.

## Architecture and boundaries

- `openclaw-gateway` runs the pinned OpenClaw image extended with the
  checksum-verified OpenShell CLI and wrapper. It reaches the trusted
  `openshell-gateway` over the private `openshell-backend` bridge with mTLS.
- `openshell-gateway` is the only service allowed to mount the host rootless
  Podman API socket; it runs isolated (`cap_drop: ALL`, `no-new-privileges`,
  container-scoped SELinux label, memory/CPU/PID limits), publishes only
  loopback `127.0.0.1:8443` for rootless supervisors, and keeps persistent state
  under `openshell/state`. Never mount the Podman/Docker socket into OpenClaw,
  OpenCode, MCP services, or sandboxes, and never expose the gateway publicly.
- Per-agent sandboxes use agent scope and mirror mode. The shared policy
  (`openshell/policies/research-policy.yaml`, mounted read-only into OpenClaw)
  is deny-by-default network, Landlock required, uid/gid `1000`, read-only
  system/helper paths, writable `/sandbox` and `/tmp`. Do not relax policy,
  SELinux labels, socket mounts, or namespace boundaries without explicit
  approval and the runbook's validation gates.
- Gateway-hosted tools (web/MCP/plugin calls, agent-to-agent, and the OpenCode
  guard) run outside the sandbox network/filesystem policy and are controlled by
  their own tool policy/network boundaries. Do not assume sandbox policy covers
  them.
- Client registration is under `openshell/openclaw-client` (mounted read-only)
  with host-key pins under `openshell/openclaw-known-hosts`. Use the wrapper
  `/usr/local/bin/openshell-openclaw` inside the Gateway or the documented host
  CLI; do not edit known-host pins or client keys by hand.

## Lifecycle and changes

- Sandboxes are created on demand by OpenClaw and may be removed by idle/age
  pruning. Discover current runtimes with `openclaw sandbox list` and
  `openshell-openclaw --workspace <workspace> sandbox list`; do not assume a
  configured agent has a running sandbox. Do not manually recreate/delete live
  sandboxes or run `openclaw sandbox recreate --all` without an approved
  runbook.
- Image changes: edit the relevant source under `openshell/image/` only when
  asked, keep existing verified images untouched, use the documented rootless
  Podman verification script/build commands, and follow
  `openshell/image/agent-sandbox/README.md` / `ADOPTION.md` for controlled
  adoption. New sandbox images must preserve non-root UID/GID, writable
  `/sandbox`, no runtime sockets/credentials, and no host binds.
- Policy changes: edit only when required; lint with the pinned CLI policy
  command (for example `openshell policy lint`), review the deny-by-default
  network/Landlock/process policy, and note that existing sandboxes keep their
  creation-time policy until recreated. Backup first and verify with disposable
  sandboxes only when authorized.
- Upgrades: start with `scripts/upgrade-openclaw-openshell.sh check`. Inspect
  `openshell/README.md` for version compatibility before any `sync`, rebuild, or
  plugin install. Treat the version pins as a tested compatibility set: do not
  float OpenClaw, plugin, CLI, gateway, or sandbox images independently without
  a documented compatibility review and maintenance window. Before selecting a
  newer OpenShell gateway image, verify it still contains the compute driver
  binaries (`/usr/libexec/openshell/openshell-driver-docker` and
  `openshell-driver-podman`). OpenShell `0.1.13+` core gateway images omit
  these drivers (upstream issue #6705); the containerized gateway must stay on
  `0.1.12` or adopt supported external/custom driver packaging with its config
  migration.
- Preserve and verify before upgrading/recreating:
  1. Complete the maintenance window stop/drain; do not trigger agent turns,
     health synchronization, or scheduled jobs.
  2. Run `scripts/upgrade-openclaw-openshell.sh snapshot` (defaults under
     `backups/openclaw-upgrade-baseline-<timestamp>`; permissions `0700`/`0600`)
     before `sync`/recreation. It copies all configured agent workspaces,
     verifies source/backup SHA-256 manifests, rejects symlinks/special files
     that mirror mode cannot preserve, and records non-secret hashes for agent
     routing, delegation/tool policies, MCP definitions, and stored scheduled
     job definitions. Treat the snapshot as sensitive personal data.
  3. Apply pinned `sync`, image rebuild/pull, and matching plugin update per
     `openshell/README.md`. Workspaces are mirror mode: local host workspaces
     are the source of truth; do not edit sandbox-only copies on the host.
- Post-upgrade verification is mandatory and fail-closed: after Gateway is
  healthy run `scripts/upgrade-openclaw-openshell.sh verify <snapshot-dir>`.
  It is read-only and verifies gateway/OpenClaw/image/plugin/CLI/gateway-service
  versions, OpenShell connected/authenticated status, sandbox `running`/`Ready`
  state, OpenClaw/OpenShell/SQLite registry consistency, image matching,
  configured host/container workspace paths and baseline file integrity,
  synthetic Node/`node:sqlite` round-trip in the Gateway and a disposable
  agent-image container (cross-version synthetic SQLite plus synthetic workspace
  file write/read), read-only OpenClaw SQLite `quick_check`, agent routing and
  delegation targets, MCP status/doctor availability, stored vs live scheduled
  job definitions, and routing/delegation/tool/MCP/job/workspace preservation
  against the snapshot. It never triggers turns, health sync, or jobs. If any
  check fails, stop and roll back only affected backed-up config/images/plugin
  per `openshell/README.md` §9; preserve state and backups, then re-verify.
- Safe recreation only when query/verify reports incompatible or unready
  runtimes: with Gateway stopped, run
  `scripts/upgrade-openclaw-openshell.sh recreate --dry-run`, then
  `scripts/upgrade-openclaw-openshell.sh recreate`. The script snapshots
  workspaces, refuses OpenShell orphans/missing registry bindings, recreates
  only affected session keys offline with explicit
  `sandbox recreate --session "<session-key>" --force`, never uses `--all`, and
  leaves healthy runtimes untouched. It verifies affected sandboxes are removed
  and healthy runtimes remain Ready. Start the Gateway only after that passes,
  then rerun `verify <snapshot-dir>`. `--all` alone can clear runtime records
  while existing sessions retain stale sandbox bindings, producing
  `sandbox is not ready`; never use it as a shortcut.
- Host prerequisites for OpenShell: rootless Podman, cgroups v2/systemd,
  active rootless socket, subordinate UID/GID ranges, SELinux socket label, and
  free loopback port/subnet. Use the preflight commands in
  `openshell/README.md` / `openshell/scripts/check-podman-socket.mjs`; do not
  disable SELinux globally or relabel the user runtime directory.

## Verification and rollback

- Read-only checks: `docker compose config --quiet`, `docker exec
  openclaw-gateway /usr/local/bin/openshell-openclaw status` (must be connected
  and authenticated), policy lint, `openclaw sandbox explain --agent <agent>`,
  targeted `docker logs`, rootless Podman image/container inventory, and
  `scripts/upgrade-openclaw-openshell.sh verify <snapshot-dir>` after upgrades.
- For any sandbox verification, use disposable synthetic workspaces only and
  verify filesystem isolation, network denial, non-root capability/NoNewPrivs/
  seccomp state, absence of runtime sockets and credentials, and persistence.
  Clean up synthetic sandboxes/artifacts; never touch production agent runtimes,
  personal/health/financial data, or scheduled jobs.
- Rollback guidance is in `openshell/README.md` §9: rollback OpenClaw
  plugin/config first while preserving current state, then perform full
  infrastructure rollback only with explicit approval (delete only listed
  sandboxes, stop/remove OpenShell services, restore backed-up Compose/policy
  files, and preserve backups). Do not restore OpenClaw state unless explicitly
  authorized; do not change global SELinux/linger settings as part of rollback.
