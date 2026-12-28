# Trusted Librarian wrapper staging

This directory contains **staged, unapplied** hardened replacements for the
three existing Librarian Obsidian wrappers and their deployment/rollback
instructions. Nothing here has been copied over the live wrappers, mounted
into `openclaw-gateway`, applied to `openclaw.json`, or activated in a
sandbox. The live vault, skills, MCP servers, scheduled jobs, audit files and
existing sandboxes were not changed.

## Staged components

| Path | Purpose |
| --- | --- |
| `bin/obsidian-study` | Immutable launcher; preserves `/home/node/.config/bin/obsidian-study` invocation path and study-only scope. |
| `bin/obsidian-research` | Immutable launcher; preserves research-only scope and provides study-parity reliability, `hash`, receipts and audit. |
| `bin/obsidian-cli-research` | Immutable launcher; preserves read-only Obsidian CLI interface, strict output validation and path filtering. |
| `lib/obsidian_broker.py` | Shared hardened broker: lexical fixed-root authorization with directory-fd `O_NOFOLLOW` traversal and root-identity checks, `O_NONBLOCK` special-file rejection, bounded reads, atomic create/replace, mutation locks, receipts, audit metadata/parent-chain checks, explicit post-commit audit-failure handling, and bounded strict-output CLI execution. |
| `activation/librarian.activation.patch.json5` | Unapplied Librarian-only sandbox/tool-policy activation patch (OpenShell, five-tool allowlist `edit/exec/ls/read/write`, Gateway exec allowlist, `workspaceOnly`, elevated disabled). |
| `activation/librarian.activation.rollback.json5` | Exact unapplied rollback patch for the activation patch. |
| `activation/validation-summary.json` | Machine-readable staging and validation evidence. |
| `openclaw.yml.librarian-mount.patch` | Unapplied Compose patch adding the read-only trusted tree mount and three per-file read-only wrapper mounts; never mounts over the `/home/node/.config/bin` directory, so unrelated helpers such as `openalex` remain visible. |
| `tools/validate_exec_approvals.py` | Structural exec-approval validator: exact three Librarian allowlist entries/IDs, no `argPattern`/`source`/wildcards/extra grants, exact effective allowlist/off/gateway policy, and Librarian config policy/skills check. |
| `tests/test_obsidian_wrappers.py` | Isolated synthetic security, compatibility, bounded-execution, concurrency, integrity and approvals-validator tests. |
| `LIBRARIAN-DEPLOYMENT.md` | Exact future deployment, scheduler-aware maintenance gates, mandatory synthetic runtime acceptance (including actual Main/Research delegation), verification and exact rollback procedure. |
| `PHASE6A5B-REPORT.md` | Assessment, corrective findings, evidence and limitations. |

## Security model

- The vault and live audit state remain on the **Gateway host**. Nothing from
  the vault is copied into an OpenShell workspace mirror.
- The wrapper launchers run with absolute `/usr/bin/python3 -I`, load only a
  fixed absolute library path, verify the library SHA-256, and use no
  `PYTHONPATH`, user-site, current-directory or writable-module resolution.
- Production invocation remains exactly:
  - `/home/node/.config/bin/obsidian-study`
  - `/home/node/.config/bin/obsidian-research`
  - `/home/node/.config/bin/obsidian-cli-research`
- Future Compose deployment mounts the trusted tree read-only at
  `/opt/openclaw-trusted/librarian` and mounts each launcher individually
  read-only onto its existing `/home/node/.config/bin/obsidian-*` path.
  Existing exec-approval allowlist patterns do not change, and unrelated
  `.config/bin` helpers (such as `openalex`) are not hidden.
- Scope roots are authorized lexically against fixed configured vault/root
  paths, then opened from `/` using directory-fd `O_NOFOLLOW` traversal with
  recorded vault/root inode identities; a symlinked root or post-resolution
  root replacement is rejected. `os.path.realpath` is not used to authorize
  roots.
- All note/audit/lock opens include `O_NONBLOCK` and verify regular,
  single-link files, so FIFOs/special files cannot block or be read. Audit
  directory/files enforce exact ownership/mode and a non-writable parent chain.
- CLI subprocesses use a fixed absolute path, dedicated process group,
  bounded stdout/stderr reads, timeout/group termination, strict exit-code
  checks, minimal environment and strict UTF-8/structured-output parsing.
  Malformed paths, unstructured/error lines, aggregate output and malformed
  responses are rejected; out-of-scope results are hidden without disclosing a
  count.
- Audit and lock storage is prepared at host-only
  `openclaw/.openclaw/librarian-audit` → `/home/node/.openclaw/librarian-audit`.
  It is not mounted into any sandbox or workspace mirror. An audit append
  failure after a verified note commit preserves the committed data, prints
  the exact receipt and a distinct `audit_failed` do-not-retry message, and
  exits 8 so callers cannot mistake it for a normal success or safely retry an
  append.

## Validation

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -B \
  openclaw/trusted/librarian/tests/test_obsidian_wrappers.py
```

The tests create only temporary synthetic vault/audit fixtures and an isolated
temporary validator fixture. Do not run production deployment commands without
separate explicit approval.
