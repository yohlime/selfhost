#!/bin/sh
# Keep OpenClaw and OpenShell version-bound files aligned with root .env.
# Usage: scripts/upgrade-openclaw-openshell.sh [check|sync|snapshot [dir]|verify <snapshot-dir>|recreate [--dry-run]]
# check (default): validate static pins in selfhost and sibling yohpenclaw config
#                  plus installed plugin; no writes.
# sync: update version-bound image pins in gateway.toml, live openclaw.json,
#       and sibling ../openclaw/config/openclaw.json from .env. Run during
#       maintenance with the Gateway stopped; restarts/installs nothing.
# snapshot: quiescent (Gateway stopped) backup of agent workspaces and state DB
#           using SQLite-consistent copies; records non-secret baseline hashes.
# verify: post-upgrade fail-closed verification of versions, sandbox registry
#         and states (healthy/stopped/suspended/pruned vs failed/incompatible),
#         workspaces, disposable image synthetic Node/SQLite probe (not an
#         OpenShell mirror test), routing/delegation/MCP/jobs, and baseline.
# recreate: offline-only recreation of incompatible/failed sandbox sessions only;
#           requires Gateway stopped, refuses if remote workspace sync cannot be
#           verified or differs from host, snapshots first, never uses --all.
set -eu
umask 077

REPO_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$REPO_ROOT"
ENV_FILE="$REPO_ROOT/.env"
GATEWAY_TOML="$REPO_ROOT/openshell/gateway.toml"
CONFIG_DIR="$REPO_ROOT/openclaw/.openclaw"
CONFIG_JSON="$CONFIG_DIR/openclaw.json"
STATE_DB="$CONFIG_DIR/state/openclaw.sqlite"
PROJECTS_DIR="$CONFIG_DIR/npm/projects"
SIBLING_CONFIG_JSON="$REPO_ROOT/../openclaw/config/openclaw.json"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

MODE="${1:-check}"
MODE_ARG="${2:-}"
[ "$#" -le 2 ] || fail "usage: $0 [check|sync|snapshot [dir]|verify <snapshot-dir>|recreate [--dry-run]]"
case "$MODE" in
  check|sync) [ "$#" -le 1 ] || fail "$MODE takes no arguments" ;;
  snapshot) ;;
  verify) [ "$#" -eq 2 ] || fail "usage: $0 verify <snapshot-dir>" ;;
  recreate) [ "$#" -le 2 ] || fail "usage: $0 recreate [--dry-run]" ;;
  *) fail "usage: $0 [check|sync|snapshot [dir]|verify <snapshot-dir>|recreate [--dry-run]]" ;;
esac
if [ "$MODE" = "recreate" ] && [ -n "$MODE_ARG" ] && [ "$MODE_ARG" != "--dry-run" ]; then
  fail "usage: $0 recreate [--dry-run]"
fi

env_value() {
  awk -v key="$1" 'BEGIN { FS = "=" } $1 == key { sub(/^[^=]*=/, ""); gsub(/^"|"$/, ""); print; exit }' "$ENV_FILE"
}

[ -f "$ENV_FILE" ] || fail "missing $ENV_FILE"
for file in "$GATEWAY_TOML" "$CONFIG_JSON" "$SIBLING_CONFIG_JSON"; do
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
OPENCLAW_GATEWAY_IMAGE="openclaw-openshell:${OPENCLAW_VERSION}-${OPENSHELL_VERSION}"
OPENSHELL_GATEWAY_IMAGE="quay.io/ai-openshell/gateway:${OPENSHELL_VERSION}"
STAMP=$(date -u +%Y%m%d-%H%M%S)

toml_image() {
  awk -v key="$1" '$1 == key && $2 == "=" { value=$3; gsub(/^"|"$/, "", value); print value; exit }' "$GATEWAY_TOML"
}

json_agent_image() {
  sed -n 's/^[[:space:]]*"from": "\(localhost\/openshell-agent-sandbox:[^"]*\)".*/\1/p' "$1" | head -n 1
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

  check_eq "live openclaw.json openshell plugin image" "$(json_agent_image "$CONFIG_JSON")" "$AGENT_SANDBOX_IMAGE"
  check_eq "yohpenclaw config/openclaw.json openshell plugin image" "$(json_agent_image "$SIBLING_CONFIG_JSON")" "$AGENT_SANDBOX_IMAGE"

  check_eq "OpenClaw/plugin version pair" "$OPENCLAW_OPENSHELL_PLUGIN_VERSION" "$OPENCLAW_VERSION"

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
  echo "  gateway image: ${OPENCLAW_GATEWAY_IMAGE}"
  echo "  plugin: @openclaw/openshell-sandbox@${OPENCLAW_OPENSHELL_PLUGIN_VERSION}"
  echo "  research image: ${RESEARCH_IMAGE}"
  echo "  agent image: ${AGENT_SANDBOX_IMAGE} (selfhost + yohpenclaw)"
}

if [ "$MODE" = "check" ]; then
  check_all
  exit 0
fi

