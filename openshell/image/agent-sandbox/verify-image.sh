#!/usr/bin/env bash
# Phase 6A.2d.2 independent verification for the staged Node.js-enabled sandbox image.
# Host prerequisites: rootless Podman and the already-built candidate image.
# This script only starts disposable containers with synthetic fixtures; it
# never touches OpenClaw state, live overrides, credentials, or OpenShell
# sandboxes/containers. Run only during the approved maintenance window.
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
if [[ -f "$REPO_ROOT/.env" ]]; then
  env_value() {
    awk -v key="$1" 'BEGIN { FS = "=" } $1 == key { sub(/^[^=]*=/, ""); gsub(/^"|"$/, ""); print; exit }' "$REPO_ROOT/.env"
  }
  OPENSHELL_VERSION="${OPENSHELL_VERSION:-$(env_value OPENSHELL_VERSION)}"
  OPENCLAW_AGENT_SANDBOX_IMAGE_TAG="${OPENCLAW_AGENT_SANDBOX_IMAGE_TAG:-$(env_value OPENCLAW_AGENT_SANDBOX_IMAGE_TAG)}"
fi
OPENSHELL_VERSION="${OPENSHELL_VERSION:-0.1.11}"
OPENCLAW_AGENT_SANDBOX_IMAGE_TAG="${OPENCLAW_AGENT_SANDBOX_IMAGE_TAG:-0.1.11-v1}"
BASE_IMAGE="${BASE_IMAGE:-localhost/openshell-research-sandbox:${OPENSHELL_VERSION}}"
CANDIDATE_IMAGE="${CANDIDATE_IMAGE:-localhost/openshell-agent-sandbox:${OPENCLAW_AGENT_SANDBOX_IMAGE_TAG}}"
EXPECTED_NODE_VERSION="v24.22.1"
EXPECTED_NODE_SHA256="e32e2d16081cf644f88392934288086e7662529d0d43277c34f7aad2207cfafb"
EXPECTED_PYTHON="Python 3.12.3"
TRUSTED_SRC="$REPO_ROOT/openclaw/trusted/availability"
LEGACY_SRC="$REPO_ROOT/openclaw/.openclaw/workspace/scripts/availability.mjs"
HARNESS_SRC="$SCRIPT_DIR/availability-compat.mjs"

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

pass() {
  printf 'ok: %s\n' "$*"
}

for cmd in podman sha256sum awk sort grep sed cp rm mktemp chmod; do
  command -v "$cmd" >/dev/null 2>&1 || fail "required host command not found: $cmd"
done
[[ -f "$TRUSTED_SRC/availability.mjs" && -f "$TRUSTED_SRC/holidays-ph.json" ]] || fail "trusted evaluator fixtures missing under $TRUSTED_SRC"
[[ -f "$LEGACY_SRC" ]] || fail "interactive evaluator missing: $LEGACY_SRC"
[[ -f "$HARNESS_SRC" ]] || fail "compatibility harness missing: $HARNESS_SRC"
[[ "$(podman info --format '{{.Host.Security.Rootless}}')" == "true" ]] || fail "Podman must be running in rootless mode"
podman image exists "$BASE_IMAGE" || fail "baseline image not found: $BASE_IMAGE"
podman image exists "$CANDIDATE_IMAGE" || fail "candidate image not found: $CANDIDATE_IMAGE"

base_id_before="$(podman image inspect --format '{{.Id}}' "$BASE_IMAGE")"
base_digest_before="$(podman image inspect --format '{{.Digest}}' "$BASE_IMAGE" 2>/dev/null || true)"
base_size="$(podman image inspect --format '{{.Size}}' "$BASE_IMAGE")"
candidate_id="$(podman image inspect --format '{{.Id}}' "$CANDIDATE_IMAGE")"
candidate_digest="$(podman image inspect --format '{{.Digest}}' "$CANDIDATE_IMAGE" 2>/dev/null || true)"
candidate_size="$(podman image inspect --format '{{.Size}}' "$CANDIDATE_IMAGE")"
candidate_created="$(podman image inspect --format '{{.Created}}' "$CANDIDATE_IMAGE")"

