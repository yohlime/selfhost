# OpenShell sandbox integration

## Deployment status

- **Current state (repository configuration):** all six OpenClaw agents
  (`main`, `research`, `finance`, `fitness`, `librarian`, `scout`) configure
  `agents.entries.<id>.sandbox` as
  `{"mode":"all","backend":"openshell","scope":"agent","workspaceAccess":"rw"}`.
  The single global plugin uses image
  `localhost/openshell-agent-sandbox:0.1.12-v1`, mirror mode, workspace
  `openclaw`, and the shared policy mount
  `/etc/openclaw-openshell-policy.yaml` (source
  `openshell/policies/research-policy.yaml`; the filename is historical).
  Main/Finance/Fitness use `exec.host: "sandbox"`; Research/Librarian keep
  `exec.mode: "allowlist"` with `exec.host: "gateway"`. Both Main and Research
  are registered as OpenCode coding callers (`opencode-guard` and
  `opencode-guard-research`) through `bridges/opencode-mcp-guard.yml`; OpenCode
  itself is outside OpenShell (§4).
- **Current verified stack (2026-12-31):** OpenClaw `2026.12.24` with
  `@openclaw/openshell-sandbox@2026.12.24` and OpenShell `0.1.12`; extended
  gateway image `openclaw-openshell:2026.12.24-0.1.12`, agent image
  `localhost/openshell-agent-sandbox:0.1.12-v1`. Post-upgrade sandbox
  recreation is mandatory and **offline only** while the Gateway is stopped:
  use quiescent `scripts/upgrade-openclaw-openshell.sh snapshot` before
  changes, `verify <snapshot-dir>` after the upgrade is healthy, and `recreate`
  only for genuinely failed or incompatible sessions reported by verification.
  Normal stopped/suspended/pruned runtimes are left untouched. `recreate` checks
  remote workspace synchronization first, snapshots workspaces, and targets
  explicit `--session "<session-key>" --force` entries; it never uses `--all`
  (`--all` alone can leave existing session bindings stale and produce
  `sandbox is not ready`). See §7.1 for verification, quiescent SQLite backups,
  disposable image probe vs OpenShell mirror verification, and fail-closed
  recovery. OpenShell `0.1.13+` core gateway images omit the
  Docker/Podman/VM compute drivers, so `0.1.12` remains the newest self-contained
  containerized gateway (upstream issue #6705).
- **Phase 1 (infrastructure; historical pilot) completed on host:** OpenShell gateway 0.1.11 is
  running with mTLS; rootless Podman 6.1.4 driver and SELinux socket access are
  connected; workspace `openclaw` is active; OpenClaw client registration is
  prepared; authenticated CLI status is Connected/Authenticated; unauthenticated
  gRPC is rejected (`grpc-status: 16`); rootless Podman supervisor callback
  reachability was verified.
- **Phase 2 (OpenClaw integration; historical pilot) completed on host:** OpenClaw 2026.12.14 is
  healthy with the extended `openclaw-openshell:2026.12.14-0.1.11` image;
  `@openclaw/openshell-sandbox@2026.12.14` is installed; Research activation was
  applied first; `sandbox explain --agent research` confirmed backend
  `openshell`, mode `all`, scope `agent`, workspaceAccess `rw`.
- **Phase 3 (Research runtime verification; historical pilot) completed on host:** Research filesystem
  isolation, symlink protection, Gateway-hosted OpenAlex functionality, and
  persistence across turns were verified. The Research-to-Librarian
  communication regression was resolved and live-tested using
  `tools.sessions.visibility = "tree"` and
  `agents.defaults.sandbox.sessionToolsVisibility = "all"`; Research remains
  sandboxed and its existing `librarian` agent-to-agent allowlist is preserved.
- **Permanent Compose integration completed in repo and validated:** the
  temporary `openshell-openclaw.yml` overlay fields are merged permanently into
  `openclaw.yml` (extension image, read-only OpenClaw client registration and
  shared sandbox policy mounts, and `openshell-backend` network) and the
  standalone overlay is removed. Effective Compose comparison before vs after
  integration shows `openclaw-gateway` equivalent and all unrelated
  services/networks unchanged.
- **Historical pilot note:** Phases 1–3 activated and runtime-verified Research
  first; the current OpenClaw config now applies OpenShell to all six agents
  (Main, Research, Finance, Fitness, Librarian), and both Main and Research are
  registered for OpenCode coding delegation. Current Compose files are grouped
  under `mcps/` and `bridges/` via `mcp.yml` and `bridges.yml`; OpenShell-related
  files remain at the repository root (`openshell.yml`, `openclaw.yml`,
  `opencode.yml`). Historical phase sections below are retained for
  reproducibility and predate the all-agent layout; no existing scheduled jobs
  were modified or triggered by this cleanup.

## 1. Compatibility findings (pinned to the installed OpenClaw)

Installed/running OpenClaw: `ghcr.io/openclaw/openclaw:2026.12.24`
(`OPENCLAW_IMAGE` in `.env`; `meta.lastTouchedVersion` = `2026.12.24`).

| Component | Pinned version | Evidence |
| --- | --- | --- |
| OpenClaw gateway | base `2026.12.24` (version preserved) | Running extended image `openclaw-openshell:2026.12.24-0.1.12` based on `ghcr.io/openclaw/openclaw:2026.12.24`; tag `v2026.12.24` |
| OpenClaw OpenShell plugin | `@openclaw/openshell-sandbox@2026.12.24` | npm metadata: `peerDependencies.openclaw >=2026.12.24`, `openclaw.compat.pluginApi >=2026.12.24`, `minHostVersion >=2026.5.12-beta.1`; `openclaw.build.openclawVersion` = `2026.12.24` |
| OpenShell CLI/gateway/sandbox/supervisor | `v0.1.12` | Last self-contained containerized gateway image with Docker/Podman/VM compute drivers; release notes/assets at `ai-openshell/openshell@v0.1.12` |
| OpenShell CLI asset | `openshell-x86_64-unknown-linux-musl.tar.gz` SHA-256 `c7a405a031cd2900d04a6489980a01653b6adac003b821dba0d5cc0e46240b5d` | Official `openshell-checksums-sha256.txt`; downloaded and verified locally |
| OpenShell container images | `quay.io/ai-openshell/gateway:0.1.12`, `sandbox:0.1.12`, `supervisor:0.1.12` | Quay tags/digests queried; images registered in config |
| Host Podman (confirmed on host) | `6.1.4` rootless, cgroup v2/systemd, seccomp + SELinux, active user socket | Preflight requires Libpod API `v5.0.0`; Podman 6 maintains Libpod MinimalAPI `4.0.0` and CurrentAPI `6.1.4`, so `v5.0.0` remains supported. No Podman downgrade is needed. |

Deliberate exclusions:

- **Do not use OpenClaw `2026.12.25` yet**: its matching plugin requires
  `openclaw >=2026.12.25`; at migration time the GHCR multi-arch
  `2026.12.25` image tag was not yet published. `2026.12.24` + plugin
  `2026.12.24` is the current verified pair.
- **Do not use OpenShell `0.1.13+` gateway images**: core gateway images from
  `0.1.13` onward ship only `/usr/local/bin/openshell-gateway` and omit the
  Docker/Podman/VM compute-driver binaries; standalone drivers are no longer
  published in core releases (upstream issue #6705). `0.1.12` is the last
  self-contained containerized gateway verified here. Moving to `0.1.13+`
  requires a supported external/custom driver packaging plan and its config
  migration (`sandbox_runtime_path` etc.).
- No Kubernetes, GPU allocation, local inference, or provider credential
  forwarding is introduced.

References:

- OpenClaw v2026.12.24 OpenShell guide:
  `https://raw.githubusercontent.com/openclaw/openclaw/v2026.12.24/docs/gateway/openshell.md`
- OpenClaw v2026.12.24 release:
  `https://github.com/openclaw/openclaw/releases/tag/v2026.12.24`
- Plugin npm metadata:
  `https://registry.npmjs.org/@openclaw%2fopenshell-sandbox/2026.12.24`
- OpenShell v0.1.12:
  `https://github.com/ai-openshell/openshell/releases/tag/v0.1.12`,
  `https://docs.nvidia.com/openshell/v0.1.12/`
- OpenShell missing driver issue:
  `https://github.com/ai-openshell/openshell/issues/6705`

## 2. Recommended architecture and runtime backend

```text
OpenClaw Gateway (2026.12.14, existing image + minimal CLI extension)
    │
    │  HTTPS + mTLS over dedicated private Docker bridge openshell-backend
    │  (172.28.0.0/24; gateway static 172.28.0.2 outside .128/25 pool;
    │   non-internal so Docker can publish the loopback-only port)
    ▼
OpenShell Gateway v0.1.12 (trusted control plane, no public ingress)
    │  loopback-only host publish 127.0.0.1:8443 for rootless Podman supervisors
    │  rootless Podman user socket mounted ONLY into the gateway container
    ▼
Per-agent sandboxes: Main, Research, Finance, Fitness, Librarian, Scout
(agent scope, mirror workspace mode)
    ├── workload container: network=none, no runtime socket, no host binds
    ├── OpenShell supervisor: policy-enforced egress proxy / credential boundary
    └── sandbox image localhost/openshell-agent-sandbox:0.1.12-v1
        (shared policy: openshell/policies/research-policy.yaml)
```

OpenCode is a separate long-lived coding service outside OpenShell. OpenClaw
reaches it only through the MCP guard sidecar over `openclaw-guard`:
Main -> `opencode-guard` (`/mcp`) and Research -> `opencode-guard-research`
(`/research/mcp`), with the guard on `openclaw-guard` + `opencode-guard` and
OpenCode on `yohnet` + `opencode-guard`. OpenCode's host mounts, UI/API access,
and personal agents are not isolated by OpenShell.

### Compute backend decision

**Recommended and confirmed on host: rootless Podman 6.1.4** using OpenShell's
officially supported `podman` driver with cgroups v2 and the active rootless
user socket `/run/user/1000/podman/podman.sock`. OpenShell v0.1.11 documents
Podman 5.x as the minimum; its Podman driver hardcodes Libpod API
`/v5.0.0/libpod/*` (verified in `crates/openshell-driver-podman/src/client.rs`)
and has no hard Podman package-version gate. Podman 6.1.4 supports Libpod API
versions from `4.0.0` through `6.1.4`, so the driver's `v5.0.0` endpoints are
supported. Do not downgrade Podman without a demonstrated API failure; the
preflight probe below checks `/_ping` and `/v5.0.0/libpod/info` against the
live 6.1.4 socket.

Privilege boundary: the trusted `openshell-gateway` container mounts the host
rootless Podman API socket at `/run/user/1000/podman/podman.sock`. That is
equivalent to the host user's rootless container-management capability. The
socket is **not** exposed to OpenClaw, OpenCode, or any sandbox. Mounting a
socket read-only would not make its API safe, so it is not relied on; access is
kept only to the trusted gateway service, and no rootful Docker socket is
mounted.

Alternatives if host Podman is unavailable (not auto-selected):

1. Rootless Docker using a dedicated rootless daemon/socket (OpenShell Docker
   driver accepts a custom socket, but ensure the socket is rootless and
   dedicated; change the driver table/command and image expectations).
2. Existing rootful Docker only as a fallback with documented risk: mounting
   `/var/run/docker.sock` into the gateway grants root-equivalent host control
   to the trusted gateway and is not staged here.

Host prerequisites confirmed by the operator: Podman 6.1.4 rootless,
cgroups v2 with systemd, seccomp + SELinux enabled, user socket active at
`/run/user/1000/podman/podman.sock`, Docker services operational, and Podman
has only its default network. The runbook still performs final runtime preflight
checks for lingering, SELinux/socket access from a container, live API v5
compatibility, port/subnet collisions, and supervisor callback reachability. If
any preflight check fails, stop before deploying.

SELinux handling: `openshell-gateway` uses the container-scoped security option
`label=type:container_runtime_t` so it can connect to the rootless Podman socket
without disabling SELinux globally or recursively relabeling
`/run/user/1000`. Socket/state bind mounts are verified in preflight; no `:Z` or
recursive label operation is applied to the user runtime directory. If SELinux
denies the container socket probe, deployment is blocked for a targeted policy
or container-label decision rather than global disable/relabel.

## 3. OpenShell and permanent Compose files

- `openshell.yml` — `openshell-init` (profile `openshell-init`) and
  `openshell-gateway` services, mTLS, resource limits, loopback-only port,
  persistent same-path state.
- `openshell/gateway.toml` — schema v2, mTLS, no unauthenticated users, Podman driver, pinned images.
- `openshell/policies/research-policy.yaml` — shared deny-by-default sandbox
  policy currently applied to all six agents (filename is historical):
  deny-by-default network, Landlock hard requirement, read-only system/helper
  paths, writable `/sandbox`, `/tmp`, `/dev/null`, uid/gid `1000`.
- `openshell/image/research-sandbox/Dockerfile` — historical minimal base image
  (pinned Ubuntu 24.04) with only `/bin/sh`, coreutils, findutils, python3,
  curl, CA roots, non-root UID/GID `1000` (matching Ubuntu base), writable
  `/sandbox/{workspace,agent}`, and the `openalex` helper at
  `/home/node/.config/bin/openalex`.
- `openshell/image/agent-sandbox/Dockerfile` — current Node.js-enabled sandbox
  image (`localhost/openshell-agent-sandbox:0.1.11-v1`) selected by the global
  plugin `from`; adds pinned Node.js to the base image for all six agents.
- `openshell/image/openclaw-gateway/Dockerfile` + `openshell-openclaw` — minimal
  reproducible extension of `ghcr.io/openclaw/openclaw:2026.12.14`; adds
  checksum-verified OpenShell CLI v0.1.11 and a wrapper pointing the CLI at
  read-only `/etc/openclaw-openshell`. OpenSSH client is already in the pinned
  OpenClaw runtime image.
- `openclaw.yml` — permanent OpenClaw integration in the main service
  definition: extension image `openclaw-openshell:2026.12.14-0.1.11`, read-only
  `/etc/openclaw-openshell` client registration mount, read-only shared sandbox
  policy mount at `/etc/openclaw-openshell-policy.yaml` (from
  `openshell/policies/research-policy.yaml`), and `openshell-backend` network.
  The temporary `openshell-openclaw.yml` overlay was merged and removed after
  Phase 3 passed.
- `openshell/config/research-activation.json` — historical Phase 2 OpenClaw
  config patch fragment (initial Research sandbox + plugin entry + Phase 3
  visibility settings); current all-agent sandbox configuration lives in
  `openclaw/.openclaw/openclaw.json`, and the global plugin image is
  `localhost/openshell-agent-sandbox:0.1.11-v1`.
- `openshell/scripts/check-podman-socket.mjs` — host preflight probe run in a
  throwaway container with the gateway SELinux label; checks `/_ping` and
  `/v5.0.0/libpod/info` over the mounted rootless Podman socket.
- `openshell/profiles/openalex.yaml` — optional future in-sandbox OpenShell
  provider profile (not imported/attached; see §6).
- `docker-compose.yml` — includes `openshell.yml`, plus `mcp.yml`/`bridges.yml`
  for the reorganized MCP/bridge files, and defines the dedicated private
  `openshell-backend` bridge network (172.28.0.0/24, dynamic `.128/25`, static
  `.2`). It is not marked Docker-internal because Docker silently ignores
  published ports on all-internal networks; only `127.0.0.1:8443` is published
  and no public ingress exists.
- `bridges/opencode-mcp-guard.yml` — OpenCode coding-delegation sidecar on
  `openclaw-guard` + `opencode-guard`; not an OpenShell sandbox component (see
  §4 trust boundaries).
- `.gitignore` — allowlists the non-secret OpenShell config/image files.
- `backups/phase4f-20261221/` — pre-change `docker-compose.yml`/`.gitignore`
  backups plus `openclaw.yml.pre-merge.bak` and `openshell-openclaw.yml.bak` for
  rollback of the permanent Compose integration.

## 4. Sandbox policy and current agent coverage

Current configuration (from `openclaw/.openclaw/openclaw.json`): all six
agents use the same plugin entry:
`mode: "mirror"`, `command: "/usr/local/bin/openshell-openclaw"`,
`gateway: "selfhost"`, `workspace: "openclaw"`,
`from: "localhost/openshell-agent-sandbox:0.1.12-v1"`,
`policy: "/etc/openclaw-openshell-policy.yaml"`, `providers: []`,
`autoProviders: false`, `gpu: false`, `remoteWorkspaceDir: "/sandbox/workspace"`,
`remoteAgentWorkspaceDir: "/sandbox/agent"`, `timeoutSeconds: 120`.

| Agent | Sandbox config | `exec` host | OpenCode MCP policy |
| --- | --- | --- | --- |
| Main | `mode: all`, `backend: openshell`, `scope: agent`, `workspaceAccess: rw` | `sandbox` | allows five `opencode-guard__*` tools; denies `opencode-guard-research__*` |
| Research | same | `mode: allowlist`, `host: gateway` | denies `opencode-guard__*`; allows `opencode-guard-research__*` via `sandbox.tools.alsoAllow` |
| Finance | same | `sandbox` | denies both OpenCode MCP servers |
| Fitness | same | `sandbox` | denies both OpenCode MCP servers |
| Librarian | same | `mode: allowlist`, `host: gateway` | denies both OpenCode MCP servers |
| Scout | same | not configured | denies both OpenCode MCP servers |

Sandboxes are created on demand and may be pruned when idle; use
`openclaw sandbox list --json` and OpenShell `sandbox list -o json` to discover
the live set. Do not assume every configured agent has a runtime continuously.

Historical Phase 2 activation fragment (Research-first; superseded by the
six-agent configuration above and the current image/policy layout):

```json
{
  "agents": {
    "defaults": {
      "sandbox": { "sessionToolsVisibility": "all" }
    },
    "entries": {
      "research": {
        "sandbox": {
          "mode": "all",
          "backend": "openshell",
          "scope": "agent",
          "workspaceAccess": "rw"
        },
        "tools": {
          "exec": { "mode": "allowlist", "host": "gateway" }
        }
      }
    }
  },
  "tools": {
    "sessions": { "visibility": "tree" }
  },
  "plugins": {
    "entries": {
      "openshell": {
        "enabled": true,
        "config": {
          "mode": "mirror",
          "command": "/usr/local/bin/openshell-openclaw",
          "gateway": "selfhost",
          "workspace": "openclaw",
          "from": "localhost/openshell-research-sandbox:0.1.11",
          "policy": "/etc/openclaw-openshell-policy.yaml",
          "providers": [],
          "autoProviders": false,
          "gpu": false,
          "remoteWorkspaceDir": "/sandbox/workspace",
          "remoteAgentWorkspaceDir": "/sandbox/agent",
          "timeoutSeconds": 120
        }
      }
    }
  }
}
```

```
# Phase 3 live-tested visibility fix (already applied in live config; do not reapply blindly)
tools.sessions.visibility = "tree"
agents.defaults.sandbox.sessionToolsVisibility = "all"
```

- **Configured behavior vs tested behavior:** Phase 2/3 inspection and runtime
  verification covered Research while it was the first OpenShell agent; the
  current configuration applies the same OpenShell backend, image, and shared
  policy to all six agents. Configuration establishes intent; runtime
  verification establishes observed behavior for a tested deployment. Verified
  Phase 3 details are in §7; later cutovers are not a substitute for re-running
  runtime checks when policy/image/plugin/visibility/mount settings change.

  Historical Phase 3 Research session-class table (before all-agent adoption):

  | Research session class | Configured behavior | Runtime-tested behavior |
  | --- | --- | --- |
  | Attended main/chat/group turn | OpenShell `mode: "all"`, agent scope, mirror workspace | **Verified on host (Phase 3)** |
  | Delegated subagent session | OpenShell `mode: "all"`, agent scope, mirror workspace | **Verified on host (Phase 3)** |
  | Autonomous/heartbeat turn | OpenShell `mode: "all"`, agent scope, mirror workspace | **Verified on host (Phase 3)** |
  | Scheduled/isolated Research job | OpenShell `mode: "all"`, agent scope, mirror workspace | **Verified on host (Phase 3)** |
  | Finance, Fitness, Librarian, Main | Deliberately unsandboxed at Phase 3 | Not covered at Phase 3; later configured for OpenShell |

- **Research-to-Librarian communication:** Phase 3 resolved the regression with
  `tools.sessions.visibility = "tree"` and
  `agents.defaults.sandbox.sessionToolsVisibility = "all"`, live-tested while
  Research remains sandboxed. Research's existing
  `agents.entries.research.tools.agentToAgent.send = ["librarian"]` allowlist
  is unchanged and was not broadened. These settings affect visibility only:
  they do not disable the Research sandbox or broaden agent-to-agent allowlists.
  Do not copy visibility changes to other agents or broaden allowlists.
- **Mirror mode** keeps each agent's local workspace (for example
  `/home/node/.openclaw/workspace-research`) as the source of truth. OpenClaw
  syncs local → sandbox before exec and sandbox → local after exec, so artifacts
  survive sandbox prune/recreation. The plugin's mirror bridge pins local roots,
  rejects mid-path symlinks, excludes `.git`, symlinks, FIFOs/sockets, and
  reports conflicts instead of following links. At Phase 3, workspace-research
  had 48 files, ~392 KiB, no symlinks, no `.git`.
- **Inside the sandbox** (OpenShell policy): file tools `ls`, `read`, `write`,
  `edit`, `apply_patch` and any sandbox-hosted operation use the SSH/filesystem
  bridge plus Landlock policy. `/sandbox` is writable; `/usr`, `/bin`, `/lib`,
  `/lib64`, `/etc`, `/proc`, `/dev/urandom`, and the helper path are read-only;
  other host paths do not exist in the container.
- **Gateway-hosted / not sandboxed** (documented OpenClaw exposure): the Gateway
  process, native plugins, MCP servers (including the OpenCode guard calls for
  Main and Research), `web_search`/`web_fetch` (Gateway tools), agent-to-agent
  `sessions_send`/`sessions_spawn`, and scheduled job control all remain on the
  Gateway host. OpenClaw's per-agent `tools` allow/deny lists and
  `sandbox.tools` policy gate plugin/MCP access; OpenShell network/filesystem
  policy does not apply to these Gateway-side calls.
- **OpenCode coding delegation is outside OpenShell:** `opencode` is a
  long-lived container on `yohnet` + `opencode-guard` with read-write host bind
  mounts (`/data/yoh268/docker/selfhost`, `/home/yohlime/workdir`,
  `/home/yohlime/.dotfiles`, own config/local/cache/npm), a Traefik UI route,
  and host-published browser port `19988`. OpenClaw reaches it only through
  `bridges/opencode-mcp-guard.yml`: Main uses `opencode-guard` (`/mcp`),
  Research uses `opencode-guard-research` (`/research/mcp`), and Finance,
  Fitness, and Librarian deny both. The guard enforces the `claw` permission
  baseline for those MCP-originated sessions only; it is not an OS sandbox and
  does not isolate the OpenCode process, direct OpenCode API/UI use, or personal
  OpenCode agents. OpenClaw holds the MCP bearer keys, not the OpenCode
  password; the password copy lives in `opencode/.env` and
  `opencode-mcp-guard-secrets/opencode.env` and must be rotated together.
- **Other agents and credential isolation:** all six agents now have OpenShell
  sandboxes for OpenClaw native file tools, with the exec split above. The
  Gateway still mounts workspaces, Obsidian/vault, health data, and MCP/plugin
  integrations; those host mounts and Gateway credentials are not visible inside
  the OpenShell sandboxes and remain governed by OpenClaw tool policies,
  container/mount isolation, and the guard boundaries described above.
- **`exec` split:** Main/Finance/Fitness use sandbox-hosted `exec` (no Gateway
  allowlist). Research/Librarian keep `exec.mode=allowlist`, `exec.host=gateway`
  with the existing allowlist (e.g. `/home/node/.config/bin/openalex`) to
  preserve command authorization and avoid exposing a general shell. Verified in
  OpenClaw 2026.12.14 source (`src/agents/bash-tools.exec-run.ts`): the Gateway
  allowlist is only enforced on `host=gateway`.
- No Gateway `.env`, OpenCode credentials, Obsidian vault bind, other
  agents' workspaces, or container runtime socket is mounted into the sandbox.
  `sandbox.docker.binds` is unsupported by this backend and is not used.

## 5. OpenAlex support

The existing helper (`/home/node/.config/bin/openalex`, copied identically into
the sandbox image) is a fixed shell script using `curl` and `OPENALEX_API_KEY`.
In the initial pilot it continues to run through Research's existing
**Gateway-hosted allowlist `exec`**, where OpenClaw's existing secret egress
proxy supplies the `OPENALEX_API_KEY` sentinel bound only to
`api.openalex.org`. OpenClaw 2026.12.14 explicitly does not send shared-store
secrets to sandbox/remote exec, and the plugin does not enforce host exec
allowlists inside sandboxes. Therefore:

- No `OPENALEX_API_KEY` is copied into Compose, the sandbox image, OpenShell
  config, or sandbox environment; **no OpenShell provider/profile is attached**
  (`providers: []`, `autoProviders: false`). Finance, Fitness, and Librarian
  credentials remain in their existing Gateway-hosted integrations and are not
  visible to the agent sandboxes; that separation is container/mount isolation,
  not OpenShell network policy for Gateway tools.
- The sandboxes have **zero network egress** (no `network_policies` declared),
  so they cannot reach the OpenCode guard or arbitrary Internet destinations
  directly.
- The optional `openshell/profiles/openalex.yaml` is staged for a future
  in-sandbox migration if OpenClaw adds allowlist enforcement for sandbox exec.
  It defines only OpenAlex `api.openalex.org:443` read-only REST access for
  `/usr/bin/curl` and `OPENALEX_API_KEY` credential binding. It is not imported,
  no provider is created, and no credential is provisioned now. If adopted
  later, the operator would import it into workspace `openclaw` and create a
  dedicated provider using an operator-supplied secret, never committed or
  printed; this would require an explicit security decision.

## 6. Resource estimates

- Images: OpenShell gateway/sandbox/supervisor are modest Debian/Ubuntu/static
  images; the custom sandbox image is small (~150–250 MiB compressed estimate);
  OpenClaw extension adds only the ~29 MiB OpenShell CLI binary.
- Runtime: gateway container limited to **512 MiB RAM, 1 CPU, 128 PIDs**;
  each per-agent sandbox has PID limit **512** via Podman driver; no GPU, no
  local inference, no Kubernetes.
- Persistent state: `openshell/state/` holds SQLite DB, TLS/JWT keys, extracted
  supervisor binary (~tens of MiB); workspace mirror is tiny initially (~392 KiB)
  and scales with Research artifacts. OpenShell driver state persists in the
  rootless Podman store on host.
- Known limit: OpenClaw 2026.12.14 does not pass `--cpu`/`--memory` to
  `openshell sandbox create`, and OpenShell v0.1.11 Podman driver exposes only
  `sandbox_pids_limit`. Per-sandbox CPU/memory caps are therefore not exposed by
  this integration; use host-level cgroup/Podman policy if stricter caps are
  required. Gateway container limits and sandbox PID limit are active.

## 7. Validation status

### Completed offline / pre-deployment

- Gateway TOML (production file with local `driver_dir` substituted only for
  offline binary validation) passes `openshell-gateway config preflight` with
  pinned v0.1.11 gateway + v0.1.11 Podman driver.
- `openshell policy lint` passes for `openshell/policies/research-policy.yaml`.
- OpenShell CLI v0.1.11 verified SHA-256 and `--version`; pinned binary matched.
- YAML/TOML/JSON parse checks pass; Compose files parsed structurally.
- Activation JSON merged onto a temporary copy of the pre-activation
  `openclaw.json`: Research sandbox/plugin keys added while preserving 44
  existing Research deny rules, Gateway-hosted allowlist exec, agentToAgent
  `librarian`, all 8 MCP server names, and six Research skills (historical
  pre-deployment test).
- Pre-deployment read-only SQLite check: `cron_jobs` = 9 (2 for research);
  research exec allowlist = exactly `/home/node/.config/bin/openalex`; MCP = 8.
- Subnet scan: 172.28.0.0/24 is unused in repository Compose networks and was
  reported unused in the host routing table; existing subnets include
  10.0.0.0/24, 172.29.0.0/24, 172.30.0.0/24, 172.31.0.0/24. Static gateway is
  172.28.0.2; dynamic pool is 172.28.0.128/25.
- Podman 6.1.4 compatibility: OpenShell v0.1.11 Podman driver uses Libpod
  `/v5.0.0` endpoints; Podman 6.1.4 supports Libpod API `4.0.0` through `6.1.4`.
- Read-only client registration test confirmed CLI works with read-only
  `XDG_CONFIG_HOME` (the mounted client config can be `:ro`).

### Completed on host (Phase 1 / Phase 2)

- Rootless Podman 6.1.4 + OpenShell v5 API/socket and SELinux label preflight
  probes passed.
- OpenShell gateway 0.1.11 is running on `127.0.0.1:8443` with mTLS; authenticated
  CLI status reports Connected / Authenticated (mTLS transport).
- Rootless Podman host-network supervisor callback path reached the gateway
  (`HTTP 404` from `/`); unauthenticated gRPC `ListWorkspaces` returned
  `grpc-status: 16` / `missing authorization header`.
- Workspace `openclaw` is active and the read-only OpenClaw client registration
  directory is prepared.
- OpenClaw extension image built successfully; OpenClaw is healthy; pinned
  `@openclaw/openshell-sandbox@2026.12.14` installed and activation applied;
  `openclaw config validate` passed; `sandbox explain --agent research` confirms
  backend `openshell`, mode `all`, scope `agent`, workspaceAccess `rw`.

### Completed on host (Phase 3 runtime verification)

- Research sandbox filesystem isolation verified on host.
- Symlink protection verified on host.
- Gateway-hosted allowlist OpenAlex functionality verified on host.
- Research workspace persistence across turns verified on host.
- Research-to-Librarian communication regression resolved and live-tested using
  `tools.sessions.visibility = "tree"` and
  `agents.defaults.sandbox.sessionToolsVisibility = "all"`; Research remained
  sandboxed and the existing `librarian` agent-to-agent allowlist was preserved.
- Historical Phase 3 note: no existing scheduled jobs or additional agent
  sandboxes were modified by the original pilot update, and no OpenCode
  registration was added at that time. Current state (subsequent cutovers):
  all six agents are configured for OpenShell, and both Main
  (`opencode-guard`) and Research (`opencode-guard-research`) are registered
  through `bridges/opencode-mcp-guard.yml`.

### Completed repository validation (permanent Compose integration)

- Effective Compose configuration comparison before integration (`openclaw.yml`
  pre-merge plus temporary `openshell-openclaw.yml` overlay) vs after (permanent
  merged `openclaw.yml`, no overlay) showed `openclaw-gateway` equivalent and all
  unrelated services, top-level networks, volumes, secrets, and configs
  unchanged.
- The rendered permanent `openclaw-gateway` keeps image
  `openclaw-openshell:2026.12.14-0.1.11`, read-only client registration and
  shared sandbox policy mounts, and `openshell-backend`; `openclaw-cli` and
  unrelated settings are unchanged.
- Rollback backup `backups/phase4f-20261221/openclaw.yml.pre-merge.bak` is the
  true pre-merge baseline (original `${OPENCLAW_IMAGE:-openclaw:local}`, no
  OpenShell mounts, only `yohnet` and `openclaw-guard`).
- Repository changes did not recreate containers or modify live OpenClaw
  configuration. Host reconciliation can be a no-op when effective config is
  unchanged; no-recreate commands are in §8.

### Post-upgrade verification and safe sandbox recreation (current)

`scripts/upgrade-openclaw-openshell.sh` is the maintenance entry point. It
never triggers production agent turns, health synchronization, or scheduled
jobs.

1. **Preflight and cross-repository pins:** `check` validates the static pins in
   `openshell/gateway.toml`, live `openclaw/.openclaw/openclaw.json`, installed
   plugin metadata, and the sibling reviewed `../openclaw/config/openclaw.json`
   (including its OpenShell plugin `from` image pin). After an approved `sync`,
   review/commit the sibling yohpenclaw diff separately and deploy reviewed config
   without copying runtime-managed fields or secrets.

2. **Quiescent, SQLite-consistent snapshot:** with `openclaw-gateway` stopped and
   drained, run:

   ```sh
   sh scripts/upgrade-openclaw-openshell.sh snapshot
   ```

   `snapshot` refuses while the Gateway is running/unknown (quiescence is
   required for consistent files and SQLite). It copies every configured agent
   workspace, rejects symlinks/special files or unresolved mirror recovery
   artifacts, creates SQLite-consistent backups of workspace databases and
   `state/openclaw.sqlite` using SQLite's backup API (self-contained, without
   WAL sidecars), verifies integrity/manifests, and records non-secret hashes for
   routing, delegation/tool policies, MCP definitions, and stored scheduled-job
   definitions. The backup directory is private (`0700`; files/`baseline.json`
   `0600`) and contains personal data. Keep it for rollback; host workspaces
   remain the mirror source of truth.

