#!/usr/bin/env bash
set -Eeuo pipefail

BASE="/data/yoh268/docker/selfhost"
CONFIG="${SELFHOST_BACKUP_CONFIG:-$HOME/.config/selfhost-backup/r2.env}"
STAGE_ROOT="/var/tmp/selfhost-backup"
LOG="$STAGE_ROOT/backup.log"
RESTIC_IMAGE="${RESTIC_IMAGE:-restic/restic:latest}"
DUMP_ONLY=0
[[ "${1:-}" == "--dump-only" ]] && DUMP_ONLY=1

if (( ! DUMP_ONLY )); then
  [[ -f "$CONFIG" ]] || {
    echo "R2 config missing: $CONFIG" >&2
    exit 1
  }
  set -a
  # shellcheck disable=SC1090
  . "$CONFIG"
  set +a
  : "${RESTIC_REPOSITORY:?RESTIC_REPOSITORY missing}"
  : "${RESTIC_PASSWORD:?RESTIC_PASSWORD missing}"
  : "${AWS_ACCESS_KEY_ID:?AWS_ACCESS_KEY_ID missing}"
  : "${AWS_SECRET_ACCESS_KEY:?AWS_SECRET_ACCESS_KEY missing}"
  export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-auto}"
fi

mkdir -p "$STAGE_ROOT"
chmod 700 "$STAGE_ROOT"
exec 9>"$STAGE_ROOT/.lock"
if ! flock -n 9; then
  echo "Another selfhost backup is already running." >&2
  exit 1
fi

STAGE="$(mktemp -d "$STAGE_ROOT/tier1-$(date +%Y%m%d-%H%M%S).XXXXXX")"
OPENCLAW_STOPPED=0
start_openclaw() {
  if (( OPENCLAW_STOPPED )); then
    log "Starting openclaw-gateway"
    docker start openclaw-gateway >/dev/null || true
    OPENCLAW_STOPPED=0
  fi
}
trap 'start_openclaw; rm -rf "$STAGE"' EXIT

log() {
  printf '%s %s\n' "$(date -Is)" "$*" | tee -a "$LOG"
}

notify() {
  if [[ -n "${NOTIFY_URL:-}" ]]; then
    curl -fsS --max-time 10 -H "Title: Selfhost Tier 1 backup" -d "$1" "$NOTIFY_URL" >/dev/null 2>&1 || true
  fi
}

fail() {
  log "ERROR: $*"
  notify "FAILED: $*"
  exit 1
}

stop_openclaw() {
  docker inspect -f '{{.State.Running}}' openclaw-gateway 2>/dev/null | grep -q true || return 0
  log "Stopping openclaw-gateway for a consistent state backup"
  OPENCLAW_STOPPED=1
  docker stop -t 340 openclaw-gateway >/dev/null || fail "failed to stop openclaw-gateway"
}

[[ -d "$BASE" ]] || fail "base directory missing: $BASE"
mkdir -p "$STAGE/postgres" "$STAGE/sqlite" "$STAGE/config"

log "Starting Tier 1 staging in $STAGE"

# PostgreSQL logical dumps. These are consistent while the containers run.
dump_pg() {
  local container="$1" label="$2" db="$3"
  log "Dumping PostgreSQL $label/$db"
  docker exec "$container" sh -lc "pg_dump -U \"\$POSTGRES_USER\" -Fc -d \"$db\"" > "$STAGE/postgres/${label}-${db}.dump" \
    || fail "pg_dump failed for $label/$db"
}

log "Dumping PostgreSQL globals"
docker exec postgres sh -lc 'pg_dumpall -U "$POSTGRES_USER" --globals-only' \
  > "$STAGE/postgres/shared-globals.sql" \
  || fail "pg_dumpall globals failed"

# Active databases only. Inactive historical databases are intentionally excluded.
for db in pocketid vaultwarden vikunja miniflux ghostfolio yamtrack audiomuse; do
  dump_pg postgres shared "$db"
done

dump_pg bookorbit-db bookorbit bookorbit
dump_pg immich_postgres immich immich
dump_pg dawarich_db dawarich dawarich_development

# SQLite online backups.
copy_sqlite() {
  local src="$1"
  [[ -f "$src" ]] || return 0
  local rel dest
  rel="${src#"$BASE"/}"
  dest="$STAGE/sqlite/${rel//\//__}.bak"
  log "SQLite backup $rel"
  sqlite3 "$src" ".backup '$dest'" || fail "SQLite backup failed: $src"
}

stop_openclaw
copy_sqlite "$BASE/openclaw/.openclaw/state/openclaw.sqlite"
while IFS= read -r -d '' f; do copy_sqlite "$f"; done < <(
  find "$BASE/openclaw/.openclaw/agents" -type f -name '*.sqlite' -print0 2>/dev/null
)
for f in \
  "$BASE/dockhand/data/db/dockhand.db" \
  "$BASE/longmemory/data/longmemory.db" \
  "$BASE/uptime-kuma/kuma.db" \
  "$BASE/navidrome/data/navidrome.db" \
  "$BASE/profilarr/config/data/profilarr.db" \
  "$BASE/sonarr/config/sonarr.db" \
  "$BASE/radarr/config/radarr.db" \
  "$BASE/lidarr/config/lidarr.db" \
  "$BASE/prowlarr/config/prowlarr.db" \
  "$BASE/jellyfin/config/data/jellyfin.db" \
  "$BASE/soulsync/database/music_library.db" \
  "$BASE/soulsync/database/video_library.db"; do
  copy_sqlite "$f"
