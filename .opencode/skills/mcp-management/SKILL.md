---
name: MCP Management
description: Use when adding, changing, filtering, debugging, or reviewing MCP servers and their OpenClaw registrations or tool policies.
---

# MCP Management

Run from the repository root. Read `AGENTS.md`, `README.md`,
`opencode-mcp-guard/README.md` (for coding-delegation MCPs), and the relevant
Compose/service file before changing anything. MCP tool calls can read or mutate
real data; treat registrations, credentials, and policy changes as production.

## Inventory without exposing secrets

```sh
docker compose config --quiet
docker compose config --services | grep -E 'mcp|guard|opencode|openclaw'
docker exec openclaw-gateway openclaw config validate
docker exec openclaw-gateway openclaw mcp status
```

Inspect `openclaw/.openclaw/openclaw.json` with targeted JSON queries and print
only server names, transports, tool filters, and allow/deny policy:
`mcp.servers`, `agents.entries.<id>.tools`, and
`agents.entries.<id>.tools.sandbox.tools`. Never dump the whole `mcp` block:
server headers, env values, and command args may contain credentials. Keep
existing registrations and agent policies intact unless the task requires them.

## Register or change a server

1. **Service side:** add or edit the service file under `mcps/<name>.yml` (or
   `bridges/` for a guard/auth bridge) and include it from `mcp.yml` or
   `bridges.yml` with `project_directory: .` if it is new. Pin images/builds;
   keep secrets in ignored per-service env/secret files; set a healthcheck and
   sensible read-only/cap-drop/limits where supported; attach only needed
   networks. Standard connectors use `openclaw-guard` for OpenClaw traffic and
   `yohnet` only to reach an app backend. Do not add Traefik labels or host ports
   unless the server must be exposed.
2. **OpenClaw registration:** add/update `mcp.servers.<server>` in the
   authoritative sibling `../openclaw/config/openclaw.json`, not in the live
   runtime config directly, with either a `command` (stdio; `cwd`/`args`/env as
   needed) or a `url` with `transport: "streamable-http"` (plus auth/header
   references). Prefer environment/file references for secrets. Use the server
   id as the stable tool prefix: `<server>__<tool>`. Deploy the reviewed
   yohpenclaw config through its README workflow; keep service/network changes
   here and coordinate both repos.
3. **Filter and authorize at the right layers:**
   - Per-server `toolFilter.include`/`exclude` filters discovered tools before
     they become OpenClaw tools (use narrow read-only includes where possible).
   - Per-agent `tools.allow`/`tools.deny` is the authorization layer; deny
     overrides allow. Apply the same intent to every agent that should or
     should not use the server.
   - For sandboxed agents, `tools.sandbox.tools` is an additional gate. Add
     `bundle-mcp`, `group:plugins`, or explicit server-prefixed names/globs
     (for example `<server>__*`) to `allow`/`alsoAllow` when MCP tools should
     reach the model; otherwise they remain filtered before the request.
   - Do not treat `toolFilter` as security by itself: a server-tool policy change
     that widens data access also needs agent `tools` review.
4. **Dispatch/auth bridges:** for OpenCode/guard callers, follow
   `opencode-mcp-guard/README.md` and `bridges/opencode-mcp-guard.yml` exactly:
   per-caller keys, separate paths, fixed caller ids, private state, read-only
   package mounts, and no OpenCode credentials exposed to OpenClaw. For Google
   Workspace auth, keep the token guard between OpenClaw and the backend; do not
   bypass it with a direct backend URL.

## Verify safely (read-only)

```sh
docker compose config --quiet
docker exec openclaw-gateway openclaw config validate
docker exec openclaw-gateway openclaw mcp status --verbose
# Use only for a server you know is safe to start/probe:
# docker exec openclaw-gateway openclaw mcp probe <server> --json
```

- Check that the expected server is enabled, its tool filter matches intent,
  and each affected agent's allow/deny plus sandbox gate exposes only the
  intended `<server>__*` tools.
- Do not verify against personal/financial/health/long-term-memory data. Use
  local synthetic fixtures or unit tests when a tool call is needed; do not
  trigger production agent turns or scheduled jobs just to list tools.
- For OpenCode guard changes, run the guard's synthetic tests from its README
  only when authorized; keep existing pinned package/config files unchanged
  otherwise.
- Check logs with targeted lines; do not print env files, headers, or tokens.

## Rollback

Restore the backed-up `openclaw/.openclaw/openclaw.json` and changed Compose
file(s); if a new service was added, remove it from its include hub and stop/remove
only that service when approved. Preserve existing volumes/state and unrelated
MCP registrations. Re-run `openclaw config validate` and `mcp status`; never
delete secret/state directories unless the task explicitly requires it.

References: `README.md`, `opencode-mcp-guard/README.md`, `mcps/*.yml`,
`bridges/*.yml`, `mcp.yml`, `bridges.yml`, and installed OpenClaw docs under
`/app/docs/cli/mcp/registry.md` and `/app/docs/gateway/config-tools/tool-policy.md`.