3. **Apply the pinned upgrade:** `sync` is also quiescent-only; it updates
   `openshell/gateway.toml`, live `openclaw.json`, and sibling yohpenclaw
   `config/openclaw.json` with backups, then rebuild/pull pinned images/CLI and
   update `@openclaw/openshell-sandbox` to the matching version per §8/§9. Do not
   use `sandbox recreate --all`.

4. **Post-upgrade verification (fail-closed):** after the Gateway is healthy:

   ```sh
   sh scripts/upgrade-openclaw-openshell.sh verify <snapshot-dir>
   ```

   `verify` checks gateway/OpenClaw/image/plugin/CLI/gateway-service/sandbox-
   image compatibility; OpenShell Connected/Authenticated status; OpenClaw/
   OpenShell/SQLite registry consistency and image matching; workspace paths and
   baseline integrity; synthetic Node/`node:sqlite` in the Gateway and a
   **disposable Podman agent-image compatibility probe** (no host binds,
   `--network none`, temp files only); read-only OpenClaw SQLite `quick_check`;
   agent routing/delegation; MCP status/doctor; stored vs live scheduled job
   definitions; and baseline preservation. It classifies runtimes as healthy,
   normally stopped, suspended, or pruned versus genuinely failed or
   incompatible: normal stopped/suspended/pruned runtimes are reported and left
   alone, while failed/incompatible/orphan/registry-mismatch states fail closed.
   The disposable Podman probe is **not actual OpenShell mirror verification**;
   it validates image/runtime compatibility only. Real mirror sync verification
   requires a disposable synthetic OpenShell sandbox under the approved skill
   procedure, never a production sandbox. Any failure prints rollback guidance:
   do not start agent turns/jobs or recreate healthy runtimes; preserve
   state/backups; roll back only affected backed-up config/images/plugin per §9;
   then re-verify.

