#!/usr/bin/python3
"""Hardened, host-side filesystem broker for the trusted Librarian wrappers.

This module is loaded only by the immutable wrapper launchers under
`/opt/openclaw-trusted/librarian`. It preserves the existing wrapper
command-line interfaces while replacing path-based filesystem access with
directory-fd traversal (`O_NOFOLLOW`, per-component directory opens), bounded
I/O, hard-link rejection, same-directory atomic publication, deterministic
receipts and host-only audit/lock storage.

The module uses only the Python standard library. The launchers run the
interpreter in isolated mode (`-I`) and verify this file's SHA-256 before
executing it.
"""

from __future__ import annotations

import contextlib
import dataclasses
import errno
import fcntl
import hashlib
import json
import os
import re
import secrets
import selectors
import signal
import stat
import subprocess
import sys
import time
from typing import Callable, Iterator

VERSION = "2.1.0"

MAX_MATCHES = 200
MAX_READ_BYTES = 512 * 1024
MAX_HASH_BYTES = 16 * 1024 * 1024
MAX_NOTE_BYTES = 4 * 1024 * 1024
MAX_SEARCH_FILE_BYTES = 4 * 1024 * 1024
MAX_WALK_FILES = 50000
MAX_WALK_DEPTH = 64
MAX_PATH_COMPONENTS = 128
MAX_DECODED_BYTES = 64 * 1024
MAX_TRANSPORT_UTF16 = 112 * 1024
TRANSPORT_FIXED_OVERHEAD = 512
MAX_CLI_OUTPUT_BYTES = 1024 * 1024
MAX_CLI_ERROR_BYTES = 64 * 1024

O_CLOEXEC = getattr(os, "O_CLOEXEC", 0)
O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
O_DIRECTORY = getattr(os, "O_DIRECTORY", 0)
O_NONBLOCK = getattr(os, "O_NONBLOCK", 0)
O_NOCTTY = getattr(os, "O_NOCTTY", 0)

READ_FLAGS = os.O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOCTTY
DIR_OPEN_FLAGS = (
    os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK
)
FILE_OPEN_FLAGS = os.O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK | O_NOCTTY


class WrapperError(Exception):
    def __init__(self, message: str, code: int = 2):
        super().__init__(message)
        self.message = message
        self.code = code


def die(message: str, code: int = 2) -> None:
    raise WrapperError(message, code)


@dataclasses.dataclass(frozen=True)
class BrokerConfig:
    source: str
    vault: str
    roots: tuple[str, ...]
    audit_dir: str
    version: str = VERSION
    cli_path: str = "/usr/local/bin/obsidian"
    cli_timeout: int = 45
    audit_owner_uid: int = 0
    audit_dir_gid: int = 0
    audit_file_gid: int = 1000


@dataclasses.dataclass(frozen=True)
class ResolvedPaths:
    vault_path: str
    root_path: str
    root_rel: str
    vault_components: tuple[str, ...]
    root_components: tuple[str, ...]
    vault_identity: tuple[int, int]
    root_identity: tuple[int, int]


@dataclasses.dataclass(frozen=True)
class ParsedPath:
    rel_vault: str
    components: tuple[str, ...]


def _configured_abs_components(
    raw: str, label: str, *, code: int = 2
) -> tuple[str, ...]:
    """Parse a fixed configured absolute path without resolving symlinks/`.`/`..`."""
    if not isinstance(raw, str) or not raw:
        die(f"configuration error: {label} path is required", code)
    if "\x00" in raw:
        die(f"configuration error: NUL byte in {label} path", code)
    if not raw.startswith("/"):
        die(f"configuration error: {label} path must be absolute", code)
    if raw == "/" or raw.endswith("/") or "//" in raw:
        die(f"configuration error: non-canonical {label} path", code)
    components = tuple(raw[1:].split("/"))
    if len(components) > MAX_PATH_COMPONENTS:
        die(f"configuration error: {label} path too deep", code)
    for component in components:
        if component in ("", ".", "..") or "\x00" in component:
            die(f"configuration error: unsafe {label} path component", code)
    return components


@contextlib.contextmanager
def _open_configured_dir(
    components: tuple[str, ...],
    label: str,
    *,
    code: int = 2,
    verify_parent_chain: bool = False,
    error_context: str = "configuration error",
) -> Iterator[tuple[int, os.stat_result]]:
    """Open an absolute directory chain anchored at `/` using O_NOFOLLOW."""
    try:
        fd = os.open("/", DIR_OPEN_FLAGS)
    except OSError as exc:
        die(f"{error_context}: {label} unavailable: {exc}", code)
    try:
        for component in components:
            if verify_parent_chain:
                try:
                    parent_st = os.fstat(fd)
                except OSError as exc:
                    die(f"{error_context}: {label} parent verification failed: {exc}", code)
                if not stat.S_ISDIR(parent_st.st_mode):
                    die(f"{error_context}: {label} parent is not a directory", code)
                if (parent_st.st_mode & 0o022) and not (
                    parent_st.st_mode & 0o1000
                ):
                    die(
                        f"{error_context}: {label} parent chain is group/other writable: {component}",
                        code,
                    )
            try:
                component_st = os.stat(component, dir_fd=fd, follow_symlinks=False)
            except OSError as exc:
                if exc.errno in (errno.ENOENT, errno.ENOTDIR):
                    die(
                        f"{error_context}: {label} directory unavailable: {component}",
                        code,
                    )
                die(f"{error_context}: cannot inspect {label} directory: {exc}", code)
            if stat.S_ISLNK(component_st.st_mode):
                die(
                    f"{error_context}: symlink rejected in {label} path: {component}",
                    code,
                )
            if not stat.S_ISDIR(component_st.st_mode):
                die(
                    f"{error_context}: {label} directory unavailable: {component}",
                    code,
                )
            try:
                nxt = os.open(component, DIR_OPEN_FLAGS, dir_fd=fd)
            except OSError as exc:
                if exc.errno == errno.ELOOP:
                    die(
                        f"{error_context}: symlink rejected in {label} path: {component}",
                        code,
                    )
                if exc.errno in (errno.ENOENT, errno.ENOTDIR):
                    die(
                        f"{error_context}: {label} directory unavailable: {component}",
                        code,
                    )
                die(f"{error_context}: cannot open {label} directory: {exc}", code)
            os.close(fd)
            fd = nxt
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode):
            die(f"{error_context}: {label} is not a directory", code)
        yield fd, st
    finally:
        os.close(fd)


def _render_abs_path(components: tuple[str, ...]) -> str:
    return "/" + "/".join(components)


def _open_configured_child(
    parent_fd: int, component: str, label: str, *, code: int = 2
) -> int:
    try:
        st = os.stat(component, dir_fd=parent_fd, follow_symlinks=False)
    except OSError as exc:
        if exc.errno in (errno.ENOENT, errno.ENOTDIR):
            die(f"configuration error: {label} directory unavailable: {component}", code)
        die(f"configuration error: cannot inspect {label} directory: {exc}", code)
    if stat.S_ISLNK(st.st_mode):
        die(f"configuration error: symlink rejected in {label} path: {component}", code)
    if not stat.S_ISDIR(st.st_mode):
        die(f"configuration error: {label} directory unavailable: {component}", code)
    try:
        return os.open(component, DIR_OPEN_FLAGS, dir_fd=parent_fd)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            die(f"configuration error: symlink rejected in {label} path: {component}", code)
        if exc.errno in (errno.ENOENT, errno.ENOTDIR):
            die(f"configuration error: {label} directory unavailable: {component}", code)
        die(f"configuration error: cannot open {label} directory: {exc}", code)


