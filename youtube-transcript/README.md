# YouTube transcript-helper service

Status: **Phase C1 approved; repository integration applied; deployment and
host runtime verification are pending execution on a Docker-capable host.**
The authoring container has no Docker/Podman socket, so it cannot start or
inspect containers. Repository changes applied for Phase C1:

- `youtube-transcript.yml` is included by the main `docker-compose.yml`.
- The service uses the existing internal `openclaw-guard` network for private
  OpenClaw Gateway communication and the dedicated `youtube-transcript-egress`
  bridge for YouTube egress (no `youtube-transcript-backend` network).
- The bearer token exists at `youtube-transcript-secrets/api-token` (mode 0600,
  directory 0700; value never printed) and is mounted read-only.
- Pre-Phase-C1 backups are in `backups/phase-c1-youtube-20261221/`.

**MCP staging update (not deployed):** the existing `youtube-transcript`
service now contains a staged, authenticated `/mcp` Streamable HTTP endpoint
exposing exactly one read-only tool, `transcript(video_id, languages)`. The
existing `/healthz` and `/v1/transcript` endpoints are preserved, no new
container/network/secret/dependency was added, and the deployed service (if
already running Phase C1) was not rebuilt or recreated. Pre-MCP backups are in
`backups/youtube-transcript-mcp-20261221/`.

OpenClaw credential injection, MCP registration, tool registration, skill
changes and OpenClaw integration remain intentionally deferred until review.

This service retrieves public YouTube captions (manual and automatically
generated) for an exact video ID and language list. It returns structured JSON
with bounded timestamped segments. It does not download media or audio, run
shell commands, use cookies/proxies/credentials, or persist/log transcript
contents.

## 1. Verified versions and pins

Metadata was queried from PyPI and the Docker Distribution registry on
2026-12-21.

| Component | Pin | Verification |
| --- | --- | --- |
| Python base image | `python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2` | Docker Hub tag digest matches OCI image index digest; `PYTHON_VERSION=3.12.16` in the amd64 image config (`manifest sha256:139b4d7d...`, config `sha256:979e6168...`); created 2026-12-19 |
| `youtube-transcript-api` | `1.2.6` | Current PyPI release (uploaded 2026-12-03); `Requires-Python: >=3.8,<3.16`; wheel `youtube_transcript_api-1.2.6-py3-none-any.whl` SHA-256 `64d7229a1804cb217dc968e5388d178db59adb92c091867eb4b86f0a845d4fd5` |
| `requests` | `2.34.2` | Current PyPI release; required by `youtube-transcript-api`; wheel SHA-256 `2a0d60c172f83ac6ab31e4554906c0f3b3588d37b5cb939b1c061f4907e278e0` |
| `defusedxml` | `0.7.1` | Satisfies `youtube-transcript-api` `>=0.7.1,<0.8.0`; wheel SHA-256 `a352e7e428770286cc899e2542b6cdaedb2b4953ff269a210103ec58f6198a61` |
| `certifi` | `2026.11.20` | Current PyPI release; satisfies `requests` `>=2023.5.7`; wheel SHA-256 `7422df25243767b9877031a2248cb14d09ddac9beee846f4cef3d5c9191d488f` |
| `charset-normalizer` | `3.5.3` | Current PyPI release; satisfies `requests` `>=2,<4`; hash-locked in `requirements.txt` |
| `idna` | `3.22` | Current PyPI release; satisfies `requests` `>=2.5,<4`; wheel SHA-256 `31a31af1332d71003834bba75d6ace36b5c68932a27e803d745d3fb0e78988e4` |
| `urllib3` | `2.8.1` | Current PyPI release; satisfies `requests` `>=1.26,<3`; wheel SHA-256 `12e17a1ecf5a4b92c85b50e43c624b039033bf0ffadb98f77cd8e53fa57b0435` |
| `gunicorn` | `27.0.1` | Current PyPI release; requires Python `>=3.10`; wheel SHA-256 `378b26b9a38adcf4592f28828233c1716acc55e833ea06bf48719782efaa0d10` |