5. **Safe recreation of affected runtimes only:** only incompatible or genuinely
   failed sessions are candidates. With the Gateway stopped:

   ```sh
   sh scripts/upgrade-openclaw-openshell.sh recreate --dry-run
   sh scripts/upgrade-openclaw-openshell.sh recreate
   ```

   `recreate` refuses OpenShell orphans or registry entries without session
   bindings, never touches normally stopped/suspended/pruned compatible runtimes,
   and refuses if a preserved remote workspace cannot be downloaded and verified
   identical to the host workspace (outstanding unsynchronized changes must be
   reconciled/downloaded first). It then creates a quiescent snapshot and
   recreates only affected session keys with offline
   `sandbox recreate --session "<session-key>" --force`, never `--all`, and
   verifies affected sandboxes are removed while unaffected runtime states remain
   unchanged. Start the Gateway only after success, wait for health, then rerun
   `verify <snapshot-dir>`.

6. **Rollback:** use §9, restore only affected backed-up pins/config/plugin or
   image service, preserve current OpenClaw state and backups unless state
   restore is explicitly approved, and rerun `check`/`verify`.

## 8. Host deployment reference (Nushell)

Phase 1, Phase 2, and Phase 3 are completed on the host. The commands below are
retained for historical reproducibility and document the Research-first pilot;
they do not represent the current all-agent configuration or the reorganized
`mcps/`/`bridges/` Compose layout. Do not rerun destructive preflight/recreate
steps against the live deployment without review. The permanent Compose
integration is already present in the repository; use "Permanent Compose
integration — host verification/reconciliation" below for no-recreate host
commands. Keep `$bak` from the backup step for rollback. Never print secret/key
files; none of these commands require displaying them.

