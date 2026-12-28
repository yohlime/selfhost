# Trusted availability evaluator (Phase 6A.2)

This directory is the operator-controlled home for scheduled availability
gating. It is mounted read-only into `openclaw-gateway` as
`/opt/openclaw-trusted/availability` by the separately staged diff
`../openclaw.yml.mount.patch`.

The trusted evaluator is split from agent-writable workspace code:

- **Trusted, read-only mount:** evaluator code and authoritative holiday data.
- **Agent-writable workspace, data only:** finite vacation/OOO/focus overrides.
- **Agent-writable workspace, not a production trigger dependency:** the
  existing Main `scripts/availability.mjs` and workspace holiday copy remain
  untouched for local status and rollback, but migrated triggers must not call
  them.

Nothing in this directory deploys itself or changes live OpenClaw config,
jobs, state, workspaces, or override files.

## Files

| File | Purpose |
| --- | --- |
| `availability.mjs` | Production CLI and validated fixture-export functions. |
| `holidays-ph.json` | Byte-identical copy of the current authoritative PH national holiday data. |
| `trigger-work-nudge.mjs` | Static scheduler condition script for Research idea spark and paper scout (`--check work`). |
| `trigger-briefing-window.mjs` | Static scheduler condition script for the Chief of Staff morning briefing trial (`--check window --from 2027-01-04 --to 2027-01-08`). |
| `tests/availability.test.mjs` | Node test suite: policy, strict parsing, file safety, races, workspace tampering, and legacy parity. |

Proposed trigger diffs, a machine-readable job manifest, the mount patch, and
the deployment/rollback report are in `openclaw/trusted/` (see
`openclaw/trusted/PHASE6A2-REPORT.md`).

## Production contract

The production entrypoint (`main()`) calls the non-exported
`loadProductionDocuments()` with only these constants:

| Role | Fixed path |
| --- | --- |
| Trusted directory | `/opt/openclaw-trusted/availability` |
| Holidays | `/opt/openclaw-trusted/availability/holidays-ph.json` |
| Mutable overrides directory | `/home/node/.openclaw/workspace/scripts` |
| Mutable overrides | `/home/node/.openclaw/workspace/scripts/availability-overrides.json` |

It reads no environment variable (including `AVAILABILITY_BASE`), no path from
CLI arguments, and no workspace executable or workspace holiday copy. Fixture
injection is a separate explicit API, `loadAvailabilityFixture({ ... })`, used
only by tests; it requires all four explicit path/root values.

Supported deterministic checks:

```sh
node /opt/openclaw-trusted/availability/availability.mjs [--at <ISO>]
node /opt/openclaw-trusted/availability/availability.mjs --at <ISO> --check work
node /opt/openclaw-trusted/availability/availability.mjs --at <ISO> --check window --from 2027-01-04 --to 2027-01-08
```

`--write` remains rejected with exit code 2 and a message that caches are not
published. No cache is read or written. Unknown evaluation flags do not select
paths or commands.

### Preserved policy

The returned `openclaw.availability.v1` object and check output preserve the
previous evaluator for valid authoritative inputs:

- Timezone `Asia/Manila`; quiet hours are 22:00–07:00 with 07:00 allowed.
- Precedence: active finite override, national holiday, weekend, quiet hours,
  `available`. `workday` is `!weekend && !holiday`; `statusFor` requires
  `user_available && workday && !quiet_hours`.
- Window check requires the Manila date inside the inclusive `from`/`to`
  range, `user_available`, and outside quiet hours. The window gate itself
  does not require `workday` (unchanged).
- `personal_continue: true`; override expiry is date-based; an override is
  active through `end_inclusive` and inactive from the next Manila date.
- An unlisted holiday year has no verified source and fails closed: its
  provenance throw is caught by the CLI, which exits 2 without emitting status.
  Triggers treat non-zero/`status !== "completed"` as `fire: false`.
- Output fields remain `schema`, `as_of`, `tz`, `status`, `reason`,
  `user_available`, `override`, `workday`, `holiday`, `quiet_hours`,
  `personal_continue`, `uncertainty`, and `holidays_provenance`.

The CLI has no network/LLM calls, dynamic imports, child-process execution,
environment-derived paths, shell command assembly, or file writes. The
scheduler trigger scripts invoke only the fixed trusted evaluator path with
static arguments; override text is never interpolated into a command.

## Authoritative override and holiday validation

Both JSON files are parsed by a strict parser that rejects duplicate object
keys, trailing data, invalid JSON, non-UTF-8 bytes, a UTF-8 BOM, non-finite
numbers, excessive nesting, and raw control characters. Schema validation then
requires exact fields and valid types.

Overrides (`availability-overrides.v1`) must contain:

- Top-level keys exactly `schema`, `tz`, `overrides`; `tz` must be `Asia/Manila`.
- Each override's exact required keys `id`, `type`, `start`, `end_inclusive`,
  `expires_at`, `source`, `created_at`; optional keys only `start_note`, `note`.
- `id` matches `[A-Za-z0-9][A-Za-z0-9._-]{0,79}`, is unique, and does not
  contain path/shell metacharacters.
- `type` is one of `vacation`, `ooo`, `focus`.
- `start` is `null` or a real canonical `YYYY-MM-DD`; `start <= end_inclusive`;
  `end_inclusive` is a real canonical date. Invalid calendar dates such as
  February 30 are rejected.
