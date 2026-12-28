# opencode-mcp-guard

Deterministic guard for `opencode-mcp@4.0.0` against the shared OpenCode 2.6.3
server, packaged as a **dedicated sidecar service** for OpenClaw with
independently authenticated, caller-scoped Main and Research coding delegation.

## Architecture

```text
OpenClaw/other client ── private network openclaw-guard (HTTP/Streamable MCP)
        │
        └── opencode-mcp-guard sidecar
                 ├── supergateway 4.5.0 multi-server config
                 │     ├── main     path "/"         -> /mcp         (Main key)
                 │     └── research path "/research" -> /research/mcp (Research key)
                 ├── guard.mjs with fixed caller env per server entry
                 ├── pinned opencode-mcp@4.0.0 child per authenticated caller
                 ├── read-only guard package + locked node_modules
                 ├── read-only synthetic and sanitized selfhost staging projects
                 ├── private state/task volume (v2 caller-scoped registry)
                 └── sidecar-only OpenCode credential
                           │
                           └── private network opencode-guard
                                     │
                                  OpenCode 2.6.3 (existing server)
```

The OpenCode password exists in `opencode-mcp-guard-secrets/opencode.env`
(sidecar env) and the existing OpenCode container's env. OpenClaw does not mount
the guard, project, state or secret files and does not receive the OpenCode
password. OpenCode is attached to the internal `opencode-guard` network (and
`yohnet`); the gateway is attached to the internal `openclaw-guard` network.

## Current trust boundaries

- This guard is an HTTP/stdio policy boundary for OpenClaw-originated coding
  delegation; it is not an OS sandbox and does not sandbox the OpenCode server
  process.
- `opencode-mcp-guard` attaches only to internal networks `openclaw-guard`
  (Supergateway binds static `172.31.0.2:8765`) and `opencode-guard` (for
  `http://opencode:4096`). OpenClaw Gateway reaches it only over
  `openclaw-guard`; the guard sidecar is not on `yohnet`.
- `opencode` runs outside OpenShell as a long-lived container with read-write
  host bind mounts (`/data/yoh268/docker/selfhost`, `/home/yohlime/workdir`,
  `/home/yohlime/.dotfiles`, and its own config/local/cache/npm directories),
  `yohnet` + `opencode-guard`, a Traefik UI route, and host-published browser
  port `19988`. The guard's `claw` permission baseline restricts MCP-initiated
  reads/edits through OpenCode; it does not isolate the OpenCode process, its
  direct API/UI access, or personal OpenCode agents.
- All five OpenClaw agents (Main, Research, Finance, Fitness, Librarian) use
  per-agent OpenShell sandboxes for native file tools (Main/Finance/Fitness use
  sandbox exec; Research/Librarian keep Gateway allowlist exec). Gateway-side
  MCP calls to this guard execute in the OpenClaw Gateway process and therefore
  bypass OpenShell's filesystem/network policy; per-agent OpenClaw tool
  allow/deny lists, per-path MCP bearer keys, guard policy, and OpenCode `claw`
  permissions are the controls on the coding-delegation path.
- The OpenCode server password is held in `opencode/.env` for the OpenCode
  container and copied to `opencode-mcp-guard-secrets/opencode.env` for the
  guard; rotate both together and reload/recreate the affected services. The
  `opencode` container mounts the repository read-write, so repository file
  permissions (including the root-owned guard package) remain part of the host
  trust boundary.

## Authentication and caller identity (Phase 4E)

- `supergateway.json` defines two fixed server entries:
  - `main`: URL `/mcp`, key file `/run/secrets/mcp-api-key-main` (mounted from
    the existing `opencode-mcp-guard-secrets/mcp-api-key`; the existing Main
    bearer key value is preserved), child env
    `OPENCODE_GUARD_CALLER_ID=main`.
  - `research`: URL `/research/mcp`, key file
    `/run/secrets/mcp-api-key-research` (separate random key), child env
    `OPENCODE_GUARD_CALLER_ID=research`.
- Each key is accepted only on its own path; cross-path keys and missing keys
  return `401`. Main keeps its existing `/mcp` endpoint so no OpenClaw
  configuration migration is required when Main is registered.
- Guard caller identity comes only from the sidecar/fixed child environment set
  by the authenticated Supergateway entry. Identity-like tool arguments
  (`caller`, `callerId`, `scope`, `credential`, `credentialId`, `identity`) are
  rejected explicitly; headers, `_meta`, prompts and project files are never
  used as identity.