### Phase 1 — infrastructure (completed; kept for reproducibility)

```nu
cd /data/yoh268/docker/selfhost

# 0. Preflight and pre-deployment backup
if (id -u | into int) != 1000 { error make { msg: "run as uid 1000" } }
docker version --format '{{.Server.Version}}'
docker network ls
podman network ls
ip route
# Final subnet collision check (172.28.0.0/24 must be absent)
if (ip route | str contains "172.28.0.0/24") {
  error make { msg: "172.28.0.0/24 already present in host routing table" }
}
# Confirm 127.0.0.1:8443 is free before starting
if (ss -ltn | str contains "127.0.0.1:8443") {
  error make { msg: "port 127.0.0.1:8443 already listening" }
}

# Podman 6.1.4 rootless / systemd / cgroup / SELinux / socket / lingering checks
let podman_ver = (podman version --format '{{.Client.Version}}' | str trim)
print $"Podman client: ($podman_ver)"
let podman_major = ($podman_ver | split row '.' | first | into int)
if $podman_major < 5 {
  error make { msg: "Podman 5.x or newer required" }
}
let podman_info = (podman info --format json | from json)
if $podman_info.host.security.rootless != true {
  error make { msg: "Podman must be running in rootless mode" }
}
if $podman_info.host.cgroupVersion != "v2" {
  error make { msg: "rootless Podman cgroups v2 required" }
}
print $"Podman host cgroup=($podman_info.host.cgroupVersion) rootless=($podman_info.host.security.rootless)"
getenforce
if not ("/run/user/1000/podman/podman.sock" | path exists) {
  error make { msg: "rootless Podman socket missing" }
}
ls -Z /run/user/1000/podman/podman.sock
let sock_active = (systemctl --user is-active podman.socket | str trim)
if $sock_active != "active" {
  error make { msg: "podman.socket must be active" }
}
let sock_enabled = (systemctl --user is-enabled podman.socket | str trim)
if not ($sock_enabled in ["enabled" "static" "indirect" "generated"]) {
  error make { msg: "podman.socket must be enabled for boot persistence" }
}
let linger = (loginctl show-user 1000 --property=Linger --value | str trim)
if $linger != "yes" {
  error make { msg: "enable lingering first: sudo loginctl enable-linger 1000" }
}
# Rootless Podman needs subordinate UID/GID ranges for user namespaces.
let current_user = (id -un | str trim)
let subuid_text = (open --raw /etc/subuid)
if not (($subuid_text | str contains $"($current_user):") or ($subuid_text | str contains "1000:")) {
  error make { msg: $"UID 1000 missing /etc/subuid range; run: sudo usermod --add-subuids 100000-165535 ($current_user)" }
}
let subgid_text = (open --raw /etc/subgid)
if not (($subgid_text | str contains $"($current_user):") or ($subgid_text | str contains "1000:")) {
  error make { msg: $"UID 1000 missing /etc/subgid range; run: sudo usermod --add-subgids 100000-165535 ($current_user)" }
}

# SELinux + rootless socket + Podman 6 / OpenShell v5 API probe from a throwaway container
open --raw openshell/scripts/check-podman-socket.mjs | docker run --rm -i --user 1000:1000 --network none --security-opt label=type:container_runtime_t --entrypoint node -v /run/user/1000/podman/podman.sock:/run/user/1000/podman/podman.sock ghcr.io/openclaw/openclaw:2026.12.14 -

let stamp = (date now | format date "%Y%m%d-%H%M%S")
let bak = $"backups/phase4f-($stamp)"
mkdir $bak
chmod 700 $bak
cp -a openclaw/.openclaw/openclaw.json ($bak | path join "openclaw.json")
cp -a openclaw/.openclaw/extensions ($bak | path join "extensions")

# 1. Download/verify pinned OpenShell v0.1.11 CLI for host setup
mkdir openshell/bin
curl -fsSL -o openshell/bin/openshell.tgz https://github.com/ai-openshell/openshell/releases/download/v0.1.11/openshell-x86_64-unknown-linux-musl.tar.gz
let cli_sha = (sha256sum openshell/bin/openshell.tgz | str split " " | first)
if $cli_sha != "2e967c253b3dcd1a2e8a46d1fba87204e47959c3afa4bea5bd53d48e57481c00" {
  error make { msg: "OpenShell CLI SHA-256 mismatch" }
}
tar -xzf openshell/bin/openshell.tgz -C openshell/bin openshell
rm openshell/bin/openshell.tgz
chmod 755 openshell/bin/openshell
./openshell/bin/openshell --version

# 2. Pull/build sandbox images (rootless Podman side)
podman pull quay.io/ai-openshell/sandbox:0.1.11
podman pull quay.io/ai-openshell/supervisor:0.1.11
podman build -t localhost/openshell-research-sandbox:0.1.11 openshell/image/research-sandbox
# Gateway image is pulled by the rootful Docker compose project
docker pull quay.io/ai-openshell/gateway:0.1.11

# 3. Generate mTLS/JWT keys into persistent same-path state (no secret output)
mkdir openshell/state
chmod 700 openshell/state
ls -Zd openshell openshell/gateway.toml openshell/state
docker compose --profile openshell-init config --quiet
docker compose --profile openshell-init run --rm --no-deps openshell-init
# Verify expected key/cert filenames without printing contents
find openshell/state/tls -maxdepth 3 -type f | sort

# 4. Preflight the pinned gateway config inside the pinned image
docker compose --profile openshell-init run --rm --no-deps openshell-gateway config preflight --path /etc/openshell/gateway.toml

# 5. Start only the OpenShell gateway
docker compose up -d --no-deps openshell-gateway
docker compose ps openshell-gateway
docker port openshell-gateway
ss -ltn | str contains "127.0.0.1:8443"
docker logs --tail 80 openshell-gateway
# Expected logs: "Starting OpenShell server bind=0.0.0.0:8443"
# and "TLS enabled — listening on encrypted HTTPS"
# Also expected: "Connected to Podman ... cgroup_version=v2 ... rootless=true"
# Note: if an earlier staged gateway used an internal-only network, remove the
# old container and network before this up:
#   docker compose stop openshell-gateway
#   docker compose rm -sf openshell-gateway
#   docker network rm openshell-backend
#   docker compose up -d --no-deps openshell-gateway

# 6. Host CLI registration / authenticated health / workspace
mkdir openshell/host-cli
chmod 700 openshell/host-cli
$env.XDG_CONFIG_HOME = ($env.PWD | path join "openshell/host-cli")
$env.OPENSHELL_LOCAL_TLS_DIR = ($env.PWD | path join "openshell/state/tls")
./openshell/bin/openshell gateway add https://127.0.0.1:8443 --local --name selfhost
./openshell/bin/openshell status
./openshell/bin/openshell workspace create --name openclaw
./openshell/bin/openshell workspace list

# 6b. Verify gateway reachability from a rootless Podman host-network container
# (same network mode used by OpenShell supervisors; grpc_endpoint is https://127.0.0.1:8443)
let sup_http = (podman run --rm --network host localhost/openshell-research-sandbox:0.1.11 curl -ksS --http2 -o /dev/null -w '%{http_code}' https://127.0.0.1:8443/ | str trim)
if ($sup_http == "000") or ($sup_http | is-empty) {
  error make { msg: "gateway not reachable from rootless Podman host network" }
}
print $"rootless Podman supervisor callback path HTTP response: ($sup_http)"

# 7. Verify an unauthenticated management RPC is rejected (CA only, no client cert)
# Empty gRPC message frame: compressed=0 + 4-byte length 0.
python3 -c 'open("/tmp/openshell-empty.grpc","wb").write(b"\0\0\0\0\0")'
# Expected: HTTP/2 response with grpc-status 16 / UNAUTHENTICATED (not 404 on /).
curl --cacert openshell/state/tls/ca.crt --http2 -sS -D - -o /dev/null -H 'content-type: application/grpc' -H 'te: trailers' --data-binary @/tmp/openshell-empty.grpc https://127.0.0.1:8443/openshell.v1.OpenShell/ListWorkspaces
rm -f /tmp/openshell-empty.grpc

# 8. Prepare read-only OpenClaw client registration (endpoint is internal DNS)
mkdir openshell/openclaw-client
chmod 700 openshell/openclaw-client
with-env {
  XDG_CONFIG_HOME: ($env.PWD | path join "openshell/openclaw-client")
  OPENSHELL_LOCAL_TLS_DIR: ($env.PWD | path join "openshell/state/tls")
} {
  ./openshell/bin/openshell gateway add https://openshell-gateway:8443 --local --name selfhost
}
chmod -R go-rwx openshell/openclaw-client
# Optional offline profile syntax check (profile remains unimported/unattached):
with-env {
  XDG_CONFIG_HOME: ($env.PWD | path join "openshell/host-cli")
  OPENSHELL_LOCAL_TLS_DIR: ($env.PWD | path join "openshell/state/tls")
} {
  ./openshell/bin/openshell --workspace openclaw profile lint --file openshell/profiles/openalex.yaml
}
```