[[ "$base_id_before" =~ ^(sha256:)?[0-9a-f]{64}$ ]] || fail "unexpected baseline image ID: $base_id_before"
[[ "$candidate_id" =~ ^(sha256:)?[0-9a-f]{64}$ ]] || fail "unexpected candidate image ID: $candidate_id"
[[ "$base_id_before" != "$candidate_id" ]] || fail "candidate image must not be the baseline image"
[[ "$base_size" =~ ^[0-9]+$ && "$candidate_size" =~ ^[0-9]+$ ]] || fail "non-numeric image size"
(( base_size > 0 && candidate_size > 0 )) || fail "invalid zero image size"
size_delta_bytes=$(( candidate_size - base_size ))
size_increase_percent="$(awk -v before="$base_size" -v after="$candidate_size" 'BEGIN { printf "%.2f", ((after - before) / before) * 100 }')"
expected_payload_bytes=127037305
if (( size_delta_bytes < expected_payload_bytes - 1024 )) || (( size_delta_bytes > expected_payload_bytes + 4 * 1024 * 1024 )); then
  fail "unexpected image size delta $size_delta_bytes bytes; expected about $expected_payload_bytes bytes (possible duplicated copy-up layer)"
fi
pass "baseline image ID recorded: $base_id_before (size=$base_size bytes, digest=${base_digest_before:-none})"
pass "candidate image ID recorded: $candidate_id (size=$candidate_size bytes, digest=${candidate_digest:-none}, created=$candidate_created)"
pass "image size delta: $size_delta_bytes bytes ($size_increase_percent%)"