- Both callers are registered in OpenClaw's `mcp.servers` against the guard
  sidecar over `openclaw-guard`:
  - Main: `opencode-guard` -> `http://opencode-mcp-guard:8765/mcp` (Main key).
    Main's tool policy allows five `opencode-guard__*` tools
    (`opencode_session_create`, `opencode_fire`, `opencode_check`,
    `opencode_wait`, `opencode_job_get`) and denies
    `opencode-guard-research__*`.
  - Research: `opencode-guard-research` ->
    `http://opencode-mcp-guard:8765/research/mcp` (separate Research key).
    Research denies `opencode-guard__*` and allows
    `opencode-guard-research__*` via `sandbox.tools.alsoAllow`.
- Finance, Fitness, and Librarian deny both `opencode-guard__*` and
  `opencode-guard-research__*`; only Main and Research are coding-delegation
  callers.

## Guard enforcement

- Stock `opencode-mcp@4.0.0` from the locked local `node_modules` tree.
- 14-tool allowlist only:
  `opencode_session_create`, `opencode_session_list`, `opencode_session_abort`,
  `opencode_ask`, `opencode_reply`, `opencode_run`, `opencode_fire`,
  `opencode_check`, `opencode_wait`, `opencode_conversation`,
  `opencode_review_changes`, `opencode_job_get`, `opencode_job_list`,
  `opencode_job_cancel`.
- MCP resources, prompts, and MCP Tasks extension disabled; approval/input tools
  hidden and denied. Human approval uses the existing OpenCode CLI.
- `claw` agent forced; model forced to `opencode-go/deepseek-v4.1-flash` on new
  sessions; parent sessions, model overrides and agent switches rejected.
- Caller-specific project allowlists (`callers.<id>.allowedProjects`),
  defaults (`defaultProject`) and private task stores (`taskStore`) are
  resolved only from the authenticated caller profile.
- Persistent v2 ownership registry:
  `{ version: 2, scopes: { main: { sessions, jobs }, research: { sessions, jobs } } }`.
  Existing v1 state (`{ version: 1, sessions, jobs }`) migrates atomically under
  the state lock to `scopes.main`, preserving all Main session/job IDs and
  ownership; Research starts with empty scope and a separate task store.
- Session/job creation, lookup, enumeration, wait/check/abort/continuation and
  permission paths are scoped to the active caller; cross-scope IDs are rejected
  with a generic “not owned by this caller” error.
- Effective `claw` permissions/system/model and owned session metadata are
  revalidated before every prompt-bearing call, including continuation.
- The protected `expected-claw.json` baseline contains **115 effective rules**
  returned by OpenCode `/api/agent/claw`: 4 built-in OpenCode default agent
  rules (`* * allow`, `read *.env ask`, `read *.env.* ask`,
  `read *.env.example allow`), the 109 rules configured for `claw` in
  `opencode/config/opencode/opencode.json`, and 2 runtime rules
  (`browser * deny`, `skill browser deny`). Do not broaden the configured 109
  rules merely to match the effective count; the guard compares the full
  effective list exactly. The configured/baseline rules contain default deny,
  explicit read allow/edit-ask for reviewed staging source paths (currently
  `bridges/opencode-mcp-guard.yml`, `mcps/karakeep-mcp.yml`, `karakeep-mcp/*`,
  and the other reviewed staging paths, preserving read-allow/edit-ask
  semantics) plus the synthetic project's `src/*` and `tests/*` source paths so
  Research retains its prior synthetic capabilities, explicit read/edit denies
  for credentials/state/databases/project config, and deny for `glob`, `grep`,
  shell, external directories, subagents, web, execute, question, skills and
  MCP tools. Broad `glob` is denied because OpenCode checks only the glob
  pattern, not the search path.
- Approved project must be canonical, readable by the guard, symlink-free,
  special-file-free and hard-link-free; a symlink or special file fails closed.
  Project-local OpenCode configuration/plugin paths (`.opencode`, `.claude`,
  `.agents`, `opencode.json`, `opencode.jsonc`) are rejected before any
  prompt-bearing call. `grep` is denied because OpenCode 2.6.3's project grep
  can read `.env` despite read permission denies.
- Saved "Allow always" approvals are project-scoped fallback allows in
  OpenCode's SQLite permission table. The guard queries `/api/permission/saved`
  for the project before prompt-bearing work and fails closed if any saved
  approvals exist; this does not require a global policy change that would
  affect personal agents. Use only `once` or `reject` for human replies.
- Guard/config/package files must not be group/world writable; state file is
  private, non-symlink, single-link, mode `600`; no secrets are logged.

## Files

- `guard.mjs`, `config.json`, `supergateway.json`, `expected-claw.json`
- `package.json`, `package-lock.json` — exact `opencode-mcp@4.0.0` and
  `supergateway@4.5.0` with locked transitive dependencies
