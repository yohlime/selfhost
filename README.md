# Home Server

Personal self-hosted stack. Everything runs as Docker Compose services behind
[Traefik](https://traefik.io/) and is reached over a private
[Tailscale](https://tailscale.com/) network.

## Architecture

- **Compose layout.** Root `docker-compose.yml` pulls in every `*.yml` via the
  `include:` directive (requires Docker Compose v2.20+) and defines the shared
  `traefik` and `postgres` services. Each file owns one app and its `*.yml`
  siblings own supporting services (databases, caches, workers). MCP servers
  live in `mcps/` and bridge services in `bridges/`; `mcp.yml` and `bridges.yml`
  include those files with `project_directory: .` so relative paths still
  resolve from the repo root, and root `docker-compose.yml` includes both hubs.
- **Reverse proxy.** Traefik v3.6 terminates TLS on `websecure` (443), redirects
  HTTP to HTTPS, and discovers routes from container labels. Certificates come
  from Let's Encrypt via the Cloudflare DNS-01 challenge. The dashboard is at
  `traefik.${DOMAIN}`.
- **Networking.** Every service joins the **external** `yohnet` network; it must
  exist on the host or `docker compose up` fails.
- **Remote access.** Public hostnames are routed through Cloudflare Tunnel
  (`cloudflared`) to the internal Traefik entrypoint. `*.home.<zone>` records
  remain Tailscale-only.
- **Auth.** [Pocket ID](https://pocket-id.org/) is the OIDC provider and
  [Tinyauth](https://github.com/steveiliop56/tinyauth) serves as the forward-auth
  gate for protected apps.

## Services

URLs follow the `Host(<sub>.${DOMAIN})` label in each file.

| Service | URL | Compose file | Notes |
| --- | --- | --- | --- |
| Traefik | `traefik.${DOMAIN}` | `docker-compose.yml` | proxy + dashboard |
| Pi-hole | `pihole.${DOMAIN}` | `pihole.yml` | DNS (port 53) + ad-blocking (Unbound) |
| Pocket ID | `pocketid.${DOMAIN}` | `auth.yml` | OIDC provider |
| Tinyauth | `tinyauth.${DOMAIN}` | `auth.yml` | forward-auth |
| Vikunja | `vikunja.${DOMAIN}` | `vikunja.yml` | task management |
| ntfy | `notify.${DOMAIN}` | `ntfy.yml` | push notifications |
| SFTPGo | `sftpgo.${DOMAIN}`, `webdav.${DOMAIN}` | `sftpgo.yml` | SFTP / WebDAV |
| Syncthing | `sync.${DOMAIN}` | `syncthing.yml` | file sync |
| Actual Budget | `budget.${DOMAIN}` | `actualbudget.yml` | budgeting |
| Ghostfolio | `folio.${DOMAIN}` | `ghostfolio.yml` | investment tracking |
| CouchDB | `couchdb.${DOMAIN}` | `couchdb.yml` | database |
| Immich | `photos.${DOMAIN}` | `immich.yml` | photo library (VAAPI transcode) |
| Vaultwarden | `vw.${DOMAIN}` | `vaultwarden.yml` | password manager |
| Karakeep | `karakeep.${DOMAIN}` | `karakeep.yml` | bookmarks + search |
| Miniflux | `miniflux.${DOMAIN}` | `miniflux.yml` | RSS reader |
| Matrix (Synapse) | `matrix.${DOMAIN}` | `matrix.yml` | homeserver + mautrix bridges |
| LiteLLM | `litellm.${DOMAIN}` | `litellm.yml` | LLM gateway |
| Open WebUI | `chatai.${DOMAIN}` | `open-webui.yml` | LLM chat UI |
| SnapOtter | `snapotter.${DOMAIN}` | `vert.yml` | image tools |
| BentoPDF | `bentopdf.${DOMAIN}` | `vert.yml` | PDF toolkit |
| Dawarich | `dawarich.${DOMAIN}` | `dawarich.yml` | location history |
| Yamtrack | `yamtrack.${DOMAIN}` | `yamtrack.yml` | media tracker |
| RomM | `romm.${DOMAIN}` | `games.yml` | ROM library manager |
| Remark42 | `remark42.${DOMAIN}` | `blog.yml` | comment engine |
| Uptime Kuma | `status.${DOMAIN}` | `monitor.yml` | uptime monitoring |
| Beszel | `beszel.${DOMAIN}` | `monitor.yml` | server and container metrics |

## OpenClaw integrations

`mcps/garmin.yml` runs the Garmin MCP server only on `yohnet`; it is not exposed by
Traefik. Authenticate once before relying on it:

```bash
docker compose run --rm -it --entrypoint garmin-mcp-auth garmin-mcp
docker compose up -d garmin-mcp
```

Tokens are stored in the `garmin-tokens` volume. `GARMIN_TOOL_PROFILE=all`
exposes all 155 Garmin tools, including health, activities, workouts, nutrition,
and write/delete operations.

`google-health` runs as a stdio MCP server inside the OpenClaw container. Its
OAuth config and tokens live in the ignored `google-health/` directory, mounted
at `/home/node/.google-health-mcp`. It uses the read-only `full` Google Health
scope set and the `structured` privacy mode.

MCP servers and supporting bridges are grouped under `mcps/` and `bridges/`,
included through `mcp.yml` and `bridges.yml`:

- `bridges/opencode-mcp-guard.yml` — authenticated Main/Research policy guard
  between OpenClaw (`openclaw-guard`) and OpenCode (`opencode-guard`); its
  `/healthz` endpoint is used by the container healthcheck.
- `bridges/workspace-mcp-auth.yml` — bearer-token Caddy guard for Google
  Workspace MCP, attached only to `openclaw-guard` and
  `workspace-mcp-backend`; `workspace-mcp` keeps its `workspace-mcp-backend`
  Traefik OAuth callback route.
- `bridges/cloudflared.yml` — optional `tunnel` profile ingress.

### Agent configuration authority (`../openclaw`)

The sibling private repository `../openclaw` (yohpenclaw) is authoritative for
reviewed OpenClaw agent configuration (`config/openclaw.json`), workspace
instructions/personas/skills/references, and automation definitions. Live files
under `openclaw/.openclaw/` — including live `openclaw.json`, `workspace*`, and
scheduler SQLite state — are runtime state/derived copies and are never tracked
in this repository. `openclaw.yml`, `openclaw/trusted/**`, `openshell/**`,
`mcps/**`, `bridges/**`, credentials, mounts, backups, and runtime state remain
selfhost-owned.

Deployment and reconciliation are manual and reviewed using the existing
project skills (`selfhost-operations`, `openclaw-management`, `mcp-management`,
`openshell-management`) plus the yohpenclaw skills. No synchronization daemons,
direct mounts, or new sync scripts are used; follow `../openclaw/README.md` →
Reviewed deployment and reconciliation with selfhost.

## Getting started

Prerequisites: Docker Engine with Compose v2.20+, the external network, and the
env files described below.

```sh
docker network create yohnet   # one-time, on the host
docker compose pull
docker compose up -d
docker compose logs -f <service>
docker compose down            # stop everything
```

Deployment is manual on the host — there is no CI or build step.

## Configuration & secrets

The root `.env` is for Compose interpolation and genuinely shared values.
Container secrets belong in per-service `.env` files and should not be injected
into every container with `env_file: .env`.

- **Root `.env`** supplies `DOMAIN`, `ZONE_NAME`, `TZ`, shared PostgreSQL
  settings, image versions, Immich/OpenClaw paths and ports, and ingress values.
  Copy `.env.example` to `.env` and replace the placeholders.
- **Per-service `./<service>/.env`** files supply container configuration and
  secrets (for example `dawarich/`, `ghostfolio/`, `immich/`, `openclaw/`,
  `traefik/`). Compose interpolation cannot read these files; use root `.env`
  for `${...}` values.
- **`litellm/config.yaml`** defines the model list (`store_model_in_db: true`).
- **`traefik/traefik.yml`** is the static Traefik config; dynamic config,
  `acme.json`, and logs live under `traefik/` but are untracked.

## Adding a service

1. Create `<name>.yml` and add it to the `include:` list in
   `docker-compose.yml`.
2. Attach it to the `yohnet` network.
3. Add the standard Traefik labels:

   ```yaml
   labels:
     - traefik.enable=true
     - traefik.http.routers.<name>.rule=Host(`<sub>.${DOMAIN}`)
     - traefik.http.routers.<name>.entrypoints=websecure
     - traefik.http.routers.<name>.tls.certresolver=letsencrypt
     - traefik.http.services.<name>.loadbalancer.server.port=<port>
   ```

   The provider sets `exposedByDefault: false`, so a `loadbalancer.server.port`
   label is required for Traefik to route to the container.

> **.gitignore caveat:** the repo ignores `*` and tracks only explicit allowlist
> paths in `.gitignore`. Any new non-`.yml` file (including `.yaml` or shell
> scripts) stays untracked until you add a narrow explicit `!path` rule; never
> allowlist secrets, runtime state, personal data, backups, or migration evidence.

## DNS

`scripts/update_cf_record.sh` reads `.env` (`CF_API_TOKEN`, `ZONE_NAME`,
`ZONE_ID`), detects the host's Tailscale IPv4/IPv6 addresses, and upserts
Cloudflare `A`/`AAAA` records for `home.<zone>` and `*.home.<zone>`.

## Hardware acceleration

`immich.yml` uses `extends` to pull in `immich.hwaccel.transcoding.yml`. It is
currently set to `vaapi`; change the `service:` key to `nvenc`, `quicksync`,
`rkmpp`, or `cpu` for other GPUs. See `immich.hwaccel.ml.yml` for accelerated
machine-learning inference.

## Operations and agent guidance

- `AGENTS.md` — repository instructions, safety boundaries, architecture map,
  and documentation index.
- `.opencode/skills/` — project-local OpenCode skills:
  - `selfhost-operations` — Compose, networks, secrets, upgrades, verification,
    backups, and rollback.
  - `mcp-management` — MCP services, OpenClaw registrations, tool filters, and
    caller policy.
  - `openclaw-management` — Gateway config, agents, maintenance, and backups.
  - `openshell-management` — OpenShell gateway, policies, sandboxes, and
    rollback.
- `openshell/README.md` — OpenShell architecture, compatibility, validation,
  and rollback reference.
- `opencode-mcp-guard/README.md` — coding-delegation guard architecture, caller
  authentication, and policy boundaries.
- `openclaw/trusted/` — trusted-boundary READMEs and controlled cutover,
  maintenance-window, verification, and rollback runbooks.