def _resolve_paths(cfg: BrokerConfig) -> ResolvedPaths:
    if len(cfg.roots) != 1:
        die("configuration error: exactly one scoped root is required", 2)
    vault_components = _configured_abs_components(cfg.vault, "vault")
    root_components = _configured_abs_components(cfg.roots[0], "root")
    if len(root_components) <= len(vault_components):
        die("configuration error: root must be a child of the vault", 2)
    if root_components[: len(vault_components)] != vault_components:
        die("configuration error: root must be a child of the vault", 2)
    root_tail = root_components[len(vault_components) :]
    root_rel = "/".join(root_tail)
    if any(part in ("", ".", "..") for part in root_tail):
        die("configuration error: invalid root path", 2)
    with _open_configured_dir(vault_components, "vault", code=2) as (vfd, vst):
        vault_identity = (vst.st_dev, vst.st_ino)
        rfd = os.dup(vfd)
        try:
            for component in root_tail:
                nxt = _open_configured_child(rfd, component, "root", code=2)
                os.close(rfd)
                rfd = nxt
            rst = os.fstat(rfd)
            if not stat.S_ISDIR(rst.st_mode):
                die("configuration error: root is not a directory", 2)
            root_identity = (rst.st_dev, rst.st_ino)
        finally:
            os.close(rfd)
    return ResolvedPaths(
        vault_path=_render_abs_path(vault_components),
        root_path=_render_abs_path(root_components),
        root_rel=root_rel,
        vault_components=vault_components,
        root_components=root_components,
        vault_identity=vault_identity,
        root_identity=root_identity,
    )


def _parse_path(arg: str, paths: ResolvedPaths) -> ParsedPath:
    if not isinstance(arg, str) or not arg:
        die("empty path")
    if "\x00" in arg:
        die("denied: NUL byte in path")
    if arg.startswith("content="):
        die("denied: content must be piped on stdin, not passed as an argument")
    if arg.startswith("path="):
        arg = arg[5:]
    if not arg:
        die("empty path")

    if os.path.isabs(arg):
        norm = os.path.normpath(arg)
        if norm == paths.root_path:
            suffix = ""
        elif norm.startswith(paths.root_path + os.sep):
            suffix = norm[len(paths.root_path) + 1 :]
        else:
            die(f"denied: path outside allowed scope: {arg}")
        rel_vault = (
            paths.root_rel if not suffix else f"{paths.root_rel}/{suffix.replace(os.sep, '/')}"
        )
        components = tuple(suffix.split(os.sep)) if suffix else ()
    else:
        norm = os.path.normpath(arg)
        if norm == "." or norm == ".." or norm.startswith("../") or norm.startswith("/"):
            die(f"denied: path outside allowed scope: {arg}")
        if norm == paths.root_rel:
            suffix = ""
        elif norm.startswith(paths.root_rel + "/"):
            suffix = norm[len(paths.root_rel) + 1 :]
        else:
            die(f"denied: path outside allowed scope: {arg}")
        components = tuple(suffix.split("/")) if suffix else ()
        rel_vault = paths.root_rel if not suffix else f"{paths.root_rel}/{suffix}"

    if len(components) > MAX_PATH_COMPONENTS:
        die("denied: path too deep")
    for component in components:
        if component in ("", ".", "..") or "\x00" in component:
            die(f"denied: invalid path component in {arg}")
    return ParsedPath(rel_vault=rel_vault, components=components)


@contextlib.contextmanager
def _root_fd(paths: ResolvedPaths) -> Iterator[int]:
    with _open_configured_dir(paths.vault_components, "vault", code=2) as (
        vfd,
        vst,
    ):
        if (vst.st_dev, vst.st_ino) != paths.vault_identity:
            die("configuration error: allowed vault was replaced", 2)
        tail = paths.root_components[len(paths.vault_components) :]
        if not tail:
            die("configuration error: empty root path", 2)
        fd = os.dup(vfd)
        try:
            for component in tail:
                nxt = _open_configured_child(fd, component, "root", code=2)
                os.close(fd)
                fd = nxt
            st = os.fstat(fd)
            if (st.st_dev, st.st_ino) != paths.root_identity:
                die("configuration error: allowed root was replaced", 2)
            if not stat.S_ISDIR(st.st_mode):
                die("allowed root is not a directory", 2)
            yield fd
        finally:
            os.close(fd)


def _open_dir_component(parent_fd: int, component: str, create: bool) -> int:
    try:
        st = os.stat(component, dir_fd=parent_fd, follow_symlinks=False)
    except FileNotFoundError:
        st = None
    except OSError as exc:
        die(f"cannot inspect directory component: {exc}", 6)
    if st is not None and stat.S_ISLNK(st.st_mode):
        die(f"denied: symlink directory rejected: {component}")
    if st is not None and not stat.S_ISDIR(st.st_mode):
        die(f"not a directory: {component}")
    if st is None:
        if not create:
            die(f"no such directory: {component}")
        try:
            os.mkdir(component, 0o755, dir_fd=parent_fd)
        except FileExistsError:
            pass
        except OSError as exc:
            die(f"cannot create parent directory: {exc}", 6)
    try:
        return os.open(component, DIR_OPEN_FLAGS, dir_fd=parent_fd)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            die(f"denied: symlink directory rejected: {component}")
        if exc.errno == errno.ENOTDIR:
            die(f"not a directory: {component}")
        if exc.errno == errno.ENOENT:
            die(f"no such directory: {component}")
        die(f"cannot open directory: {exc}", 6)


@contextlib.contextmanager
def _dir_path(root_fd: int, components: tuple[str, ...], create: bool = False) -> Iterator[int]:
    fd = os.dup(root_fd)
    try:
        for component in components:
            nxt = _open_dir_component(fd, component, create)
            os.close(fd)
            fd = nxt
        yield fd
    finally:
        os.close(fd)


@contextlib.contextmanager
def _parent_and_name(
    paths: ResolvedPaths, parsed: ParsedPath, *, create_parent: bool
) -> Iterator[tuple[int, str]]:
    if not parsed.components:
        die("path must name a note, not the allowed root directory")
    with _root_fd(paths) as root_fd:
        with _dir_path(root_fd, parsed.components[:-1], create=create_parent) as parent_fd:
            yield parent_fd, parsed.components[-1]


def _lstat_at(dir_fd: int, name: str) -> os.stat_result | None:
    try:
        return os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
    except FileNotFoundError:
        return None
    except OSError as exc:
        die(f"cannot inspect path: {exc}", 6)


def _require_note_name(parsed: ParsedPath) -> None:
    if not parsed.rel_vault.endswith(".md"):
        die("denied: only Markdown (.md) notes are accessible")


def _require_regular_single_link(st: os.stat_result, rel: str, *, code: int = 2) -> None:
    if stat.S_ISLNK(st.st_mode):
        die(f"denied: symlink rejected: {rel}", code)
    if not stat.S_ISREG(st.st_mode):
        die(f"denied: not a regular file: {rel}", code)
    if st.st_nlink != 1:
        die(f"denied: hard-linked file rejected: {rel}", code)


@contextlib.contextmanager
def _open_note_fd(paths: ResolvedPaths, parsed: ParsedPath) -> Iterator[tuple[int, os.stat_result]]:
    _require_note_name(parsed)
    with _parent_and_name(paths, parsed, create_parent=False) as (parent_fd, name):
        try:
            fd = os.open(name, FILE_OPEN_FLAGS, dir_fd=parent_fd)
        except FileNotFoundError:
            die(f"no such note: {parsed.rel_vault}")
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                die(f"denied: symlink rejected: {parsed.rel_vault}")
            die(f"cannot open note: {exc}", 6)
        try:
            st = os.fstat(fd)
            _require_regular_single_link(st, parsed.rel_vault)
            yield fd, st
        finally:
            os.close(fd)