`youtube-transcript/requirements.txt` contains exact versions and
`--hash=sha256:` values. The Dockerfile installs with `--no-deps
--only-binary=:all: --require-hashes`, so only the listed wheels are accepted.
No `yt-dlp`, `youtube-dl`, `ffmpeg`, audio libraries, or transcription models
are installed.

References:

- `https://pypi.org/pypi/youtube-transcript-api/1.2.6/json`
- `https://github.com/jdepoix/youtube-transcript-api`
- `https://hub.docker.com/_/python`
- `https://registry-1.docker.io/v2/library/python/manifests/3.12-slim-bookworm`

## 2. Files

- `youtube-transcript/app.py` — standard-library WSGI application plus strict
  `SafeSession`, input validation, bearer auth, rate limiting, bounded
  extraction, timeouts, fixed error handling and the staged stateless
  Streamable HTTP MCP endpoint (`/mcp`) with one read-only `transcript` tool.
- `youtube-transcript/requirements.txt` — exact hash-locked runtime
  dependencies.
- `youtube-transcript/Dockerfile` — digest-pinned Python 3.12.16 slim image,
  non-root `USER 1000:1000`, Gunicorn single sync worker (`--timeout=25`).
- `youtube-transcript/tests/test_service.py` — synthetic tests (no live
  YouTube network required) and staged-policy/dependency checks.
- `youtube-transcript.yml` — Phase C1 service definition, included by the root
  `docker-compose.yml`; uses `openclaw-guard` plus `youtube-transcript-egress`
  and publishes no ports.
- `docker-compose.yml` — includes `youtube-transcript.yml` and defines the
  dedicated `youtube-transcript-egress` bridge network.
- `youtube-transcript-secrets/api-token` — host-only bearer token (0600,
  ignored by git; value is never displayed or committed).
- `backups/youtube-transcript-20261221/.gitignore.bak` — pre-staging backup of
  `.gitignore`.
- `backups/phase-c1-youtube-20261221/` — pre-Phase-C1 backups of
  `docker-compose.yml`, `youtube-transcript.yml`, `app.py`, tests and README.
- `backups/youtube-transcript-mcp-20261221/` — pre-MCP backups of `app.py`,
  tests, README, `requirements.txt`, Dockerfile and `youtube-transcript.yml`.

`.gitignore` was updated only to allowlist the new staged files; secret paths
remain ignored.

## 3. API contract

The service listens on container port `8080` with no published ports. After
separate review/approval, OpenClaw can reach it only over the private internal
`openclaw-guard` network (for example `http://youtube-transcript:8080`).
OpenClaw integration is intentionally not staged or applied yet.

### `GET /healthz`

Unauthenticated process liveness check; returns:

```json
{"status":"ok","service":"youtube-transcript"}
```

This does not contact YouTube. The Docker healthcheck calls this endpoint
inside the container.

### `POST /v1/transcript`

Headers:

```text
Authorization: Bearer <token from /run/secrets/youtube-transcript-api-token>
Content-Type: application/json
```

Request body (maximum 4096 bytes; only these fields are allowed):

```json
{"video_id":"dQw4w9WgXcQ","languages":["en-US","en"]}
```

- `video_id` is required and must be exactly 11 characters matching
  `[A-Za-z0-9_-]{11}`. URLs, playlists, shell metacharacters and arbitrary
  strings are rejected.
- `languages` is optional (default `["en"]`), a JSON array of 1–5 unique
  language codes matching `[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*` up to 35
  characters. The list is passed in priority order to
  `youtube-transcript-api`; manual transcripts are preferred and
  automatically generated captions are used when no manual transcript matches.

Successful response (`200`):

```json
{
  "video_id": "dQw4w9WgXcQ",
  "captions": {
    "available": true,
    "language": "English",
    "language_code": "en",
    "caption_type": "manual",
    "is_generated": false,
    "segments": [
      {"text": "…", "start": 0.0, "duration": 1.5}
    ]
  }
}
```

`caption_type` is `"manual"` or `"auto_generated"`; `is_generated` mirrors the
YouTube metadata flag. `segments` preserve the library’s timestamp/start and
duration values in seconds.

Error response shape:

```json
{"error":{"code":"invalid_request","message":"..."}}
```