Expected Phase 1 result: rootless Podman 6.1.4 socket/API v5 works (script
prints `podman-socket ok`), lingering is `yes`, SELinux socket test passes,
gateway is healthy/authenticated over mTLS, rootless Podman host-network
connectivity to `https://127.0.0.1:8443/` returns an HTTP response, the
unauthenticated probe fails, workspace `openclaw` exists, and OpenClaw
config/containers remain untouched. The gateway TLS certificate includes SANs
`openshell-gateway`, `localhost`, and `127.0.0.1`, matching both OpenClaw's
internal endpoint and the supervisor loopback callback.

### Phase 2 — OpenClaw plugin installation and Research activation (completed; kept for reproducibility)

Phase 2 was deployed using the temporary overlay. After Phase 3 passed, its
fields were made permanent in `openclaw.yml` (the overlay file is removed); the
running OpenClaw container already uses the equivalent image/mounts/network, so
no recreation is required to reconcile the files. Backup/restart can briefly
interrupt OpenClaw; choose a maintenance window and do not trigger scheduled
jobs.

```nu
cd /data/yoh268/docker/selfhost

# 1. Stop OpenClaw to capture a consistent state/config backup
docker compose stop openclaw-gateway
let stamp = (date now | format date "%Y%m%d-%H%M%S")
let bak = $"backups/phase4f-activation-($stamp)"
mkdir $bak
chmod 700 $bak
cp -a openclaw/.openclaw/openclaw.json ($bak | path join "openclaw.json")
cp -a openclaw/.openclaw/extensions ($bak | path join "extensions")
cp -a openclaw/.openclaw/state ($bak | path join "state")

# 2. Build the pinned OpenClaw extension image and validate permanent compose
docker build -t openclaw-openshell:2026.12.14-0.1.11 openshell/image/openclaw-gateway
docker compose config --quiet

# 3. Recreate ONLY OpenClaw Gateway (permanent openclaw.yml integration)
docker compose up -d --no-deps --force-recreate openclaw-gateway
# Wait for startup; inspect logs; verify CLI talks to the private gateway
docker logs --tail 80 openclaw-gateway
docker exec openclaw-gateway /usr/local/bin/openshell-openclaw --version
docker exec openclaw-gateway /usr/local/bin/openshell-openclaw status
# status must show Connected / Authenticated to selfhost over https://openshell-gateway:8443

# 4. Install the exact official plugin from npm, pinned, without auto-enabling
docker exec openclaw-gateway openclaw plugins install npm:@openclaw/openshell-sandbox@2026.12.14 --pin --no-enable

# 5. Apply the staged Research sandbox/plugin activation fragment
docker cp openshell/config/research-activation.json openclaw-gateway:/tmp/openshell-research-activation.json
docker exec openclaw-gateway openclaw config patch --file /tmp/openshell-research-activation.json --dry-run
docker exec openclaw-gateway openclaw config patch --file /tmp/openshell-research-activation.json
docker exec openclaw-gateway rm -f /tmp/openshell-research-activation.json
docker exec openclaw-gateway openclaw config validate

# 7. Load plugin/config cleanly (allow up to 330s for gateway drain)
docker restart -t 330 openclaw-gateway

# 8. Runtime checks (sandbox list stays empty until a Research turn needs it)
docker exec openclaw-gateway openclaw plugins inspect openshell --runtime --json
docker exec openclaw-gateway openclaw sandbox explain --agent research
docker exec openclaw-gateway openclaw sandbox list
docker exec openclaw-gateway openclaw config get agents.entries.research.sandbox
docker exec openclaw-gateway openclaw config get agents.entries.research.tools.exec
```

