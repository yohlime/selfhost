# AGENTS.md — selfhost

This repository is the live Docker Compose home-server stack at
`/data/yoh268/docker/selfhost`. Deployment is manual on the host; there is no
CI or build pipeline. Make the smallest targeted change that solves the task,
and reuse existing services, networks, mounts, scripts, and runbooks.

## Working boundaries

- Treat live configuration, permissions, services, credentials, scheduled jobs,
  agent turns, and sandbox runtimes as production unless the task explicitly
  authorizes a change. Prefer read-only inspection first.
- Never print, copy into git, or paste secrets into docs, logs, or commands.
  Root `.env` is for Compose interpolation and shared values; service secrets
  live in per-service env/secret files or host-only files outside Git.
- Do not hardcode changing resource counts, image versions, or container/sandbox
  IDs. Read them from `.env`, live config, or read-only CLI commands.
- Preserve unrelated worktree changes. Run `git status --short` before editing;
  many runtime directories and files are intentionally untracked.
- The sibling `../openclaw` repository (yohpenclaw) is authoritative for
  reviewed OpenClaw agent configuration, workspace instructions/skills, and
  automation definitions. Live files under `openclaw/.openclaw/` are derived
  runtime state; do not edit live workspace instructions/config directly except
  during an approved manual deployment or reconciliation, and do not add sync
  scripts, daemons, or direct mounts. Trusted code, Compose, secrets, and runtime
  state remain selfhost-owned.
- Historical runbooks contain dated snapshot counts, hashes, versions, IDs, and
  completed phase commands. Verify current state before reusing any non-read-only
  command; never rerun destructive historical steps without separate approval.
- Prefer existing infrastructure and simple targeted edits over new services,
  frameworks, scripts, wrappers, dependencies, or configuration layers.
- Only documentation and OpenCode skill files are changed for documentation
  tasks. Do not modify live configs, permissions, services, credentials,
  scheduled jobs, or sandbox runtimes as a side effect.

## Architecture quick map

- **Compose:** `docker-compose.yml` defines shared `traefik`, `dockhand`, and
  `postgres` services plus shared networks, and explicitly includes service
  files. Files under `mcps/` and `bridges/` are included through `mcp.yml` and
  `bridges.yml` with `project_directory: .`. Adding a file alone does not make
  it part of the Compose project. `docker compose config --services` is the
  source of truth for the current service set.
- **Routing and networks:** Traefik terminates TLS and discovers routes from
  container labels; a `loadbalancer.server.port` label is required. `yohnet` is
  the shared app network. Dedicated private/internal networks isolate MCP
  bridges and OpenShell (`openclaw-guard`, `opencode-guard`,
  `workspace-mcp-backend`, `openshell-backend`, and others defined in Compose).
  Keep new services on only the networks they need and do not add public ingress
  or host ports without a requirement.
- **Trust boundaries:** `traefik` mounts the Docker socket read-only; `dockhand`
  mounts it read-write; the trusted `openshell-gateway` is the only service with
  the rootless Podman socket. Never add a container runtime socket to OpenClaw,
  OpenCode, MCP services, or agent sandboxes. Trusted code and health data mounts
  are read-only or Gateway-only as defined in `openclaw.yml`.
- **Secrets:** `.env.example` documents shared/version keys. Per-service `.env`
  and secret files stay host-only and ignored. Never run `docker compose config`
  without `--quiet` when secrets are present; inspect key names or use targeted
  read-only checks instead.
- **OpenClaw / OpenShell:** OpenClaw Gateway runs with the OpenShell CLI
  extension and mounts the agent config/workspace, trusted read-only code, and
  OpenShell client/policy registration. Agents use OpenShell sandboxes with a
  deny-by-default policy; Gateway-hosted tools (including MCP calls, web tools,
  and the OpenCode guard) bypass sandbox network/filesystem policy. Reviewed
  agent config/instructions/skills/automations live in sibling `../openclaw`;
  deploy them manually through the reviewed workflow in its `README.md`.
- **Upgrades, backups, and rollback:** version pins come from `.env`;
  `scripts/upgrade-openclaw-openshell.sh check` is read-only and validates
  selfhost plus sibling yohpenclaw pins; `sync` is a quiescent maintenance write
  updating both repositories' version-bound config; quiescent `snapshot` uses
  SQLite-consistent backups; `verify <snapshot-dir>` is fail-closed (normal
  stopped/suspended/pruned sandboxes vs failed/incompatible; disposable Podman
  probe is not OpenShell mirror verification); `recreate` is offline-only for
  incompatible/failed sessions after remote-sync validation and workspace
  snapshot. Preserve backups, use SQLite-aware procedures, restore only affected
  files/services unless approved; never trigger production agent turns/jobs or
  `sandbox recreate --all`. Follow `openshell/README.md` for gates/rollback.

## Read first for operations work

Start with `README.md` for the stack, Compose layout, routing, and secrets.
Load the matching project skill under `.opencode/skills/` for task-specific
guardrails:

- `selfhost-operations` — general Compose/services, networking, secrets,
  upgrades, verification, backups, and rollback.
- `mcp-management` — MCP service registration, OpenClaw `mcp.servers`, tool
  filters, caller policy, and controlled verification.
- `openclaw-management` — Gateway config, agents, tool policies, maintenance,
  backups, upgrades, and rollback.
- `openshell-management` — OpenShell gateway/sandbox lifecycle, policies,
  named-client mounts, verification, and rollback.

Authoritative repository references:

- `openshell/README.md` — OpenShell architecture, versions, preflight,
  validation, and rollback.
- `openclaw/trusted/availability/README.md`,
  `openclaw/trusted/fitness/README.md`, and
  `openclaw/trusted/librarian/README.md` — trusted boundary and staging design.
- `openclaw/trusted/fitness/PHASE6A4C5-CUTOVER.md` and
  `openclaw/trusted/librarian/LIBRARIAN-DEPLOYMENT.md` — controlled cutover,
  maintenance-window, verification, and rollback runbooks.
- `opencode-mcp-guard/README.md` — guard architecture, caller authentication,
  tool policy, and network boundaries.
- `openshell/gateway.toml`, `openshell/policies/research-policy.yaml`,
  `openshell/image/`, and `openshell/scripts/` — OpenShell runtime, policy,
  and image definitions.
- Installed OpenClaw docs inside `openclaw-gateway` (`/app/docs/`) — use for
  CLI/config semantics when repository docs are silent.
- `../openclaw/README.md` and `../openclaw/AGENTS.md` — authoritative reviewed
  agent configuration/instructions/skills/automation definitions and the
  reviewed deployment/reconciliation workflow.

Keep references concise: link to these files instead of copying whole runbooks
into new documentation or skills.