When captions are unavailable (`404`), the response also includes
`captions.available=false` and a reason (`no_matching_transcript`,
`transcripts_disabled`, `video_unavailable`, or `video_unplayable`).

| Status | Code / condition |
| --- | --- |
| `400` | `invalid_video_id`, `invalid_languages`, `invalid_request`, `invalid_json` |
| `401` | `unauthorized` (missing, malformed, or wrong bearer token) |
| `404` | `captions_unavailable` / captions reasons, or `not_found` |
| `405` | `method_not_allowed` |
| `411`, `413`, `415` | missing/invalid length, body too large, non-UTF-8 JSON content type |
| `422` | `age_restricted` |
| `429` | `rate_limited` with `Retry-After` |
| `502` | `outbound_request_blocked`, `upstream_response_too_large`, `transcript_too_large`, `upstream_error` |
| `503` | `youtube_blocked` (YouTube refused this host/IP) |
| `504` | `upstream_timeout` |
| `500` | `internal_error` (generic; no exception details) |

Transcript contents are never logged or persisted. Responses use
`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer` and a restrictive CSP.

### MCP Streamable HTTP endpoint (`/mcp`) — staged, not registered

- **URL (private network only):** `POST http://youtube-transcript:8080/mcp`
- **Authentication:** identical static Bearer token file as `/v1/transcript`:
  `Authorization: Bearer <token from youtube-transcript-secrets/api-token>`.
  Missing/wrong tokens return HTTP `401` with `WWW-Authenticate: Bearer`.
- **Transport:** Streamable HTTP, stateless (no `Mcp-Session-Id`), JSON
  responses (`Content-Type: application/json`). POST requires
  `Content-Type: application/json` and `Accept` listing both
  `application/json` and `text/event-stream` (RFC 7231 wildcards accepted).
  `GET /mcp` and `DELETE /mcp` return `405 Method Not Allowed` with
  `Allow: POST`; this server has no server-initiated SSE stream or session
  termination. Any non-empty `Origin` header is rejected with `403`.
- **Protocol compatibility:** OpenClaw first probes `server/discover`; this
  server returns JSON-RPC `-32601 Method not found`, causing the OpenClaw
  Streamable HTTP client to fall back to the supported legacy `initialize`
  handshake. Supported handshake versions are `2024-11-05`, `2025-03-26`,
  `2025-06-18`, and `2025-11-25` (counter-offer defaults to `2025-11-25`).
  `notifications/initialized` and other notifications return HTTP `202` with
  an empty body. `MCP-Protocol-Version` on non-initialize requests is
  validated against the supported handshake set.
- **Exactly one tool:** `transcript(video_id, languages)` with
  `readOnlyHint: true`, `destructiveHint: false`, and a strict input schema
  (`additionalProperties: false`; exact 11-char `video_id`; 1–5 validated
  language codes, default `["en"]`). No resources, prompts, shell, filesystem,
  downloader, audio, or other tools exist.
- **Tool input/validation reuse:** JSON-RPC `tools/call` reuses
  `_validate_video_id`, `_validate_languages`, `extract_transcript`,
  `SafeSession` pinned-IP transport, caption/time/size limits, shared
  `SlidingWindowRateLimiter`, and error mapping. Unknown tools or malformed
  arguments return JSON-RPC `-32602`; caption unavailability/upstream/timeout
  errors return a tool result with `isError: true` and structured JSON error
  information; tool-call rate limiting returns HTTP `429` with JSON-RPC
  `-32000` and `Retry-After`.
- **Result shape:** `result.content` is one text item containing compact JSON,
  plus `result.structuredContent` with the same `video_id`/`captions` object
  (`available`, `language`, `language_code`, `caption_type`, `is_generated`,
  `segments`). Transcript contents are never logged or persisted; final MCP
  responses are bounded to 4,000,000 bytes (the existing 2,000,000-byte
  transcript payload limit still applies first).
- **OpenClaw configuration that would be added only after review (not applied):**

  ```json
  {
    "mcp": {
      "servers": {
        "youtube-transcript": {
          "url": "http://youtube-transcript:8080/mcp",
          "transport": "streamable-http",
          "headers": {
            "Authorization": "Bearer <token from youtube-transcript-secrets/api-token>"
          }
        }
      }
    }
  }
  ```

  Do not commit the literal token; inject it through OpenClaw's protected
  secret mechanism later. No OpenClaw config was changed in this stage.