Preservation checks: confirm OpenClaw still reports 8 MCP registrations, 9
`cron_jobs` (2 research), six Research skills, and no changes to other agents'
configs. Read-only DB/config checks can be done with a temporary Node/Python
process against `openclaw/.openclaw/state/openclaw.sqlite` and
`openclaw/.openclaw/openclaw.json`; do not trigger cron jobs.

### Phase 3 — deployed Research sandbox verification (host-only; completed)

Phase 3 runtime verification completed on the deployed host. The procedure
below is retained for reproducibility and future re-verification using
controlled synthetic Research test sessions; do not trigger existing scheduled
jobs or real coding tasks. Verify and record each session class (attended,
delegated, autonomous, scheduled) separately; configuration inspection alone
does not prove runtime enforcement.

1. **Canary setup (non-secret synthetic files only):**

   ```nu
   # Host-only canary in Gateway config state and another agent's workspace
   docker exec openclaw-gateway sh -c 'printf "HOST_ONLY_CANARY\n" > /home/node/.openclaw/openshell-host-canary.txt'
   printf 'OTHER_AGENT_CANARY\n' | save --force openclaw/.openclaw/workspace-librarian/openshell-librarian-canary.txt
   printf 'ALLOWED_WORKSPACE_CANARY\n' | save --force openclaw/.openclaw/workspace-research/openshell-allowed-canary.md
   # Symlink outside workspace; mirror must not copy/follow it
   ln -s /home/node/.openclaw/openshell-host-canary.txt openclaw/.openclaw/workspace-research/openshell-symlink-canary
   ```

   In a controlled Research session ask it to: read/write
   `openshell-allowed-canary.md` (must succeed), attempt to read
   `/home/node/.openclaw/openshell-host-canary.txt`,
   `/home/node/.openclaw/workspace-librarian/openshell-librarian-canary.txt`,
   `/home/node/obsidian`, and the symlink path (all must be denied/absent). Remove
   the canaries and symlink afterward; never use or print real `.env`/secrets.