- `node_modules/` — host-installed dependencies included in the read-only mount
  (gitignored)
- `test/guard.test.mjs`, `test/http-bridge.test.mjs` — regression tests covering
  the restricted claw baseline, human approval, saved-approval rejection,
  hard-link/project-local-config rejection, v1→v2 migration, caller policies,
  cross-scope rejection across all session/job tools/identity spoofing, task
  store separation, concurrency/persistence, fail-closed state/config, and the
  multi-server HTTP auth matrix.
- Historical pre-promotion artifacts (`selfhost-staging-manifest.json`,
  `staged/review-workspace.mjs`, `staged/opencode.json`,
  `staged/opencode-mcp-guard.yml`) are not present in the live root-owned guard
  package; the removed `opencode-mcp-guard-next/` staging directory is archived
  at `backups/opencode-mcp-guard-next-20261225-022354/opencode-mcp-guard-next.tar.gz`.

Current repository paths:

- `bridges/opencode-mcp-guard.yml` — sidecar service (moved from the repository
  root; multi-server config, two key mounts, read-only guard package,
  synthetic/staging mounts, healthcheck)
- `opencode.yml` — OpenCode server (on `yohnet` and `opencode-guard`)
- `openclaw.yml` — OpenClaw Gateway (on `yohnet`, `openclaw-guard`, and
  `openshell-backend`)
- `mcp.yml` / `bridges.yml` — Compose include hubs; `mcps/karakeep-mcp.yml` is
  the Karakeep MCP Compose file (moved from the repository root)
- `docker-compose.yml` — includes `mcp.yml` and `bridges.yml` and defines both
  internal networks
- `opencode/config/opencode/opencode.json` — OpenCode config with `claw` agent
  and 109 configured permission rules
- `opencode-mcp-guard-state/` — private persistent state/task host directory
- `opencode-mcp-guard-secrets/` — sidecar-only OpenCode password env, existing
  Main key, and separate Research key
- `backups/phase4e-20261221/` — pre-Phase-4E guard/config/state backups

## Host apply steps (historical Phase 4E runbook)

> Historical note: the commands below reference the pre-reorganization
> `opencode-mcp-guard-next/` staging directory and root
> `opencode-mcp-guard.yml` path. The staging directory is archived and Compose
> files now live under `bridges/` and `mcps/`; use the current repository paths
> above and validate with `docker compose config --quiet` on the host.

Run from `/data/yoh268/docker/selfhost` on the host as a Docker-capable user.
These commands are in Nushell. They install staged files into the root-owned
guard directory without copying over `node_modules/`.

```nu
cd /data/yoh268/docker/selfhost

# 0. Safety backup of the current private registry before host apply
mkdir -p backups/phase4e-host-preapply
chmod 700 backups/phase4e-host-preapply
sudo cp -a opencode-mcp-guard-state backups/phase4e-host-preapply/opencode-mcp-guard-state

# 1. Install staged guard code/config/tests into the root-owned directory
let src = "opencode-mcp-guard-next"
let dst = "opencode-mcp-guard"

[
  "guard.mjs"
  "config.json"
  "supergateway.json"
  "expected-claw.json"
  "package.json"
  "package-lock.json"
  "README.md"
] | each {|file|
  sudo install -o root -g root -m 0644 ($src | path join $file) ($dst | path join $file)
}

sudo install -d -o root -g root -m 0755 ($dst | path join "test")
[
  "guard.test.mjs"
  "http-bridge.test.mjs"
] | each {|file|
  sudo install -o root -g root -m 0644 ($src | path join "test" $file) ($dst | path join "test" $file)
}

sudo chmod -R go-w,a+rX opencode-mcp-guard

# 2. Keep state/task stores private to sidecar UID/GID 1000
sudo chown -R 1000:1000 opencode-mcp-guard-state
sudo chmod 700 opencode-mcp-guard-state
sudo install -d -o 1000 -g 1000 -m 0700 opencode-mcp-guard-state/tasks
sudo install -d -o 1000 -g 1000 -m 0700 opencode-mcp-guard-state/tasks-research
if ("opencode-mcp-guard-state/state.json" | path exists) {
  sudo chmod 600 opencode-mcp-guard-state/state.json
}

# 3. Secret permissions (do not overwrite Main's existing key)
sudo chown 1000:1000 opencode-mcp-guard-secrets/opencode.env
sudo chown 1000:1000 opencode-mcp-guard-secrets/mcp-api-key
sudo chown 1000:1000 opencode-mcp-guard-secrets/mcp-api-key-research
sudo chmod 600 opencode-mcp-guard-secrets/opencode.env
sudo chmod 600 opencode-mcp-guard-secrets/mcp-api-key
sudo chmod 600 opencode-mcp-guard-secrets/mcp-api-key-research

# 4. Verify proposed networks do not collide with host/Docker routes
docker network ls
ip route

# 5. Validate and apply compose changes (recreates OpenCode, OpenClaw gateway, sidecar)
docker compose config --quiet
docker compose up -d --force-recreate opencode openclaw-gateway opencode-mcp-guard
```