- **MCP SDK dependency decision:** current PyPI `mcp==2.4.0` (wheel SHA-256
  `17eaeb940d1f8e379b9fd18af621f33cfcafc6928a17b28bfe51285c58565875`) was
  evaluated but not added: it brings a large ASGI/Pydantic/httpx2/crypto
  dependency stack and would require replacing the existing single-WSGI-worker
  Gunicorn image. This endpoint implements the stateless Streamable HTTP
  subset needed by OpenClaw directly in the existing WSGI app, so no new
  runtime dependency is necessary; `requirements.txt` remains exact-pinned and
  hash-locked unchanged.

## 4. Security and resource controls

- **Authentication:** bearer token only, loaded from the read-only mounted
  file `/run/secrets/youtube-transcript-api-token` (`0600` host file),
  compared with `hmac.compare_digest`. The token must be 32–128 characters
  from `[A-Za-z0-9_-]`; no default token or token in Compose environment/logs.
- **No arbitrary inputs/shell:** JSON body only; no URLs, query passthrough,
  playlists, cookies, proxies, shell commands or audio/video downloads. No
  `yt-dlp`, `ffmpeg` or audio transcription packages are installed.
- **Timeouts:** outbound `SafeSession` sets connect `3s`, read `5s`,
  per-request total `8s`, and a shared monotonic extraction deadline of `12s`
  using urllib3 `Timeout(total=...)` plus deadline checks while streaming.
  Gunicorn worker timeout is `25s`, above the application total deadline.
- **Rate/size limits:** authenticated requests are limited to 30 per 60-second
  sliding window (single sync worker); client request body max `4096` bytes;
  upstream `/watch` and `/youtubei/v1/player` max `2,000,000` bytes;
  `/api/timedtext` max `1,500,000` bytes; max `5000` segments, `750,000`
  transcript characters and `2,000,000` response bytes.
- **Container hardening:** no published ports; `read_only: true`; numeric
  `USER 1000:1000`; `cap_drop: [ALL]`; `no-new-privileges:true`; bounded
  noexec/nosuid/nodev `/tmp` tmpfs (16 MiB); no Docker/Podman sockets, vault
  mounts, or host writable volumes; only the read-only bearer token file is
  mounted. Limits: `mem_limit: 256m`, `cpus: 0.5`, `pids_limit: 64`, nofile
  `1024`, JSON logs bounded to 1 MiB × 2.
- **No transcript logs:** the app never logs request bodies or transcript
  content; Gunicorn access logs contain only method/path/status metadata.
- **MCP hardening:** `/mcp` uses the same token file and constant-time bearer
  check, rejects non-empty Origin, enforces Accept/Content-Type/body/JSON-RPC
  bounds, exposes only the one read-only `transcript` tool, shares the
  extraction rate limiter, and makes no additional outbound calls or
  persistence paths. No new network or container is introduced.

## 5. Redirect, SSRF and outbound network evaluation

Application-level controls in `SafeSession`:

1. **Fixed host/scheme/port:** only `https://www.youtube.com` on port 443
   (or implicit 443); no userinfo, other hosts, IP literals, HTTP, fragments
   or non-443 ports.
2. **Fixed endpoint/method allowlist:** only `GET /watch` with exactly the
   requested `v` video ID, `POST /youtubei/v1/player` with an allowlisted
   Innertube key shape, and `GET /api/timedtext` with exactly the requested
   `v` video ID. This constrains the caption `baseUrl` returned by YouTube.
3. **Redirect handling:** automatic redirects are disabled (`allow_redirects=False`,
   zero retries) and any `3xx` response is rejected before reading the body.
   This prevents redirect-based SSRF/credential leakage; a YouTube redirect
   (for example consent/region redirect) fails closed with `502`.