containers_before="$(podman ps -a --format '{{.ID}}' | LC_ALL=C sort)"
tmp_root="$(mktemp -d "${TMPDIR:-/tmp}/agent-sandbox-verify.XXXXXX")"
# Synthetic read-only fixtures are mounted into an unprivileged rootless
# container; keep the temp tree traversable by its mapped UID, with no secrets.
chmod 0755 "$tmp_root"
created_container=""
cleanup() {
  if [[ -n "$created_container" ]]; then
    podman rm -f --time 0 "$created_container" >/dev/null 2>&1 || true
  fi
  if [[ -n "${tmp_root:-}" ]]; then
    rm -rf "$tmp_root" >/dev/null 2>&1 || podman unshare rm -rf "$tmp_root" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

mkdir -p "$tmp_root/legacy" "$tmp_root/trusted/openclaw-trusted/availability" \
  "$tmp_root/trusted-cli/opt/openclaw-trusted/availability" \
  "$tmp_root/trusted-cli/home/.openclaw/workspace/scripts"
chmod 0755 "$tmp_root" "$tmp_root/legacy" "$tmp_root/trusted" "$tmp_root/trusted/openclaw-trusted" "$tmp_root/trusted/openclaw-trusted/availability"
chmod 0755 "$tmp_root/trusted-cli" "$tmp_root/trusted-cli/opt" "$tmp_root/trusted-cli/opt/openclaw-trusted" \
  "$tmp_root/trusted-cli/opt/openclaw-trusted/availability" "$tmp_root/trusted-cli/home" \
  "$tmp_root/trusted-cli/home/.openclaw" "$tmp_root/trusted-cli/home/.openclaw/workspace" \
  "$tmp_root/trusted-cli/home/.openclaw/workspace/scripts"
cp "$LEGACY_SRC" "$tmp_root/legacy/availability.mjs"
cp "$TRUSTED_SRC/holidays-ph.json" "$tmp_root/legacy/holidays-ph.json"
cp "$HARNESS_SRC" "$tmp_root/legacy/availability-compat.mjs"
cp "$TRUSTED_SRC/availability.mjs" "$tmp_root/trusted/openclaw-trusted/availability/availability.mjs"
cp "$TRUSTED_SRC/holidays-ph.json" "$tmp_root/trusted/openclaw-trusted/availability/holidays-ph.json"
cp "$HARNESS_SRC" "$tmp_root/trusted/openclaw-trusted/availability/availability-compat.mjs"
cp "$TRUSTED_SRC/availability.mjs" "$tmp_root/trusted-cli/opt/openclaw-trusted/availability/availability.mjs"
cp "$TRUSTED_SRC/holidays-ph.json" "$tmp_root/trusted-cli/opt/openclaw-trusted/availability/holidays-ph.json"
cat > "$tmp_root/trusted-cli/home/.openclaw/workspace/scripts/availability-overrides.json" <<'JSON'
{
  "schema": "availability-overrides.v1",
  "tz": "Asia/Manila",
  "overrides": [
    {
      "id": "vacation-2026-12-approval",
      "type": "vacation",
      "start": null,
      "start_note": "synthetic fixture: active before capture",
      "end_inclusive": "2027-01-03",
      "expires_at": "2027-01-04T00:00:00+08:00",
      "source": "synthetic Phase 6A.2d.2 fixture",
      "created_at": "2026-12-21T20:11:00+08:00",
      "note": "Synthetic vacation boundary fixture; no live data."
    }
  ]
}
JSON
chmod 0644 "$tmp_root/legacy/holidays-ph.json" "$tmp_root/trusted/openclaw-trusted/availability/holidays-ph.json" \
  "$tmp_root/trusted-cli/opt/openclaw-trusted/availability/holidays-ph.json" \
  "$tmp_root/trusted-cli/home/.openclaw/workspace/scripts/availability-overrides.json"
chmod 0755 "$tmp_root/legacy/availability.mjs" "$tmp_root/legacy/availability-compat.mjs" \
  "$tmp_root/trusted/openclaw-trusted/availability/availability.mjs" \
  "$tmp_root/trusted/openclaw-trusted/availability/availability-compat.mjs" \
  "$tmp_root/trusted-cli/opt/openclaw-trusted/availability/availability.mjs"

# 1. Image metadata and declared behavior.
image_arch="$(podman image inspect --format '{{.Architecture}}' "$CANDIDATE_IMAGE")"
image_os="$(podman image inspect --format '{{.Os}}' "$CANDIDATE_IMAGE")"
image_user="$(podman image inspect --format '{{.Config.User}}' "$CANDIDATE_IMAGE")"
image_cwd="$(podman image inspect --format '{{.Config.WorkingDir}}' "$CANDIDATE_IMAGE")"
image_cmd="$(podman image inspect --format '{{json .Config.Cmd}}' "$CANDIDATE_IMAGE")"
image_entrypoint="$(podman image inspect --format '{{json .Config.Entrypoint}}' "$CANDIDATE_IMAGE")"
image_ports="$(podman image inspect --format '{{json .Config.ExposedPorts}}' "$CANDIDATE_IMAGE")"
image_volumes="$(podman image inspect --format '{{json .Config.Volumes}}' "$CANDIDATE_IMAGE")"
image_env="$(podman image inspect --format '{{json .Config.Env}}' "$CANDIDATE_IMAGE")"

[[ "$image_arch" == "amd64" ]] || fail "expected amd64 candidate image, got $image_arch"
[[ "$image_os" == "linux" ]] || fail "expected linux candidate image, got $image_os"
[[ "$image_user" == "1000:1000" ]] || fail "unexpected image user: $image_user"
[[ "$image_cwd" == "/sandbox" ]] || fail "unexpected image working directory: $image_cwd"
[[ "$image_cmd" == '["sleep","infinity"]' ]] || fail "unexpected image CMD: $image_cmd"
case "$image_entrypoint" in null|'[]'|'<nil>'|'') ;; *) fail "unexpected image entrypoint: $image_entrypoint" ;; esac
case "$image_ports" in null|'{}'|'map[]'|'<nil>') ;; *) fail "unexpected exposed ports: $image_ports" ;; esac
case "$image_volumes" in null|'{}'|'map[]'|'<nil>') ;; *) fail "unexpected declared volumes: $image_volumes" ;; esac
if printf '%s' "$image_env" | grep -Eqi 'OPENALEX_API_KEY|SECRET|TOKEN|PASSWORD'; then
  fail "unexpected credential-like environment entry in image config"
fi
pass "image metadata: user=$image_user workdir=$image_cwd cmd=$image_cmd entrypoint=$image_entrypoint ports=$image_ports volumes=$image_volumes"