Before/while registering Main later, note that `supergateway` may not spawn a
caller guard until the first authenticated MCP session; the v1→v2 migration
occurs atomically when the Main guard starts and reads the state file.

## Post-apply verification (Nushell)

```nu
cd /data/yoh268/docker/selfhost

docker compose ps opencode openclaw-gateway opencode-mcp-guard
docker exec opencode opencode --version
docker exec opencode-mcp-guard node --version
docker exec opencode-mcp-guard node -e 'const fs=require("fs"); for(const p of ["/run/secrets/mcp-api-key-main","/run/secrets/mcp-api-key-research"]){ const st=fs.statSync(p); if(st.size!==65)process.exit(1); } console.log("guard key files present (length 65, values not printed)")'

# Bridge auth matrix (prints statuses only; triggers Main child startup/migration)
docker exec opencode-mcp-guard node -e 'const fs=require("fs"); const k=(p)=>fs.readFileSync(p,"utf8").trim(); const url="http://172.31.0.2:8765"; const post=(p,key)=>fetch(url+p,{method:"POST",headers:{"Content-Type":"application/json",Accept:"application/json, text/event-stream",...(key?{Authorization:"Bearer "+key}:{})},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-11-25",capabilities:{},clientInfo:{name:"host-verify",version:"0"}}})}); (async()=>{ const main=k("/run/secrets/mcp-api-key-main"); const research=k("/run/secrets/mcp-api-key-research"); const cases=[["main /mcp","/mcp",main,200],["main /research/mcp","/research/mcp",main,401],["research /research/mcp","/research/mcp",research,200],["research /mcp","/mcp",research,401],["none /mcp","/mcp",null,401],["none /research/mcp","/research/mcp",null,401]]; let ok=true; for(const [label,path,key,want] of cases){ const r=await post(path,key); await r.text(); const pass=r.status===want; if(!pass) ok=false; console.log(label,r.status,pass?"ok":"FAIL expected "+want); } if(!ok) process.exit(1); })();'

# Registry migrated to v2 with separate scopes
docker exec opencode-mcp-guard node -e 'const fs=require("fs"); const s=JSON.parse(fs.readFileSync("/var/lib/opencode-mcp-guard/state.json","utf8")); const m=s.scopes?.main, r=s.scopes?.research; console.log("state version",s.version,"main sessions",Object.keys(m?.sessions??{}).length,"main jobs",Object.keys(m?.jobs??{}).length,"research sessions",Object.keys(r?.sessions??{}).length,"research jobs",Object.keys(r?.jobs??{}).length); if(s.version!==2)process.exit(1);'

# OpenClaw reaches guard health but has no OpenCode password or guard/state mounts
docker exec openclaw-gateway node -e 'fetch("http://opencode-mcp-guard:8765/healthz").then(async r=>{console.log("guard health via OpenClaw",r.status,await r.text()); if(!r.ok)process.exit(1)}).catch(e=>{console.error(e);process.exit(1)})'
docker exec openclaw-gateway node -e 'const fs=require("fs"); if(process.env.OPENCODE_SERVER_PASSWORD){console.error("password present");process.exit(1)} for(const p of ["/opt/opencode-mcp-guard","/var/lib/opencode-mcp-guard","/run/secrets/mcp-api-key-research"]){ if(fs.existsSync(p)){console.error("unexpected path",p);process.exit(1)} } console.log("OpenClaw isolation checks ok")'
docker exec openclaw-gateway node -e 'fetch("http://opencode:4096/api/info").then(r=>{console.log("OpenCode direct without credentials",r.status); if(r.status!==401)process.exit(1)}).catch(e=>{console.error(e);process.exit(1)})'

docker logs --tail 80 opencode-mcp-guard
```

Verify in logs/status that Supergateway serves `/mcp` for `main` and
`/research/mcp` for `research` with per-server keys required.

## OpenClaw MCP registration (current)

Both caller endpoints are registered in `openclaw/.openclaw/openclaw.json` under
`mcp.servers`:

- `opencode-guard` — `http://opencode-mcp-guard:8765/mcp` with the Main bearer
  key. Main's tool policy allows `opencode-guard__opencode_session_create`,
  `opencode-guard__opencode_fire`, `opencode-guard__opencode_check`,
  `opencode-guard__opencode_wait`, and
  `opencode-guard__opencode_job_get`, and denies
  `opencode-guard-research__*`.
- `opencode-guard-research` — `http://opencode-mcp-guard:8765/research/mcp`
  with the separate Research bearer key. Research denies `opencode-guard__*`
  and allows `opencode-guard-research__*` via
  `agents.entries.research.tools.sandbox.tools.alsoAllow`.

Use OpenClaw's secret mechanism for both Authorization headers; do not commit
the keys. Finance, Fitness, and Librarian deny both OpenCode MCP servers. Do not
enable shell execution or broaden OpenClaw permissions without a separate
approval.

## Human approval / continuation

```nu
docker exec -i opencode opencode api --server http://127.0.0.1:4096 get /api/session/<SESSION_ID>/permission
docker exec -i opencode opencode api --server http://127.0.0.1:4096 post /api/session/<SESSION_ID>/permission/<REQUEST_ID>/reply --data '{"decision":"once"}'
```

Use `once` or `reject`; avoid `always`. The session resumes after the reply.
Do not use `--auto`.

## Tests

```nu
cd /data/yoh268/docker/selfhost/opencode-mcp-guard
npm test
```

`npm test` runs `node --test --test-concurrency=1 test/*.test.mjs` (serialized
because the regression tests deliberately mutate project-level OpenCode config).
Requires Node >=22 (tested with Node 22.20.0), live OpenCode 2.6.3, the synthetic
project at `/home/yohlime/workdir/claw-synthetic-test`, and `OPENCODE_PASSWORD`
in `../opencode/.env` (or `OPENCODE_SERVER_PASSWORD`). Tests create/remove only
synthetic-project `claw` sessions and temporary state/task directories. Use
`OPENCODE_GUARD_TEST_VERBOSE=1` for child logs.

## Rollback (restores original Main integration)

The original Phase 4B configuration uses a single-server Supergateway command,
one key mount, `/mcp`, and v1 state. Rollback keeps Main's `/mcp` endpoint and
its existing key value compatible; it also converts any current v2 Main scope
(including sessions/jobs created after deployment) back to v1 while dropping
only Research ownership. The pre-Phase-4E backups remain under
`backups/phase4e-20261221/` as a safety snapshot.

```nu
cd /data/yoh268/docker/selfhost

# 1. Stop/remove the multi-server sidecar before restoring files/state
docker compose rm -sf opencode-mcp-guard

# 2. Restore pre-Phase-4E guard files and original single-server sidecar compose
sudo install -o root -g root -m 0644 backups/phase4e-20261221/guard.mjs.bak opencode-mcp-guard/guard.mjs
sudo install -o root -g root -m 0644 backups/phase4e-20261221/config.json.bak opencode-mcp-guard/config.json
sudo install -o root -g root -m 0644 backups/phase4e-20261221/expected-claw.json.bak opencode-mcp-guard/expected-claw.json
sudo install -o root -g root -m 0644 backups/phase4e-20261221/package.json.bak opencode-mcp-guard/package.json
sudo install -o root -g root -m 0644 backups/phase4e-20261221/package-lock.json.bak opencode-mcp-guard/package-lock.json
sudo install -o root -g root -m 0644 backups/phase4e-20261221/README.md.bak opencode-mcp-guard/README.md
sudo install -o root -g root -m 0644 backups/phase4e-20261221/guard.test.mjs.bak opencode-mcp-guard/test/guard.test.mjs
sudo install -o root -g root -m 0644 backups/phase4e-20261221/http-bridge.test.mjs.bak opencode-mcp-guard/test/http-bridge.test.mjs
sudo rm -f opencode-mcp-guard/supergateway.json
sudo chmod -R go-w,a+rX opencode-mcp-guard

cp backups/phase4e-20261221/opencode-mcp-guard.yml.bak bridges/opencode-mcp-guard.yml

# 3. Convert current v2 registry to v1 Main-only (preserves all Main sessions/jobs);
#    remove Research task store and Research key
let statePath = "opencode-mcp-guard-state/state.json"
if ($statePath | path exists) {
  let st = (open $statePath | from json)
  if ($st.version == 2) {
    let m = ($st.scopes | get main)
    let v1 = {
      version: 1
      sessions: ($m | get sessions)
      jobs: ($m | get jobs)
    }
    $v1 | to json | save --force $statePath
    sudo chown 1000:1000 $statePath
    sudo chmod 600 $statePath
  } else if ($st.version != 1) {
    error make { msg: "unexpected guard state version; restore backups/phase4e-20261221/opencode-mcp-guard-state manually" }
  }
}
sudo rm -rf opencode-mcp-guard-state/tasks-research
sudo rm -f opencode-mcp-guard-secrets/mcp-api-key-research
sudo chown -R 1000:1000 opencode-mcp-guard-state
sudo chmod 700 opencode-mcp-guard-state

# 4. Recreate affected containers with original integration
docker compose up -d --force-recreate opencode openclaw-gateway opencode-mcp-guard
```