4. **DNS validation and re-resolution pinning:** before each request,
   `www.youtube.com` is resolved with `socket.getaddrinfo` and every returned
   address must be a global unicast IP; loopback, private, link-local, CGNAT,
   multicast and unspecified IPs are rejected. The validated numeric addresses
   are installed in a per-session `PinnedPoolManager`/`PinnedHTTPSConnection`;
   the TCP socket dials only those pinned IPs, with no second DNS lookup
   between validation and connect, while TLS SNI/certificate validation and the
   HTTP `Host` header remain `www.youtube.com`. Connection pools are cleared
   before every request, so each new request re-resolves and revalidates DNS.
   HTTPS certificate verification remains enabled via certifi.
5. **No ambient credentials/cookies/proxies:** `trust_env=False`, empty
   proxies/auth, cookie jar cleared before/after each request, no user cookies
   or YouTube credentials. The library’s consent-cookie path cannot persist a
   cookie and fails closed if consent HTML is returned.
6. **Outbound size/time bounds:** streamed chunks are counted and capped per
   endpoint; urllib3 total/connect/read timeouts and the shared deadline bound
   slow/trickling responses.

**Residual broad-egress risk (explicit):** plain Docker Compose bridge
networks do not enforce destination-IP/domain egress filtering. The
`youtube-transcript-egress` network is intentionally not `internal` because
the service must reach YouTube, so at the network layer the container can
reach other Internet or private destinations if the application/container is
compromised. The application allowlist, redirect rejection, DNS check and TLS
verification reduce SSRF/URL abuse, but they are not a network firewall. For a
host-enforced egress allowlist, add a reviewed host firewall/`DOCKER-USER`
policy or an authenticated egress-proxy sidecar later; that is outside this
minimal service. No host port or Traefik route is staged; access is limited to
the internal `openclaw-guard` network.

## 6. Synthetic tests and dependency verification

Run after installing the exact hash-locked requirements into a disposable
Python environment (no network calls are made by the tests; YouTube calls are
mocked):

```nu
cd /data/yoh268/docker/selfhost
python -m unittest discover -s youtube-transcript/tests -v
```

The 39 tests cover strict video-ID/language validation, bearer auth, request
body/Content-Type/size limits, rate limiting/`Retry-After`, manual and
generated caption shaping, captions-unavailable mapping, transcript size
caps, no transcript logging/printing, URL/Scheme/host/port/path/DNS/redirect
rejection, pinned-IP transport, response-size/timeout handling, no ambient
proxy/cookie use, health checks, exact dependency pins/hashes, staged
Compose/Dockerfile security controls, and the MCP endpoint: discover→initialize
fallback, exact one-tool discovery, auth denial, Origin/transport/protocol
rejections, malformed arguments, mocked transcript retrieval, shared rate
limiting, structured results and no logging of MCP transcript content.

Dependency verification performed during staging:

- PyPI metadata checked for `youtube-transcript-api==1.2.6` and all transitive
  pins; every wheel hash in `requirements.txt` was read from PyPI metadata.
- Base image digest verified against Docker Hub and the OCI registry index
  (`python:3.12-slim-bookworm`, Python `3.12.16`).
- `requirements.txt` contains no `yt-dlp`, `youtube-dl` or `ffmpeg`.

## 7. Deployment and verification (host Nushell, Docker required)

The authoring container has no Docker socket. The MCP update is **staged
only**; do not rebuild/recreate the service until reviewed. When deployment is
approved after review, run the following from `/data/yoh268/docker/selfhost`.
These commands build/recreate only `youtube-transcript`; never recreate
`openclaw-gateway`, `opencode`, `traefik` or other existing containers, and do
not add an OpenClaw MCP registration yet.

### 7.1 Endpoint and authentication configuration requirements

- **REST endpoint:** `POST http://youtube-transcript:8080/v1/transcript` (from
  a container on `openclaw-guard`, such as OpenClaw later after approval).
  Health endpoint: `GET http://youtube-transcript:8080/healthz`.
- **MCP endpoint (new, staged only):** `POST http://youtube-transcript:8080/mcp`
  using the same static Bearer token and `transport: "streamable-http"` in
  OpenClaw later after review. `/healthz` and `/v1/transcript` are unchanged.