# 2. Baseline Python must be unchanged in candidate.
run_base() {
  podman run --rm --network none --read-only --user 1000:1000 --cap-drop=ALL \
    --security-opt=no-new-privileges --tmpfs /tmp:rw,size=16m,mode=1777 \
    "$BASE_IMAGE" "$@"
}
base_python_version="$(run_base python3 --version 2>&1)"
[[ "$base_python_version" == "$EXPECTED_PYTHON" ]] || fail "baseline Python mismatch: got '$base_python_version', expected '$EXPECTED_PYTHON'"
pass "baseline Python verified: $base_python_version"

# 3. Candidate runtime identity, Python, required utilities, user, permissions.
runtime_report="$(
  podman run --rm -i --network none --read-only --user 1000:1000 --cap-drop=ALL \
    --security-opt=no-new-privileges --tmpfs /tmp:rw,size=16m,mode=1777 \
    "$CANDIDATE_IMAGE" sh -s <<'INSIDE'
set -eu
test "$(id -u)" = "1000"
test "$(id -g)" = "1000"
test "$(pwd)" = "/sandbox"
test "$(command -v node)" = "/usr/local/bin/node"
test "$(node --version)" = "v24.22.1"
test "$(python3 --version 2>&1)" = "Python 3.12.3"
test "$(node -p 'process.arch')" = "x64"
test "$(node -p 'process.versions.modules')" = "137"
if command -v npm >/dev/null 2>&1 || command -v npx >/dev/null 2>&1 || command -v corepack >/dev/null 2>&1; then
  echo "unexpected npm/npx/corepack present" >&2
  exit 1
fi
for cmd in sh sleep python3 stat readlink find mkdir mv rm rmdir curl; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "missing required utility: $cmd" >&2; exit 1; }
done
test -x /home/node/.config/bin/openalex
test "$(stat -c '%u:%g %a' /sandbox)" = "1000:1000 700"
test "$(stat -c '%u:%g %a' /sandbox/workspace)" = "1000:1000 700"
test "$(stat -c '%u:%g %a' /sandbox/agent)" = "1000:1000 700"
test "$(stat -c '%u:%g %a' /home/node/.config/bin/openalex)" = "0:0 755"
sh -n /home/node/.config/bin/openalex
for path in /var/run/docker.sock /run/podman/podman.sock /run/user/1000/podman/podman.sock; do
  test ! -e "$path"
done
python3 - <<'PY'
import hashlib, json, os, shutil, stat, sys, urllib.parse
data = json.dumps({"python": list(sys.version_info[:3]), "ok": True}, sort_keys=True)
assert data == '{"ok": true, "python": [3, 12, 3]}'
assert hashlib.sha256(b"openclaw").hexdigest()
assert os.path.isdir("/sandbox") and stat.S_ISDIR(os.stat("/sandbox").st_mode)
print("python-ok")
PY
node - <<'NODE'
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { TextDecoder } = require("node:util");
const { fileURLToPath } = require("node:url");
assert.equal(process.version, "v24.22.1");
assert.equal(crypto.createHash("sha256").update("openclaw").digest("hex").length, 64);
assert.equal(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from("ok")), "ok");
assert.equal(path.basename(fileURLToPath("file:///sandbox/workspace")), "workspace");
assert.equal(fs.statSync("/sandbox").isDirectory(), true);
const formatted = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hour12: false,
}).formatToParts(new Date("2027-01-04T00:00:00+08:00"));
const parts = Object.fromEntries(formatted.map((x) => [x.type, x.value]));
assert.equal(`${parts.year}-${parts.month}-${parts.day}`, "2027-01-04");
assert.equal(Number(parts.hour) % 24, 0);
console.log("node-builtins-ok");
NODE
printf 'uid=%s gid=%s pwd=%s node=%s python=%s\n' "$(id -u)" "$(id -g)" "$(pwd)" "$(node --version)" "$(python3 --version 2>&1)"
INSIDE
)"
printf '%s\n' "$runtime_report"
grep -q '^python-ok$' <<<"$runtime_report" || fail "Python functionality check failed"
grep -q '^node-builtins-ok$' <<<"$runtime_report" || fail "Node built-in module check failed"
grep -q '^uid=1000 gid=1000 pwd=/sandbox node=v24.22.1 python=Python 3.12.3$' <<<"$runtime_report" || fail "runtime identity summary mismatch"
node_sha256="$(podman run --rm --network none --read-only --user 1000:1000 --cap-drop=ALL --security-opt=no-new-privileges "$CANDIDATE_IMAGE" sha256sum /usr/local/bin/node | awk '{print $1}')"
[[ "$node_sha256" == "$EXPECTED_NODE_SHA256" ]] || fail "Node binary SHA-256 mismatch: $node_sha256"
pass "runtime verified: Node $EXPECTED_NODE_VERSION ($node_sha256), Python $EXPECTED_PYTHON, UID/GID 1000:1000, required utilities present, npm/npx absent"