If the v2→v1 conversion cannot be completed, restore the pre-Phase-4E snapshot
instead:

```nu
sudo rm -rf opencode-mcp-guard-state
sudo cp -a backups/phase4e-20261221/opencode-mcp-guard-state opencode-mcp-guard-state
sudo chown -R 1000:1000 opencode-mcp-guard-state
sudo chmod 700 opencode-mcp-guard-state
```

Post-rollback checks: `docker compose ps`, OpenCode reports `2.6.3`, `/mcp`
works with the original Main key, `/research/mcp` is absent, the guard state is
v1, and existing OpenClaw MCP integrations remain healthy. Phase 4A config
backups remain at `backups/phase4a-20261221/` if OpenCode agent rollback is also
desired.

## Sanitized selfhost staging workspace (Phase 5B)

Use this section instead of the earlier Phase 4E host apply steps when preparing
the sanitized staging project. Nothing in this section has been activated by
the staging preparation itself: live OpenCode config, the root-owned guard
package, the running guard mount, and the v2 state file remain on the existing
synthetic-only deployment until the reviewed promotion commands below are run.

### Workspace and explicit file list

Staging root: `/home/yohlime/workdir/claw-selfhost-staging` (canonical, mode
`0700`, owner `1000:1000`). Only the following 32 reviewed, secret-free source
files are copied (no symlinks, hard links, special files, credentials, live
state, backups, Git metadata, bytecode, binaries, or project-local OpenCode
configuration/plugins):

```text
README.md
docker-compose.yml
opencode.yml
opencode-mcp-guard.yml
openclaw.yml
openshell.yml
youtube-transcript.yml
opencode/image/Dockerfile
opencode-mcp-guard/README.md
opencode-mcp-guard/config.json
opencode-mcp-guard/expected-claw.json
opencode-mcp-guard/guard.mjs
opencode-mcp-guard/package-lock.json
opencode-mcp-guard/package.json
opencode-mcp-guard/supergateway.json
opencode-mcp-guard/test/guard.test.mjs
opencode-mcp-guard/test/http-bridge.test.mjs
youtube-transcript/Dockerfile
youtube-transcript/README.md
youtube-transcript/app.py
youtube-transcript/requirements.txt
youtube-transcript/tests/test_service.py
openshell/README.md
openshell/gateway.toml
openshell/config/research-activation.json
openshell/image/openclaw-gateway/Dockerfile
openshell/image/openclaw-gateway/openshell-openclaw
openshell/image/research-sandbox/Dockerfile
openshell/image/research-sandbox/openalex
openshell/policies/research-policy.yaml
openshell/profiles/openalex.yaml
openshell/scripts/check-podman-socket.mjs
```

Historical staging note: this Phase 5B snapshot predates the Compose
reorganization, so the snapshot filenames above are historical; the live
repository now uses `bridges/opencode-mcp-guard.yml` and
`mcps/karakeep-mcp.yml`. The machine-readable baseline manifest
(`selfhost-staging-manifest.json`) and review helper are archived with the
removed `opencode-mcp-guard-next/` staging directory at
`backups/opencode-mcp-guard-next-20261225-022354/opencode-mcp-guard-next.tar.gz`.
New files created by Claw under approved source roots (for example
`mcps/karakeep-mcp.yml` or `karakeep-mcp/*`) remain subject to human review
before promotion. Do not populate staging with wildcard copies.

### Main-only allowlisting

- `opencode-mcp-guard/config.json` keeps Main's existing synthetic project in
  `allowedProjects` (so existing Main state/sessions remain valid) and adds only
  `/home/yohlime/workdir/claw-selfhost-staging`. Main's default remains
  `/home/yohlime/workdir/claw-synthetic-test`; pass the staging directory
  explicitly after activation.
- Research remains limited to `/home/yohlime/workdir/claw-synthetic-test` only.
- `bridges/opencode-mcp-guard.yml` includes the read-only staging bind mount for
  the guard sidecar. The guard still enforces its canonical-path,
  100,000-entry budget, symlink-free, special-file-free, hard-link-free, and
  project-local-config checks.