- **Authentication:** `Authorization: Bearer <token>` where the token is the
  exact 64-character hex value stored at
  `youtube-transcript-secrets/api-token`. The file is mode `0600` in a mode
  `0700` directory, mounted read-only at
  `/run/secrets/youtube-transcript-api-token`; the container receives only the
  path in `YOUTUBE_TRANSCRIPT_API_TOKEN_FILE`. Never print, commit, log, or put
  the token in a URL/query string or command-line history.
- **Request:** `Content-Type: application/json`, body `{"video_id":
  "11-character-id", "languages": ["en"]}` (languages optional; 1–5 language
  codes). Maximum body 4096 bytes.
- **No OpenClaw changes:** do not inject the token into OpenClaw, register
  tools, modify skills, add MCP entries, or add Traefik labels/routes in this
  phase.
- **Network:** only `openclaw-guard` (existing internal bridge) and
  `youtube-transcript-egress` (new dedicated outbound bridge). No `ports:`,
  no `expose:`, no host port and no Traefik route.

### 7.2 Pre-deployment checks and topology

```nu
cd /data/yoh268/docker/selfhost

# Confirm secret file metadata without printing its value
stat -c '%a %s %n' youtube-transcript-secrets youtube-transcript-secrets/api-token

# Confirm existing internal network topology and attached services
docker network inspect openclaw-guard --format 'openclaw-guard internal={{.Internal}} ipam={{range .IPAM.Config}}{{.Subnet}} {{end}}'
docker network inspect openclaw-guard --format 'attached={{range .Containers}}{{.Name}} {{end}}'
docker network ls --filter name=^youtube-transcript-egress$

# Validate the permanent root Compose include (read-only)
docker compose config --quiet

# Record existing container IDs so no unrelated container is recreated
let beforeIds = (docker ps --format '{{.ID}} {{.Names}}' | lines | where not ($it | str ends-with " youtube-transcript") | sort)
print $"existing containers recorded: ($beforeIds | length)"
```

Expected: `openclaw-guard` is internal, subnet `172.31.0.0/24`, and includes
`openclaw-gateway` and `opencode-mcp-guard`; `youtube-transcript-egress` does
not yet exist (or is reviewed if present).

### 7.3 Build and deploy only the staged service update (after review)

```nu
# Build the updated image locally (no container action), then recreate ONLY
# youtube-transcript. --no-deps/--force-recreate never touches other services,
# openclaw-guard, youtube-transcript-egress, or the secret file.
docker compose build youtube-transcript
docker compose up -d --no-deps --force-recreate youtube-transcript
```

For a first-time deploy of a not-yet-running service, the same command creates
only `youtube-transcript`; all other containers remain untouched.

### 7.4 Verify health, hardening, auth, retrieval and no persistence