PY_HELPER=$(cat <<'PY'
import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import sys
import tempfile
from pathlib import Path


def die(message):
    print(f"FAIL: {message}", file=sys.stderr)
    sys.exit(1)


def load_json(path):
    try:
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    except Exception as exc:
        die(f"cannot read JSON {path}: {exc}")


def canon(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def digest(obj):
    return hashlib.sha256(canon(obj).encode("utf-8")).hexdigest()


def redact(obj):
    if isinstance(obj, dict):
        out = {}
        for key, value in obj.items():
            lowered = str(key).lower()
            if lowered in ("env", "headers") and isinstance(value, dict):
                out[key] = {inner: "<redacted>" for inner in sorted(value)}
            elif re.search(r"(token|secret|password|passwd|api[_-]?key|authorization|cookie|credential)", lowered):
                out[key] = "<redacted>"
            else:
                out[key] = redact(value)
        return out
    if isinstance(obj, list):
        return [redact(item) for item in obj]
    return obj


def config_parts(config):
    agents = config.get("agents", {}).get("entries", {})
    if not isinstance(agents, dict) or not agents:
        die("openclaw.json has no agents.entries")
    routing = {
        "bindings": config.get("bindings", []),
        "agents": {agent: {"workspace": value.get("workspace")} for agent, value in sorted(agents.items())},
    }
    delegation = {}
    tool_policies = {}
    for agent, value in sorted(agents.items()):
        tools = value.get("tools") or {}
        delegation[agent] = {"subagents": value.get("subagents"), "agentToAgent": tools.get("agentToAgent")}
        tool_policies[agent] = {
            "exec": tools.get("exec"),
            "sandbox": value.get("sandbox"),
            "tools": {key: item for key, item in tools.items() if key != "agentToAgent"},
        }
    mcp = redact(config.get("mcp", {}).get("servers", {}))
    return routing, delegation, tool_policies, mcp


def jobs_defs(db_path):
    try:
        con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        con.row_factory = sqlite3.Row
        con.execute("PRAGMA busy_timeout=5000")
        rows = con.execute(
            "select job_id,agent_id,owner_agent_id,name,description,enabled,job_json "
            "from cron_jobs order by job_id"
        ).fetchall()
        con.close()
    except Exception as exc:
        die(f"cannot read cron_jobs from {db_path}: {exc}")
    out = []
    for row in rows:
        try:
            job = json.loads(row["job_json"])
        except Exception as exc:
            die(f"invalid job_json for {row['job_id']}: {exc}")
        definition = {key: value for key, value in job.items() if key != "state"}
        out.append({
            "job_id": row["job_id"],
            "agent_id": row["agent_id"],
            "owner_agent_id": row["owner_agent_id"],
            "name": row["name"],
            "description": row["description"],
            "enabled": int(row["enabled"]),
            "definition": definition,
        })
    return out


def workspace_rows(config, cfg_dir):
    agents = config.get("agents", {}).get("entries", {})
    cfg_path = Path(cfg_dir)
    rows = []
    for agent, value in sorted(agents.items()):
        if not re.fullmatch(r"[A-Za-z0-9._-]+", agent):
            die(f"unsafe agent id: {agent!r}")
        workspace = value.get("workspace")
        if not isinstance(workspace, str) or not workspace.startswith("/home/node/.openclaw/"):
            die(f"agent {agent} has unsupported workspace path: {workspace!r}")
        rel = workspace[len("/home/node/.openclaw/"):]
        if not rel or rel.startswith("/") or ".." in Path(rel).parts:
            die(f"agent {agent} workspace path escapes config dir: {workspace}")
        rows.append((agent, workspace, str(cfg_path / rel)))
    return rows


def is_sqlite_file(path):
    try:
        with open(path, "rb") as handle:
            return handle.read(16) == b"SQLite format 3\x00"
    except OSError:
        return False


def sqlite_logical_sha(path):
    try:
        con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        con.text_factory = str
        hasher = hashlib.sha256()
        for line in con.iterdump():
            hasher.update(line.encode("utf-8"))
            hasher.update(b"\n")
        con.close()
    except Exception as exc:
        die(f"cannot read SQLite database {path}: {exc}")
    return hasher.hexdigest()


def file_sha(path):
    hasher = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def manifest(root, mirror_filter=False, include_entries=False):
    root_path = Path(root)
    if root_path.is_symlink() or not root_path.is_dir():
        die(f"workspace is not a regular directory: {root}")
    entries = []
    total_bytes = 0
    excluded_root = {"hooks", "git-hooks"}

    def excluded(parts):
        if not mirror_filter:
            return False
        if ".git" in parts:
            return True
        if len(parts) == 1 and parts[0] in excluded_root:
            return True
        if len(parts) == 2 and parts[0] == ".openclaw" and parts[1] == "sandbox-skills":
            return True
        return False

    for dirpath, dirnames, filenames in os.walk(root_path, followlinks=False):
        dirnames.sort()
        filenames.sort()
        for name in list(dirnames):
            path = Path(dirpath) / name
            rel = path.relative_to(root_path)
            parts = rel.parts
            if name.startswith(".openclaw-mirror-") or name.startswith("openclaw-openshell-conflict-"):
                entries.append({"path": str(rel), "type": "mirror-stage"})
                dirnames.remove(name)
                continue
            if excluded(parts):
                dirnames.remove(name)
                continue
            if path.is_symlink():
                entries.append({"path": str(rel), "type": "symlink", "target": os.readlink(path)})
                dirnames.remove(name)
        for name in filenames:
            path = Path(dirpath) / name
            rel = path.relative_to(root_path)
            if name.startswith(".openclaw-mirror-") or name.startswith("openclaw-openshell-conflict-"):
                entries.append({"path": str(rel), "type": "mirror-stage"})
                continue
            if excluded(rel.parts):
                continue
            if name.endswith(("-wal", "-shm")):
                base = path.with_name(name[:-4])
                if base.is_file() and is_sqlite_file(base):
                    continue
            info = path.lstat()
            if stat.S_ISLNK(info.st_mode):
                entries.append({"path": str(rel), "type": "symlink", "target": os.readlink(path)})
            elif stat.S_ISREG(info.st_mode):
                total_bytes += info.st_size
                if is_sqlite_file(path):
                    entries.append({"path": str(rel), "type": "sqlite", "sha256": sqlite_logical_sha(path)})
                else:
                    entries.append({"path": str(rel), "type": "file", "size": info.st_size, "sha256": file_sha(path)})
            else:
                entries.append({"path": str(rel), "type": "other", "mode": oct(info.st_mode)})
    entries.sort(key=lambda item: item["path"])
    files = [item for item in entries if item["type"] in ("file", "sqlite")]
    special = [item for item in entries if item["type"] not in ("file", "sqlite")]
    result = {
        "files": len(files),
        "bytes": total_bytes,
        "special": len(special),
        "sha256": digest(entries),
    }
    if include_entries:
        result["entries"] = entries
    return result


def backup_sqlite_consistent(source_path, dest_path, isolate_source=False):
    source = Path(source_path)
    dest = Path(dest_path)
    work = None
    try:
        actual = source
        if isolate_source:
            work = Path(tempfile.mkdtemp(prefix="sqlite-backup-work-"))
            actual = work / source.name
            shutil.copy2(source, actual)
            for suffix in ("-wal", "-shm"):
                sidecar = source.with_name(source.name + suffix)
                if sidecar.is_file():
                    shutil.copy2(sidecar, work / sidecar.name)
        src_con = sqlite3.connect(f"file:{actual}?mode=ro", uri=True)
        dst_con = sqlite3.connect(str(dest))
        try:
            src_con.backup(dst_con)
            dst_con.execute("PRAGMA journal_mode=DELETE")
            check = dst_con.execute("PRAGMA integrity_check").fetchone()[0]
        finally:
            dst_con.close()
            src_con.close()
        for suffix in ("-wal", "-shm"):
            sidecar = dest.with_name(dest.name + suffix)
            if sidecar.exists():
                sidecar.unlink()
        return check
    finally:
        if work is not None:
            shutil.rmtree(work, ignore_errors=True)


def prepare_backup_sqlite(backup_root):
    backup = Path(backup_root)
    for path in sorted(backup.rglob("*")):
        if path.is_symlink() or not path.is_file():
            continue
        if path.name.endswith(("-wal", "-shm")):
            base = path.with_name(path.name[:-4])
            if base.is_file() and is_sqlite_file(base):
                path.unlink()
            continue
        if not is_sqlite_file(path):
            continue
        rel = path.relative_to(backup)
        tmp = path.with_name(path.name + ".backup-tmp")
        try:
            check = backup_sqlite_consistent(path, tmp)
        except Exception as exc:
            tmp.unlink(missing_ok=True)
            die(f"SQLite backup failed for {rel}: {exc}")
        if check != "ok":
            tmp.unlink(missing_ok=True)
            die(f"SQLite backup integrity_check failed for {rel}: {check!r}")
        os.replace(tmp, path)
        for suffix in ("-wal", "-shm"):
            sidecar = path.with_name(path.name + suffix)
            if sidecar.exists():
                sidecar.unlink()


def sqlite_backup(source_path, dest_path):
    source = Path(source_path)
    dest = Path(dest_path)
    if not source.is_file() or source.is_symlink():
        die(f"missing SQLite backup source: {source_path}")
    if dest.exists() or dest.is_symlink():
        die(f"SQLite backup destination already exists: {dest_path}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    try:
        check = backup_sqlite_consistent(source, dest, isolate_source=True)
    except Exception as exc:
        dest.unlink(missing_ok=True)
        die(f"SQLite backup failed for {source_path}: {exc}")
    if check != "ok":
        dest.unlink(missing_ok=True)
        die(f"SQLite backup integrity_check failed for {source_path}: {check!r}")
    return check

def registry_rows(db_path):
    try:
        con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        con.row_factory = sqlite3.Row
        con.execute("PRAGMA busy_timeout=5000")
        rows = con.execute(
            "select registry_kind,container_name,session_key,backend_id,image "
            "from sandbox_registry_entries where registry_kind='container' order by container_name"
        ).fetchall()
        con.close()
    except Exception as exc:
        die(f"cannot read sandbox registry from {db_path}: {exc}")
    return [dict(row) for row in rows]


def cmd_workspace_map(args):
    config, cfg_dir = args
    for agent, workspace, host in workspace_rows(load_json(config), cfg_dir):
        print(f"{agent}\t{workspace}\t{host}")


def cmd_capture(args):
    config_path, db_path, cfg_dir, backup_root, openclaw_ver, plugin_ver, openshell_ver, sandbox_tag = args
    config = load_json(config_path)
    routing, delegation, tool_policies, mcp = config_parts(config)
    jobs = jobs_defs(db_path)
    workspaces = {}
    for agent, workspace, host in workspace_rows(config, cfg_dir):
        current = manifest(host)
        if current["special"]:
            die(f"workspace {agent} contains symlinks, special files, or mirror recovery artifacts")
        backup = Path(backup_root) / agent
        if not backup.is_dir() or backup.is_symlink():
            die(f"workspace backup missing for {agent}: {backup}")
        prepare_backup_sqlite(backup)
        copied = manifest(backup)
        if (
            copied["sha256"] != current["sha256"]
            or copied["files"] != current["files"]
            or copied["special"] != current["special"]
        ):
            die(f"workspace backup integrity mismatch for {agent}")
        workspaces[agent] = {
            "config_path": workspace,
            "files": current["files"],
            "bytes": current["bytes"],
            "sha256": current["sha256"],
            "backup": f"workspaces/{agent}",
        }
    baseline = {
        "schema": 1,
        "pins": {
            "openclaw": openclaw_ver,
            "openshellPlugin": plugin_ver,
            "openshell": openshell_ver,
            "agentSandboxImageTag": sandbox_tag,
        },
        "agentRoutingSha256": digest(routing),
        "delegationPolicySha256": digest(delegation),
        "toolPolicySha256": digest(tool_policies),
        "mcpSha256": digest(mcp),
        "scheduledJobsSha256": digest(jobs),
        "scheduledJobCount": len(jobs),
        "scheduledJobIds": sorted(job["job_id"] for job in jobs),
        "workspaces": workspaces,
    }
    print(json.dumps(baseline, indent=2, sort_keys=True))
def cmd_verify_baseline(args):
    baseline_dir, config_path, db_path, cfg_dir = args
    baseline_path = Path(baseline_dir) / "baseline.json"
    if not baseline_path.is_file():
        die(f"missing baseline file: {baseline_path}")
    baseline = load_json(str(baseline_path))
    config = load_json(config_path)
    routing, delegation, tool_policies, mcp = config_parts(config)
    jobs = jobs_defs(db_path)
    checks = [
        ("agent routing", baseline.get("agentRoutingSha256"), digest(routing)),
        ("delegation policies", baseline.get("delegationPolicySha256"), digest(delegation)),
        ("tool policies", baseline.get("toolPolicySha256"), digest(tool_policies)),
        ("MCP definitions", baseline.get("mcpSha256"), digest(mcp)),
        ("scheduled job definitions", baseline.get("scheduledJobsSha256"), digest(jobs)),
    ]
    failed = False
    for label, old, new in checks:
        if old is None:
            print(f"FAIL: baseline missing {label} digest", file=sys.stderr)
            failed = True
        elif old != new:
            print(f"FAIL: {label} changed since baseline", file=sys.stderr)
            failed = True
        else:
            print(f"ok: {label} preserved")
    baseline_workspaces = baseline.get("workspaces", {})
    rows = workspace_rows(config, cfg_dir)
    current_agents = {agent for agent, _, _ in rows}
    if current_agents != set(baseline_workspaces):
        print("FAIL: configured agent workspace set changed since baseline", file=sys.stderr)
        failed = True
    for agent, workspace, host in rows:
        current = manifest(host)
        if current["special"]:
            print(f"FAIL: workspace {agent} contains symlinks or special files", file=sys.stderr)
            failed = True
            continue
        saved = baseline_workspaces.get(agent)
        if not saved:
            continue
        if saved.get("config_path") != workspace:
            print(f"FAIL: workspace path for {agent} changed since baseline", file=sys.stderr)
            failed = True
        if saved.get("sha256") != current["sha256"] or saved.get("files") != current["files"]:
            print(f"FAIL: workspace {agent} files changed since baseline", file=sys.stderr)
            failed = True
            continue
        backup = Path(baseline_dir) / saved.get("backup", f"workspaces/{agent}")
        if not backup.is_dir() or backup.is_symlink():
            print(f"FAIL: workspace backup missing for {agent}: {backup}", file=sys.stderr)
            failed = True
            continue
        copied = manifest(str(backup))
        if copied["sha256"] != current["sha256"] or copied["special"]:
            print(f"FAIL: workspace backup integrity mismatch for {agent}", file=sys.stderr)
            failed = True
            continue
        print(f"ok: workspace {agent} integrity preserved ({current['files']} files, {current['bytes']} bytes)")
    sys.exit(1 if failed else 0)


def cmd_sqlite_backup(args):
    source_path, dest_path = args
    check = sqlite_backup(source_path, dest_path)
    print(f"ok: SQLite-consistent backup {dest_path} (integrity_check={check})")


def cmd_compare_remote(args):
    config_path, cfg_dir, agent_id, remote_root = args
    config = load_json(config_path)
    host = next((h for a, _, h in workspace_rows(config, cfg_dir) if a == agent_id), None)
    if not host:
        die(f"unknown agent id in session key: {agent_id!r}")
    host_manifest = manifest(host, mirror_filter=True, include_entries=True)
    if host_manifest["special"]:
        die(f"host workspace {agent_id} has unresolved special or mirror-recovery entries")
    remote_manifest = manifest(remote_root, mirror_filter=True, include_entries=True)
    if remote_manifest["special"]:
        die(f"remote workspace for {agent_id} has special entries that cannot be verified")
    if host_manifest["sha256"] == remote_manifest["sha256"] and host_manifest["files"] == remote_manifest["files"]:
        print(f"ok: remote mirror matches host workspace for {agent_id} ({host_manifest['files']} files)")
        return
    host_map = {item["path"]: item for item in host_manifest["entries"]}
    remote_map = {item["path"]: item for item in remote_manifest["entries"]}
    diff = sorted(set(host_map) ^ set(remote_map))
    diff += sorted(path for path in set(host_map) & set(remote_map) if host_map[path] != remote_map[path])
    preview = ", ".join(diff[:20]) + (f" (+{len(diff)-20} more)" if len(diff) > 20 else "")
    die(f"outstanding unsynchronized remote workspace changes for {agent_id}: {preview}")


def cmd_check_plugin(args):
    plugin_path, expected_plugin, expected_openclaw = args
    plugin = load_json(plugin_path).get("plugin", {})
    checks = [
        ("packageName", plugin.get("packageName"), "@openclaw/openshell-sandbox"),
        ("packageVersion", plugin.get("packageVersion"), expected_plugin),
        ("version", plugin.get("version"), expected_plugin),
        ("builtWithOpenClawVersion", plugin.get("builtWithOpenClawVersion"), expected_openclaw),
        ("status", plugin.get("status"), "loaded"),
        ("enabled", plugin.get("enabled"), True),
        ("activated", plugin.get("activated"), True),
    ]
    failed = False
    for label, actual, expected in checks:
        if actual != expected:
            print(f"FAIL: plugin runtime {label} = {actual!r} (expected {expected!r})", file=sys.stderr)
            failed = True
    if plugin.get("compat"):
        print(f"FAIL: plugin runtime compatibility warnings present: {plugin.get('compat')!r}", file=sys.stderr)
        failed = True
    if failed:
        sys.exit(1)
    print(f"ok: plugin runtime loaded {plugin.get('packageName')}@{plugin.get('version')} (built {plugin.get('builtWithOpenClawVersion')})")


def load_sandboxes(openclaw_path, openshell_path):
    openclaw = load_json(openclaw_path)
    openshell = load_json(openshell_path)
    containers = openclaw.get("containers")
    sandboxes = openshell.get("sandboxes")
    if sandboxes is None:
        sandboxes = []
    if not isinstance(containers, list):
        die(f"unexpected OpenClaw sandbox list shape: {openclaw_path}")
    if not isinstance(sandboxes, list):
        die(f"unexpected OpenShell sandbox list shape: {openshell_path}")
    return containers, sandboxes


NORMAL_STOPPED_PHASES = {"Stopped", "Completed"}
NORMAL_SUSPENDED_PHASES = {"Suspended", "Suspending"}


def classify_sandbox(sandbox):
    if sandbox is None:
        return "missing", []
    phase = str(sandbox.get("phase") or "Unknown")
    conditions = {
        item.get("type"): item
        for item in (sandbox.get("conditions") or [])
        if isinstance(item, dict)
    }
    ready = conditions.get("Ready") or {}
    admission = (sandbox.get("configuration_admission") or {}).get("state")
    if phase == "Ready":
        errors = []
        if ready.get("status") != "True":
            errors.append(f"Ready condition={ready.get('status')!r}")
        if admission and admission != "accepted":
            errors.append(f"admission={admission!r}")
        return ("failed", errors) if errors else ("ready", [])
    if phase in NORMAL_STOPPED_PHASES or phase in NORMAL_SUSPENDED_PHASES:
        errors = []
        if admission and admission not in ("accepted", ""):
            errors.append(f"admission={admission!r}")
        if errors:
            return "failed", errors
        return ("stopped" if phase in NORMAL_STOPPED_PHASES else "suspended"), []
    return "failed", [f"phase={phase!r}"]


def classify_runtime(container, sandbox, expected_image, registry_image=None):
    reasons = []
    if container.get("backendId") != "openshell":
        return "failed", [f"backend={container.get('backendId')!r}"]
    if container.get("image") != expected_image:
        reasons.append(f"image={container.get('image')!r} != {expected_image!r}")
    if container.get("imageMatch") is not True:
        reasons.append("imageMatch is not true")
    if registry_image is not None and registry_image != expected_image:
        reasons.append(f"registry image={registry_image!r} != {expected_image!r}")
    if sandbox is None:
        if container.get("running") is True:
            return "failed", ["OpenClaw reports running but OpenShell sandbox is missing"]
        if reasons:
            return "incompatible", reasons
        return "pruned", []
    state, errors = classify_sandbox(sandbox)
    if reasons:
        return "incompatible", reasons + ([f"OpenShell state={state}"] if state != "ready" else [])
    if state == "failed":
        return "failed", errors
    if state == "ready":
        if container.get("running") is not True:
            return "failed", ["OpenShell is Ready but OpenClaw reports not running"]
        return "healthy", []
    if state in ("stopped", "suspended"):
        if container.get("running") is True:
            return "failed", [f"OpenClaw reports running while OpenShell phase={sandbox.get('phase')!r}"]
        return state, []
    return "failed", [f"unclassified OpenShell state={state!r}"]


def classify_registry_row(row, sandbox, expected_image):
    reasons = []
    if row.get("image") != expected_image:
        reasons.append(f"image={row.get('image')!r} != {expected_image!r}")
    if row.get("backend_id") != "openshell":
        reasons.append(f"backend={row.get('backend_id')!r}")
    state, errors = classify_sandbox(sandbox)
    if state == "missing":
        state = "missing"
    if reasons:
        return "incompatible", f"{'; '.join(reasons)}; OpenShell state={state}"
    if state == "failed":
        return "failed", "; ".join(errors)
    if state == "missing":
        return "pruned", ""
    if state in ("ready", "stopped", "suspended"):
        return state, ""
    return "failed", f"unclassified OpenShell state={state!r}"


def cmd_check_sandboxes(args):
    openclaw_path, openshell_path, db_path, expected_image = args
    containers, sandboxes = load_sandboxes(openclaw_path, openshell_path)
    registry = {row["container_name"]: row for row in registry_rows(db_path)}
    sandbox_map = {}
    failed = False
    for sandbox in sorted(sandboxes, key=lambda row: str(row.get("name"))):
        name = sandbox.get("name")
        if not name or name in sandbox_map:
            print(f"FAIL: invalid or duplicate OpenShell sandbox name: {name!r}", file=sys.stderr)
            failed = True
            continue
        sandbox_map[name] = sandbox
    seen_names = set()
    seen_sessions = set()
    counts = {"healthy": 0, "stopped": 0, "suspended": 0, "pruned": 0}
    for item in sorted(containers, key=lambda row: str(row.get("containerName"))):
        name = item.get("containerName")
        session = item.get("sessionKey")
        if not name or not session:
            print(f"FAIL: sandbox runtime missing name/session: {item!r}", file=sys.stderr)
            failed = True
            continue
        if name in seen_names:
            print(f"FAIL: duplicate OpenClaw sandbox runtime name: {name}", file=sys.stderr)
            failed = True
        if session in seen_sessions:
            print(f"FAIL: duplicate OpenClaw sandbox session binding: {session}", file=sys.stderr)
            failed = True
        seen_names.add(name)
        seen_sessions.add(session)
        row = registry.get(name)
        if row is None:
            print(f"FAIL: sandbox runtime {name} missing from OpenClaw SQLite registry", file=sys.stderr)
            failed = True
        elif (
            row.get("session_key") != session
            or row.get("backend_id") != item.get("backendId")
            or row.get("image") != item.get("image")
        ):
            print(f"FAIL: sandbox runtime {name} disagrees with OpenClaw SQLite registry", file=sys.stderr)
            failed = True
        category, reasons = classify_runtime(
            item,
            sandbox_map.get(name),
            expected_image,
            row.get("image") if row else None,
        )
        if category in ("failed", "incompatible"):
            print(f"FAIL: sandbox runtime {name} {category}: {'; '.join(reasons)}", file=sys.stderr)
            failed = True
        else:
            counts[category] = counts.get(category, 0) + 1
    extra_registry = sorted(set(registry) - seen_names)
    if extra_registry:
        print(f"FAIL: SQLite registry entries missing from OpenClaw sandbox list: {', '.join(extra_registry)}", file=sys.stderr)
        failed = True
    orphans = sorted(set(sandbox_map) - seen_names)
    if orphans:
        print(f"FAIL: OpenShell sandboxes missing from OpenClaw registry: {', '.join(orphans)}", file=sys.stderr)
        failed = True
    if failed:
        sys.exit(1)
    summary = ", ".join(f"{key}={value}" for key, value in counts.items() if value)
    print(f"ok: sandbox states, registry consistency and image matching ({summary or 'none'})")


def cmd_affected(args):
    db_path, openshell_path, expected_image = args
    openshell = load_json(openshell_path)
    sandboxes = openshell.get("sandboxes")
    if sandboxes is None:
        sandboxes = []
    if not isinstance(sandboxes, list):
        die(f"unexpected OpenShell sandbox list shape: {openshell_path}")
    by_name = {item.get("name"): item for item in sandboxes}
    rows = registry_rows(db_path)
    registered_names = set()
    affected = []
    for row in rows:
        name = row.get("container_name")
        session = row.get("session_key")
        registered_names.add(name)
        if not session:
            die(f"registry entry {name} has no session_key; manual review required")
        sandbox = by_name.get(name)
        category, reason = classify_registry_row(row, sandbox, expected_image)
        if category in ("incompatible", "failed"):
            state = str(sandbox.get("phase")) if sandbox else "missing"
            affected.append((session, name, category, state, reason))
    orphans = sorted(set(by_name) - registered_names)
    if orphans:
        die("OpenShell sandboxes missing from OpenClaw registry (manual review required, refusing recreate): " + ", ".join(str(item) for item in orphans))
    for session, name, category, state, reason in sorted(affected, key=lambda item: item[1]):
        print(f"{session}	{name}	{category}	{state}	{reason}")



def cmd_check_live_config(args):
    config_path, agents_path, mcp_status_path, mcp_doctor_path, automations_path, db_path = args
    config = load_json(config_path)
    config_agents = config.get("agents", {}).get("entries", {})
    config_ids = set(config_agents)
    failed = False

    agents = load_json(agents_path)
    if not isinstance(agents, list):
        die("unexpected agents list shape")
    live_ids = {item.get("id") for item in agents}
    if live_ids != config_ids:
        print(f"FAIL: agents list IDs {sorted(live_ids)} != config {sorted(config_ids)}", file=sys.stderr)
        failed = True
    bindings = config.get("bindings", [])
    unknown = sorted({item.get("agentId") for item in bindings if isinstance(item, dict)} - config_ids)
    if unknown:
        print(f"FAIL: routing bindings reference unknown agents: {unknown}", file=sys.stderr)
        failed = True
    for agent, value in sorted(config_agents.items()):
        tools = value.get("tools") or {}
        a2a = tools.get("agentToAgent")
        sends = a2a.get("send") if isinstance(a2a, dict) else None
        if sends is not None:
            targets = set(sends) if isinstance(sends, list) else set()
            bad = sorted(targets - config_ids)
            if bad:
                print(f"FAIL: agent {agent} agentToAgent targets unknown agents: {bad}", file=sys.stderr)
                failed = True
        subagents = value.get("subagents") or {}
        allow = subagents.get("allowAgents")
        if allow is not None:
            targets = set(allow) if isinstance(allow, list) else set()
            bad = sorted(targets - config_ids)
            if bad:
                print(f"FAIL: agent {agent} subagent targets unknown agents: {bad}", file=sys.stderr)
                failed = True
    if not failed:
        print(f"ok: agent routing and delegation policies ({len(config_ids)} agents, {len(bindings)} bindings)")

    mcp_config = set(config.get("mcp", {}).get("servers", {}))
    status = load_json(mcp_status_path)
    status_servers = status.get("servers", [])
    status_names = {item.get("name") for item in status_servers}
    if status_names != mcp_config:
        print(f"FAIL: MCP status servers {sorted(status_names)} != config {sorted(mcp_config)}", file=sys.stderr)
        failed = True
    for server in status_servers:
        if not server.get("configured") or not server.get("enabled") or not server.get("ok"):
            print(f"FAIL: MCP server {server.get('name')} not available in status: {server!r}", file=sys.stderr)
            failed = True
    doctor = load_json(mcp_doctor_path)
    if doctor.get("ok") is not True:
        print("FAIL: MCP doctor reported static setup problems", file=sys.stderr)
        failed = True
    for server in doctor.get("servers", []):
        if server.get("ok") is not True:
            print(f"FAIL: MCP doctor server {server.get('name')} not ok", file=sys.stderr)
            failed = True
        for issue in server.get("issues", []):
            if issue.get("level") == "error":
                print(f"FAIL: MCP doctor server {server.get('name')} error: {issue.get('message')}", file=sys.stderr)
                failed = True
    if not failed:
        print(f"ok: MCP availability and static config ({len(mcp_config)} servers)")

    automations = load_json(automations_path)
    live_jobs = automations.get("jobs")
    if not isinstance(live_jobs, list):
        die("unexpected automations list shape")
    db_jobs = {job["job_id"]: job for job in jobs_defs(db_path)}
    live_job_ids = [job.get("id") for job in live_jobs]
    if len(live_job_ids) != len(set(live_job_ids)):
        print("FAIL: duplicate scheduled job IDs in gateway list", file=sys.stderr)
        failed = True
    if set(live_job_ids) != set(db_jobs):
        print(f"FAIL: gateway scheduled job IDs {sorted(live_job_ids)} != database {sorted(db_jobs)}", file=sys.stderr)
        failed = True
    fields = ("id", "agentId", "name", "enabled", "schedule", "payload", "sessionTarget", "wakeMode", "delivery", "description")
    for live in live_jobs:
        job_id = live.get("id")
        db_job = db_jobs.get(job_id)
        if not db_job:
            continue
        definition = db_job["definition"]
        for field in fields:
            if live.get(field) != definition.get(field):
                print(f"FAIL: scheduled job {job_id} field {field} differs from stored definition", file=sys.stderr)
                failed = True
        # Plugin-managed jobs (for example Memory Dreaming Promotion) may omit explicit agentId.
        explicit_agent = live.get("agentId")
        declaration_key = live.get("declarationKey") or definition.get("declarationKey")
        if explicit_agent is not None:
            if explicit_agent not in config_ids:
                print(f"FAIL: scheduled job {job_id} targets unknown agent {explicit_agent!r}", file=sys.stderr)
                failed = True
        elif declaration_key:
            effective_agent = live.get("effectiveAgentId")
            if effective_agent is not None and effective_agent not in config_ids:
                print(
                    f"FAIL: scheduled job {job_id} effective agent {effective_agent!r} is not configured",
                    file=sys.stderr,
                )
                failed = True
        else:
            print(f"FAIL: scheduled job {job_id} has no explicit agentId and no declarationKey", file=sys.stderr)
            failed = True
    if not failed:
        print(f"ok: scheduled job definitions ({len(live_jobs)} jobs)")
    sys.exit(1 if failed else 0)


def cmd_check_gateway_sqlite(args):
    json_path, b64_out = args
    data = load_json(json_path)
    if data.get("integrity") != "ok":
        die(f"gateway synthetic SQLite integrity_check failed: {data.get('integrity')!r}")
    if data.get("value") != "workspace-integrity":
        die(f"gateway synthetic SQLite row mismatch: {data.get('value')!r}")
    encoded = data.get("b64")
    if not isinstance(encoded, str) or not encoded:
        die("gateway synthetic SQLite produced no database bytes")
    Path(b64_out).write_text(encoded, encoding="ascii")
    version = data.get("node", "")
    if not re.match(r"^v\d+\.", str(version)):
        die(f"unexpected gateway Node version: {version!r}")
    print(f"ok: gateway Node {version} synthetic SQLite round-trip (bytes={data.get('bytes')})")


def cmd_check_sandbox_sqlite(args):
    sandbox_json, gateway_json = args
    sandbox = load_json(sandbox_json)
    gateway = load_json(gateway_json)
    if sandbox.get("integrity") != "ok":
        die(f"sandbox synthetic SQLite integrity_check failed: {sandbox.get('integrity')!r}")
    if sandbox.get("value") != "workspace-integrity" or sandbox.get("count") != 2:
        die(f"sandbox synthetic SQLite read/write mismatch: {sandbox!r}")
    if sandbox.get("workspaceIntegrity") != "ok":
        die(f"sandbox synthetic workspace write/read integrity failed: {sandbox!r}")
    gateway_major = str(gateway.get("node", "")).split(".")[0]
    sandbox_major = str(sandbox.get("node", "")).split(".")[0]
    if not sandbox_major or gateway_major != sandbox_major:
        die(f"Node major mismatch gateway={gateway.get('node')!r} sandbox={sandbox.get('node')!r}")
    print(
        f"ok: disposable Podman agent-image compatibility probe: Node {sandbox.get('node')} read gateway SQLite "
        f"and synthetic temp workspace file (gateway Node {gateway.get('node')}); "
        "not OpenShell mirror verification"
    )


def cmd_check_live_sqlite(args):
    json_path, = args
    data = load_json(json_path)
    result = data.get("quick_check")
    if result != "ok":
        die(f"read-only OpenClaw SQLite quick_check failed: {result!r}")
    print("ok: OpenClaw state SQLite read-only quick_check")


def cmd_check_health(args):
    health_path, = args
    health = load_json(health_path)
    failed = False
    if health.get("ok") is not True:
        print("FAIL: gateway health is not ok", file=sys.stderr)
        failed = True
    plugins = health.get("plugins", {})
    if plugins.get("errors"):
        print(f"FAIL: gateway plugin errors: {plugins.get('errors')!r}", file=sys.stderr)
        failed = True
    if failed:
        sys.exit(1)
    print("ok: gateway health ok with no plugin errors")


def cmd_check_recreated(args):
    before_path, after_path, db_path, affected_path, expected_image = args
    before = load_json(before_path)
    after = load_json(after_path)
    before_by_name = {item.get("name"): item for item in (before.get("sandboxes") or [])}
    after_by_name = {item.get("name"): item for item in (after.get("sandboxes") or [])}
    affected = {}
    with open(affected_path, encoding="utf-8") as handle:
        for line in handle:
            parts = line.rstrip("\n").split("\t")
            if len(parts) >= 2:
                affected[parts[1]] = parts[0]
    still_present = sorted(set(affected) & set(after_by_name))
    if still_present:
        die(f"affected OpenShell sandboxes still present after recreate: {still_present}")
    expected_removed = set(affected) & set(before_by_name)
    if set(before_by_name) - set(after_by_name) != expected_removed:
        die(
            f"unexpected OpenShell sandbox set change after recreate: "
            f"removed={sorted(set(before_by_name) - set(after_by_name))} expected={sorted(expected_removed)}"
        )
    if set(after_by_name) - set(before_by_name):
        die(f"unexpected new OpenShell sandbox after offline recreate: {sorted(set(after_by_name) - set(before_by_name))}")
    remaining = registry_rows(db_path)
    remaining_sessions = {row["session_key"] for row in remaining}
    left = sorted(set(affected.values()) & remaining_sessions)
    if left:
        die(f"affected session keys still present in OpenClaw registry after recreate: {left}")
    for row in remaining:
        name = row.get("container_name")
        before_state, _ = classify_registry_row(row, before_by_name.get(name), expected_image)
        after_state, after_reason = classify_registry_row(row, after_by_name.get(name), expected_image)
        if after_state in ("failed", "incompatible"):
            die(f"unaffected runtime {name} is not healthy after recreate ({after_state}: {after_reason})")
        if after_state != before_state:
            die(f"unaffected runtime {name} changed state unexpectedly: {before_state} -> {after_state}")
    print(f"ok: recreated only affected runtimes ({len(affected)}); other runtimes unchanged")

COMMANDS = {
    "workspace-map": cmd_workspace_map,
    "capture": cmd_capture,
    "sqlite-backup": cmd_sqlite_backup,
    "compare-remote": cmd_compare_remote,
    "verify-baseline": cmd_verify_baseline,
    "check-plugin": cmd_check_plugin,
    "check-sandboxes": cmd_check_sandboxes,
    "affected": cmd_affected,
    "check-live-config": cmd_check_live_config,
    "check-gateway-sqlite": cmd_check_gateway_sqlite,
    "check-sandbox-sqlite": cmd_check_sandbox_sqlite,
    "check-live-sqlite": cmd_check_live_sqlite,
    "check-health": cmd_check_health,
    "check-recreated": cmd_check_recreated,
}

if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS:
    die("internal helper command missing")
COMMANDS[sys.argv[1]](sys.argv[2:])
PY
)

py_helper() {
  command -v python3 >/dev/null 2>&1 || fail "python3 is required for $MODE"
  python3 -c "$PY_HELPER" "$@"
}

require_gateway_stopped() {
  purpose=$1
  command -v docker >/dev/null 2>&1 || fail "docker is required for $purpose"
  state=$(docker inspect -f '{{.State.Running}}' openclaw-gateway 2>/dev/null || true)
  [ "$state" = "false" ] || fail "$purpose requires openclaw-gateway stopped (current running=${state:-<missing>}); quiesce first"
}

replace_agent_image_in_file() {
  file=$1
  label=$2
  tmp="${file}.tmp.$$"
  cp -p "$file" "$tmp"
  if ! awk -v from="$AGENT_SANDBOX_IMAGE" '
    /^[[:space:]]*"from": "localhost\/openshell-agent-sandbox:/ {
      sub(/"from": "[^"]*"/, "\"from\": \"" from "\"")
      n++
    }
    { print }
    END { if (n != 1) exit 1 }
  ' "$file" > "$tmp"; then
    rm -f "$tmp"
    fail "$label did not contain exactly one OpenShell plugin image field"
  fi
  mv "$tmp" "$file"
}