# 4. Shared-library resolution and architecture inside the candidate.
ldd_report="$(podman run --rm --network none --read-only --user 1000:1000 --cap-drop=ALL --security-opt=no-new-privileges "$CANDIDATE_IMAGE" ldd /usr/local/bin/node)"
printf '%s\n' "$ldd_report"
grep -q 'libstdc++.so.6' <<<"$ldd_report" || fail "Node missing resolved libstdc++"
grep -q 'libgcc_s.so.1' <<<"$ldd_report" || fail "Node missing resolved libgcc_s"
grep -q 'libc.so.6' <<<"$ldd_report" || fail "Node missing resolved libc"
grep -q 'not found' <<<"$ldd_report" && fail "unresolved shared library in Node runtime"
pass "architecture/shared-library resolution ok"

# 5. Default command starts no services or exposed listeners/ports.
container_name="agent-sandbox-verify-$$"
podman run -d --name "$container_name" --network none --read-only --cap-drop=ALL \
  --security-opt=no-new-privileges --tmpfs /tmp:rw,size=16m,mode=1777 \
  "$CANDIDATE_IMAGE" >/dev/null
created_container="$container_name"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if podman exec "$container_name" true >/dev/null 2>&1; then break; fi
  sleep 0.2
done
top_output="$(podman top "$container_name" args)"
printf '%s\n' "$top_output"
mapfile -t top_lines < <(printf '%s\n' "$top_output" | sed '/^[[:space:]]*$/d')
if (( ${#top_lines[@]} == 2 )); then
  top_data="${top_lines[1]}"
elif (( ${#top_lines[@]} == 1 )); then
  top_data="${top_lines[0]}"
else
  fail "unexpected process count in default container"
fi
grep -Eq '^[[:space:]]*sleep[[:space:]]+infinity[[:space:]]*$' <<<"$top_data" || fail "default container process is not sleep infinity"
container_ports="$(podman inspect --format '{{json .NetworkSettings.Ports}}' "$container_name")"
case "$container_ports" in null|'{}'|'map[]'|'<nil>') ;; *) fail "unexpected container ports: $container_ports" ;; esac
podman rm -f --time 0 "$container_name" >/dev/null
created_container=""
pass "default command starts only sleep infinity with no exposed ports"

# 6. Interactive availability evaluator through the candidate Node CLI.
legacy_report="$(
  podman run --rm -i --network none --read-only --user 1000:1000 --cap-drop=ALL \
    --security-opt=no-new-privileges --tmpfs /tmp:rw,size=32m,mode=1777 \
    -v "$tmp_root/legacy:/sandbox:ro,Z" \
    "$CANDIDATE_IMAGE" node /sandbox/availability-compat.mjs \
      --mode cli --evaluator /sandbox/availability.mjs --holidays /sandbox/holidays-ph.json
)"
printf '%s\n' "$legacy_report"
grep -Eq '"ok"[[:space:]]*:[[:space:]]*true' <<<"$legacy_report" || fail "legacy evaluator compatibility harness failed"
pass "interactive availability evaluator CLI compatibility passed under candidate Node"

# 7. Trusted scheduler evaluator remains untouched and works via its explicit
#    fixture API under candidate Node (production fixed paths are not mutated).
trusted_report="$(
  podman run --rm -i --network none --read-only --user 1000:1000 --cap-drop=ALL \
    --security-opt=no-new-privileges --tmpfs /tmp:rw,size=32m,mode=1777 \
    -v "$tmp_root/trusted:/opt:ro,Z" \
    "$CANDIDATE_IMAGE" node /opt/openclaw-trusted/availability/availability-compat.mjs \
      --mode trusted-api --evaluator /opt/openclaw-trusted/availability/availability.mjs \
      --holidays /opt/openclaw-trusted/availability/holidays-ph.json
)"
printf '%s\n' "$trusted_report"
grep -Eq '"ok"[[:space:]]*:[[:space:]]*true' <<<"$trusted_report" || fail "trusted evaluator compatibility harness failed"
pass "trusted scheduler evaluator fixture compatibility passed under candidate Node"

# 7b. Trusted scheduler evaluator production CLI paths with synthetic overrides.
trusted_cli_report="$(
  podman run --rm -i --network none --read-only --user 1000:1000 --cap-drop=ALL \
    --security-opt=no-new-privileges --tmpfs /tmp:rw,size=16m,mode=1777 \
    -v "$tmp_root/trusted-cli/opt:/opt:ro,Z" \
    -v "$tmp_root/trusted-cli/home:/home/node:ro,Z" \
    "$CANDIDATE_IMAGE" node - <<'NODE'
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const evaluator = "/opt/openclaw-trusted/availability/availability.mjs";
function run(args) {
  const result = spawnSync(process.execPath, [evaluator, ...args], {
    env: { ...process.env, TZ: "UTC" }, encoding: "utf8", timeout: 15000,
  });
  assert.equal(result.error, undefined);
  return result;
}
const vacation = run(["--at", "2026-12-23T09:00:00+08:00"]);
assert.equal(vacation.status, 0, vacation.stderr);
assert.equal(JSON.parse(vacation.stdout).status, "vacation");
assert.equal(JSON.parse(vacation.stdout).override.expires_at, "2027-01-04T00:00:00+08:00");
const quietWindow = run(["--at", "2027-01-04T00:00:00+08:00", "--check", "window", "--from", "2027-01-04", "--to", "2027-01-08"]);
assert.equal(quietWindow.status, 1);
assert.equal(JSON.parse(quietWindow.stdout).status, "quiet_hours");
assert.equal(JSON.parse(quietWindow.stdout).fire, false);
const openWindow = run(["--at", "2027-01-04T07:00:00+08:00", "--check", "window", "--from", "2027-01-04", "--to", "2027-01-08"]);
assert.equal(openWindow.status, 0, openWindow.stderr);
assert.equal(JSON.parse(openWindow.stdout).status, "available");
assert.equal(JSON.parse(openWindow.stdout).fire, true);
const writeAttempt = run(["--write"]);
assert.equal(writeAttempt.status, 2);
assert.equal(writeAttempt.stdout, "");
console.log(JSON.stringify({ ok: true, mode: "trusted-cli", node: process.version, checks: 4, syntheticFixturesOnly: true }));
NODE
)"
printf '%s\n' "$trusted_cli_report"
grep -Eq '"ok"[[:space:]]*:[[:space:]]*true' <<<"$trusted_cli_report" || fail "trusted evaluator production CLI compatibility failed"
pass "trusted scheduler evaluator production CLI compatibility passed under candidate Node"

# 8. Candidate did not alter baseline image, existing containers, or host state.
base_id_after="$(podman image inspect --format '{{.Id}}' "$BASE_IMAGE")"
[[ "$base_id_after" == "$base_id_before" ]] || fail "baseline Research image changed during testing"
containers_after="$(podman ps -a --format '{{.ID}}' | LC_ALL=C sort)"
[[ "$containers_after" == "$containers_before" ]] || fail "container inventory changed during testing"
pass "existing containers and baseline Research image unchanged"

printf '\nVERIFICATION SUMMARY\n'
printf 'base_image=%s\n' "$BASE_IMAGE"
printf 'base_image_id=%s\n' "$base_id_before"
printf 'base_image_size_bytes=%s\n' "$base_size"
printf 'candidate_image=%s\n' "$CANDIDATE_IMAGE"
printf 'candidate_image_id=%s\n' "$candidate_id"
printf 'candidate_image_size_bytes=%s\n' "$candidate_size"
printf 'size_delta_bytes=%s\n' "$size_delta_bytes"
printf 'size_increase_percent=%s\n' "$size_increase_percent"
printf 'node_version=%s\n' "$EXPECTED_NODE_VERSION"
printf 'node_binary_sha256=%s\n' "$node_sha256"
printf 'python_version=%s\n' "$EXPECTED_PYTHON"
printf 'ok=true\n'
