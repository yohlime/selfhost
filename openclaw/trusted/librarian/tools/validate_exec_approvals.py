#!/usr/bin/env python3
"""Structural validator for the staged Librarian exec-approvals gate.

Usage:
  validate_exec_approvals.py <approvals-get--json-file> [--config openclaw.json]

This is deliberately an exact-shape check rather than a substring search:
- the approvals snapshot must be the file-backed redacted `approvals get --json`
  payload with an exact `effectivePolicy` scope for `agent:librarian`;
- Librarian's allowlist must contain exactly the existing three wrapper
  patterns with their existing IDs and no `argPattern`/`source`/extra fields;
- no wildcard, default, host-default, or unrelated allowlist entries may
  broaden host execution;
- the existing single `research` openalex allowlist entry remains;
- no MCP tool grants or agent-level overrides are present in the approvals file.

It never prints paths to secrets or writes any state.
"""

from __future__ import annotations

import argparse
import json
import sys

EXPECTED_LIBRARIAN_ENTRIES = {
    "/home/node/.config/bin/obsidian-study": "7cd5c764-19da-4b15-bf1e-ec77fd3d9e5e",
    "/home/node/.config/bin/obsidian-research": "81490bde-7344-410e-8091-a061c6458068",
    "/home/node/.config/bin/obsidian-cli-research": "a11a2229-6bda-4cda-99fd-03071ce9857b",
}
EXPECTED_RESEARCH_PATTERN = "/home/node/.config/bin/openalex"
ENTRY_KEYS = {
    "pattern",
    "id",
    "lastUsedAt",
    "lastUsedCommand",
    "lastResolvedPath",
}
EXPECTED_TOP_LEVEL_KEYS = {
    "path",
    "exists",
    "hash",
    "file",
    "effectivePolicy",
    "resolvedDefaults",
}
EXPECTED_RESOLVED_DEFAULTS = {
    "security": "full",
    "ask": "off",
    "askFallback": "deny",
    "autoAllowSkills": False,
}
EXPECTED_LIBRARIAN_SCOPE = {
    "scopeLabel": "agent:librarian",
    "configPath": "agents.entries.librarian.tools.exec",
    "agentId": "librarian",
    "host": {
        "requested": "gateway",
        "requestedSource": "agents.entries.librarian.tools.exec.host",
    },
    "mode": {
        "requested": "allowlist",
        "requestedSource": "agents.entries.librarian.tools.exec.mode",
        "effective": "allowlist",
        "note": "requested mode applies",
    },
    "security": {
        "requested": "allowlist",
        "requestedSource": "agents.entries.librarian.tools.exec.mode",
        "host": "allowlist",
        "hostSource": "inherits requested tool policy",
        "effective": "allowlist",
        "note": "requested security applies",
    },
    "ask": {
        "requested": "off",
        "requestedSource": "agents.entries.librarian.tools.exec.mode",
        "host": "off",
        "hostSource": "inherits requested tool policy",
        "effective": "off",
        "note": "requested ask applies",
    },
    "askFallback": {
        "effective": "deny",
        "source": "OpenClaw default (deny)",
    },
    "allowedDecisions": ["allow-once", "allow-always", "deny"],
}


class ValidationError(Exception):
    pass


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ValidationError(message)