- `expires_at` exactly equals `end_inclusive + 1 day` at
  `T00:00:00+08:00`.
- `source` is non-empty text; optional `note` and `start_note` are strings;
  `created_at` is an ISO timestamp with a timezone offset and valid date/time.
- Override date intervals do not overlap (and duplicate IDs are rejected).
  Since active lookups are exclusive, the original first-match behavior is
  preserved for every valid document.

Holidays (`ph-national-holidays.v1`) require top-level `schema`, `provenance`,
and `holidays`; valid calendar dates belonging to their own year; no duplicate
or overlapping regular/special dates; a matching provenance entry for every
holiday year; and valid `source`, `url`, and `verified_at` provenance fields.
The live file is copied byte-identically.

### Bounded, fail-closed file reads

Both files are read as untrusted bytes from fixed locations:

- The parent path must contain only real directories (no symlink component).
- The target must be a regular file: missing files, symlinks, directories,
  FIFOs/devices/sockets, and hard-linked files (`nlink > 1`) are rejected.
- The parent directory is opened with `O_DIRECTORY | O_NOFOLLOW`, pinned by
  descriptor, and the file is opened through `/proc/self/fd/<dirfd>/<name>`
  with `O_NOFOLLOW | O_NONBLOCK` on Linux. `/proc` absence fails closed.
- Size is capped at 64 KiB based on `fstat` and during streaming reads (never
  an unbounded `readFileSync`).
- File type, link count, and the parent directory chain are rechecked after
  reading. Any validation/open/read/parse error makes the CLI exit 2 with a
  JSON error on stderr and no status on stdout. Trigger scripts return
  `fire: false`.

Atomic rename by the existing override helper yields either a complete old or
complete new document. A partial in-place write is rejected as malformed
rather than falling back to an old cached status. Override text is handled
only as data, never evaluated or turned into a command.

## Testing

From the repository root, with a Node 22 runtime available:

```sh
LEGACY_AVAILABILITY_PATH="$PWD/openclaw/.openclaw/workspace/scripts/availability.mjs" \
  node --test openclaw/trusted/availability/tests/availability.test.mjs
```

The parity test compares outputs/exit codes against the legacy evaluator using
temporary fixture copies only. If `LEGACY_AVAILABILITY_PATH` is unset, it looks
for the production workspace path and skips only when neither exists.

The existing workspace Python test suite
(`openclaw/.openclaw/workspace/scripts/tests/test_availability_phase6a2a.py`)
also covers the override helper's CAS/atomic update behavior. On a review host
without `/home/node`, substitute `SCRIPTS` in a temporary copy to the repository
workspace path; never edit the live test or override files.

Staged review result (2026-12-23):

- `node --test .../availability.test.mjs`: **8/8 passed** (including legacy
  semantic parity, workspace tampering, environment-override rejection,
  symlink/hardlink/special-file rejection, 64 KiB cap, and atomic replacement).
- Existing workspace Python suite: **8/8 passed** using a temporary path copy.

## Ownership, permissions, and SELinux

The staged tree in the repository is owned by the staging user (`1000:1000`)
with directories `0755` and files `0644`; no file needs execute permission
because triggers invoke `node <path>`.

Before host deployment, after separate approval:

```sh
sudo chown -R root:root openclaw/trusted/availability
sudo chmod -R u=rwX,go=rX openclaw/trusted/availability
```

This yields root-owned directories `0755` and files `0644`: the Gateway's
`node` user can read them through the read-only mount, while the host staging
user cannot modify them directly. The Compose `:ro` flag remains the primary
enforcement in the container. Keep `openclaw.yml` as the operator-owned file
and do not mount the trusted tree read-write.

SELinux status and `ls -Z` contexts must be checked on the real host before
deployment (`getenforce`, `ls -ldZ`, `ls -lZ`). Earlier review context recorded
`unlabeled_t` on repository/workspace paths, but this review environment cannot
read host enforce state; do not assume it is Permissive. Do not disable SELinux,
run recursive relabeling, or add `:z`/`:Z` broadly. If the read-only mount is
denied under Enforcing, stop and choose a narrowly scoped label/policy (or a
reviewed mount option limited to this exact path) before proceeding.

## Threat model and limitations

- **Protected:** scheduler triggers no longer need to execute workspace-owned
  `availability.mjs`, `trigger-*.mjs`, or a workspace holiday file. Workspace
  tampering (fake executable, fake holiday copy, shell/eval text in override
  notes/source) cannot cause this evaluator to execute code or issue shell
  commands; malformed/linked/oversized override data fails closed.
- **Not protected by design in Phase 6A.2:** overrides remain in the
  agent-writable Main workspace. A compromised Main process with workspace
  write access can still alter or remove override data (typically reducing
  restrictions), even though it cannot inject executable trigger code through
  that file. Authenticated-owner confirmation remains a session-governance
  requirement, not an evaluator-enforced cryptographic control.
- **Trust root:** the host/user able to edit `openclaw/trusted/availability`
  and `openclaw.yml`, the installed Node runtime/container image, and `/proc`
  are trusted. Verification detects unintended host drift only at check time.
- **No runtime proof yet:** review itself did not deploy, recreate containers,
  run live CLI edits, or trigger any automation. Host verification in the
  Phase 6A.2 report is pending separate approval.
