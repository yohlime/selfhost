#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${ROOT}/infisical/.env"

usage() {
  echo "Usage: $0 <container-name> [output-path|-]" >&2
  echo "Example: $0 vikunja" >&2
  echo "Example: $0 vikunja ${ROOT}/vikunja/secrets.env" >&2
  echo "The Infisical project ID, environment, domain, and token-file path are read from ${ENV_FILE}." >&2
}

get_value() {
  local key="$1"
  awk -F= -v k="$key" '$1 == k { sub(/^[^=]*=/, ""); print; exit }' "$ENV_FILE"
}

container="${1:-}"
output="${2:-/tmp/opencode/${container}-infisical.env}"

if [[ -z "$container" || "$container" == "-h" || "$container" == "--help" ]]; then
  usage
  exit 1
fi

domain="$(get_value INFISICAL_DOMAIN)"
project_id="$(get_value INFISICAL_PROJECT_ID)"
environment="$(get_value INFISICAL_ENV)"
token_file="$(get_value INFISICAL_TOKEN_FILE)"
path="${INFISICAL_PATH:-/${container}}"

domain="${domain:-https://infisical.home.yohli.me/api}"
project_id="${project_id:-586de3cc-fecf-4f32-8e64-e0ce7d47ca19}"
environment="${environment:-prod}"
token_file="${token_file:-/tmp/opencode/infisical-token}"

token="${INFISICAL_TOKEN:-}"
if [[ -z "$token" && -s "$token_file" ]]; then
  token="$(<"$token_file")"
fi
if [[ -z "$token" ]]; then
  echo "No Infisical token available. Set INFISICAL_TOKEN or create $token_file with mode 600." >&2
  exit 1
fi

tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT

docker run --rm --network yohnet \
  -e INFISICAL_DOMAIN="$domain" \
  -e INFISICAL_PROJECT_ID="$project_id" \
  -e INFISICAL_ENV="$environment" \
  -e INFISICAL_PATH="$path" \
  -e INFISICAL_TOKEN="$token" \
  --entrypoint sh \
  infisical/cli:latest -lc \
  'infisical --domain "$INFISICAL_DOMAIN" secrets-manager secrets export --projectId "$INFISICAL_PROJECT_ID" --env "$INFISICAL_ENV" --path "$INFISICAL_PATH" --format dotenv --token "$INFISICAL_TOKEN"' \
  > "$tmp"

if [[ "$output" == "-" ]]; then
  cat "$tmp"
else
  mkdir -p "$(dirname "$output")"
  install -m 600 "$tmp" "$output"
  echo "Wrote $(grep -c '=' "$tmp" || true) keys to $output"
fi