def _validate_entry(
    entry: object,
    label: str,
    *,
    expected_pattern: str | None = None,
    expected_id: str | None = None,
) -> str:
    _require(isinstance(entry, dict), f"{label}: entry must be an object")
    keys = set(entry)
    extra = keys - ENTRY_KEYS
    _require(not extra, f"{label}: forbidden entry fields: {sorted(extra)}")
    _require("pattern" in entry and isinstance(entry["pattern"], str), f"{label}: pattern missing")
    _require("id" in entry and isinstance(entry["id"], str) and entry["id"], f"{label}: id missing")
    pattern = entry["pattern"]
    if expected_pattern is not None:
        _require(pattern == expected_pattern, f"{label}: unexpected allowlist pattern")
    if expected_id is not None:
        _require(entry["id"] == expected_id, f"{label}: allowlist id changed")
    if "lastUsedAt" in entry:
        _require(
            isinstance(entry["lastUsedAt"], int)
            and not isinstance(entry["lastUsedAt"], bool)
            and entry["lastUsedAt"] >= 0,
            f"{label}: lastUsedAt must be a non-negative integer when present",
        )
    if "lastUsedCommand" in entry:
        _require(
            isinstance(entry["lastUsedCommand"], str) and bool(entry["lastUsedCommand"]),
            f"{label}: lastUsedCommand must be a non-empty string when present",
        )
    if "lastResolvedPath" in entry:
        _require(
            isinstance(entry["lastResolvedPath"], str)
            and entry["lastResolvedPath"] == pattern,
            f"{label}: lastResolvedPath must match the exact allowlist pattern",
        )
    return pattern


def validate_approvals_snapshot(data: object) -> dict[str, object]:
    _require(isinstance(data, dict), "approvals snapshot must be a JSON object")
    extra_top = set(data) - EXPECTED_TOP_LEVEL_KEYS
    _require(not extra_top, f"approvals snapshot has unexpected fields: {sorted(extra_top)}")
    _require("enabled" not in data and "rules" not in data, "host-native approvals are not accepted")
    for key in ("path", "exists", "hash", "file", "effectivePolicy"):
        _require(key in data, f"approvals snapshot missing field: {key}")
    _require(isinstance(data["path"], str) and bool(data["path"]), "approvals path invalid")
    _require(data["exists"] is True, "approvals snapshot must be an existing stored policy")
    _require(isinstance(data["hash"], str) and bool(data["hash"]), "approvals hash invalid")
    if "resolvedDefaults" in data:
        _require(
            data["resolvedDefaults"] == EXPECTED_RESOLVED_DEFAULTS,
            "resolvedDefaults differ from the staged baseline",
        )

    file = data["file"]
    _require(isinstance(file, dict), "file must be an object")
    file_keys = set(file)
    _require(
        file_keys <= {"version", "defaults", "agents", "socket"},
        f"file has unexpected fields: {sorted(file_keys - {'version', 'defaults', 'agents', 'socket'})}",
    )
    _require(file.get("version") == 1, "approvals file version must be 1")
    _require(file.get("defaults") == {}, "approvals file defaults must remain empty")
    if "socket" in file:
        socket = file["socket"]
        _require(isinstance(socket, dict), "approvals file socket must be an object")
        _require(set(socket) <= {"path"}, "socket credentials/tokens must not be stored in the snapshot")
        if "path" in socket:
            _require(isinstance(socket["path"], str) and bool(socket["path"]), "socket path invalid")
    agents = file.get("agents")
    _require(isinstance(agents, dict), "approvals file agents must be an object")
    _require(
        set(agents) == {"librarian", "research"},
        "approvals file must contain only the existing librarian and research agents",
    )

    seen_librarian: dict[str, str] = {}
    for agent_id, expected_count in (("librarian", 3), ("research", 1)):
        agent = agents[agent_id]
        _require(isinstance(agent, dict), f"agent {agent_id} must be an object")
        _require(
            set(agent) <= {"allowlist"},
            f"agent {agent_id} has forbidden policy/override fields: {sorted(set(agent) - {'allowlist'})}",
        )
        allowlist = agent.get("allowlist")
        _require(isinstance(allowlist, list), f"agent {agent_id} allowlist must be a list")
        _require(
            len(allowlist) == expected_count,
            f"agent {agent_id} allowlist must contain exactly {expected_count} entries",
        )
        if agent_id == "librarian":
            patterns: list[str] = []
            ids: list[str] = []
            for index, entry in enumerate(allowlist):
                _require(isinstance(entry, dict), f"librarian entry {index} must be an object")
                pattern = entry.get("pattern")
                entry_id = entry.get("id")
                if pattern not in EXPECTED_LIBRARIAN_ENTRIES:
                    raise ValidationError(
                        f"librarian entry {index} has an unexpected allowlist pattern"
                    )
                _validate_entry(
                    entry,
                    f"librarian entry {index}",
                    expected_pattern=pattern,
                    expected_id=EXPECTED_LIBRARIAN_ENTRIES[pattern],
                )
                patterns.append(pattern)
                ids.append(entry_id)
            _require(
                len(set(patterns)) == 3 and set(patterns) == set(EXPECTED_LIBRARIAN_ENTRIES),
                "librarian allowlist must contain each of the three wrapper patterns once",
            )
            _require(
                len(set(ids)) == 3 and set(ids) == set(EXPECTED_LIBRARIAN_ENTRIES.values()),
                "librarian allowlist ids must remain the three existing ids",
            )
            seen_librarian = dict(zip(patterns, ids))
        else:
            for index, entry in enumerate(allowlist):
                _validate_entry(
                    entry,
                    f"research entry {index}",
                    expected_pattern=EXPECTED_RESEARCH_PATTERN,
                )

    effective = data["effectivePolicy"]
    _require(isinstance(effective, dict), "effectivePolicy must be an object")
    _require(
        set(effective) == {"scopes", "note"},
        f"effectivePolicy has unexpected fields: {sorted(set(effective) - {'scopes', 'note'})}",
    )
    scopes = effective["scopes"]
    _require(isinstance(scopes, list), "effectivePolicy.scopes must be a list")
    _require(isinstance(effective["note"], str) and bool(effective["note"]), "effectivePolicy.note missing")
    librarian_scopes = [
        scope
        for scope in scopes
        if isinstance(scope, dict) and scope.get("scopeLabel") == "agent:librarian"
    ]
    _require(len(librarian_scopes) == 1, "effectivePolicy must contain exactly one agent:librarian scope")
    _require(
        librarian_scopes[0] == EXPECTED_LIBRARIAN_SCOPE,
        "effectivePolicy agent:librarian scope differs from the required allowlist/off/gateway policy",
    )
    return {
        "ok": True,
        "librarian_allowlist_entries": len(seen_librarian),
        "effective_host": EXPECTED_LIBRARIAN_SCOPE["host"]["requested"],
        "effective_security": EXPECTED_LIBRARIAN_SCOPE["security"]["effective"],
        "effective_ask": EXPECTED_LIBRARIAN_SCOPE["ask"]["effective"],
        "effective_ask_fallback": EXPECTED_LIBRARIAN_SCOPE["askFallback"]["effective"],
    }