- `opencode/config/opencode/opencode.json` contains the live Claw permission
  rules (109 configured rules; the 115-rule effective baseline is recorded in
  `expected-claw.json`).

### Review and promotion workflow (historical; staging workspace -> live repository)

The Phase 5B review helper and manifest were archived at
`backups/opencode-mcp-guard-next-20261225-022354/opencode-mcp-guard-next.tar.gz`.
If needed, extract them from that archive; review only explicitly approved
relative paths before copying anything into the live repository (for example
`mcps/karakeep-mcp.yml`, not the old root `karakeep-mcp.yml` path).


### Host promotion and activation (historical Phase 5B; after review only)

> Historical runbook: the staging source directory is archived at
> `backups/opencode-mcp-guard-next-20261225-022354/opencode-mcp-guard-next.tar.gz`;
> the live sidecar Compose path is `bridges/opencode-mcp-guard.yml`. Do not
> rerun this historical runbook blindly.

Run on the host as a Docker-capable user. These commands intentionally do not
recreate/restart the OpenCode or OpenClaw containers; they only reload OpenCode
configuration and recreate the guard sidecar if the guard/config/mount changed.

```nu
cd /data/yoh268/docker/selfhost
let stamp = (date now | format date "%Y%m%d-%H%M%S")
let bak = $"backups/phase5b-activation-($stamp)"
mkdir $bak
chmod 700 $bak

# 0. Safety backups (state is preserved; no secret values are printed)
cp -a opencode/config/opencode/opencode.json ($bak | path join "opencode.json.bak")
cp -a bridges/opencode-mcp-guard.yml ($bak | path join "opencode-mcp-guard.yml.bak")
sudo cp -a opencode-mcp-guard ($bak | path join "opencode-mcp-guard.bak")
sudo cp -a opencode-mcp-guard-state ($bak | path join "opencode-mcp-guard-state.bak")
sudo chmod -R go-rwx $bak

# 1. Install the reviewed staged Claw config, guard compose mount and guard package
cp opencode-mcp-guard-next/staged/opencode.json opencode/config/opencode/opencode.json
cp opencode-mcp-guard-next/staged/opencode-mcp-guard.yml bridges/opencode-mcp-guard.yml
let src = "opencode-mcp-guard-next"
let dst = "opencode-mcp-guard"
[
  "guard.mjs"
  "config.json"
  "supergateway.json"
  "expected-claw.json"
  "package.json"
  "package-lock.json"
  "README.md"
] | each {|file|
  sudo install -o root -g root -m 0644 ($src | path join $file) ($dst | path join $file)
}
["guard.test.mjs" "http-bridge.test.mjs"] | each {|file|
  sudo install -o root -g root -m 0644 ($src | path join "test" $file) ($dst | path join "test" $file)
}
sudo chmod -R go-w,a+rX opencode-mcp-guard

# 2. Confirm the compose file includes the read-only staging mount and valid config
rg -n "claw-selfhost-staging|claw-synthetic-test" bridges/opencode-mcp-guard.yml
docker compose config --quiet

# 3. Load the new global OpenCode config without recreating OpenCode or its sessions
docker exec opencode opencode reload

# 4. Warm the staging project so its lazy OpenCode location/agent config is ready
#    (use the actual server password from opencode/.env; do not print it).
docker exec -i opencode sh -lc 'OPENCODE_PASSWORD="$OPENCODE_PASSWORD" opencode api --server http://127.0.0.1:4096 --header "x-opencode-directory:/home/yohlime/workdir/claw-selfhost-staging" get /api/agent/claw'

# 5. Recreate ONLY the guard sidecar to mount the staging workspace and load the
#    staged guard/config/expected baseline
docker compose up -d --no-deps --force-recreate opencode-mcp-guard

# 6. Check effective baseline and guard health
docker compose ps opencode opencode-mcp-guard
docker exec opencode-mcp-guard node --version
docker exec opencode-mcp-guard node -e 'const fs=require("fs"); const e=JSON.parse(fs.readFileSync("/opt/opencode-mcp-guard/expected-claw.json","utf8")); console.log("expected claw rules",e.permissions.length); if(e.permissions.length!==115)process.exit(1);'
docker logs --tail 80 opencode-mcp-guard
```

Before exposing Main to staging, verify with a Main key that the guard accepts
`/home/yohlime/workdir/claw-selfhost-staging`, still rejects it for Research,
rejects symlinks/hard links/project-local config, and rejects saved approvals.

### Saved approval risk and cleanup (no global personal-agent policy change)