def _read_fd_bounded(fd: int, max_bytes: int, rel: str, *, code: int = 2) -> bytes:
    data = bytearray()
    while True:
        remaining = max_bytes + 1 - len(data)
        chunk = os.read(fd, min(65536, max(256, remaining)))
        if not chunk:
            break
        data.extend(chunk)
        if len(data) > max_bytes:
            die(f"read rejected: {rel} exceeds bounded limit of {max_bytes} bytes", code)
    return bytes(data)


def _hash_fd_bounded(fd: int, max_bytes: int, rel: str, *, code: int = 2) -> tuple[int, str]:
    digest = hashlib.sha256()
    total = 0
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            die(f"read rejected: {rel} exceeds bounded limit of {max_bytes} bytes", code)
        digest.update(chunk)
    return total, digest.hexdigest()


def _read_file_at(
    dir_fd: int,
    name: str,
    max_bytes: int,
    rel: str,
    *,
    code: int = 6,
    require_single_link: bool = True,
) -> bytes:
    try:
        fd = os.open(name, FILE_OPEN_FLAGS, dir_fd=dir_fd)
    except FileNotFoundError:
        die(f"no such file: {rel}", code)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            die(f"denied: symlink rejected: {rel}", code)
        die(f"cannot open file: {rel}: {exc}", code)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            die(f"denied: not a regular file: {rel}", code)
        if require_single_link and st.st_nlink != 1:
            die(f"denied: hard-linked file rejected: {rel}", code)
        return _read_fd_bounded(fd, max_bytes, rel, code=code)
    finally:
        os.close(fd)


def _write_all_fd(fd: int, data: bytes) -> None:
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        if written <= 0:
            raise OSError("short write")
        view = view[written:]


def _fsync_dir(dir_fd: int) -> None:
    try:
        os.fsync(dir_fd)
    except OSError as exc:
        if exc.errno not in (errno.EINVAL, errno.ENOTSUP):
            die(f"directory fsync failed: {exc}", 6)


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _receipt(rel: str, size: int, sha256: str) -> str:
    return json.dumps(
        {"path": rel, "bytes": size, "sha256": sha256},
        ensure_ascii=False,
        separators=(",", ":"),
    )


def _print_receipt(rel: str, size: int, sha256: str) -> None:
    print(f"receipt: {_receipt(rel, size, sha256)}")


def _utf16_units(text: str) -> int:
    return len(text.encode("utf-16-le")) // 2


def _estimate_transport_units(text: str, json_mode: bool) -> int:
    encoded = json.dumps(text, ensure_ascii=False) if json_mode else text
    return _utf16_units(encoded) + 5 * text.count("'") + TRANSPORT_FIXED_OVERHEAD


def _check_content_budget(data: str, mode: str) -> None:
    decoded = data.encode("utf-8")
    if len(decoded) > MAX_DECODED_BYTES:
        die(
            "content rejected: decoded UTF-8 "
            f"{len(decoded)} bytes exceeds single-call cap {MAX_DECODED_BYTES}",
            5,
        )
    if mode in ("json", "raw"):
        units = _estimate_transport_units(data, mode == "json")
        if units > MAX_TRANSPORT_UTF16:
            die(
                "content rejected: estimated escaped transport "
                f"{units} UTF-16 units exceeds single-call cap {MAX_TRANSPORT_UTF16}",
                5,
            )


def _read_stdin() -> str:
    data = sys.stdin.read()
    if data and not data.endswith("\n"):
        data += "\n"
    return data


def _get_content(extra_args: list[str], *, for_create: bool = False) -> str:
    if len(extra_args) > 1:
        die(
            "usage: <op> <vault-relative path> [content=<text> | "
            "content-json=<JSON string>] (or pipe content on stdin)"
        )
    if extra_args and extra_args[-1].startswith("content-json="):
        raw = extra_args[-1][len("content-json=") :]
        try:
            data = json.loads(raw)
        except (ValueError, RecursionError) as exc:
            die(f"invalid content-json: not valid JSON: {exc}", 5)
        if not isinstance(data, str):
            die(
                "invalid content-json: the top-level JSON value must be a "
                "string (include its surrounding double quotes)",
                5,
            )
        try:
            data.encode("utf-8")
        except UnicodeEncodeError as exc:
            die(f"invalid content-json: not encodable as UTF-8: {exc}", 5)
        mode = "json"
    elif extra_args and extra_args[-1].startswith("content="):
        data = extra_args[-1][len("content=") :]
        if data and not data.endswith("\n"):
            data += "\n"
        mode = "raw"
    elif extra_args:
        die(f"denied: unsupported content argument form: {extra_args[0][:60]}")
    else:
        data = _read_stdin()
        mode = "stdin"
    if data == "":
        die(
            "empty content rejected: refusing to write an empty note body "
            "(supply non-empty content as content=, content-json=, or stdin)",
            5,
        )
    _check_content_budget(data, mode)
    if for_create and not data.strip():
        die(
            "empty content rejected: a new note needs non-whitespace body "
            "text (append/prepend may add blank lines; create may not)",
            5,
        )
    return data


# --- Host-only audit and lock storage -------------------------------------


def _audit_log_name(cfg: BrokerConfig) -> str:
    if cfg.source == "obsidian-study":
        return "obsidian-study-ops.jsonl"
    if cfg.source == "obsidian-research":
        return "obsidian-research-ops.jsonl"
    die(f"configuration error: unsupported audited source: {cfg.source}", 2)


def _audit_lock_name(cfg: BrokerConfig) -> str:
    if cfg.source == "obsidian-study":
        return ".obsidian-study.lock"
    if cfg.source == "obsidian-research":
        return ".obsidian-research.lock"
    die(f"configuration error: unsupported audited source: {cfg.source}", 2)


class _AuditFailure(Exception):
    """Audit append failure after a filesystem mutation may already be committed."""


def _require_audit_file_metadata(st: os.stat_result, cfg: BrokerConfig, label: str) -> None:
    _require_regular_single_link(st, label, code=8)
    if st.st_uid != cfg.audit_owner_uid or st.st_gid != cfg.audit_file_gid:
        die(f"audit storage unavailable: unexpected ownership for {label}", 8)
    mode = stat.S_IMODE(st.st_mode)
    if mode & (0o117 | 0o6000):
        die(f"audit storage unavailable: unsafe permissions for {label}", 8)


@contextlib.contextmanager
def _audit_dir_fd(cfg: BrokerConfig) -> Iterator[int]:
    components = _configured_abs_components(
        cfg.audit_dir, "audit directory", code=8
    )
    with _open_configured_dir(
        components,
        "audit directory",
        code=8,
        verify_parent_chain=True,
        error_context="audit directory unavailable",
    ) as (fd, st):
        if st.st_uid != cfg.audit_owner_uid or st.st_gid != cfg.audit_dir_gid:
            die("audit directory unavailable: unexpected ownership", 8)
        if st.st_mode & 0o022:
            die("audit directory unavailable: group/other writable", 8)
        if (st.st_mode & 0o700) != 0o700:
            die("audit directory unavailable: owner permissions incomplete", 8)
        yield fd