done
while IFS= read -r -d '' f; do copy_sqlite "$f"; done < <(
  find "$BASE/actualbudget/data/user-files" -type f -name '*.sqlite' -print0 2>/dev/null
)

# Preserve service environment/config files without copying whole data volumes.
log "Copying service environment files"
while IFS= read -r -d '' f; do
  rel="${f#"$BASE"/}"
  dest="$STAGE/config/${rel//\//__}"
  cp -p "$f" "$dest"
done < <(
  find "$BASE" -maxdepth 2 -type f -name '.env' -print0 2>/dev/null
)

if (( DUMP_ONLY )); then
  log "Dump-only complete: $(du -sh "$STAGE" | awk '{print $1}')"
  find "$STAGE" -type f -printf '%s %p\n' | sort -nr | head -20 | tee -a "$LOG"
  exit 0
fi

APP_PATHS=(
  "$BASE/traefik/acme.json"
  "$BASE/traefik/traefik.yml"
  "$BASE/traefik/dynamic"
  "$BASE/openclaw/.openclaw"
  "$BASE/openclaw/.config"
  "$BASE/dockhand/data"
  "$BASE/longmemory/data"
  "$BASE/pocketid/data"
  "$BASE/vaultwarden/data"
  "$BASE/vikunja"
  "$BASE/actualbudget/data"
  "$BASE/karakeep/data"
  "$BASE/couchdb/data"
  "$BASE/couchdb/etc"
  "$BASE/ntfy/etc"
  "$BASE/qbit/config"
  "$BASE/sonarr/config"
  "$BASE/radarr/config"
  "$BASE/lidarr/config"
  "$BASE/prowlarr/config"
  "$BASE/sabnzbd/config"
  "$BASE/navidrome/data"
  "$BASE/soulsync/config"
  "$BASE/soulsync/database"
  "$BASE/profilarr/config"
  "$BASE/seerr/config"
  "$BASE/bookorbit/data/app"
  "$BASE/mayberry/config"
  "$BASE/remark42/data"
  "$BASE/adguardhome/conf"
  "$BASE/adguardhome/admin-password"
  "$BASE/sftpgo/config"
  "$BASE/jellyfin/config"
)

CONTAINER_PATHS=(/backup/stage)
for p in "${APP_PATHS[@]}"; do
  [[ -e "$p" ]] || continue
  rel="${p#"$BASE"/}"
  CONTAINER_PATHS+=("/backup/base/$rel")
done

log "Checking restic repository"
if ! docker run --rm \
  -e RESTIC_REPOSITORY \
  -e RESTIC_PASSWORD \
  -e AWS_ACCESS_KEY_ID \
  -e AWS_SECRET_ACCESS_KEY \
  -e AWS_DEFAULT_REGION \
  "$RESTIC_IMAGE" snapshots >/dev/null 2>&1; then
  log "Initializing restic repository"
  docker run --rm \
    -e RESTIC_REPOSITORY \
    -e RESTIC_PASSWORD \
    -e AWS_ACCESS_KEY_ID \
    -e AWS_SECRET_ACCESS_KEY \
    -e AWS_DEFAULT_REGION \
    "$RESTIC_IMAGE" init \
    || fail "restic init failed"
fi

log "Creating restic snapshot"
docker run --rm \
  -e RESTIC_REPOSITORY \
  -e RESTIC_PASSWORD \
  -e AWS_ACCESS_KEY_ID \
  -e AWS_SECRET_ACCESS_KEY \
  -e AWS_DEFAULT_REGION \
  -v "$STAGE:/backup/stage:ro" \
  -v "$BASE:/backup/base:ro" \
  "$RESTIC_IMAGE" backup \
  --tag tier1 \
  --host "${HOSTNAME:-$(cat /etc/hostname 2>/dev/null || echo localhost)}" \
  --exclude '**/logs/**' \
  --exclude '**/cache/**' \
  --exclude '**/tmp/**' \
  --exclude '**/MediaCover/**' \
  --exclude '**/transcodes/**' \
  --exclude '**/*.log' \
  "${CONTAINER_PATHS[@]}" \
  || fail "restic backup failed"

log "Applying retention"
docker run --rm \
  -e RESTIC_REPOSITORY \
  -e RESTIC_PASSWORD \
  -e AWS_ACCESS_KEY_ID \
  -e AWS_SECRET_ACCESS_KEY \
  -e AWS_DEFAULT_REGION \
  "$RESTIC_IMAGE" forget \
  --tag tier1 \
  --keep-daily 7 \
  --keep-weekly 4 \
  --keep-monthly 6 \
  --prune \
  || fail "restic forget/prune failed"

log "Tier 1 backup complete"
notify "SUCCESS: Tier 1 backup complete"