```nu
# 1. Health and effective hardening / network / mounts
docker compose ps youtube-transcript
docker inspect --format '{{.State.Status}} health={{.State.Health.Status}} user={{.Config.User}} readonly={{.HostConfig.ReadonlyRootfs}} capdrop={{json .HostConfig.CapDrop}} pids={{.HostConfig.PidsLimit}} mem={{.HostConfig.Memory}} nanocpus={{.HostConfig.NanoCpus}}' youtube-transcript
docker inspect --format 'ports={{json .NetworkSettings.Ports}} networks={{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' youtube-transcript
docker inspect --format '{{json .Mounts}}' youtube-transcript
docker inspect --format '{{json .Config.Labels}}' youtube-transcript

# 2. Unauthenticated/wrong-token 401s, malformed/invalid denials, and
# authenticated metadata + segment validation (no transcript text printed)
docker exec youtube-transcript python -c '
import json, os, urllib.error, urllib.request
BASE = "http://127.0.0.1:8080"
def post(body, headers):
    req = urllib.request.Request(BASE + "/v1/transcript", data=json.dumps(body).encode(), headers={"Content-Type": "application/json", **headers}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())
unauth = post({"video_id": "dQw4w9WgXcQ"}, {})
bad = post({"video_id": "dQw4w9WgXcQ"}, {"Authorization": "Bearer wrong"})
token = open(os.environ["YOUTUBE_TRANSCRIPT_API_TOKEN_FILE"]).read().strip()
auth = {"Authorization": "Bearer " + token}
invalid = post({"video_id": "https://youtu.be/dQw4w9WgXcQ"}, auth)
req = urllib.request.Request(BASE + "/v1/transcript", data=b"{", headers={"Content-Type": "application/json", **auth}, method="POST")
try:
    urllib.request.urlopen(req, timeout=5)
    malformed = (0, {})
except urllib.error.HTTPError as e:
    malformed = (e.code, json.loads(e.read()))
status, data = post({"video_id": "dQw4w9WgXcQ", "languages": ["en"]}, auth)
c = data.get("captions", {})
segments = c.get("segments", [])
starts = [s.get("start") for s in segments]
durations = [s.get("duration") for s in segments]
valid_segments = bool(segments) and all(isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0 for v in starts + durations)
print("unauth", unauth[0], unauth[1].get("error", {}).get("code"))
print("wrong_token", bad[0], bad[1].get("error", {}).get("code"))
print("invalid_video", invalid[0], invalid[1].get("error", {}).get("code"))
print("malformed_json", malformed[0], malformed[1].get("error", {}).get("code"))
print("authenticated", status, json.dumps({"video_id": data.get("video_id"), "available": c.get("available"), "language": c.get("language"), "language_code": c.get("language_code"), "caption_type": c.get("caption_type"), "is_generated": c.get("is_generated"), "segment_count": len(segments), "timestamps_valid": valid_segments, "first_start": starts[0] if starts else None}, ensure_ascii=False))
if unauth[0] != 401 or bad[0] != 401 or invalid[0] != 400 or malformed[0] != 400 or status != 200 or not c.get("available") or not valid_segments:
    raise SystemExit(1)
'

# 3. No writable/persistent app files, media tools, transcript logs
docker diff youtube-transcript
docker exec youtube-transcript sh -c 'command -v yt-dlp || true; command -v ffmpeg || true'
let transcriptLogHits = (docker logs --tail 200 youtube-transcript 2>&1 | grep -F '"segments"' | str trim)
let transcriptTextHits = (docker logs --tail 200 youtube-transcript 2>&1 | grep -F '"text"' | str trim)
if $transcriptLogHits != "" or $transcriptTextHits != "" { error make { msg: "unexpected transcript-like log content" } }
docker logs --tail 40 youtube-transcript

# 4. Existing services unchanged/healthy
let afterIds = (docker ps --format '{{.ID}} {{.Names}}' | lines | where not ($it | str ends-with " youtube-transcript") | sort)
if $beforeIds != $afterIds { error make { msg: "an existing container changed or was recreated" } }
let unhealthy = (docker ps --filter health=unhealthy --format '{{.Names}}' | str trim)
if $unhealthy != "" { error make { msg: $"unhealthy containers: ($unhealthy)" } }
docker ps --format 'table {{.Names}}\t{{.Status}}'
```

For video `dQw4w9WgXcQ` (English manual captions), the expected metadata shape
is `available=true`, `language_code=en`, `caption_type=manual`, a positive
segment count, and non-negative timestamps. If YouTube blocks the host IP, the
API returns `503 youtube_blocked`; do not retry aggressively or bypass egress
controls.

### 7.5 MCP verification after an approved rebuild (staged only)