@contextlib.contextmanager
def _mutation_lock(cfg: BrokerConfig) -> Iterator[int]:
    with _audit_dir_fd(cfg) as dfd:
        name = _audit_lock_name(cfg)
        try:
            lfd = os.open(
                name,
                os.O_RDWR | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK | O_NOCTTY,
                dir_fd=dfd,
            )
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                die(f"mutation lock unavailable: symlink rejected: {name}", 8)
            if exc.errno in (errno.ENOENT, errno.ENOTDIR):
                die(f"mutation lock unavailable: {exc}", 8)
            die(f"mutation lock unavailable: {exc}", 8)
        try:
            st = os.fstat(lfd)
            _require_audit_file_metadata(st, cfg, f"audit lock {name}")
            fcntl.flock(lfd, fcntl.LOCK_EX)
            try:
                yield dfd
            finally:
                fcntl.flock(lfd, fcntl.LOCK_UN)
        finally:
            os.close(lfd)


@contextlib.contextmanager
def _open_audit_log(cfg: BrokerConfig, dfd: int) -> Iterator[int]:
    name = _audit_log_name(cfg)
    try:
        # Files are pre-created by the operator in a root-owned directory.
        # No O_CREAT means a missing log fails closed before any mutation.
        fd = os.open(
            name,
            os.O_WRONLY | os.O_APPEND | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK | O_NOCTTY,
            dir_fd=dfd,
        )
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            die(f"audit log unavailable: symlink rejected: {name}", 8)
        die(f"audit log unavailable: {exc}", 8)
    try:
        st = os.fstat(fd)
        _require_audit_file_metadata(st, cfg, f"audit log {name}")
        yield fd
    finally:
        os.close(fd)


def _write_audit_line(fd: int, cfg: BrokerConfig, op: str, rel: str, size: int, sha: str) -> None:
    entry = {
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "event": "wrapper_receipt",
        "source": cfg.source,
        "version": cfg.version,
        "op": op,
        "paths": [rel],
        "outcome": "allowed",
        "bytes": size,
        "sha256": sha,
        "caller": None,
        "session": None,
        "identity": "not-asserted",
    }
    line = json.dumps(entry, ensure_ascii=False, separators=(",", ":")) + "\n"
    try:
        _write_all_fd(fd, line.encode("utf-8"))
        os.fsync(fd)
    except OSError as exc:
        raise _AuditFailure(str(exc)) from exc


# --- Traversal for list/search --------------------------------------------


def _walk_markdown(
    dir_fd: int,
    dir_rel: str,
    visitor: Callable[[str, int, str, os.stat_result], bool | None],
) -> bool:
    visited: set[tuple[int, int]] = set()
    file_count = 0

    def walk(fd: int, rel_prefix: str, depth: int) -> bool:
        nonlocal file_count
        if depth > MAX_WALK_DEPTH:
            die("denied: directory depth limit exceeded", 2)
        st_dir = os.fstat(fd)
        key = (st_dir.st_dev, st_dir.st_ino)
        if key in visited:
            return True
        visited.add(key)
        try:
            names = sorted(os.listdir(fd))
        except OSError as exc:
            die(f"cannot list directory: {exc}", 6)
        for name in names:
            if name in (".", "..") or "\x00" in name:
                continue
            st = _lstat_at(fd, name)
            if st is None:
                continue
            rel = f"{rel_prefix}/{name}"
            if stat.S_ISLNK(st.st_mode):
                continue
            if stat.S_ISDIR(st.st_mode):
                try:
                    child = os.open(name, DIR_OPEN_FLAGS, dir_fd=fd)
                except OSError as exc:
                    if exc.errno in (errno.ELOOP, errno.ENOTDIR, errno.ENOENT):
                        continue
                    die(f"cannot open directory: {exc}", 6)
                try:
                    if not walk(child, rel, depth + 1):
                        return False
                finally:
                    os.close(child)
            elif stat.S_ISREG(st.st_mode) and name.endswith(".md"):
                if st.st_nlink != 1:
                    continue
                file_count += 1
                if file_count > MAX_WALK_FILES:
                    die("denied: file traversal limit exceeded", 2)
                if visitor(rel, fd, name, st) is False:
                    return False
        return True

    return walk(dir_fd, dir_rel, 0)


@contextlib.contextmanager
def _open_subdir_or_none(
    paths: ResolvedPaths, parsed: ParsedPath | None
) -> Iterator[tuple[bool, int | None, str]]:
    if parsed is None or not parsed.components:
        with _root_fd(paths) as root_fd:
            yield True, root_fd, paths.root_rel
        return
    with _root_fd(paths) as root_fd:
        fd = os.dup(root_fd)
        try:
            for component in parsed.components[:-1]:
                st = _lstat_at(fd, component)
                if st is None:
                    yield False, None, parsed.rel_vault
                    return
                if stat.S_ISLNK(st.st_mode):
                    die(f"denied: symlink rejected: {component}")
                if not stat.S_ISDIR(st.st_mode):
                    yield False, None, parsed.rel_vault
                    return
                try:
                    child = os.open(component, DIR_OPEN_FLAGS, dir_fd=fd)
                except OSError as exc:
                    die(f"cannot open directory: {exc}", 6)
                os.close(fd)
                fd = child
            name = parsed.components[-1]
            st = _lstat_at(fd, name)
            if st is None:
                yield False, None, parsed.rel_vault
                return
            if stat.S_ISLNK(st.st_mode):
                die(f"denied: symlink rejected: {parsed.rel_vault}")
            if not stat.S_ISDIR(st.st_mode):
                yield False, None, parsed.rel_vault
                return
            try:
                child = os.open(name, DIR_OPEN_FLAGS, dir_fd=fd)
            except OSError as exc:
                die(f"cannot open directory: {exc}", 6)
            try:
                yield True, child, parsed.rel_vault
            finally:
                os.close(child)
        finally:
            os.close(fd)


# --- Commands --------------------------------------------------------------


def _cmd_list(cfg: BrokerConfig, paths: ResolvedPaths, args: list[str]) -> int:
    if len(args) > 1:
        die("usage: list [path]")
    parsed = _parse_path(args[0], paths) if args else None
    out: list[str] = []
    with _open_subdir_or_none(paths, parsed) as (exists, dfd, rel_prefix):
        if exists and dfd is not None:
            _walk_markdown(dfd, rel_prefix, lambda rel, _fd, _name, _st: out.append(rel))
    if not out:
        sys.stderr.write(f"{cfg.source}: no notes found\n")
    print("\n".join(out))
    return 0


def _cmd_read(cfg: BrokerConfig, paths: ResolvedPaths, args: list[str]) -> int:
    if not args:
        die("usage: read <vault-relative path>")
    if len(args) != 1:
        die("usage: read <vault-relative path>")
    parsed = _parse_path(args[0], paths)
    with _open_note_fd(paths, parsed) as (fd, _st):
        data = _read_fd_bounded(fd, MAX_READ_BYTES, parsed.rel_vault)
    sys.stdout.buffer.write(data)
    return 0


def _cmd_hash(cfg: BrokerConfig, paths: ResolvedPaths, args: list[str]) -> int:
    if len(args) != 1:
        die("usage: hash <path>")
    parsed = _parse_path(args[0], paths)
    with _mutation_lock(cfg) as dfd:
        with _open_audit_log(cfg, dfd) as audit_fd:
            with _open_note_fd(paths, parsed) as (fd, _st):
                size, sha = _hash_fd_bounded(fd, MAX_HASH_BYTES, parsed.rel_vault)
            try:
                _write_audit_line(audit_fd, cfg, "hash", parsed.rel_vault, size, sha)
            except _AuditFailure as exc:
                die(f"audit append failed after hash: {exc}", 8)
    _print_receipt(parsed.rel_vault, size, sha)
    return 0


