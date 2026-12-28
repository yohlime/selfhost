#!/bin/sh
# Keep OpenClaw and OpenShell version-bound files aligned with root .env.
# Usage: scripts/upgrade-openclaw-openshell.sh [check|sync]
# check (default): validate static pins and installed plugin; no writes.
# sync: update static image pins in gateway.toml and openclaw.json from .env.
#       Run during maintenance with the Gateway stopped; does not restart
#       containers or install plugins.
set -eu

REPO_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
ENV_FILE="$REPO_ROOT/.env"
GATEWAY_TOML="$REPO_ROOT/openshell/gateway.toml"
CONFIG_JSON="$REPO_ROOT/openclaw/.openclaw/openclaw.json"
PROJECTS_DIR="$REPO_ROOT/openclaw/.openclaw/npm/projects"

MODE="${1:-check}"
case "$MODE" in
  check|sync) ;;
  *) echo "usage: $0 [check|sync]" >&2; exit 2 ;;
esac

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

env_value() {
  awk -v key="$1" 'BEGIN { FS = "=" } $1 == key { sub(/^[^=]*=/, ""); gsub(/^"|"$/, ""); print; exit }' "$ENV_FILE"
}

[ -f "$ENV_FILE" ] || fail "missing $ENV_FILE"
for file in "$GATEWAY_TOML" "$CONFIG_JSON"; do
  [ -f "$file" ] || fail "missing $file"
done

OPENCLAW_IMAGE=$(env_value OPENCLAW_IMAGE)
OPENCLAW_VERSION=$(env_value OPENCLAW_VERSION)
OPENCLAW_OPENSHELL_PLUGIN_VERSION=$(env_value OPENCLAW_OPENSHELL_PLUGIN_VERSION)
OPENSHELL_VERSION=$(env_value OPENSHELL_VERSION)
OPENSHELL_CLI_SHA256=$(env_value OPENSHELL_CLI_SHA256)
OPENCLAW_AGENT_SANDBOX_IMAGE_TAG=$(env_value OPENCLAW_AGENT_SANDBOX_IMAGE_TAG)

for pair in \
  "OPENCLAW_IMAGE:$OPENCLAW_IMAGE" \
  "OPENCLAW_VERSION:$OPENCLAW_VERSION" \
  "OPENCLAW_OPENSHELL_PLUGIN_VERSION:$OPENCLAW_OPENSHELL_PLUGIN_VERSION" \
  "OPENSHELL_VERSION:$OPENSHELL_VERSION" \
  "OPENSHELL_CLI_SHA256:$OPENSHELL_CLI_SHA256" \
  "OPENCLAW_AGENT_SANDBOX_IMAGE_TAG:$OPENCLAW_AGENT_SANDBOX_IMAGE_TAG"
do
  name=${pair%%:*}
  value=${pair#*:}
  [ -n "$value" ] || fail "missing $name in .env"
done

case "$OPENSHELL_CLI_SHA256" in
  *[!0-9a-f]*) fail "OPENSHELL_CLI_SHA256 must be lowercase hex" ;;
esac
[ "${#OPENSHELL_CLI_SHA256}" -eq 64 ] || fail "OPENSHELL_CLI_SHA256 must be 64 hex characters"
case "$OPENCLAW_AGENT_SANDBOX_IMAGE_TAG" in
  "$OPENSHELL_VERSION"|"$OPENSHELL_VERSION"-*) ;;
  *) fail "OPENCLAW_AGENT_SANDBOX_IMAGE_TAG must start with OPENSHELL_VERSION ($OPENSHELL_VERSION)" ;;
esac

RESEARCH_IMAGE="localhost/openshell-research-sandbox:${OPENSHELL_VERSION}"
SANDBOX_RUNTIME_IMAGE="quay.io/ai-openshell/sandbox:${OPENSHELL_VERSION}"
SUPERVISOR_IMAGE="quay.io/ai-openshell/supervisor:${OPENSHELL_VERSION}"
AGENT_SANDBOX_IMAGE="localhost/openshell-agent-sandbox:${OPENCLAW_AGENT_SANDBOX_IMAGE_TAG}"

toml_image() {
  awk -v key="$1" '$1 == key && $2 == "=" { value=$3; gsub(/^"|"$/, "", value); print value; exit }' "$GATEWAY_TOML"
}