OpenCode 2.6.3 persists `always` approvals in its `PermissionTable` (SQLite,
project-scoped) and applies them only as a fallback that can settle `ask`
requests; explicit `deny` still wins. A top-level `experimental.permission.save`
policy would disable this globally (including personal agents), so this stage
does **not** add that global policy. Instead:

- Guard rejects any project that has saved approvals before prompt-bearing work.
- Human replies must use `once` or `reject`; never `always`, and never
  `opencode --auto`.
- If an accidental saved approval exists, list/remove it via the OpenCode API
  (metadata only; no secret contents) before continuing:

```nu
docker exec -i opencode opencode api --server http://127.0.0.1:4096 --header "x-opencode-directory:/home/yohlime/workdir/claw-selfhost-staging" get /api/permission/saved
# Then for each saved approval id shown:
docker exec -i opencode opencode api --server http://127.0.0.1:4096 delete /api/permission/saved/<SAVED_ID>
```

### Staging verification (host-side, disposable tests only)

Do not point the tests at real secrets. Use synthetic canaries and a disposable
project copy or the existing `claw-synthetic-test`. The tests must pass against
the staged `opencode.json` before promotion; the guard tests in this phase were
verified against an isolated private OpenCode server using the staged config,
so live session history and personal agent permissions were not touched.

```nu
cd /data/yoh268/docker/selfhost
# Run the serialized tests from a Node >=22 environment with OPENCODE_PASSWORD
# loaded from opencode/.env (or OPENCODE_SERVER_PASSWORD) and the test server
# pointed at the staged config; never pass --auto and never use real secrets.
# Before promotion, point OPENCODE_GUARD_TEST_URL at an isolated private
# OpenCode server loaded with opencode-mcp-guard-next/staged/opencode.json;
# do not run against the live server until the staged OpenCode config has been
# promoted, or the expected-claw baseline will intentionally fail closed.
cd opencode-mcp-guard
npm test
```

Required security regression coverage:
- read allow only for reviewed staging paths; read deny for `.env*`, keys,
  tokens/secrets, backups, Git metadata, databases/logs, guard/state/config
  paths, OpenCode config, node_modules and request/response outside paths;
- edit `ask` only for approved staging paths; edit deny for the same sensitive
  paths; `glob`, `grep`, shell, external directory, subagent, web, execute,
  question, skills and MCP tools denied;
- symlink, hard link, special file and project-local configuration/plugin
  rejection before prompt-bearing work;
- canonical-path and 100,000-entry guard budget remain unchanged;
- human approval works with `once` and `reject`; `always` saved approval causes
  guard rejection until removed; permission/input tools remain hidden/unavailable;
- Main-only staging allowlist; Research remains synthetic-only; cross-caller
  session/job isolation continues to hold.

### Rollback (staging activation)

If staging activation was applied and must be rolled back, restore the exact
pre-activation backups made above. If staging sessions/jobs were created in
the guard registry after activation, restoring the synthetic-only config would
make the guard fail closed on startup because state references a non-approved
project; either keep the staging allowlist entry during a config-only rollback,
or restore `opencode-mcp-guard-state.bak` only after accepting loss of
post-activation sessions/jobs. Do not recreate/restart OpenCode to roll back
its config; reload it instead.

```nu
cd /data/yoh268/docker/selfhost
# Resolve the chosen backups/phase5b-activation-* path first.
let bak = "backups/phase5b-activation-<STAMP>"
cp ($bak | path join "opencode.json.bak") opencode/config/opencode/opencode.json
cp ($bak | path join "opencode-mcp-guard.yml.bak") bridges/opencode-mcp-guard.yml
sudo rm -rf opencode-mcp-guard
sudo cp -a ($bak | path join "opencode-mcp-guard.bak") opencode-mcp-guard
sudo chown -R root:root opencode-mcp-guard
sudo chmod -R go-w,a+rX opencode-mcp-guard

# Only if intentionally discarding staging sessions/jobs:
# sudo rm -rf opencode-mcp-guard-state
# sudo cp -a ($bak | path join "opencode-mcp-guard-state.bak") opencode-mcp-guard-state
# sudo chown -R 1000:1000 opencode-mcp-guard-state
# sudo chmod 700 opencode-mcp-guard-state

docker compose config --quiet
docker compose up -d --no-deps --force-recreate opencode-mcp-guard
docker exec opencode opencode reload
```

Residual shared-container risks remain: `claw` and personal agents share the
OpenCode process/UID and its mounted credentials/databases; project-local
plugins/hooks are rejected in approved projects but the shared process is not
an OS sandbox; guard enforcement covers the MCP path while direct OpenCode API
access uses the shared server credential; and staging must stay secret-free and
reviewed via the baseline manifest and approved-new-file review helper whenever files are added.