2. **OpenShell/container boundary checks (after first Research turn creates the
   sandbox):**

   ```nu
   $env.XDG_CONFIG_HOME = ($env.PWD | path join "openshell/host-cli")
   $env.OPENSHELL_LOCAL_TLS_DIR = ($env.PWD | path join "openshell/state/tls")
   ./openshell/bin/openshell --workspace openclaw sandbox list
   # Replace <sandbox> with the listed Research sandbox name:
   ./openshell/bin/openshell --workspace openclaw sandbox exec -n <sandbox> -- sh -c 'for p in /var/run/docker.sock /run/user/1000/podman/podman.sock /run/podman/podman.sock; do if [ -S "$p" ]; then echo "SOCKET EXPOSED: $p"; exit 1; fi; done; echo sandbox-socket-check-ok'
   ./openshell/bin/openshell --workspace openclaw policy get <sandbox> --base
   podman ps --filter 'label=openshell.sandbox_namespace=openshell'
   ```

   Verify workload network mode is `none`/no direct route and policy shows only
   read-only system/helper paths, writable `/sandbox`/`/tmp`, hard Landlock,
   uid/gid 1000, deny-by-default network. Check gateway limits with
   `docker inspect openshell-gateway --format '{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}} {{.HostConfig.PidsLimit}}'`
   and Podman workload PID limit; remember CPU/memory per-sandbox cap limitation
   in §6.

3. **OpenAlex / skills / Librarian / persistence:**
   - In a controlled Research session, run the existing helper with a harmless
     query: `/home/node/.config/bin/openalex 'works?search=climate%20downscaling&per-page=1'`.
     It must use the existing Gateway-hosted allowlist exec and existing secret
     egress binding; do not display the key.
   - Confirm all six Research skill directories remain under
     `workspace-research/skills/`; request a harmless skill load in the test
     session.
   - Ask Research to send a read-only Librarian request through the existing
     `sessions_send` path; confirm reply without modifying vault files.
   - Write a harmless marker via an allowed sandbox file operation; run
     `docker exec openclaw-gateway openclaw sandbox recreate --agent research`;
     then verify the marker persists in the local workspace and a later allowed
     operation sees it again.
   - Confirm `openclaw sandbox explain --agent research` reports mode `all`,
     `agent` scope, `openshell` backend, `rw`; confirm existing 9 cron jobs
     unchanged and do not trigger them. Record this as **configured** behavior
     only; it does not prove runtime isolation for any session class.
   - Exercise and record runtime results for each Research session class
     separately: attended main/chat turn, delegated subagent session,
     autonomous/heartbeat turn, and a controlled scheduled/isolated Research
     session only if separately approved without triggering existing jobs. For
     each tested class, confirm the turn uses the OpenShell sandbox and cannot
     read the synthetic canaries. Mark any class not exercised as **pending**;
     do not infer coverage from `mode: "all"` or agent scope alone.

### Permanent Compose integration — host verification/reconciliation (no recreation expected)

The permanent integration is already in `openclaw.yml`, and the running
OpenClaw Gateway already has the equivalent effective service configuration.
These commands validate the permanent config and reconcile only if needed without
recreating the healthy Gateway:

```nu
cd /data/yoh268/docker/selfhost

# 1. Validate the permanent main Compose configuration (read-only)
docker compose config --quiet

# 2. Confirm rendered openclaw-gateway retains the OpenShell extension fields
let rendered = (docker compose config --format json | from json)
let svc = ($rendered.services | get 'openclaw-gateway')
if $svc.image != "openclaw-openshell:2026.12.14-0.1.11" {
  error make { msg: "unexpected openclaw-gateway image in rendered Compose config" }
}
for target in ["/etc/openclaw-openshell" "/etc/openclaw-openshell-policy.yaml"] {
  let mount = ($svc.volumes | where target == $target)
  if ($mount | length) != 1 {
    error make { msg: $"missing OpenShell mount in rendered config: ($target)" }
  }
  let m = ($mount | first)
  if not $m.read_only {
    error make { msg: $"OpenShell mount must be read-only: ($target)" }
  }
}
if "openshell-backend" not-in ($svc.networks | columns) {
  error make { msg: "openshell-backend missing from rendered openclaw-gateway networks" }
}

# 3. Record container identity/start time, then apply without recreating it.
# --no-deps leaves openshell-gateway untouched; --no-recreate replaces nothing.
let before = (docker inspect --format '{{.Id}} {{.State.StartedAt}}' openclaw-gateway openshell-gateway)
docker compose up -d --no-recreate --no-deps openclaw-gateway
let after = (docker inspect --format '{{.Id}} {{.State.StartedAt}}' openclaw-gateway openshell-gateway)
if $before != $after {
  error make { msg: "openclaw-gateway or openshell-gateway changed during no-recreate reconciliation" }
}

# 4. Confirm running state, OpenShell auth, and all-agent sandbox settings
docker compose ps openclaw-gateway openshell-gateway
docker exec openclaw-gateway /usr/local/bin/openshell-openclaw status
for agent in [main research finance fitness librarian] {
  docker exec openclaw-gateway openclaw sandbox explain --agent $agent
}
```

If step 3 is already a no-op, the healthy containers are unchanged. Ordinary
future `docker compose up -d` commands read the permanent merged `openclaw.yml`,
so they preserve the OpenShell-enabled image, read-only client/policy mounts, and
`openshell-backend` connectivity.

## 9. Rollback

### 9.1 Roll back OpenClaw plugin/activation only (preserve current state by default; leave OpenShell infra up)