def validate_config(config: object) -> None:
    _require(isinstance(config, dict), "config must be an object")
    agents = config.get("agents")
    _require(isinstance(agents, dict), "config.agents missing")
    entries = agents.get("entries")
    _require(isinstance(entries, dict), "config.agents.entries missing")
    librarian = entries.get("librarian")
    _require(isinstance(librarian, dict), "config.agents.entries.librarian missing")
    _require(librarian.get("skills") == [], "Librarian must retain zero model-visible skills")
    tools = librarian.get("tools")
    _require(isinstance(tools, dict), "Librarian tools policy missing")
    _require(
        tools.get("exec") == {"mode": "allowlist", "host": "gateway"},
        "Librarian tools.exec must be exactly mode=allowlist host=gateway",
    )
    _require(
        tools.get("elevated") in (None, {"enabled": False}),
        "Librarian elevated execution must be absent or explicitly disabled",
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("approvals_json", help="File containing openclaw approvals get --json output")
    parser.add_argument("--config", help="Optional openclaw.json to verify Librarian config policy")
    args = parser.parse_args(argv)
    try:
        with open(args.approvals_json, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        summary = validate_approvals_snapshot(data)
        if args.config:
            with open(args.config, "r", encoding="utf-8") as handle:
                config = json.load(handle)
            validate_config(config)
            summary["config_ok"] = True
        print(json.dumps(summary, sort_keys=True, separators=(",", ":")))
        return 0
    except (OSError, ValueError, ValidationError) as exc:
        sys.stderr.write(f"exec approvals validation failed: {exc}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