find_project_package() {
  for pkg in "$PROJECTS_DIR"/*/package.json; do
    [ -f "$pkg" ] || continue
    if grep -Fq '"@openclaw/openshell-sandbox"' "$pkg"; then
      echo "$pkg"
      return 0
    fi
  done
  return 1
}

PROJECT_PACKAGE=$(find_project_package || true)

check_all() {
  failed=0
  check_eq() {
    label=$1
    actual=$2
    expected=$3
    if [ "$actual" = "$expected" ]; then
      echo "ok: $label = $actual"
    else
      echo "FAIL: $label = ${actual:-<missing>} (expected $expected)" >&2
      failed=1
    fi
  }

  check_eq "gateway.toml default_image" "$(toml_image default_image)" "$RESEARCH_IMAGE"
  check_eq "gateway.toml sandbox_runtime_image" "$(toml_image sandbox_runtime_image)" "$SANDBOX_RUNTIME_IMAGE"
  check_eq "gateway.toml supervisor_image" "$(toml_image supervisor_image)" "$SUPERVISOR_IMAGE"

  actual_from=$(sed -n 's/^[[:space:]]*"from": "\(localhost\/openshell-agent-sandbox:[^"]*\)".*/\1/p' "$CONFIG_JSON" | head -n 1)
  check_eq "openclaw.json openshell plugin image" "$actual_from" "$AGENT_SANDBOX_IMAGE"

  if [ -n "$PROJECT_PACKAGE" ]; then
    pinned=$(sed -n 's/.*"@openclaw\/openshell-sandbox": "\([^"]*\)".*/\1/p' "$PROJECT_PACKAGE" | head -n 1)
    check_eq "npm package pin" "$pinned" "$OPENCLAW_OPENSHELL_PLUGIN_VERSION"
    installed_package="${PROJECT_PACKAGE%/package.json}/node_modules/@openclaw/openshell-sandbox/package.json"
    if [ -f "$installed_package" ]; then
      installed=$(sed -n 's/^[[:space:]]*"version": "\([^"]*\)".*/\1/p' "$installed_package" | head -n 1)
      check_eq "installed plugin version" "$installed" "$OPENCLAW_OPENSHELL_PLUGIN_VERSION"
    else
      echo "FAIL: installed plugin package missing: $installed_package" >&2
      failed=1
    fi
  else
    echo "FAIL: @openclaw/openshell-sandbox package.json not found under $PROJECTS_DIR" >&2
    failed=1
  fi

  if [ "$failed" -ne 0 ]; then
    return 1
  fi
  echo "versions aligned:"
  echo "  gateway image: openclaw-openshell:${OPENCLAW_VERSION}-${OPENSHELL_VERSION}"
  echo "  plugin: @openclaw/openshell-sandbox@${OPENCLAW_OPENSHELL_PLUGIN_VERSION}"
  echo "  research image: ${RESEARCH_IMAGE}"
  echo "  agent image: ${AGENT_SANDBOX_IMAGE}"
}

if [ "$MODE" = "check" ]; then
  check_all
  exit 0
fi

# sync mode: update only the two static config files; keep backups first.
[ -n "$PROJECT_PACKAGE" ] || fail "cannot sync without existing @openclaw/openshell-sandbox package project"
STAMP=$(date -u +%Y%m%d-%H%M%S)
BACKUP_DIR="$REPO_ROOT/backups/openclaw-openshell-sync-${STAMP}"
[ ! -e "$BACKUP_DIR" ] || BACKUP_DIR="${BACKUP_DIR}-$$"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
cp -p "$GATEWAY_TOML" "$BACKUP_DIR/gateway.toml"
cp -p "$CONFIG_JSON" "$BACKUP_DIR/openclaw.json"
chmod 600 "$BACKUP_DIR/gateway.toml" "$BACKUP_DIR/openclaw.json"

GATEWAY_TMP="${GATEWAY_TOML}.tmp.$$"
cp -p "$GATEWAY_TOML" "$GATEWAY_TMP"
if ! awk -v research="$RESEARCH_IMAGE" -v runtime="$SANDBOX_RUNTIME_IMAGE" -v supervisor="$SUPERVISOR_IMAGE" '
  BEGIN { dr = 0; ds = 0; dp = 0 }
  $1 == "default_image" && $2 == "=" { print "default_image = \"" research "\""; dr++; next }
  $1 == "sandbox_runtime_image" && $2 == "=" { print "sandbox_runtime_image = \"" runtime "\""; ds++; next }
  $1 == "supervisor_image" && $2 == "=" { print "supervisor_image = \"" supervisor "\""; dp++; next }
  { print }
  END { if (dr != 1 || ds != 1 || dp != 1) exit 1 }
' "$GATEWAY_TOML" > "$GATEWAY_TMP"; then
  rm -f "$GATEWAY_TMP"
  fail "gateway.toml did not contain exactly one of each expected image key"
fi
mv "$GATEWAY_TMP" "$GATEWAY_TOML"

CONFIG_TMP="${CONFIG_JSON}.tmp.$$"
cp -p "$CONFIG_JSON" "$CONFIG_TMP"
if ! awk -v from="$AGENT_SANDBOX_IMAGE" '
  /^[[:space:]]*"from": "localhost\/openshell-agent-sandbox:/ {
    sub(/"from": "[^"]*"/, "\"from\": \"" from "\"")
    n++
  }
  { print }
  END { if (n != 1) exit 1 }
' "$CONFIG_JSON" > "$CONFIG_TMP"; then
  rm -f "$CONFIG_TMP"
  fail "openclaw.json did not contain exactly one OpenShell plugin image field"
fi
mv "$CONFIG_TMP" "$CONFIG_JSON"

echo "synced static image pins from .env (backup: $BACKUP_DIR)"
echo "next: rebuild/recreate images, build/pull Podman sandbox images, and update @openclaw/openshell-sandbox to ${OPENCLAW_OPENSHELL_PLUGIN_VERSION} before running check"
if ! check_all; then
  echo "static pins updated; runtime/plugin artifacts still differ until the upgrade is applied" >&2
  exit 1
fi