def _cmd_search(cfg: BrokerConfig, paths: ResolvedPaths, args: list[str]) -> int:
    if not args or len(args) > 2:
        die("usage: search <regex> [subpath]")
    pattern = args[0]
    try:
        rx = re.compile(pattern, re.IGNORECASE)
    except re.error as exc:
        die(f"invalid regex: {exc}")
    parsed = _parse_path(args[1], paths) if len(args) > 1 else None
    shown = 0
    stop = False

    def visit(rel: str, dfd: int, name: str, st: os.stat_result) -> bool | None:
        nonlocal shown, stop
        if st.st_size > MAX_SEARCH_FILE_BYTES:
            return None
        try:
            fd = os.open(name, FILE_OPEN_FLAGS, dir_fd=dfd)
        except OSError as exc:
            if exc.errno in (errno.ELOOP, errno.ENOENT):
                return None
            die(f"cannot open note: {exc}", 6)
        try:
            fst = os.fstat(fd)
            _require_regular_single_link(fst, rel)
            data = _read_fd_bounded(fd, MAX_SEARCH_FILE_BYTES, rel)
        finally:
            os.close(fd)
        text = data.decode("utf-8", errors="replace")
        for lineno, line in enumerate(text.splitlines(keepends=True), 1):
            if rx.search(line):
                print(f"{rel}:{lineno}:{line.rstrip()}")
                shown += 1
                if shown >= MAX_MATCHES:
                    sys.stderr.write(
                        f"{cfg.source}: output capped at {MAX_MATCHES} matches\n"
                    )
                    stop = True
                    return False
        return None

    with _open_subdir_or_none(paths, parsed) as (exists, dfd, rel_prefix):
        if exists and dfd is not None:
            _walk_markdown(dfd, rel_prefix, visit)
    if shown == 0:
        sys.stderr.write(f"{cfg.source}: no matches\n")
    return 0


def _atomic_create(dir_fd: int, name: str, payload: bytes, rel: str) -> str:
    temp = f".obsidian-{os.getpid()}-{secrets.token_hex(8)}.tmp"
    temp_created = False
    published = False
    ok = False
    try:
        fd = os.open(
            temp,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | O_NOFOLLOW | O_CLOEXEC,
            0o666,
            dir_fd=dir_fd,
        )
        temp_created = True
        try:
            _write_all_fd(fd, payload)
            os.fsync(fd)
        finally:
            os.close(fd)
        if _read_file_at(dir_fd, temp, MAX_DECODED_BYTES + 1, rel) != payload:
            die("verification failed: temporary note bytes do not match expected content", 6)
        try:
            os.link(temp, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd, follow_symlinks=False)
        except FileExistsError:
            die(f"refusing to overwrite existing note: {rel}")
        except OSError as exc:
            die(f"cannot publish note: {exc}", 6)
        published = True
        try:
            os.unlink(temp, dir_fd=dir_fd)
            temp_created = False
        except OSError:
            pass
        _fsync_dir(dir_fd)
        actual = _read_file_at(dir_fd, name, MAX_DECODED_BYTES + 1, rel)
        if actual != payload:
            die("verification failed: published note bytes do not match expected content", 6)
        sha = _sha256(actual)
        ok = True
        return sha
    finally:
        if temp_created:
            try:
                os.unlink(temp, dir_fd=dir_fd)
            except OSError:
                pass
        if published and not ok:
            try:
                os.unlink(name, dir_fd=dir_fd)
            except OSError:
                pass