```nu
# Existing endpoints still healthy; MCP auth gate returns 401 without token
docker exec youtube-transcript python -c '
import json, os, urllib.error, urllib.request
BASE = "http://127.0.0.1:8080"
def rpc(body, headers=None):
    h = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream", **(headers or {})}
    req = urllib.request.Request(BASE + "/mcp", data=json.dumps(body).encode(), headers=h, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        raw = e.read()
        return e.code, (json.loads(raw) if raw else None)
token = open(os.environ["YOUTUBE_TRANSCRIPT_API_TOKEN_FILE"]).read().strip()
auth = {"Authorization": "Bearer " + token}
unauth_status, _ = rpc({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}})
discover_status, discover = rpc({"jsonrpc":"2.0","id":2,"method":"server/discover","params":{}}, {"Authorization":"Bearer " + token})
init_status, init = rpc({"jsonrpc":"2.0","id":3,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"phase-c1-check","version":"1"}}}, auth)
notify_status, _ = rpc({"jsonrpc":"2.0","method":"notifications/initialized"}, auth)
list_status, listed = rpc({"jsonrpc":"2.0","id":4,"method":"tools/list"}, auth)
call_status, called = rpc({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"transcript","arguments":{"video_id":"dQw4w9WgXcQ","languages":["en"]}}}, auth)
bad_status, bad = rpc({"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"transcript","arguments":{"video_id":"not-valid"}}}, auth)
tools = listed["result"]["tools"] if listed and "result" in listed else []
result = called["result"] if called and "result" in called else {}
payload = result.get("structuredContent", {})
captions = payload.get("captions", {})
segments = captions.get("segments", [])
print("mcp_unauth", unauth_status)
print("mcp_discover_error", discover.get("error", {}).get("code") if discover else None)
print("mcp_init_status", init_status, "protocol", init.get("result", {}).get("protocolVersion") if init else None)
print("mcp_notify_status", notify_status)
print("mcp_tool_count", len(tools), "tool_names", [t.get("name") for t in tools])
print("mcp_call_status", call_status, "is_error", result.get("isError"), "metadata", {k: captions.get(k) for k in ("available","language_code","caption_type","is_generated")}, "segment_count", len(segments))
print("mcp_invalid_args_status", bad_status, "code", bad.get("error", {}).get("code") if bad else None)
if unauth_status != 401 or not tools or len(tools) != 1 or tools[0].get("name") != "transcript" or tools[0].get("annotations", {}).get("readOnlyHint") is not True or call_status != 200 or result.get("isError") or not captions.get("available") or bad.get("error", {}).get("code") != -32602:
    raise SystemExit(1)
'
```

Do not print the bearer token or transcript text. If a real retrieval is
unavailable because YouTube blocks the host IP, tool results return
`isError: true` with `youtube_blocked`/`upstream_error` and synthetic tests
remain the deterministic validation.

## 8. Rollback (only this service)

### 8.1 Revert staged MCP changes (not deployed; no container action)

```nu
cd /data/yoh268/docker/selfhost
cp backups/youtube-transcript-mcp-20261221/app.py.pre-mcp.bak youtube-transcript/app.py
cp backups/youtube-transcript-mcp-20261221/test_service.py.pre-mcp.bak youtube-transcript/tests/test_service.py
cp backups/youtube-transcript-mcp-20261221/README.md.pre-mcp.bak youtube-transcript/README.md
```

If the MCP update was already deployed after review, restore the same backups,
then rebuild/recreate only the helper container (do not touch OpenClaw,
OpenCode, Traefik, `openclaw-guard`, or `youtube-transcript-egress`):

```nu
docker compose build youtube-transcript
docker compose up -d --no-deps --force-recreate youtube-transcript
```

`requirements.txt`, Dockerfile, Compose and the bearer token are unchanged by
the MCP staging update; backups exist only for audit convenience.

### 8.2 Remove the helper service entirely (only if intentionally decommissioning)

No OpenClaw or existing stack container/network is touched:

```nu
cd /data/yoh268/docker/selfhost
docker compose stop youtube-transcript
docker compose rm -sf youtube-transcript
docker network rm youtube-transcript-egress
docker rmi localhost/youtube-transcript:0.1.0-py3.12-ytapi1.2.6

# Restore pre-Phase-C1 repository files and remove the staged service files
cp backups/phase-c1-youtube-20261221/docker-compose.yml.pre-c1.bak docker-compose.yml
cp backups/phase-c1-youtube-20261221/youtube-transcript.yml.pre-c1.bak youtube-transcript.yml
cp backups/phase-c1-youtube-20261221/app.py.pre-c1.bak youtube-transcript/app.py
cp backups/phase-c1-youtube-20261221/test_service.py.pre-c1.bak youtube-transcript/tests/test_service.py
cp backups/phase-c1-youtube-20261221/youtube-transcript-README.md.pre-c1.bak youtube-transcript/README.md

# Optional: remove the generated secret only if intentionally discarding it
rm -f youtube-transcript-secrets/api-token
rmdir youtube-transcript-secrets
```

Do not remove `openclaw-guard`, `yohnet`, `opencode-guard`, `openshell-backend`
or any unrelated container/volume. Existing integrations and schedules remain
unchanged.
