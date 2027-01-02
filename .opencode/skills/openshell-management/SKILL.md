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
- Upgrades: start with `scripts/upgrade-openclaw-openshell.sh check`. It
  validates selfhost pins plus the sibling reviewed
  `../openclaw/config/openclaw.json` (including OpenShell plugin `from`), the
  installed plugin, and plugin version alignment. Inspect `openshell/README.md`
  for compatibility before any `sync`, rebuild, or plugin install. Treat the
  pins as one tested compatibility set; do not float OpenClaw, plugin, CLI,
  gateway, or sandbox images independently. Before selecting a newer OpenShell
  gateway image, verify it still contains the compute driver binaries
  (`/usr/libexec/openshell/openshell-driver-docker` and
  `openshell-driver-podman`); `0.1.13+` core gateway images omit them
  (upstream #6705), so stay on `0.1.12` or adopt supported external/custom
  driver packaging with migration.
- Quiescent preservation: complete the maintenance window stop/drain; do not
  trigger agent turns, health synchronization, or scheduled jobs.
  `scripts/upgrade-openclaw-openshell.sh snapshot` and `sync` require
  `openclaw-gateway` stopped. `snapshot` copies all configured workspaces,
  rejects symlinks/special files and unresolved mirror recovery artifacts,
  creates SQLite-consistent backups of workspace DBs and `state/openclaw.sqlite`
  via SQLite's backup API (no WAL sidecars), verifies integrity/manifests, and
  records non-secret routing, delegation/tool-policy, MCP, and scheduled-job
  hashes. Default snapshot path is `backups/openclaw-upgrade-baseline-<ts>`
  (`0700`; `baseline.json` `0600`); treat it as sensitive personal data.
  `sync` updates `gateway.toml`, live `openclaw.json`, and sibling yohpenclaw
  `config/openclaw.json` with backups; review/commit the yohpenclaw diff
  separately before deploying reviewed config. Workspaces are mirror mode:
  host workspaces are the source of truth; never edit sandbox-only copies.
- Post-upgrade verification is mandatory and fail-closed: after Gateway is
  healthy run `scripts/upgrade-openclaw-openshell.sh verify <snapshot-dir>`.
  Read-only checks cover versions, OpenShell auth, sandbox/registry/image state,
  workspace paths/baseline integrity, synthetic Node/SQLite in Gateway and a
  disposable Podman agent-image probe, SQLite `quick_check`, routing/delegation,
  MCP availability, and stored vs live scheduled jobs. Runtime classification
  distinguishes healthy, normally stopped, suspended, and pruned runtimes from
  genuinely failed or incompatible ones; only failed/incompatible/orphan/
  registry-mismatch states fail. The disposable Podman probe is explicitly
  **not OpenShell mirror verification**; real mirror sync requires a disposable
  synthetic OpenShell sandbox under the approved procedure, never production.
  If verification fails, stop and roll back only affected backed-up
  config/images/plugin per `openshell/README.md` §9; preserve state/backups,
  then re-verify.
- Safe recreation targets only incompatible/failed runtimes: with Gateway
  stopped, run `recreate --dry-run` then `recreate`. It refuses OpenShell
  orphans/missing session bindings, leaves normally stopped/suspended/pruned
  compatible runtimes untouched, and refuses if a preserved remote workspace
  cannot be downloaded and verified equal to the host workspace (outstanding
  unsynchronized changes must be reconciled/downloaded first). It then creates a
  quiescent snapshot and recreates only affected session keys offline with
  explicit `sandbox recreate --session "<session-key>" --force`, never `--all`,
  and verifies affected sandboxes are removed while other runtime states remain
  unchanged. Start Gateway only after success, wait for health, then rerun
  `verify <snapshot-dir>`. `--all` alone can leave stale session bindings and
  produce `sandbox is not ready`; never use it as a shortcut.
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