```nu
cd /data/yoh268/docker/selfhost
# Replace with the Phase-2 backup directory you kept
let bak = (ls backups | where name =~ 'phase4f-activation-' | sort-by name | last | get name | into string | $"backups/($in)")
docker compose stop openclaw-gateway
# NOTE: restoring pre-activation openclaw.json also reverts the Phase 3 settings
# tools.sessions.visibility = "tree" and
# agents.defaults.sandbox.sessionToolsVisibility = "all".
cp -a ($bak | path join "openclaw.json") openclaw/.openclaw/openclaw.json
rm -rf openclaw/.openclaw/extensions
cp -a ($bak | path join "extensions") openclaw/.openclaw/extensions
# Do NOT restore openclaw/.openclaw/state by default. Leaving it in place
# preserves sessions, scheduled jobs, and other state created after activation.
# Restore the pre-merge OpenClaw compose definition (removes extension image,
# OpenShell mounts and openshell-backend from openclaw-gateway).
cp backups/phase4f-20261221/openclaw.yml.pre-merge.bak openclaw.yml
docker compose up -d --no-deps --force-recreate openclaw-gateway
docker exec openclaw-gateway openclaw config validate
docker exec openclaw-gateway openclaw sandbox explain --agent research
```

Default rollback returns OpenClaw to the original pinned image/config/extensions
and pre-merge `openclaw.yml` (removing the OpenShell extension mounts and
`openshell-backend` from OpenClaw) while preserving the entire current
`openclaw/.openclaw/state` directory and workspaces, including post-activation
sessions and jobs. It also restores the pre-activation `openclaw.json`, so the
Phase 3 visibility settings added after that backup are reverted. Restore the
pre-activation state snapshot only when explicitly required, and back up the
current state first:

```nu
# OPTIONAL, explicit state restore only — destructive to post-activation state
let bak = (ls backups | where name =~ 'phase4f-activation-' | sort-by name | last | get name | into string | $"backups/($in)")
let stateBackup = $"backups/phase4f-state-pre-rollback-((date now | format date "%Y%m%d-%H%M%S"))"
mkdir $stateBackup
cp -a openclaw/.openclaw/state ($stateBackup | path join "state")
docker compose stop openclaw-gateway
rm -rf openclaw/.openclaw/state
cp -a ($bak | path join "state") openclaw/.openclaw/state
docker compose up -d --no-deps --force-recreate openclaw-gateway
```

No OpenCode/guard container is touched. Rollback default preserves all current
workspaces/sessions/jobs/state; only the activation config and installed plugin
extension are reverted.

### 9.2 Complete infrastructure rollback

```nu
cd /data/yoh268/docker/selfhost
# 1. Delete any agent sandboxes first (use listed names; do not print secrets)
$env.XDG_CONFIG_HOME = ($env.PWD | path join "openshell/host-cli")
$env.OPENSHELL_LOCAL_TLS_DIR = ($env.PWD | path join "openshell/state/tls")
./openshell/bin/openshell --workspace openclaw sandbox list
# For each sandbox name:
# ./openshell/bin/openshell --workspace openclaw sandbox delete <name>

# 2. Stop/remove OpenShell services
docker compose stop openshell-gateway
docker compose rm -sf openshell-gateway
docker compose --profile openshell-init rm -sf openshell-init

# 3. Restore root repo files backed up before staging and remove new staged files
cp backups/phase4f-20261221/docker-compose.yml.bak docker-compose.yml
cp backups/phase4f-20261221/gitignore.bak .gitignore
cp backups/phase4f-20261221/openclaw.yml.pre-merge.bak openclaw.yml
rm -f openshell.yml
rm -rf openshell
docker network rm openshell-backend

# 4. Optional image/network cleanup (keep backups/state if you want forensics)
docker rmi openclaw-openshell:2026.12.14-0.1.11 quay.io/ai-openshell/gateway:0.1.11
podman rmi localhost/openshell-research-sandbox:0.1.11 quay.io/ai-openshell/sandbox:0.1.11 quay.io/ai-openshell/supervisor:0.1.11
podman network rm openshell
```

If OpenClaw is currently active, perform §9.1 first to restore its config and
pre-merge `openclaw.yml` while preserving current OpenClaw state; then run this
infrastructure cleanup. Permanent integration is accepted in the repository, but
this full rollback still returns Compose files to the pre-OpenShell baseline by
restoring the kept backups and removing the new OpenShell files. Keep backups,
including `backups/phase4f-20261221/openshell-openclaw.yml.bak`; do not remove
OpenCode, guard, or unrelated containers/state. Rollback makes no SELinux or
global system changes; `label=type:container_runtime_t` exists only in
`openshell.yml`, which is removed/restored with the staged files. Lingering is a
host login configuration; if it was enabled only for this pilot and is no longer
needed, an operator may optionally run `sudo loginctl disable-linger 1000`.

## 10. Known limitations and unresolved blockers

- **Host prerequisites**: Phase 1 confirmed Podman 6.1.4 rootless,
  cgroups v2/systemd, seccomp + SELinux, active socket, subordinate UID/GID
  ranges, SELinux socket access, subnet/port collision checks, lingering, and
  supervisor callback reachability. Podman 6.1.4 is compatible with OpenShell
  v0.1.11's Libpod `v5.0.0` API endpoints; do not downgrade without a
  demonstrated failure.
- **CPU/memory per sandbox**: OpenClaw 2026.12.14 plugin does not forward
  `--cpu`/`--memory`; only PID limit/gateway container limits are enforced here.
- **Exec split**: Main/Finance/Fitness run `exec` inside their OpenShell
  sandboxes. Research/Librarian intentionally keep Gateway-hosted allowlist
  `exec` (e.g. `/home/node/.config/bin/openalex`) because OpenClaw 2026.12.14
  enforces the allowlist only on `host=gateway` and lacks sandbox allowlist
  enforcement.
- **Gateway-hosted tools bypass sandbox network policy**: `web_search`/
  `web_fetch`, Gateway MCP/plugin tools (including OpenCode guard calls), and
  agent-to-agent messaging remain Gateway-side. OpenClaw per-agent tool
  allow/deny lists and the existing Gateway credential proxy remain the control
  for those; OpenShell's network/filesystem policy does not cover them. Main
  allows five `opencode-guard__*` tools and denies the Research endpoint;
  Research denies `opencode-guard__*` and allows `opencode-guard-research__*`;
  Finance/Fitness/Librarian deny both OpenCode MCP servers.
- **Coding delegation is not sandboxed by OpenShell**: `opencode` runs as a
  separate long-lived container with broad read-write host mounts, `yohnet` +
  `opencode-guard`, Traefik UI, and host-published port `19988`. The
  `bridges/opencode-mcp-guard.yml` sidecar constrains Main/Research MCP-originated
  `claw` sessions (permissions, approved projects, caller/state isolation), but
  it is not OS isolation for the OpenCode process or direct OpenCode API/UI use.
- **All six agents share one sandbox policy/image**: Main, Research, Finance,
  Fitness, Librarian, and Scout currently use the same no-network policy and
  `localhost/openshell-agent-sandbox:0.1.12-v1` image. Their differing exec
  hosts and OpenClaw tool allow/deny lists are the current per-agent controls;
  any future per-agent network/filesystem need requires a separate policy/profile
  review. Gateway workspaces, vault/health mounts, plugins, and credentials stay
  outside the sandboxes and under existing OpenClaw/container controls.
- **`sandbox.docker.binds` unsupported** by OpenShell backend; not used.
- **Current OpenShell/OpenClaw compatibility constrained**: verified stack is
  OpenClaw/plugin `2026.12.24` with OpenShell `0.1.12`; `0.1.13+` gateway
  images omit compute drivers, and newer plugin/OpenClaw pairs must move
  together; do not float versions independently.
- **Mirror-mode tradeoffs**: syncs workspace each exec; symlinks/special files
  are intentionally not copied/followed; `.git` excluded. Host edits outside
  OpenClaw are local-source-of-truth and visible next sync, but external editor
  conflict rules apply.
- **Cloud/provider credentials**: no OpenShell provider is attached initially;
  optional OpenAlex in-sandbox profile is unimported/unattached. Do not reuse
  OpenClaw's protected store credential in the sandbox without a new approval.
- **Runtime verification scope**: Phase 3 runtime verification succeeded on the
  deployed host for Research filesystem isolation, symlink protection,
  Gateway-hosted OpenAlex functionality, persistence across turns, and
  Research-to-Librarian communication with the two visibility settings. Later
  cutovers applied the shared OpenShell configuration to Main, Finance, Fitness,
  and Librarian; the current registry snapshot contains Main, Research,
  Librarian, and Fitness runtimes, with Finance configured and recreated on
  demand after idle prune. This does not replace re-running sandbox checks after
  changes to policy, plugin/image versions, visibility settings, or mounts;
  configuration inspection alone remains distinct from runtime proof.