def _atomic_replace(
    dir_fd: int,
    name: str,
    original: bytes,
    expected: bytes,
    original_identity: tuple[int, int],
    mode: int,
    rel: str,
) -> str:
    temp = f".obsidian-{os.getpid()}-{secrets.token_hex(8)}.tmp"
    backup = f".obsidian-{os.getpid()}-{secrets.token_hex(8)}.bak"
    temp_created = False
    backup_created = False
    replaced = False
    restore_failed = False
    try:
        fd = os.open(
            temp,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | O_NOFOLLOW | O_CLOEXEC,
            0o600,
            dir_fd=dir_fd,
        )
        temp_created = True
        try:
            os.fchmod(fd, mode & 0o777)
            _write_all_fd(fd, expected)
            os.fsync(fd)
        finally:
            os.close(fd)
        if _read_file_at(dir_fd, temp, MAX_NOTE_BYTES + 1, rel) != expected:
            die("verification failed: replacement bytes do not match expected content", 6)

        current = _lstat_at(dir_fd, name)
        if current is None:
            die(f"no such note: {rel}")
        _require_regular_single_link(current, rel)
        if (current.st_dev, current.st_ino) != original_identity:
            die("concurrent modification detected; no change made", 7)
        try:
            os.link(
                name,
                backup,
                src_dir_fd=dir_fd,
                dst_dir_fd=dir_fd,
                follow_symlinks=False,
            )
            backup_created = True
        except FileNotFoundError:
            die(f"no such note: {rel}")
        except OSError as exc:
            die(f"cannot create rollback link: {exc}", 6)
        try:
            bst = os.stat(backup, dir_fd=dir_fd, follow_symlinks=False)
        except OSError as exc:
            die(f"cannot verify rollback link: {exc}", 6)
        if (
            not stat.S_ISREG(bst.st_mode)
            or (bst.st_dev, bst.st_ino) != original_identity
        ):
            die("concurrent modification detected; no change made", 7)
        if (
            _read_file_at(
                dir_fd, name, MAX_NOTE_BYTES + 1, rel, require_single_link=False
            )
            != original
        ):
            die("concurrent modification detected; no change made", 7)
        try:
            os.replace(temp, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
            temp_created = False
            replaced = True
        except OSError as exc:
            die(f"cannot replace note: {exc}", 6)
        _fsync_dir(dir_fd)
        actual = _read_file_at(
            dir_fd, name, MAX_NOTE_BYTES + 1, rel, require_single_link=False
        )
        if actual != expected:
            try:
                os.replace(backup, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
                backup_created = False
                replaced = False
                _fsync_dir(dir_fd)
            except OSError:
                restore_failed = True
            die("verification failed after replace; original restored", 6)
        try:
            os.unlink(backup, dir_fd=dir_fd)
            backup_created = False
        except OSError as exc:
            die(f"rollback link cleanup failed: {exc}", 6)
        _fsync_dir(dir_fd)
        final_st = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
        _require_regular_single_link(final_st, rel)
        return _sha256(actual)
    finally:
        if temp_created:
            try:
                os.unlink(temp, dir_fd=dir_fd)
            except OSError:
                pass
        if backup_created and not restore_failed:
            if replaced:
                try:
                    os.replace(backup, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
                    backup_created = False
                    replaced = False
                    _fsync_dir(dir_fd)
                except OSError:
                    pass
            if backup_created:
                try:
                    os.unlink(backup, dir_fd=dir_fd)
                    backup_created = False
                except OSError:
                    pass


def _finish_committed_mutation(
    cfg: BrokerConfig,
    op: str,
    status_word: str,
    rel: str,
    size: int,
    sha: str,
    audit_error: str | None,
) -> int:
    print(f"{status_word}: {rel}")
    _print_receipt(rel, size, sha)
    if audit_error is None:
        return 0
    print(f"audit_failed: committed {op} for {rel}; do not retry this mutation")
    sys.stderr.write(
        f"{cfg.source}: note {rel} IS COMMITTED but audit append failed after "
        f"{op}: {audit_error}; do not retry this mutation; reconcile the audit "
        "log manually\n"
    )
    return 8


def _cmd_create(cfg: BrokerConfig, paths: ResolvedPaths, args: list[str]) -> int:
    if not args:
        die(
            "usage: create <vault-relative path> [content=<text> | "
            "content-json=<JSON string>]"
        )
    parsed = _parse_path(args[0], paths)
    _require_note_name(parsed)
    data = _get_content(args[1:], for_create=True)
    payload = data.encode("utf-8")
    audit_error: str | None = None
    with _mutation_lock(cfg) as audit_dfd:
        with _open_audit_log(cfg, audit_dfd) as audit_fd:
            with _parent_and_name(paths, parsed, create_parent=True) as (parent_fd, name):
                if _lstat_at(parent_fd, name) is not None:
                    die(f"refusing to overwrite existing note: {parsed.rel_vault}")
                sha = _atomic_create(parent_fd, name, payload, parsed.rel_vault)
            try:
                _write_audit_line(
                    audit_fd, cfg, "create", parsed.rel_vault, len(payload), sha
                )
            except _AuditFailure as exc:
                audit_error = str(exc)
    return _finish_committed_mutation(
        cfg, "create", "created", parsed.rel_vault, len(payload), sha, audit_error
    )


def _cmd_append(cfg: BrokerConfig, paths: ResolvedPaths, args: list[str]) -> int:
    if not args:
        die(
            "usage: append <vault-relative path> [content=<text> | "
            "content-json=<JSON string>]"
        )
    parsed = _parse_path(args[0], paths)
    _require_note_name(parsed)
    data = _get_content(args[1:])
    addition = data.encode("utf-8")
    audit_error: str | None = None
    with _mutation_lock(cfg) as audit_dfd:
        with _open_audit_log(cfg, audit_dfd) as audit_fd:
            with _open_note_fd(paths, parsed) as (fd, st):
                if st.st_size > MAX_NOTE_BYTES:
                    die(f"note too large to append safely (> {MAX_NOTE_BYTES} bytes)")
                original = _read_fd_bounded(fd, MAX_NOTE_BYTES, parsed.rel_vault)
                identity = (st.st_dev, st.st_ino)
            expected = original + addition
            if len(expected) > MAX_NOTE_BYTES:
                die(f"note too large to append safely (> {MAX_NOTE_BYTES} bytes)")
            with _parent_and_name(paths, parsed, create_parent=False) as (parent_fd, name):
                sha = _atomic_replace(
                    parent_fd, name, original, expected, identity, st.st_mode, parsed.rel_vault
                )
            try:
                _write_audit_line(
                    audit_fd, cfg, "append", parsed.rel_vault, len(expected), sha
                )
            except _AuditFailure as exc:
                audit_error = str(exc)
    return _finish_committed_mutation(
        cfg, "append", "appended", parsed.rel_vault, len(expected), sha, audit_error
    )


def _cmd_prepend(cfg: BrokerConfig, paths: ResolvedPaths, args: list[str]) -> int:
    if not args:
        die(
            "usage: prepend <vault-relative path> [content=<text> | "
            "content-json=<JSON string>]"
        )
    parsed = _parse_path(args[0], paths)
    _require_note_name(parsed)
    data = _get_content(args[1:])
    addition = data.encode("utf-8")
    audit_error: str | None = None
    with _mutation_lock(cfg) as audit_dfd:
        with _open_audit_log(cfg, audit_dfd) as audit_fd:
            with _open_note_fd(paths, parsed) as (fd, st):
                if st.st_size > MAX_NOTE_BYTES:
                    die(f"note too large to prepend safely (> {MAX_NOTE_BYTES} bytes)")
                original = _read_fd_bounded(fd, MAX_NOTE_BYTES, parsed.rel_vault)
                identity = (st.st_dev, st.st_ino)
            match = re.match(rb"^---\n.*?\n---\n", original, re.DOTALL)
            if match:
                expected = original[: match.end()] + addition + original[match.end() :]
            else:
                expected = addition + original
            if len(expected) > MAX_NOTE_BYTES:
                die(f"note too large to prepend safely (> {MAX_NOTE_BYTES} bytes)")
            with _parent_and_name(paths, parsed, create_parent=False) as (parent_fd, name):
                sha = _atomic_replace(
                    parent_fd, name, original, expected, identity, st.st_mode, parsed.rel_vault
                )
            try:
                _write_audit_line(
                    audit_fd, cfg, "prepend", parsed.rel_vault, len(expected), sha
                )
            except _AuditFailure as exc:
                audit_error = str(exc)
    return _finish_committed_mutation(
        cfg, "prepend", "prepended", parsed.rel_vault, len(expected), sha, audit_error
    )


_FS_COMMANDS: dict[str, tuple[Callable[[BrokerConfig, ResolvedPaths, list[str]], int], str]] = {
    "list": (_cmd_list, "list [path]"),
    "read": (_cmd_read, "read <vault-relative path>"),
    "search": (_cmd_search, "search <regex> [subpath]"),
    "create": (_cmd_create, "create <vault-relative path> [content=...]"),
    "append": (_cmd_append, "append <vault-relative path> [content=...]"),
    "prepend": (_cmd_prepend, "prepend <vault-relative path> [content=...]"),
    "hash": (_cmd_hash, "hash <path>"),
}


def _dispatch_fs(cfg: BrokerConfig, paths: ResolvedPaths, argv: list[str]) -> int:
    if not argv or argv[0] in ("-h", "--help", "help"):
        print(
            f"usage: {cfg.source} "
            "<list|read|search|create|append|prepend|hash> [path] [regex] "
            "(create/append/prepend take content= / content-json= or stdin; "
            f"single-call caps: {MAX_DECODED_BYTES} decoded bytes / "
            f"{MAX_TRANSPORT_UTF16} escaped UTF-16 units)",
            file=sys.stderr,
        )
        return 2
    if argv[0] == "--version":
        print(f"{cfg.source} {cfg.version}")
        return 0
    cmd = argv[0]
    spec = _FS_COMMANDS.get(cmd)
    if spec is None:
        die(
            f"denied: unknown or forbidden operation '{cmd}' "
            "(allowed: list read search create append prepend hash)"
        )
    return spec[0](cfg, paths, argv[1:])


# --- obsidian-cli-research read-only wrapper --------------------------------


def _cli_env() -> dict[str, str]:
    allowed = ("HOME", "XDG_RUNTIME_DIR", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM")
    env = {key: os.environ[key] for key in allowed if key in os.environ}
    env["PATH"] = "/usr/local/bin:/usr/bin:/bin"
    env.setdefault("HOME", "/home/node")
    return env


def _terminate_cli_group(proc: subprocess.Popen[bytes], *, grace: float = 0.5) -> None:
    if grace > 0:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except OSError:
            pass
        try:
            proc.wait(timeout=grace)
        except subprocess.TimeoutExpired:
            pass
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except OSError:
        pass
    try:
        proc.wait(timeout=2)
    except subprocess.TimeoutExpired:
        pass


def _run_cli(cfg: BrokerConfig, args: list[str]) -> str:
    if (
        not isinstance(cfg.cli_path, str)
        or not cfg.cli_path.startswith("/")
        or "\x00" in cfg.cli_path
    ):
        die("configuration error: CLI path must be absolute", 2)
    try:
        timeout = float(cfg.cli_timeout)
    except (TypeError, ValueError):
        die("configuration error: CLI timeout must be positive", 2)
    if timeout <= 0:
        die("configuration error: CLI timeout must be positive", 2)

    try:
        proc = subprocess.Popen(
            [cfg.cli_path, *args],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=_cli_env(),
            cwd="/",
            close_fds=True,
            start_new_session=True,
        )
    except FileNotFoundError:
        die("obsidian CLI not available", 3)
    except OSError as exc:
        die(f"obsidian CLI unavailable: {exc}", 3)

    assert proc.stdout is not None and proc.stderr is not None
    sel = selectors.DefaultSelector()
    buffers = {"stdout": bytearray(), "stderr": bytearray()}
    limits = {
        "stdout": MAX_CLI_OUTPUT_BYTES,
        "stderr": MAX_CLI_ERROR_BYTES,
    }
    timed_out = False
    overflow: str | None = None
    try:
        os.set_blocking(proc.stdout.fileno(), False)
        os.set_blocking(proc.stderr.fileno(), False)
        sel.register(proc.stdout.fileno(), selectors.EVENT_READ, "stdout")
        sel.register(proc.stderr.fileno(), selectors.EVENT_READ, "stderr")
        deadline = time.monotonic() + timeout
        while sel.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                timed_out = True
                break
            try:
                events = sel.select(timeout=min(remaining, 0.2))
            except InterruptedError:
                continue
            for key, _mask in events:
                stream_name = key.data
                try:
                    chunk = os.read(key.fd, 16384)
                except BlockingIOError:
                    continue
                except OSError:
                    chunk = b""
                if not chunk:
                    try:
                        sel.unregister(key.fd)
                    except KeyError:
                        pass
                    continue
                buf = buffers[stream_name]
                buf.extend(chunk)
                if len(buf) > limits[stream_name]:
                    overflow = stream_name
                    break
            if overflow is not None:
                break
        if not timed_out and overflow is None:
            remaining = max(0.0, deadline - time.monotonic())
            try:
                proc.wait(timeout=remaining)
            except subprocess.TimeoutExpired:
                timed_out = True
        if timed_out:
            _terminate_cli_group(proc)
            die("obsidian CLI timed out", 4)
        if overflow is not None:
            _terminate_cli_group(proc)
            die(
                f"obsidian CLI {overflow} exceeded bounded limit of "
                f"{limits[overflow]} bytes",
                4,
            )
        if proc.returncode != 0:
            detail = buffers["stderr"].decode("utf-8", errors="replace").strip()
            if not detail:
                detail = buffers["stdout"].decode("utf-8", errors="replace").strip()
            detail = detail[:200]
            die(
                f"obsidian CLI failed with exit code {proc.returncode}"
                + (f": {detail}" if detail else ""),
                4,
            )
    finally:
        try:
            sel.close()
        except Exception:
            pass
        if proc.poll() is None:
            _terminate_cli_group(proc)
        for stream in (proc.stdout, proc.stderr):
            try:
                stream.close()
            except OSError:
                pass

    stdout_bytes = bytes(buffers["stdout"])
    try:
        stdout = stdout_bytes.decode("utf-8")
    except UnicodeDecodeError:
        die("obsidian CLI returned invalid UTF-8 output", 4)
    if "\x00" in stdout:
        die("obsidian CLI returned malformed output (NUL byte)", 4)
    return stdout


_SEARCH_EMPTY_MESSAGES = {"No matches found.", "No results found."}
_BACKLINK_EMPTY_MESSAGES = {
    "No backlinks found.",
    "No matches found.",
    "No results found.",
}
_TAG_EMPTY_MESSAGES = {
    "No tags found.",
    "No matches found.",
    "No results found.",
}


def _cli_lines(out: str) -> list[str]:
    if out == "":
        return []
    if "\r" in out:
        die("obsidian CLI returned unstructured output (carriage return)", 4)
    lines = out.split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    for line in lines:
        if line == "":
            die("obsidian CLI returned unstructured output (blank line)", 4)
        if any(ord(ch) < 32 and ch != "\t" or ord(ch) == 127 for ch in line):
            die("obsidian CLI returned malformed control characters", 4)
    return lines


def _reject_cli_error_text(line: str) -> None:
    if line.startswith("Error:") or line.startswith("error:"):
        die(f"obsidian CLI error: {line[:200]}", 4)


def _validate_cli_path(
    raw: str, paths: ResolvedPaths, allowed_exts: tuple[str, ...]
) -> tuple[bool, str]:
    if (
        not raw
        or raw != raw.strip()
        or raw.startswith("/")
        or raw.endswith("/")
        or "\\" in raw
        or ":" in raw
        or "\x00" in raw
        or len(raw.encode("utf-8")) > 4096
    ):
        die(f"obsidian CLI returned malformed path: {raw[:120]}", 4)
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        die(f"obsidian CLI returned malformed path: {raw[:120]}", 4)
    components = raw.split("/")
    if len(components) > MAX_PATH_COMPONENTS:
        die("obsidian CLI returned an over-deep path", 4)
    if any(part in ("", ".", "..") for part in components):
        die(f"obsidian CLI returned malformed path: {raw[:120]}", 4)
    lowered = raw.lower()
    if not any(lowered.endswith(ext) for ext in allowed_exts):
        die(f"obsidian CLI returned unstructured path output: {raw[:120]}", 4)
    in_scope = raw.startswith(paths.root_rel + "/")
    return in_scope, raw


def _parse_search_output(
    out: str, paths: ResolvedPaths, *, context: bool
) -> str:
    lines = _cli_lines(out)
    if not lines:
        return ""
    if len(lines) == 1 and lines[0].strip() in _SEARCH_EMPTY_MESSAGES:
        return ""
    kept: list[str] = []
    hidden = False
    for line in lines:
        _reject_cli_error_text(line)
        if line.strip() in _SEARCH_EMPTY_MESSAGES:
            die("obsidian CLI returned mixed empty-result and structured output", 4)
        if context:
            match = re.match(r"^(.*?):([1-9]\d{0,9}):(.*)$", line)
            if match is None:
                die("obsidian CLI returned unstructured search-context output", 4)
            raw_path, line_no, content = match.groups()
            if any(
                (ord(ch) < 32 and ch != "\t") or ord(ch) == 127 for ch in content
            ):
                die("obsidian CLI returned malformed search-context content", 4)
            in_scope, _ = _validate_cli_path(raw_path, paths, (".md",))
            if not in_scope:
                hidden = True
                continue
            kept.append(f"{raw_path}:{line_no}:{content}")
        else:
            in_scope, raw_path = _validate_cli_path(line, paths, (".md",))
            if not in_scope:
                hidden = True
                continue
            kept.append(raw_path)
    if hidden:
        # Do not disclose the number of out-of-scope results (aggregate leak).
        kept.append("(out-of-scope result(s) hidden)")
    return "\n".join(kept)


def _parse_backlinks_output(
    out: str, paths: ResolvedPaths, *, counts: bool
) -> str:
    lines = _cli_lines(out)
    if not lines:
        return ""
    if len(lines) == 1 and lines[0].strip() in _BACKLINK_EMPTY_MESSAGES:
        return ""
    kept: list[str] = []
    hidden = False
    for line in lines:
        _reject_cli_error_text(line)
        if line.strip() in _BACKLINK_EMPTY_MESSAGES:
            die("obsidian CLI returned mixed empty-result and structured output", 4)
        columns = line.split("\t")
        if len(columns) > 2:
            die("obsidian CLI returned unstructured backlinks output", 4)
        if len(columns) == 2:
            if not counts:
                die("obsidian CLI returned unexpected aggregate columns", 4)
            if not re.fullmatch(r"[0-9]{1,9}", columns[1]):
                die("obsidian CLI returned malformed backlink count", 4)
        in_scope, raw_path = _validate_cli_path(
            columns[0], paths, (".md", ".canvas")
        )
        if not in_scope:
            hidden = True
            continue
        kept.append(raw_path if len(columns) == 1 else f"{raw_path}\t{columns[1]}")
    if hidden:
        kept.append("(out-of-scope result(s) hidden)")
    return "\n".join(kept)


def _parse_tags_output(out: str, *, counts: bool) -> str:
    lines = _cli_lines(out)
    if not lines:
        return ""
    if len(lines) == 1 and lines[0].strip() in _TAG_EMPTY_MESSAGES:
        return ""
    kept: list[str] = []
    for line in lines:
        _reject_cli_error_text(line)
        if line.strip() in _TAG_EMPTY_MESSAGES:
            die("obsidian CLI returned mixed empty-result and structured output", 4)
        columns = line.split("\t")
        if len(columns) > 2:
            die("obsidian CLI returned unstructured tags output", 4)
        if len(columns) == 2:
            if not counts:
                die("obsidian CLI returned unexpected aggregate columns", 4)
            if not re.fullmatch(r"[0-9]{1,9}", columns[1]):
                die("obsidian CLI returned malformed tag count", 4)
        tag = columns[0]
        if re.fullmatch(r"[0-9]+", tag):
            die("obsidian CLI returned aggregate output instead of tags", 4)
        if not re.fullmatch(r"#?[\w\-/.]+", tag, re.UNICODE):
            die("obsidian CLI returned unstructured tags output", 4)
        kept.append(tag if len(columns) == 1 else f"{tag}\t{columns[1]}")
    return "\n".join(kept)


def _parse_property_output(out: str) -> str:
    if out.startswith("Error:") or out.startswith("error:"):
        die(f"obsidian CLI error: {out.splitlines()[0][:200]}", 4)
    return out


def _dispatch_cli(cfg: BrokerConfig, paths: ResolvedPaths, argv: list[str]) -> int:
    if not argv:
        die(
            "usage: obsidian-cli-research "
            "<read|search|search-context|backlinks|tags|property-read> ... "
            "(writes are disabled — use the verified fs broker obsidian-research)"
        )
    op = argv[0]
    args = argv[1:]
    if op in ("-h", "--help", "help"):
        print(
            "usage: obsidian-cli-research <read|search|search-context|backlinks|tags|"
            "property-read> ...",
            file=sys.stderr,
        )
        return 2
    if op == "--version":
        print(f"obsidian-cli-research {cfg.version}")
        return 0
    for arg in args:
        if arg.startswith("vault=") or arg.startswith("file="):
            die(f"denied: ambiguous/vault-wide argument rejected: {arg}")
        if arg.startswith("name=") and op != "property-read":
            die(f"denied: ambiguous/vault-wide argument rejected: {arg}")
    denied_prefixes = (
        "dev",
        "delete",
        "move",
        "rename",
        "aliases",
        "daily",
        "tasks",
        "task",
        "plugin",
        "property:set",
        "search:open",
        "vault",
        "open",
        "create:",
        "app",
        "setting",
        "config",
        "eval",
        "help:",
    )
    if any(op == prefix or op.startswith(prefix + ":") for prefix in denied_prefixes):
        die(f"denied: forbidden operation: {op}")
    if op in ("create", "append", "prepend"):
        die(
            f"denied: write operations are disabled on this wrapper; "
            f"use the verified filesystem broker 'obsidian-research {op} "
            "<vault-relative path>' instead"
        )
    if op == "read":
        if len(args) != 1:
            die("usage: read <vault-relative .md path>")
        first = args[0][5:] if args[0].startswith("path=") else args[0]
        parsed = _parse_path(first, paths)
        with _open_note_fd(paths, parsed) as (fd, _st):
            data = _read_fd_bounded(fd, MAX_READ_BYTES, parsed.rel_vault)
        sys.stdout.buffer.write(data)
        return 0
    if op in ("search", "search-context"):
        if not args:
            die("usage: search <query> [limit=<n>] [case]")
        query = args[0]
        limit = "50"
        extra: list[str] = []
        for arg in args[1:]:
            if arg == "case":
                extra.append("case")
            elif arg.startswith("limit="):
                if not re.match(r"^limit=\d{1,4}$", arg):
                    die(f"denied: invalid limit: {arg}")
                limit = arg.split("=", 1)[1]
            else:
                die(f"denied: unsupported search argument: {arg}")
        if len(query) > 400 or re.search(r"[\x00\n\r]", query):
            die("invalid query")
        cli_cmd = "search:context" if op == "search-context" else "search"
        out = _run_cli(
            cfg,
            [cli_cmd, f"query={query}", f"path={paths.root_rel}", f"limit={limit}", *extra],
        )
        filtered = _parse_search_output(out, paths, context=(op == "search-context"))
        if filtered:
            print(filtered)
        return 0
    if op == "backlinks":
        if not args:
            die("usage: backlinks <vault-relative .md path> [counts]")
        parsed = _parse_path(args[0], paths)
        _with_validated_note(paths, parsed)
        cli_args = ["backlinks", f"path={parsed.rel_vault}"]
        allowed = {"counts"}
        for arg in args[1:]:
            if arg == "total":
                die("denied: aggregate total output is not permitted")
            if arg not in allowed:
                die(f"denied: unsupported backlinks argument: {arg}")
            cli_args.append(arg)
        out = _run_cli(cfg, cli_args)
        filtered = _parse_backlinks_output(out, paths, counts=("counts" in args))
        if filtered:
            print(filtered)
        return 0
    if op == "tags":
        if not args:
            die("usage: tags <vault-relative .md path> [counts|sort=count]")
        parsed = _parse_path(args[0], paths)
        _with_validated_note(paths, parsed)
        allowed = {"counts", "sort=count"}
        cli_args = ["tags", f"path={parsed.rel_vault}"]
        for arg in args[1:]:
            if arg == "total":
                die("denied: aggregate total output is not permitted")
            if arg not in allowed:
                die(f"denied: unsupported tags argument: {arg}")
            cli_args.append(arg)
        out = _run_cli(cfg, cli_args)
        filtered = _parse_tags_output(out, counts=("counts" in args))
        if filtered:
            print(filtered)
        return 0
    if op == "property-read":
        if len(args) != 2 or not args[1].startswith("name="):
            die("usage: property-read <vault-relative .md path> name=<property>")
        parsed = _parse_path(args[0], paths)
        _with_validated_note(paths, parsed)
        name = args[1][5:]
        if not re.match(r"^[^\x00\n=]{1,120}$", name):
            die("invalid property name")
        out = _run_cli(
            cfg,
            ["property:read", f"path={parsed.rel_vault}", f"name={name}"],
        )
        value = _parse_property_output(out)
        if value:
            sys.stdout.write(value if value.endswith("\n") else value + "\n")
        return 0
    die(
        f"denied: unknown operation: {op} (allowed: read search "
        "search-context backlinks tags property-read)"
    )


def _with_validated_note(paths: ResolvedPaths, parsed: ParsedPath) -> None:
    with _open_note_fd(paths, parsed):
        pass


def run_entrypoint(config: BrokerConfig, argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    try:
        if argv and argv[0] == "--version":
            print(f"{config.source} {config.version}")
            return 0
        paths = _resolve_paths(config)
        if config.source == "obsidian-cli-research":
            return _dispatch_cli(config, paths, argv)
        return _dispatch_fs(config, paths, argv)
    except WrapperError as exc:
        sys.stderr.write(f"{config.source}: {exc.message}\n")
        return exc.code
    except BrokenPipeError:
        return 1
    except OSError as exc:
        sys.stderr.write(f"{config.source}: filesystem error: {exc}\n")
        return 6