snapshot_create() {
  snap_dir=$1
  require_gateway_stopped "snapshot/recreate"
  case "$snap_dir" in
    /*) ;;
    *) snap_dir="$REPO_ROOT/$snap_dir" ;;
  esac
  [ -n "$snap_dir" ] || fail "snapshot path is empty"
  [ ! -e "$snap_dir" ] || fail "snapshot path already exists: $snap_dir"
  mkdir -p "$snap_dir/workspaces" "$snap_dir/state" || fail "cannot create snapshot directory: $snap_dir"
  chmod 700 "$snap_dir" "$snap_dir/workspaces" "$snap_dir/state"
  workspace_map="$snap_dir/.workspace-map.tmp"
  if ! py_helper workspace-map "$CONFIG_JSON" "$CONFIG_DIR" > "$workspace_map"; then
    rm -rf "$snap_dir"
    fail "cannot resolve agent workspaces from $CONFIG_JSON"
  fi
  tab=$(printf '\t')
  while IFS="$tab" read -r agent workspace host; do
    [ -n "$agent" ] || continue
    [ -d "$host" ] || { rm -rf "$snap_dir"; fail "workspace directory missing for $agent: $host"; }
    if ! cp -a "$host" "$snap_dir/workspaces/$agent"; then
      rm -rf "$snap_dir"
      fail "failed to copy workspace $agent"
    fi
  done < "$workspace_map"
  rm -f "$workspace_map"
  if ! py_helper sqlite-backup "$STATE_DB" "$snap_dir/state/openclaw.sqlite" >/dev/null; then
    rm -rf "$snap_dir"
    fail "state SQLite backup failed; no snapshot retained"
  fi
  chmod 600 "$snap_dir/state/openclaw.sqlite"
  if ! py_helper capture "$CONFIG_JSON" "$STATE_DB" "$CONFIG_DIR" "$snap_dir/workspaces" \
    "$OPENCLAW_VERSION" "$OPENCLAW_OPENSHELL_PLUGIN_VERSION" "$OPENSHELL_VERSION" "$OPENCLAW_AGENT_SANDBOX_IMAGE_TAG" \
    > "$snap_dir/baseline.json.tmp"; then
    rm -rf "$snap_dir"
    fail "baseline capture failed; no snapshot retained and no recreation performed"
  fi
  mv "$snap_dir/baseline.json.tmp" "$snap_dir/baseline.json"
  chmod 600 "$snap_dir/baseline.json"
  SNAPSHOT_PATH="$snap_dir"
}

if [ "$MODE" = "snapshot" ]; then
  command -v docker >/dev/null 2>&1 || fail "docker is required for $MODE"
  command -v python3 >/dev/null 2>&1 || fail "python3 is required for $MODE"
  SNAP_DIR="${MODE_ARG:-$REPO_ROOT/backups/openclaw-upgrade-baseline-${STAMP}}"
  snapshot_create "$SNAP_DIR"
  echo "snapshot: $SNAPSHOT_PATH"
  exit 0
fi

if [ "$MODE" = "sync" ]; then
  # sync updates version-bound pins in both repositories; quiescent maintenance only.
  require_gateway_stopped "sync"
  [ -n "$PROJECT_PACKAGE" ] || fail "cannot sync without existing @openclaw/openshell-sandbox package project"
  BACKUP_DIR="$REPO_ROOT/backups/openclaw-openshell-sync-${STAMP}"
  [ ! -e "$BACKUP_DIR" ] || BACKUP_DIR="${BACKUP_DIR}-$$"
  mkdir -p "$BACKUP_DIR"
  chmod 700 "$BACKUP_DIR"
  cp -p "$GATEWAY_TOML" "$BACKUP_DIR/gateway.toml"
  cp -p "$CONFIG_JSON" "$BACKUP_DIR/openclaw.json"
  cp -p "$SIBLING_CONFIG_JSON" "$BACKUP_DIR/yohpenclaw-config-openclaw.json"
  chmod 600 "$BACKUP_DIR/gateway.toml" "$BACKUP_DIR/openclaw.json" "$BACKUP_DIR/yohpenclaw-config-openclaw.json"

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

  replace_agent_image_in_file "$CONFIG_JSON" "live openclaw.json"
  replace_agent_image_in_file "$SIBLING_CONFIG_JSON" "sibling yohpenclaw config/openclaw.json"

  echo "synced static image pins in selfhost gateway.toml/live openclaw.json and yohpenclaw config/openclaw.json (backup: $BACKUP_DIR)"
  echo "next: review/commit yohpenclaw config diff, rebuild/recreate images, build/pull Podman sandbox images, and update @openclaw/openshell-sandbox to ${OPENCLAW_OPENSHELL_PLUGIN_VERSION} before running check"
  if ! check_all; then
    echo "static pins updated; runtime/plugin artifacts still differ until the upgrade is applied" >&2
    exit 1
  fi
  exit 0
fi

if [ "$MODE" = "verify" ]; then
  for cmd in docker podman python3; do
    command -v "$cmd" >/dev/null 2>&1 || fail "required command not found: $cmd"
  done
  BASELINE_DIR="$MODE_ARG"
  [ -d "$BASELINE_DIR" ] || fail "baseline snapshot directory not found: $BASELINE_DIR"
  [ -f "$BASELINE_DIR/baseline.json" ] || fail "baseline file missing: $BASELINE_DIR/baseline.json"
  TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/openclaw-verify.XXXXXX")
  trap 'rm -rf "$TMP_DIR"' EXIT HUP INT TERM
  verify_failed=0
  vok() { echo "ok: $*"; }
  vfail() { echo "FAIL: $*" >&2; verify_failed=1; }
  veq() {
    if [ "$2" = "$3" ]; then vok "$1 = $2"; else vfail "$1 = ${2:-<missing>} (expected $3)"; fi
  }
  vcontains() {
    case "$2" in *"$3"*) vok "$1 contains $3" ;; *) vfail "$1 missing '$3'" ;; esac
  }

  if ! check_all; then verify_failed=1; fi
  if docker compose config --quiet >/dev/null 2>&1; then vok "docker compose config"; else vfail "docker compose config invalid"; fi

  oc_state=$(docker inspect -f '{{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' openclaw-gateway 2>/dev/null || true)
  veq "openclaw-gateway state" "$oc_state" "true healthy"
  os_state=$(docker inspect -f '{{.State.Running}}' openshell-gateway 2>/dev/null || true)
  veq "openshell-gateway running" "$os_state" "true"
  oc_image=$(docker inspect -f '{{.Config.Image}}' openclaw-gateway 2>/dev/null || true)
  veq "openclaw-gateway image" "$oc_image" "$OPENCLAW_GATEWAY_IMAGE"
  oc_cid=$(docker inspect -f '{{.Image}}' openclaw-gateway 2>/dev/null || true)
  oc_tid=$(docker image inspect -f '{{.Id}}' "$OPENCLAW_GATEWAY_IMAGE" 2>/dev/null || true)
  veq "openclaw-gateway running image ID matches tag" "$oc_cid" "$oc_tid"
  os_image=$(docker inspect -f '{{.Config.Image}}' openshell-gateway 2>/dev/null || true)
  veq "openshell-gateway image" "$os_image" "$OPENSHELL_GATEWAY_IMAGE"
  os_cid=$(docker inspect -f '{{.Image}}' openshell-gateway 2>/dev/null || true)
  os_tid=$(docker image inspect -f '{{.Id}}' "$OPENSHELL_GATEWAY_IMAGE" 2>/dev/null || true)
  veq "openshell-gateway running image ID matches tag" "$os_cid" "$os_tid"

  oc_version=$(docker exec openclaw-gateway openclaw --version 2>/dev/null | head -n 1 || true)
  case "$oc_version" in
    "OpenClaw ${OPENCLAW_VERSION} "*) vok "OpenClaw version = $oc_version" ;;
    *) vfail "OpenClaw version = ${oc_version:-<missing>} (expected ${OPENCLAW_VERSION})" ;;
  esac
  cli_version=$(docker exec openclaw-gateway /usr/local/bin/openshell-openclaw --version 2>/dev/null | head -n 1 || true)
  veq "OpenShell CLI version" "$cli_version" "openshell ${OPENSHELL_VERSION}"
  gw_version=$(docker exec openshell-gateway /usr/local/bin/openshell-gateway --version 2>/dev/null | head -n 1 || true)
  veq "OpenShell gateway service version" "$gw_version" "openshell-gateway ${OPENSHELL_VERSION}"
  os_status=$(docker exec openclaw-gateway /usr/local/bin/openshell-openclaw status 2>/dev/null || true)
  vcontains "OpenShell gateway status" "$os_status" "Status: Connected"
  vcontains "OpenShell gateway authentication" "$os_status" "Authentication: Authenticated (mTLS transport)"
  vcontains "OpenShell gateway reported version" "$os_status" "Version: ${OPENSHELL_VERSION}"

  if docker exec openclaw-gateway openclaw plugins inspect openshell --runtime --json > "$TMP_DIR/plugin.json" 2>/dev/null; then
    if py_helper check-plugin "$TMP_DIR/plugin.json" "$OPENCLAW_OPENSHELL_PLUGIN_VERSION" "$OPENCLAW_VERSION"; then :; else verify_failed=1; fi
  else
    vfail "plugin runtime inspection failed"
  fi
  if docker exec openclaw-gateway openclaw config validate >/dev/null 2>&1; then vok "openclaw config validate"; else vfail "openclaw config validate failed"; fi
  if docker exec openclaw-gateway openclaw health --json > "$TMP_DIR/health.json" 2>/dev/null; then
    if py_helper check-health "$TMP_DIR/health.json"; then :; else verify_failed=1; fi
  else
    vfail "openclaw health failed"
  fi

  for image in "$AGENT_SANDBOX_IMAGE" "$RESEARCH_IMAGE" "$SANDBOX_RUNTIME_IMAGE" "$SUPERVISOR_IMAGE"; do
    if podman image exists "$image" >/dev/null 2>&1; then vok "sandbox image present: $image"; else vfail "sandbox image missing: $image"; fi
  done

  if docker exec openclaw-gateway openclaw sandbox list --json > "$TMP_DIR/openclaw-sandboxes.json" 2>/dev/null; then
    if docker exec openclaw-gateway /usr/local/bin/openshell-openclaw --workspace openclaw sandbox list -o json > "$TMP_DIR/openshell-sandboxes.json" 2>/dev/null; then
      if py_helper check-sandboxes "$TMP_DIR/openclaw-sandboxes.json" "$TMP_DIR/openshell-sandboxes.json" "$STATE_DB" "$AGENT_SANDBOX_IMAGE"; then :; else verify_failed=1; fi
    else
      vfail "OpenShell sandbox list failed"
    fi
  else
    vfail "OpenClaw sandbox list failed"
  fi

  workspace_map="$TMP_DIR/workspace-map.tsv"
  if py_helper workspace-map "$CONFIG_JSON" "$CONFIG_DIR" > "$workspace_map"; then :; else verify_failed=1; : > "$workspace_map"; fi
  tab=$(printf '\t')
  while IFS="$tab" read -r agent workspace host; do
    [ -n "$agent" ] || continue
    if [ -d "$host" ] && [ ! -L "$host" ]; then vok "host workspace directory: $agent"; else vfail "host workspace missing or symlink: $agent ($host)"; fi
    if docker exec openclaw-gateway test -d "$workspace" 2>/dev/null; then vok "container workspace directory: $agent ($workspace)"; else vfail "container workspace missing: $agent ($workspace)"; fi
  done < "$workspace_map"

  if docker exec openclaw-gateway node -e '
const fs=require("node:fs"), path=require("node:path"), {DatabaseSync}=require("node:sqlite");
const dir=fs.mkdtempSync("/tmp/openclaw-sqlite-check-");
try {
  const file=path.join(dir,"synthetic.sqlite");
  const db=new DatabaseSync(file);
  db.exec("CREATE TABLE check_row(id INTEGER PRIMARY KEY, value TEXT)");
  db.prepare("INSERT INTO check_row(value) VALUES (?)").run("workspace-integrity");
  const row=db.prepare("SELECT value FROM check_row WHERE id=1").get();
  const check=db.prepare("PRAGMA integrity_check").get();
  db.close();
  process.stdout.write(JSON.stringify({node:process.version,value:row.value,integrity:check.integrity_check,bytes:fs.statSync(file).size,b64:fs.readFileSync(file).toString("base64")}));
} finally { fs.rmSync(dir,{recursive:true,force:true}); }
' > "$TMP_DIR/gateway-sqlite.json" 2>/dev/null; then
    if py_helper check-gateway-sqlite "$TMP_DIR/gateway-sqlite.json" "$TMP_DIR/gateway-sqlite.b64"; then :; else verify_failed=1; fi
    if [ -s "$TMP_DIR/gateway-sqlite.b64" ]; then
      if cat "$TMP_DIR/gateway-sqlite.b64" | podman run --rm -i --network none --cap-drop=ALL --security-opt=no-new-privileges --user 1000:1000 --tmpfs /tmp:rw,size=16m,mode=1777 "$AGENT_SANDBOX_IMAGE" node -e '
const fs=require("node:fs"), crypto=require("node:crypto"), {DatabaseSync}=require("node:sqlite");
const encoded=fs.readFileSync(0,"utf8").trim();
const file="/tmp/synthetic.sqlite";
fs.writeFileSync(file,Buffer.from(encoded,"base64"));
const db=new DatabaseSync(file);
const row=db.prepare("SELECT value FROM check_row WHERE id=1").get();
db.prepare("INSERT INTO check_row(value) VALUES (?)").run("sandbox-check");
const check=db.prepare("PRAGMA integrity_check").get();
const count=db.prepare("SELECT count(*) AS count FROM check_row").get().count;
db.close();
const target="/sandbox/workspace/.openclaw-upgrade-synthetic-check";
const payload="openclaw-workspace-integrity";
const expected=crypto.createHash("sha256").update(payload).digest("hex");
fs.writeFileSync(target,payload);
const actual=crypto.createHash("sha256").update(fs.readFileSync(target)).digest("hex");
fs.unlinkSync(target);
process.stdout.write(JSON.stringify({node:process.version,value:row.value,integrity:check.integrity_check,count,workspaceIntegrity:actual===expected?"ok":"fail"}));
' > "$TMP_DIR/sandbox-sqlite.json" 2>"$TMP_DIR/sandbox-sqlite.err"; then
        if py_helper check-sandbox-sqlite "$TMP_DIR/sandbox-sqlite.json" "$TMP_DIR/gateway-sqlite.json"; then :; else verify_failed=1; fi
      else
        vfail "disposable Podman agent-image compatibility probe failed (not OpenShell mirror verification): $(head -n 1 "$TMP_DIR/sandbox-sqlite.err" 2>/dev/null || true)"
      fi
    fi
  else
    vfail "gateway Node/SQLite synthetic check failed"
  fi
  if docker exec openclaw-gateway node -e '
const {DatabaseSync}=require("node:sqlite");
const db=new DatabaseSync("/home/node/.openclaw/state/openclaw.sqlite",{readOnly:true});
const row=db.prepare("PRAGMA quick_check").get();
db.close();
process.stdout.write(JSON.stringify({quick_check:row.quick_check}));
' > "$TMP_DIR/live-sqlite.json" 2>/dev/null; then
    if py_helper check-live-sqlite "$TMP_DIR/live-sqlite.json"; then :; else verify_failed=1; fi
  else
    vfail "read-only OpenClaw SQLite quick_check failed"
  fi

  if docker exec openclaw-gateway openclaw agents list --json --bindings > "$TMP_DIR/agents.json" 2>/dev/null; then :; else vfail "openclaw agents list failed"; fi
  if docker exec openclaw-gateway openclaw mcp status --json > "$TMP_DIR/mcp-status.json" 2>/dev/null; then :; else vfail "openclaw mcp status failed"; fi
  if docker exec openclaw-gateway openclaw mcp doctor --json > "$TMP_DIR/mcp-doctor.json" 2>/dev/null; then :; else vfail "openclaw mcp doctor failed"; fi
  if docker exec openclaw-gateway openclaw automations list --json > "$TMP_DIR/automations.json" 2>/dev/null; then :; else vfail "openclaw automations list failed"; fi
  if [ -s "$TMP_DIR/agents.json" ] && [ -s "$TMP_DIR/mcp-status.json" ] && [ -s "$TMP_DIR/mcp-doctor.json" ] && [ -s "$TMP_DIR/automations.json" ]; then
    if py_helper check-live-config "$CONFIG_JSON" "$TMP_DIR/agents.json" "$TMP_DIR/mcp-status.json" "$TMP_DIR/mcp-doctor.json" "$TMP_DIR/automations.json" "$STATE_DB"; then :; else verify_failed=1; fi
  fi

  if py_helper verify-baseline "$BASELINE_DIR" "$CONFIG_JSON" "$STATE_DB" "$CONFIG_DIR"; then :; else verify_failed=1; fi

  if [ "$verify_failed" -ne 0 ]; then
    echo "FAIL-CLOSED: post-upgrade verification failed; do not run agent turns, jobs, or sandbox recreation until resolved." >&2
    echo "Recovery: preserve backups/state, follow openshell/README.md rollback guidance, restore only backed-up pins/config/images/plugin, then re-verify." >&2
    exit 1
  fi
  echo "verify passed: versions, sandbox states/registry, workspaces, disposable Podman image probe (not OpenShell mirror verification), routing/delegation/MCP/jobs, and baseline preservation"
  exit 0
fi

# recreate mode
for cmd in docker podman python3; do
  command -v "$cmd" >/dev/null 2>&1 || fail "required command not found: $cmd"
done
require_gateway_stopped "recreate"
if ! check_all; then fail "static version/config alignment failed; refusing recreate"; fi
docker image inspect "$OPENCLAW_GATEWAY_IMAGE" >/dev/null 2>&1 || fail "OpenClaw gateway image missing: $OPENCLAW_GATEWAY_IMAGE"
podman image exists "$AGENT_SANDBOX_IMAGE" >/dev/null 2>&1 || fail "agent sandbox image missing: $AGENT_SANDBOX_IMAGE"
REMOTE_WORKSPACE_DIR=$(sed -n 's/^[[:space:]]*"remoteWorkspaceDir": "\([^"]*\)".*/\1/p' "$CONFIG_JSON" | head -n 1)
case "$REMOTE_WORKSPACE_DIR" in
  /sandbox/*) ;;
  *) fail "missing or unsupported remoteWorkspaceDir in $CONFIG_JSON: ${REMOTE_WORKSPACE_DIR:-<missing>}" ;;
esac
TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/openclaw-recreate.XXXXXX")
DOWNLOAD_ROOT=""
trap 'rm -rf "$TMP_DIR" ${DOWNLOAD_ROOT:+"$DOWNLOAD_ROOT"}' EXIT HUP INT TERM

if ! docker compose run --rm --no-deps --entrypoint /usr/local/bin/openshell-openclaw openclaw-gateway \
  --workspace openclaw sandbox list -o json > "$TMP_DIR/openshell-before.json" 2>"$TMP_DIR/openshell.err"; then
  fail "cannot list OpenShell sandboxes while offline: $(head -n 1 "$TMP_DIR/openshell.err" 2>/dev/null || true)"
fi
if ! py_helper affected "$STATE_DB" "$TMP_DIR/openshell-before.json" "$AGENT_SANDBOX_IMAGE" > "$TMP_DIR/affected.tsv"; then
  fail "cannot determine affected sandbox runtimes; refusing recreate"
fi
affected_count=$(wc -l < "$TMP_DIR/affected.tsv" | tr -d ' ')
if [ "$affected_count" -eq 0 ]; then
  echo "no incompatible or failed sandbox runtimes; normally stopped/suspended/pruned runtimes are left untouched"
  exit 0
fi
awk -F '\t' '{printf "affected: %s (%s; state=%s) %s: %s\n", $2, $3, $4, $1, $5}' "$TMP_DIR/affected.tsv"
if [ "$MODE_ARG" = "--dry-run" ]; then
  echo "dry-run: no remote sync check, snapshot, or recreation performed"
  exit 0
fi

# Refuse to recreate if a preserved remote workspace cannot be verified as synchronized.
# The download target must live inside the already-mounted config directory so the
# one-shot container and host compare the same files without adding a host mount.
[ -d "$CONFIG_DIR/tmp" ] && [ ! -L "$CONFIG_DIR/tmp" ] || fail "config tmp directory missing or symlink: $CONFIG_DIR/tmp"
DOWNLOAD_ROOT=$(mktemp -d "$CONFIG_DIR/tmp/openclaw-recreate-download.XXXXXX")
download_mount_subpath=${DOWNLOAD_ROOT#"$CONFIG_DIR"}
tab=$(printf '\t')
while IFS="$tab" read -r session_key container_name category state reason; do
  [ -n "$container_name" ] || continue
  [ "$state" = "missing" ] && continue
  case "$container_name" in
    */*|'') fail "unsafe sandbox container name: $container_name" ;;
  esac
  remote_dir="$DOWNLOAD_ROOT/$container_name"
  container_remote_dir="/home/node/.openclaw${download_mount_subpath}/$container_name"
  mkdir -p "$remote_dir"
  if ! docker compose run --rm --no-deps --entrypoint /usr/local/bin/openshell-openclaw openclaw-gateway \
    --workspace openclaw sandbox download "$container_name" "$REMOTE_WORKSPACE_DIR" "$container_remote_dir" \
    >/dev/null 2>"$TMP_DIR/download-$container_name.err"; then
    fail "refusing recreate of $container_name: cannot verify remote workspace sync (state=$state): $(head -n 1 "$TMP_DIR/download-$container_name.err" 2>/dev/null || true); export or reconcile remote work before recreating"
  fi
  case "$session_key" in
    agent:*:*) agent_id=${session_key#agent:}; agent_id=${agent_id%%:*} ;;
    *) fail "cannot derive agent id from session key: $session_key" ;;
  esac
  if ! py_helper compare-remote "$CONFIG_JSON" "$CONFIG_DIR" "$agent_id" "$remote_dir"; then
    fail "refusing recreate of $container_name: remote workspace has mismatched or unsynchronized changes; reconcile or download remote work first"
  fi
done < "$TMP_DIR/affected.tsv"

SNAP_DIR="$REPO_ROOT/backups/openclaw-pre-recreate-${STAMP}"
snapshot_create "$SNAP_DIR"
tab=$(printf '\t')
while IFS="$tab" read -r session_key container_name category state reason; do
  [ -n "$session_key" ] || continue
  echo "recreating session sandbox: $container_name ($category; $reason)"
  if ! docker compose run --rm --no-deps --entrypoint /usr/local/bin/openclaw openclaw-gateway \
    sandbox recreate --session "$session_key" --force; then
    fail "sandbox recreate failed for $container_name; review snapshot $SNAPSHOT_PATH and follow rollback guidance (do not use --all or manual OpenShell delete)"
  fi
done < "$TMP_DIR/affected.tsv"

if ! docker compose run --rm --no-deps --entrypoint /usr/local/bin/openshell-openclaw openclaw-gateway \
  --workspace openclaw sandbox list -o json > "$TMP_DIR/openshell-after.json" 2>"$TMP_DIR/openshell-after.err"; then
  fail "cannot verify OpenShell state after recreate; snapshot $SNAPSHOT_PATH retained"
fi
if ! py_helper check-recreated "$TMP_DIR/openshell-before.json" "$TMP_DIR/openshell-after.json" "$STATE_DB" "$TMP_DIR/affected.tsv" "$AGENT_SANDBOX_IMAGE"; then
  fail "post-recreate registry/state check failed; snapshot $SNAPSHOT_PATH retained"
fi
echo "recreated only incompatible/failed session sandboxes: $affected_count"
echo "snapshot: $SNAPSHOT_PATH"
echo "next: docker compose start openclaw-gateway; wait for healthy; scripts/upgrade-openclaw-openshell.sh verify $SNAPSHOT_PATH"
