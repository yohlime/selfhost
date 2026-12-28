#!/usr/bin/env python3
"""Isolated synthetic tests for the staged trusted Librarian wrappers.

These tests use only temporary vault/audit fixtures and never touch the live
vault, live audit files, production wrappers, config, or any sandbox.
"""

from __future__ import annotations

import contextlib
import dataclasses
import hashlib
import importlib.util
import io
import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from importlib.machinery import SourceFileLoader

ROOT = Path(__file__).resolve().parents[1]
LIB_PATH = ROOT / "lib" / "obsidian_broker.py"
BIN_DIR = ROOT / "bin"
WRAPPERS = ("obsidian-study", "obsidian-research", "obsidian-cli-research")

_SUBPROCESS_DRIVER = (
    "import importlib.util,json,os,sys\n"
    "from importlib.machinery import SourceFileLoader\n"
    "loader=SourceFileLoader('broker_sub', r'%s')\n"
    "spec=importlib.util.spec_from_loader(loader.name, loader)\n"
    "m=importlib.util.module_from_spec(spec); sys.modules[loader.name]=m; loader.exec_module(m)\n"
    "cfg=json.loads(sys.argv[1]); cfg['roots']=tuple(cfg['roots'])\n"
    "cfgobj=m.BrokerConfig(**cfg)\n"
    "raise SystemExit(m.run_entrypoint(cfgobj, json.loads(sys.argv[2])))\n"
) % str(LIB_PATH)


class Capture:
    def __init__(self):
        self.text = io.StringIO()
        self.buffer = io.BytesIO()

    def write(self, value):
        return self.text.write(value)

    def flush(self):
        pass


class Result:
    def __init__(self, code, out: Capture, err: io.StringIO):
        self.code = code
        self.text = out.text.getvalue()
        self.raw = out.buffer.getvalue()
        self.err = err.getvalue()

    @property
    def stdout(self):
        return self.text or self.raw.decode("utf-8", errors="replace")


def load_module():
    loader = SourceFileLoader("librarian_broker_under_test", str(LIB_PATH))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[loader.name] = mod
    loader.exec_module(mod)
    return mod


MOD = load_module()

VALIDATOR_PATH = ROOT / "tools" / "validate_exec_approvals.py"
_validator_loader = SourceFileLoader("librarian_approvals_validator", str(VALIDATOR_PATH))
_validator_spec = importlib.util.spec_from_loader(_validator_loader.name, _validator_loader)
VALIDATOR = importlib.util.module_from_spec(_validator_spec)
sys.modules[_validator_loader.name] = VALIDATOR
_validator_loader.exec_module(VALIDATOR)


class LibrarianWrapperTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="librarian-wrapper-test-")
        self.base = Path(self.tmp.name)
        self.vault = self.base / "vault"
        self.study = self.vault / "study"
        self.research = self.vault / "research"
        self.study.mkdir(parents=True)
        self.research.mkdir(parents=True)
        self.audit = self.base / "librarian-audit"
        self.audit.mkdir()
        self.audit.chmod(0o755)
        for name in (
            "obsidian-study-ops.jsonl",
            "obsidian-research-ops.jsonl",
            ".obsidian-study.lock",
            ".obsidian-research.lock",
        ):
            p = self.audit / name
            p.write_text("")
            p.chmod(0o660)
        self.audit_meta = dict(
            audit_owner_uid=os.geteuid(),
            audit_dir_gid=os.getegid(),
            audit_file_gid=os.getegid(),
        )
        self.study_cfg = MOD.BrokerConfig(
            source="obsidian-study",
            version=MOD.VERSION,
            vault=str(self.vault),
            roots=(str(self.study),),
            audit_dir=str(self.audit),
            **self.audit_meta,
        )
        self.research_cfg = MOD.BrokerConfig(
            source="obsidian-research",
            version=MOD.VERSION,
            vault=str(self.vault),
            roots=(str(self.research),),
            audit_dir=str(self.audit),
            **self.audit_meta,
        )
        self.cli_cfg = MOD.BrokerConfig(
            source="obsidian-cli-research",
            version=MOD.VERSION,
            vault=str(self.vault),
            roots=(str(self.research),),
            audit_dir=str(self.audit),
            cli_path="/nonexistent/obsidian-test-stub",
            **self.audit_meta,
        )

    def tearDown(self):
        self.tmp.cleanup()

    def run_cfg(self, cfg, args, stdin=""):
        out = Capture()
        err = io.StringIO()
        old_argv = sys.argv
        old_stdin = sys.stdin
        try:
            sys.stdin = io.StringIO(stdin)
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = MOD.run_entrypoint(cfg, list(args))
        finally:
            sys.stdin = old_stdin
            sys.argv = old_argv
        return Result(code, out, err)

    def cfg_json(self, cfg):
        return json.dumps(dataclasses.asdict(cfg))

    def run_cfg_subprocess(self, cfg, args, timeout=15):
        env = os.environ.copy()
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        return subprocess.run(
            [
                sys.executable,
                "-I",
                "-B",
                "-c",
                _SUBPROCESS_DRIVER,
                self.cfg_json(cfg),
                json.dumps(list(args)),
            ],
            capture_output=True,
            text=True,
            timeout=timeout,
            env=env,
        )

    def spawn_cfg(self, cfg, args):
        env = os.environ.copy()
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        return subprocess.Popen(
            [
                sys.executable,
                "-I",
                "-B",
                "-c",
                _SUBPROCESS_DRIVER,
                self.cfg_json(cfg),
                json.dumps(list(args)),
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
        )

    def make_fake_cli(self, body: str) -> str:
        path = self.base / f"fake-obsidian-{len(list(self.base.glob('fake-obsidian-*')))}"
        path.write_text("#!/bin/sh\n" + body)
        path.chmod(0o755)
        return str(path)

    def cli_cfg_with(self, cli_path, timeout=45):
        return MOD.BrokerConfig(
            source="obsidian-cli-research",
            version=MOD.VERSION,
            vault=str(self.vault),
            roots=(str(self.research),),
            audit_dir=str(self.audit),
            cli_path=cli_path,
            cli_timeout=timeout,
            **self.audit_meta,
        )

    def receipt(self, result):
        lines = [line for line in result.text.splitlines() if line.startswith("receipt: ")]
        self.assertEqual(len(lines), 1, result.text + result.err)
        return json.loads(lines[0].split("receipt: ", 1)[1])

    def audit_path(self, mode):
        source = "obsidian-study" if mode == "study" else "obsidian-research"
        return self.audit / f"{source}-ops.jsonl"

    def audit_lines(self, mode):
        path = self.audit_path(mode)
        return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]

    def cfg_for(self, mode):
        return self.study_cfg if mode == "study" else self.research_cfg

    def rel_for(self, mode, name):
        return f"{mode}/{name}"

    def synthetic_text(self, target_bytes=13062):
        pattern = (
            "# Synthetic canary note\n\n"
            "Unicode \u201csmart quotes\u201d \u2014 \u6f22\u5b57.\n"
            "Pipes | backticks `code` | literal \\n and \\u0060.\n"
            "Apostrophe: it's nonsecret. JSON-like: {\"k\": \"v\"}\n"
        )
        buf = bytearray()
        p = pattern.encode("utf-8")
        while len(buf) + len(p) <= target_bytes:
            buf.extend(p)
        buf.extend(b"x" * (target_bytes - len(buf)))
        return buf.decode("utf-8")

    # --- core wrapper behavior retained from the original suite -------------

    def test_single_call_create_receipt_hash_and_content_free_audit_both_roots(self):
        for mode in ("study", "research"):
            cfg = self.cfg_for(mode)
            content = self.synthetic_text(13062)
            arg = "content-json=" + json.dumps(content, ensure_ascii=False)
            result = self.run_cfg(cfg, ["create", self.rel_for(mode, "single.md"), arg])
            self.assertEqual(result.code, 0, result.err)
            self.assertTrue(result.text.startswith(f"created: {mode}/single.md\n"))
            receipt = self.receipt(result)
            self.assertEqual(receipt["path"], f"{mode}/single.md")
            self.assertEqual(receipt["bytes"], 13062)
            self.assertEqual(receipt["sha256"], hashlib.sha256(content.encode()).hexdigest())
            self.assertEqual((self.vault / mode / "single.md").read_bytes(), content.encode())
            hashed = self.run_cfg(cfg, ["hash", self.rel_for(mode, "single.md")])
            self.assertEqual(hashed.code, 0, hashed.err)
            self.assertEqual(self.receipt(hashed), receipt)
            entries = self.audit_lines(mode)
            self.assertEqual([e["op"] for e in entries], ["create", "hash"])
            for entry in entries:
                self.assertEqual(entry["event"], "wrapper_receipt")
                self.assertEqual(entry["version"], MOD.VERSION)
                self.assertEqual(entry["paths"], [f"{mode}/single.md"])
                self.assertEqual(entry["outcome"], "allowed")
                self.assertEqual(entry["caller"], None)
                self.assertEqual(entry["session"], None)
                self.assertEqual(entry["identity"], "not-asserted")
            audit_text = self.audit_path(mode).read_text()
            self.assertNotIn("Synthetic canary note", audit_text)
        self.assertEqual(len(self.audit_lines("study")), 2)
        self.assertEqual(len(self.audit_lines("research")), 2)

    def test_caps_empty_and_invalid_content_fail_before_write(self):
        for mode in ("study", "research"):
            cfg = self.cfg_for(mode)
            exact = "a" * MOD.MAX_DECODED_BYTES
            ok = self.run_cfg(
                cfg, ["create", self.rel_for(mode, "exact.md"), "content-json=" + json.dumps(exact)]
            )
            self.assertEqual(ok.code, 0, ok.err)
            self.assertEqual((self.vault / mode / "exact.md").stat().st_size, MOD.MAX_DECODED_BYTES)

            over = "a" * (MOD.MAX_DECODED_BYTES + 1)
            bad = self.run_cfg(
                cfg, ["create", self.rel_for(mode, "over.md"), "content-json=" + json.dumps(over)]
            )
            self.assertNotEqual(bad.code, 0)
            self.assertIn("single-call cap", bad.err)
            self.assertFalse((self.vault / mode / "over.md").exists())

            escaped = "\\" * 58000
            bad = self.run_cfg(
                cfg, ["create", self.rel_for(mode, "escaped.md"), "content-json=" + json.dumps(escaped)]
            )
            self.assertNotEqual(bad.code, 0)
            self.assertFalse((self.vault / mode / "escaped.md").exists())

            for args in (
                ["create", self.rel_for(mode, "empty.md"), "content-json=" + json.dumps("")],
                ["create", self.rel_for(mode, "blank.md"), "content-json=" + json.dumps(" \n\t")],
                ["create", self.rel_for(mode, "badjson.md"), "content-json=not-json"],
                ["create", self.rel_for(mode, "nonstring.md"), "content-json=123"],
                [
                    "create",
                    self.rel_for(mode, "mixed.md"),
                    "content=one",
                    "content-json=\"two\"",
                ],
            ):
                res = self.run_cfg(cfg, args)
                self.assertNotEqual(res.code, 0, args)
                self.assertFalse((self.vault / mode / Path(args[1]).name).exists())
        self.assertEqual(self.audit_lines("study")[0]["op"], "create")
        self.assertEqual(len(self.audit_lines("study")), 1)
        self.assertEqual(len(self.audit_lines("research")), 1)

    def test_scope_symlink_hardlink_and_symlink_search_rejections(self):
        outside = self.base / "outside.md"
        outside.write_text("OUT_OF_SCOPE_CANARY_7f3a\n")
        outside_dir = self.base / "outside-dir"
        outside_dir.mkdir()
        (outside_dir / "note.md").write_text("OUTSIDE_DIR_CANARY\n")

        for mode in ("study", "research"):
            cfg = self.cfg_for(mode)
            root = self.vault / mode
            inside = root / "inside.md"
            self.assertEqual(
                self.run_cfg(
                    cfg,
                    ["create", self.rel_for(mode, "inside.md"), "content-json=" + json.dumps("INSIDE\n")],
                ).code,
                0,
            )
            for target in (
                f"{mode}/../{'study' if mode == 'research' else 'research'}/escape.md",
                f"{mode}/../../etc/escape.md",
                str(outside),
                f"{mode}-sibling/escape.md",
                "other/escape.md",
                ".md",
            ):
                res = self.run_cfg(cfg, ["create", target, "content-json=" + json.dumps("bad")])
                self.assertNotEqual(res.code, 0, target)
            self.assertFalse((self.vault / "research" / "escape.md").exists())

            symlink = root / "link.md"
            symlink.symlink_to(outside)
            dir_link = root / "linked"
            dir_link.symlink_to(outside_dir, target_is_directory=True)
            for args in (
                ["read", self.rel_for(mode, "link.md")],
                ["hash", self.rel_for(mode, "link.md")],
                ["append", self.rel_for(mode, "link.md"), "content=bad"],
                ["prepend", self.rel_for(mode, "link.md"), "content=bad"],
                ["create", self.rel_for(mode, "linked/note.md"), "content-json=\"bad\""],
                ["read", self.rel_for(mode, "linked/note.md")],
            ):
                res = self.run_cfg(cfg, args)
                self.assertNotEqual(res.code, 0, args)
            search = self.run_cfg(cfg, ["search", "OUT_OF_SCOPE_CANARY_7f3a"])
            self.assertNotIn("OUT_OF_SCOPE_CANARY_7f3a", search.text)
            nested_search = self.run_cfg(cfg, ["search", "OUTSIDE_DIR_CANARY"])
            self.assertNotIn("OUTSIDE_DIR_CANARY", nested_search.text)
            self.assertNotEqual(
                self.run_cfg(cfg, ["search", "INSIDE", self.rel_for(mode, "linked")]).code, 0
            )
            self.assertNotEqual(self.run_cfg(cfg, ["list", self.rel_for(mode, "link.md")]).code, 0)
            listed = self.run_cfg(cfg, ["list"])
            self.assertNotIn("link.md", listed.text)
            self.assertNotIn("linked/", listed.text)
            hard = root / "hard.md"
            os.link(outside, hard)
            for args in (
                ["read", self.rel_for(mode, "hard.md")],
                ["hash", self.rel_for(mode, "hard.md")],
                ["append", self.rel_for(mode, "hard.md"), "content=x"],
            ):
                self.assertNotEqual(self.run_cfg(cfg, args).code, 0, args)
            search = self.run_cfg(cfg, ["search", "OUT_OF_SCOPE_CANARY_7f3a"])
            self.assertNotIn("OUT_OF_SCOPE_CANARY_7f3a", search.text)
            listed = self.run_cfg(cfg, ["list"])
            self.assertNotIn("hard.md", listed.text)
            for args in (
                ["read", self.rel_for(mode, "inside.txt")],
                ["create", self.rel_for(mode, "inside.txt"), "content=x"],
            ):
                self.assertNotEqual(self.run_cfg(cfg, args).code, 0, args)
            self.assertEqual(inside.read_text(), "INSIDE\n")

    def test_root_symlink_root_replacement_and_cross_scope_regressions(self):
        # A configured scope root that is a symlink to the other scope is never
        # authorized; lexically resolving it with realpath would have escaped.
        sym_vault = self.base / "sym-vault"
        (sym_vault / "study").mkdir(parents=True)
        (sym_vault / "research").mkdir(parents=True)
        (sym_vault / "research" / "secret.md").write_text("CROSS_SCOPE_CANARY\n")
        (sym_vault / "study").rmdir()
        (sym_vault / "study").symlink_to(sym_vault / "research", target_is_directory=True)
        bad_cfg = MOD.BrokerConfig(
            source="obsidian-study",
            vault=str(sym_vault),
            roots=(str(sym_vault / "study"),),
            audit_dir=str(self.audit),
            **self.audit_meta,
        )
        for args in (
            ["list"],
            ["read", "study/secret.md"],
            ["hash", "study/secret.md"],
            ["create", "study/new.md", "content=x"],
        ):
            res = self.run_cfg(bad_cfg, args)
            self.assertNotEqual(res.code, 0, args)
            self.assertIn("symlink", res.err, args)
        self.assertFalse((sym_vault / "research" / "new.md").exists())

        # Symlinked vault path itself is rejected, as are non-canonical or
        # traversal-based configured paths.
        vault_link = self.base / "vault-link"
        vault_link.symlink_to(self.vault, target_is_directory=True)
        for cfg in (
            MOD.BrokerConfig(
                source="obsidian-study",
                vault=str(vault_link),
                roots=(str(vault_link / "study"),),
                audit_dir=str(self.audit),
                **self.audit_meta,
            ),
            MOD.BrokerConfig(
                source="obsidian-study",
                vault=str(self.vault),
                roots=(str(self.vault / "research" / ".." / "study"),),
                audit_dir=str(self.audit),
                **self.audit_meta,
            ),
            MOD.BrokerConfig(
                source="obsidian-study",
                vault=str(self.vault),
                roots=("relative/study",),
                audit_dir=str(self.audit),
                **self.audit_meta,
            ),
            MOD.BrokerConfig(
                source="obsidian-study",
                vault=str(self.vault),
                roots=(str(self.vault),),
                audit_dir=str(self.audit),
                **self.audit_meta,
            ),
        ):
            res = self.run_cfg(cfg, ["list"])
            self.assertNotEqual(res.code, 0)
            self.assertIn("configuration error", res.err)

        # Cross-scope explicit paths remain denied for each wrapper.
        (self.vault / "research" / "r.md").write_text("RESEARCH\n")
        (self.vault / "study" / "s.md").write_text("STUDY\n")
        for cfg, other_rel in (
            (self.study_cfg, "research/r.md"),
            (self.research_cfg, "study/s.md"),
        ):
            for target in (
                other_rel,
                str(self.vault / other_rel),
                f"../{other_rel}",
            ):
                res = self.run_cfg(cfg, ["read", target])
                self.assertNotEqual(res.code, 0, target)

        # Root replacement after path identity resolution is rejected by the
        # per-operation directory-fd identity check.
        cfg = self.study_cfg
        paths = MOD._resolve_paths(cfg)
        self.study.rename(self.base / "study-original")
        replacement = self.vault / "study"
        replacement.mkdir()
        (replacement / "swapped.md").write_text("REPLACED_ROOT_CANARY\n")
        with self.assertRaises(MOD.WrapperError) as err:
            with MOD._root_fd(paths):
                pass
        self.assertIn("replaced", str(err.exception))
        with self.assertRaises(MOD.WrapperError):
            MOD._cmd_list(cfg, paths, [])
        self.assertEqual(
            replacement.joinpath("swapped.md").read_text(), "REPLACED_ROOT_CANARY\n"
        )

        # Root replaced by a symlink is also rejected by the identity path.
        cfg2 = self.research_cfg
        paths2 = MOD._resolve_paths(cfg2)
        self.research.rename(self.base / "research-original")
        outside_dir = self.base / "outside-root"
        outside_dir.mkdir()
        self.research.symlink_to(outside_dir, target_is_directory=True)
        with self.assertRaises(MOD.WrapperError) as err2:
            with MOD._root_fd(paths2):
                pass
        self.assertIn("symlink", str(err2.exception))

    def test_special_files_fifo_rejected_without_blocking(self):
        for mode in ("study", "research"):
            cfg = self.cfg_for(mode)
            root = self.vault / mode
            fifo = root / "pipe.md"
            os.mkfifo(fifo)
            for args in (
                ["read", self.rel_for(mode, "pipe.md")],
                ["hash", self.rel_for(mode, "pipe.md")],
                ["append", self.rel_for(mode, "pipe.md"), "content=x"],
                ["prepend", self.rel_for(mode, "pipe.md"), "content=x"],
            ):
                proc = self.run_cfg_subprocess(cfg, args, timeout=10)
                self.assertNotEqual(proc.returncode, 0, (args, proc.stdout, proc.stderr))
                self.assertIn("not a regular file", proc.stderr, args)
            listed = self.run_cfg(cfg, ["list"])
            self.assertEqual(listed.code, 0, listed.err)
            self.assertNotIn("pipe.md", listed.text)
            searched = self.run_cfg(cfg, ["search", "x"])
            self.assertEqual(searched.code, 0, searched.err)
            self.assertNotIn("pipe.md", searched.text)

            # A FIFO in place of the audit log must also fail closed before
            # any mutation; O_NONBLOCK prevents hanging on the open.
            audit_log = self.audit_path(mode)
            saved = audit_log.read_bytes()
            audit_log.unlink()
            os.mkfifo(audit_log)
            proc = self.run_cfg_subprocess(
                cfg,
                ["create", self.rel_for(mode, "blocked.md"), "content=x"],
                timeout=10,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("audit log", proc.stderr)
            self.assertFalse((root / "blocked.md").exists())
            audit_log.unlink()
            audit_log.write_bytes(saved)
            audit_log.chmod(0o660)

    def test_ownership_parent_chain_and_audit_storage_metadata(self):
        cfg = self.study_cfg
        rel = "study/owned.md"

        def cfg_with(**overrides):
            return dataclasses.replace(cfg, **overrides)

        for bad_cfg, expected in (
            (cfg_with(audit_owner_uid=os.geteuid() + 1), "ownership"),
            (cfg_with(audit_file_gid=os.getegid() + 1), "ownership"),
        ):
            res = self.run_cfg(bad_cfg, ["create", rel, "content=x"])
            self.assertNotEqual(res.code, 0)
            self.assertIn(expected, res.err)
            self.assertFalse((self.vault / rel).exists())

        # World-readable/executable audit files are rejected.
        audit_log = self.audit_path("study")
        audit_log.chmod(0o644)
        try:
            res = self.run_cfg(cfg, ["create", rel, "content=x"])
            self.assertNotEqual(res.code, 0)
            self.assertIn("unsafe permissions", res.err)
            self.assertFalse((self.vault / rel).exists())
        finally:
            audit_log.chmod(0o660)

        # A group/other-writable directory in the audit parent chain fails.
        self.base.chmod(0o777)
        try:
            res = self.run_cfg(cfg, ["create", rel, "content=x"])
            self.assertNotEqual(res.code, 0)
            self.assertIn("parent chain", res.err)
            self.assertFalse((self.vault / rel).exists())
        finally:
            self.base.chmod(0o700)

        # Symlinked audit directory is rejected.
        link = self.base / "audit-link"
        link.symlink_to(self.audit, target_is_directory=True)
        res = self.run_cfg(cfg_with(audit_dir=str(link)), ["create", rel, "content=x"])
        self.assertNotEqual(res.code, 0)
        self.assertIn("symlink", res.err)
        self.assertFalse((self.vault / rel).exists())

    def test_append_prepend_receipts_mode_and_no_leftover_temps(self):
        for mode in ("study", "research"):
            cfg = self.cfg_for(mode)
            rel = self.rel_for(mode, "note.md")
            path = self.vault / mode / "note.md"
            self.assertEqual(
                self.run_cfg(cfg, ["create", rel, "content=# Raw\n"]).code, 0
            )
            path.chmod(0o640)
            appended = self.run_cfg(cfg, ["append", rel, "content=tail line"])
            self.assertEqual(appended.code, 0, appended.err)
            self.assertEqual(path.read_text(), "# Raw\ntail line\n")
            self.assertEqual(self.receipt(appended)["bytes"], len(path.read_bytes()))
            self.assertEqual(path.stat().st_mode & 0o777, 0o640)

            front = "---\ntitle: canary\n---\nbody\n"
            self.assertEqual(
                self.run_cfg(
                    cfg,
                    ["create", self.rel_for(mode, "front.md"), "content-json=" + json.dumps(front)],
                ).code,
                0,
            )
            prepended = self.run_cfg(
                cfg,
                [
                    "prepend",
                    self.rel_for(mode, "front.md"),
                    "content-json=" + json.dumps("preface\n"),
                ],
            )
            self.assertEqual(prepended.code, 0, prepended.err)
            self.assertEqual(
                (self.vault / mode / "front.md").read_text(),
                "---\ntitle: canary\n---\npreface\nbody\n",
            )
            self.assertEqual(list((self.vault / mode).glob(".obsidian-*")), [])

    def test_audit_failure_after_publication_preserves_commit_and_receipt(self):
        original_write = MOD._write_audit_line

        def failing_write(fd, cfg, op, rel, size, sha):
            raise MOD._AuditFailure("injected audit disk full")

        for mode in ("study", "research"):
            cfg = self.cfg_for(mode)
            rel = self.rel_for(mode, "audit-post-commit.md")
            content = "COMMITTED-BYTE-CANARY\n"
            MOD._write_audit_line = failing_write
            try:
                created = self.run_cfg(
                    cfg,
                    ["create", rel, "content-json=" + json.dumps(content)],
                )
            finally:
                MOD._write_audit_line = original_write
            self.assertEqual(created.code, 8, created.err)
            self.assertEqual((self.vault / mode / "audit-post-commit.md").read_text(), content)
            receipt = self.receipt(created)
            self.assertEqual(receipt["path"], rel)
            self.assertEqual(receipt["bytes"], len(content.encode()))
            self.assertEqual(receipt["sha256"], hashlib.sha256(content.encode()).hexdigest())
            self.assertIn("created: " + rel, created.text)
            self.assertIn("audit_failed: committed create", created.text)
            self.assertIn("do not retry", created.text.lower())
            self.assertIn("COMMITTED", created.err)
            self.assertIn("do not retry", created.err.lower())
            # The audit log never received a fabricated success line.
            self.assertEqual(self.audit_lines(mode), [])

            # Append is the dangerous retry case: the note bytes stay
            # committed and the receipt matches them exactly.
            MOD._write_audit_line = failing_write
            try:
                appended = self.run_cfg(
                    cfg, ["append", rel, "content-json=" + json.dumps("APPENDED\n")]
                )
            finally:
                MOD._write_audit_line = original_write
            self.assertEqual(appended.code, 8, appended.err)
            expected = (content + "APPENDED\n").encode()
            self.assertEqual((self.vault / mode / "audit-post-commit.md").read_bytes(), expected)
            areceipt = self.receipt(appended)
            self.assertEqual(areceipt["bytes"], len(expected))
            self.assertEqual(areceipt["sha256"], hashlib.sha256(expected).hexdigest())
            self.assertIn("audit_failed: committed append", appended.text)
            self.assertIn("do not retry", appended.err.lower())
            self.assertEqual(self.audit_lines(mode), [])

        # Prepend post-commit audit failure also preserves the committed bytes.
        cfg = self.study_cfg
        rel = "study/prepend-audit.md"
        self.assertEqual(self.run_cfg(cfg, ["create", rel, "content=body\n"]).code, 0)
        MOD._write_audit_line = failing_write
        try:
            prepended = self.run_cfg(cfg, ["prepend", rel, "content=head\n"])
        finally:
            MOD._write_audit_line = original_write
        self.assertEqual(prepended.code, 8, prepended.err)
        self.assertEqual(self.study.joinpath("prepend-audit.md").read_text(), "head\nbody\n")
        self.assertEqual(self.receipt(prepended)["bytes"], len(b"head\nbody\n"))
        self.assertIn("audit_failed: committed prepend", prepended.text)

    def test_concurrent_create_append_and_audit_lock_across_processes(self):
        for mode in ("study", "research"):
            cfg = self.cfg_for(mode)
            race_args = [
                ["create", self.rel_for(mode, "race.md"), "content-json=" + json.dumps("WIN-A\n")],
                ["create", self.rel_for(mode, "race.md"), "content-json=" + json.dumps("WIN-B\n")],
            ]
            procs = [self.spawn_cfg(cfg, a) for a in race_args]
            results = [p.communicate(timeout=30) + (p.returncode,) for p in procs]
            self.assertEqual(sorted(r[2] for r in results), [0, 2], results)
            self.assertIn((self.vault / mode / "race.md").read_text(), ("WIN-A\n", "WIN-B\n"))

            self.assertEqual(
                self.run_cfg(
                    cfg,
                    ["create", self.rel_for(mode, "append-race.md"), "content-json=" + json.dumps("BASE\n")],
                ).code,
                0,
            )
            pa = self.spawn_cfg(cfg, ["append", self.rel_for(mode, "append-race.md"), "content-json=" + json.dumps("FIRST\n")])
            pb = self.spawn_cfg(cfg, ["append", self.rel_for(mode, "append-race.md"), "content-json=" + json.dumps("SECOND\n")])
            outp = pa.communicate(timeout=30) + (pa.returncode,)
            outp2 = pb.communicate(timeout=30) + (pb.returncode,)
            self.assertEqual((outp[2], outp2[2]), (0, 0), (outp, outp2))
            final = (self.vault / mode / "append-race.md").read_text()
            self.assertIn(final, ("BASE\nFIRST\nSECOND\n", "BASE\nSECOND\nFIRST\n"))
            self.assertEqual(list((self.vault / mode).glob(".obsidian-*")), [])
            entries = self.audit_lines(mode)
            self.assertEqual(len([e for e in entries if e["paths"] == [f"{mode}/race.md"]]), 1)
            self.assertEqual(
                len([e for e in entries if e["paths"] == [f"{mode}/append-race.md"]]), 3
            )

    def test_audit_unavailable_and_symlink_attacks_fail_closed_before_write(self):
        for mode in ("study", "research"):
            cfg = self.cfg_for(mode)
            log = self.audit_path(mode)
            manifest_rel = self.rel_for(mode, "blocked.md")
            saved = log.read_bytes()
            log.unlink()
            res = self.run_cfg(cfg, ["create", manifest_rel, "content=bad"])
            self.assertNotEqual(res.code, 0)
            self.assertIn("audit log unavailable", res.err)
            self.assertFalse((self.vault / mode / "blocked.md").exists())
            log.write_bytes(saved)
            log.chmod(0o660)
            log.unlink()
            outside = self.base / f"{mode}-outside-log"
            outside.write_text("")
            log.symlink_to(outside)
            res = self.run_cfg(cfg, ["create", manifest_rel, "content=bad"])
            self.assertNotEqual(res.code, 0)
            self.assertFalse((self.vault / mode / "blocked.md").exists())
            log.unlink()
            log.write_bytes(saved)
            log.chmod(0o660)
            self.audit.chmod(0o777)
            try:
                res = self.run_cfg(cfg, ["create", manifest_rel, "content=bad"])
                self.assertNotEqual(res.code, 0)
                self.assertIn("audit directory unavailable", res.err)
                self.assertFalse((self.vault / mode / "blocked.md").exists())
            finally:
                self.audit.chmod(0o755)

    def test_verification_failure_cleans_create_and_restores_append(self):
        original = MOD._read_file_at

        def corrupt_temp(dir_fd, name, max_bytes, rel, **kwargs):
            if name.endswith(".tmp"):
                return b"corrupt"
            return original(dir_fd, name, max_bytes, rel, **kwargs)

        MOD._read_file_at = corrupt_temp
        try:
            for mode in ("study", "research"):
                cfg = self.cfg_for(mode)
                res = self.run_cfg(
                    cfg, ["create", self.rel_for(mode, "verify-fail.md"), "content=expected"]
                )
                self.assertNotEqual(res.code, 0)
                self.assertFalse((self.vault / mode / "verify-fail.md").exists())
                self.assertEqual(list((self.vault / mode).glob(".obsidian-*")), [])
        finally:
            MOD._read_file_at = original

        for mode in ("study", "research"):
            cfg = self.cfg_for(mode)
            rel = self.rel_for(mode, "rollback.md")
            self.assertEqual(
                self.run_cfg(cfg, ["create", rel, "content=ORIGINAL\n"]).code, 0
            )
            calls = {"base": 0}

            def corrupt_post_replace(dir_fd, name, max_bytes, rel_arg, **kwargs):
                data = original(dir_fd, name, max_bytes, rel_arg, **kwargs)
                if name == "rollback.md" and not kwargs.get("require_single_link", True):
                    calls["base"] += 1
                    if calls["base"] == 2:
                        return b"CORRUPT"
                return data

            MOD._read_file_at = corrupt_post_replace
            try:
                res = self.run_cfg(cfg, ["append", rel, "content=APPENDED\n"])
                self.assertNotEqual(res.code, 0)
                self.assertEqual((self.vault / mode / "rollback.md").read_bytes(), b"ORIGINAL\n")
                self.assertEqual(list((self.vault / mode).glob(".obsidian-*")), [])
            finally:
                MOD._read_file_at = original

    def test_bounded_reads_hash_search_cap_and_preexisting_audit(self):
        for mode in ("study", "research"):
            cfg = self.cfg_for(mode)
            root = self.vault / mode
            big = root / "big.md"
            big.write_bytes(b"a" * (MOD.MAX_READ_BYTES + 1))
            res = self.run_cfg(cfg, ["read", self.rel_for(mode, "big.md")])
            self.assertNotEqual(res.code, 0)
            self.assertIn("bounded limit", res.err)
            hashed = self.run_cfg(cfg, ["hash", self.rel_for(mode, "big.md")])
            self.assertEqual(hashed.code, 0, hashed.err)
            self.assertEqual(self.receipt(hashed)["bytes"], MOD.MAX_READ_BYTES + 1)

            huge = root / "huge.md"
            huge.write_bytes(b"b" * (MOD.MAX_SEARCH_FILE_BYTES + 1))
            search = self.run_cfg(cfg, ["search", "b"])
            self.assertNotIn("huge.md", search.text)
            huge.unlink()

            audit_log = self.audit_path(mode)
            legacy_line = '{"legacy":"keep"}'
            with audit_log.open("a") as fh:
                fh.write(legacy_line + "\n")
            before_count = len(audit_log.read_text().splitlines())
            self.assertEqual(
                self.run_cfg(cfg, ["create", self.rel_for(mode, "pre.md"), "content=x"]).code, 0
            )
            lines = audit_log.read_text().splitlines()
            self.assertIn(legacy_line, lines)
            self.assertEqual(len(lines), before_count + 1)

    # --- obsidian-cli-research validation and bounded execution -------------

    def test_cli_structured_validation_filtering_and_environment(self):
        note = self.research / "note.md"
        note.write_text("# Research note\nSynthetic\n")
        source = self.research / "source.md"
        source.write_text("source\n")
        log = self.base / "cli-log.txt"
        fake_cli = self.make_fake_cli(
            f"printf '%s\\n' \"$*\" > {shlex.quote(str(log))}\n"
            f"printf 'SECRET=%s PATH=%s LD=%s PYTHONPATH=%s HOME=%s\\n' "
            f"\"${{SECRET_SENTINEL-unset}}\" \"$PATH\" \"${{LD_PRELOAD-unset}}\" "
            f"\"${{PYTHONPATH-unset}}\" \"${{HOME-unset}}\" >> {shlex.quote(str(log))}\n"
            "case \"$1\" in\n"
            "  search) printf 'research/note.md\\nstudy/secret.md\\n' ;;\n"
            "  search:context) printf 'research/note.md:2:match here\\nstudy/secret.md:1:secret\\n' ;;\n"
            "  backlinks) printf 'research/source.md\\nstudy/other.md\\n' ;;\n"
            "  backlinks*counts) : ;;\n"
            "  tags) printf '#alpha\\t2\\nbeta\\n' ;;\n"
            "  property:read) printf 'line one\\nline two\\n' ;;\n"
            "esac\n"
        )
        cfg = self.cli_cfg_with(fake_cli)

        old_secret = os.environ.get("SECRET_SENTINEL")
        old_py = os.environ.get("PYTHONPATH")
        os.environ["SECRET_SENTINEL"] = "MUST_NOT_REACH_CLI"
        os.environ["PYTHONPATH"] = "/tmp/hostile-pythonpath"
        try:
            search = self.run_cfg(cfg, ["search", "needle", "limit=3", "case"])
            self.assertEqual(search.code, 0, search.err)
            self.assertIn("research/note.md", search.text)
            self.assertNotIn("study/secret.md", search.text)
            self.assertIn("(out-of-scope result(s) hidden)", search.text)
            self.assertNotRegex(search.text, r"hidden\)\s*\(1 ")
            self.assertNotIn("(1 out-of-scope", search.text)
            log_text = log.read_text()
            self.assertIn("search query=needle path=research limit=3 case", log_text)
            self.assertIn("SECRET=unset", log_text)
            self.assertIn("PATH=/usr/local/bin:/usr/bin:/bin", log_text)
            self.assertIn("PYTHONPATH=unset", log_text)
            self.assertNotIn("MUST_NOT_REACH_CLI", log_text)

            context = self.run_cfg(cfg, ["search-context", "match"])
            self.assertEqual(context.code, 0, context.err)
            self.assertIn("research/note.md:2:match here", context.text)
            self.assertNotIn("study/secret.md", context.text)
            self.assertIn("(out-of-scope result(s) hidden)", context.text)
            self.assertIn("search:context query=match path=research limit=50", log.read_text())

            backlinks = self.run_cfg(cfg, ["backlinks", "research/note.md"])
            self.assertEqual(backlinks.code, 0, backlinks.err)
            self.assertIn("research/source.md", backlinks.text)
            self.assertNotIn("study/other.md", backlinks.text)
            self.assertIn("(out-of-scope result(s) hidden)", backlinks.text)

            tags = self.run_cfg(cfg, ["tags", "research/note.md", "counts"])
            self.assertEqual(tags.code, 0, tags.err)
            self.assertIn("#alpha\t2", tags.text)
            self.assertIn("beta", tags.text)
            self.assertIn("tags path=research/note.md counts", log.read_text())

            prop = self.run_cfg(
                cfg, ["property-read", "research/note.md", "name=status"]
            )
            self.assertEqual(prop.code, 0, prop.err)
            self.assertEqual(prop.text, "line one\nline two\n")
            self.assertNotIn("hidden", prop.text)
            self.assertIn("property:read path=research/note.md name=status", log.read_text())
        finally:
            if old_secret is None:
                os.environ.pop("SECRET_SENTINEL", None)
            else:
                os.environ["SECRET_SENTINEL"] = old_secret
            if old_py is None:
                os.environ.pop("PYTHONPATH", None)
            else:
                os.environ["PYTHONPATH"] = old_py

        # read remains broker-served, not CLI IPC.
        read = self.run_cfg(cfg, ["read", "research/note.md"])
        self.assertEqual(read.code, 0, read.err)
        self.assertEqual(read.raw, note.read_bytes())

        # Path/symlink scope and write/dev/admin denials retained.
        outside = self.base / "cli-outside.md"
        outside.write_text("OUTSIDE_CLI\n")
        (self.research / "link.md").symlink_to(outside)
        for args in (
            ["read", "research/link.md"],
            ["read", "research/../study/inside.md"],
            ["read", "research/../../etc/passwd"],
            ["write", "research/x.md"],
            ["create", "research/x.md"],
            ["dev:eval", "research/note.md"],
            ["vault=other", "read", "research/note.md"],
            ["file=note", "read", "research/note.md"],
            ["search", "x", "limit=100000"],
            ["search", "bad\nquery"],
            ["backlinks", "research/note.md", "total"],
            ["tags", "research/note.md", "total"],
            ["tags", "research/note.md", "all"],
        ):
            res = self.run_cfg(cfg, args)
            self.assertNotEqual(res.code, 0, args)
            if args[-1] == "total":
                self.assertIn("aggregate", res.err)

    def test_cli_env_is_minimal(self):
        names = (
            "HOME",
            "XDG_RUNTIME_DIR",
            "LANG",
            "LC_ALL",
            "LC_CTYPE",
            "TZ",
            "TERM",
            "SECRET_SENTINEL",
            "PYTHONPATH",
            "PYTHONHOME",
            "LD_PRELOAD",
            "LD_LIBRARY_PATH",
            "DYLD_INSERT_LIBRARIES",
        )
        saved = {name: os.environ.get(name) for name in names}
        try:
            os.environ.update(
                {
                    "HOME": "/tmp/home-test",
                    "LANG": "C.UTF-8",
                    "TERM": "dumb",
                    "SECRET_SENTINEL": "secret",
                    "PYTHONPATH": "/tmp/py",
                    "PYTHONHOME": "/tmp/pyhome",
                    "LD_PRELOAD": "/tmp/preload.so",
                    "LD_LIBRARY_PATH": "/tmp/lib",
                    "DYLD_INSERT_LIBRARIES": "/tmp/dyld",
                }
            )
            env = MOD._cli_env()
            self.assertEqual(env["PATH"], "/usr/local/bin:/usr/bin:/bin")
            self.assertEqual(env["HOME"], "/tmp/home-test")
            self.assertEqual(env["LANG"], "C.UTF-8")
            self.assertEqual(env["TERM"], "dumb")
            for forbidden in (
                "SECRET_SENTINEL",
                "PYTHONPATH",
                "PYTHONHOME",
                "LD_PRELOAD",
                "LD_LIBRARY_PATH",
                "DYLD_INSERT_LIBRARIES",
            ):
                self.assertNotIn(forbidden, env)
            os.environ.pop("HOME", None)
            self.assertEqual(MOD._cli_env()["HOME"], "/home/node")
        finally:
            for name, value in saved.items():
                if value is None:
                    os.environ.pop(name, None)
                else:
                    os.environ[name] = value

    def test_cli_rejects_malformed_unstructured_aggregate_and_error_output(self):
        (self.research / "note.md").write_text("# Note\nbody\n")
        (self.research / "source.md").write_text("source\n")
        response = self.base / "cli-response.txt"
        marker = self.base / "cli-called.txt"
        fake_cli = self.make_fake_cli(
            f": > {shlex.quote(str(marker))}\ncat {shlex.quote(str(response))}\n"
        )
        cfg = self.cli_cfg_with(fake_cli)
        cases = [
            (["search", "x"], "research/../secret.md\n"),
            (["search", "x"], "/etc/passwd.md\n"),
            (["search", "x"], "this is unstructured output\n"),
            (["search", "x"], "research/note.md\nNo matches found.\n"),
            (["search", "x"], "research/note.txt\n"),
            (["search", "x"], "Error: Missing required parameter: content\n"),
            (["search", "x"], "No matches found.\n"),
            (["search-context", "x"], "research/note.md:not-a-number:x\n"),
            (["search-context", "x"], "research/note.md:1:ok\nunstructured\n"),
            (["backlinks", "research/note.md"], "research/../hidden.md\n"),
            (["backlinks", "research/note.md"], "research/source.md\tx\n"),
            (["backlinks", "research/note.md"], "42\n"),
            (["backlinks", "research/note.md"], "research/source.md\t2\n"),
            (["backlinks", "research/note.md", "counts"], "research/source.md\tx\n"),
            (["backlinks", "research/note.md", "counts"], "research/source.md\t2\textra\n"),
            (["backlinks", "research/note.md"], "No backlinks found.\n"),
            (["tags", "research/note.md"], "not a valid tag\n"),
            (["tags", "research/note.md"], "42\n"),
            (["tags", "research/note.md", "counts"], "#alpha\tx\n"),
            (["tags", "research/note.md"], "No tags found.\n"),
            (["property-read", "research/note.md", "name=status"], "Error: Property not found\n"),
            (["property-read", "research/note.md", "name=status"], "raw value\n"),
        ]
        valid_cases = [
            (
                ["backlinks", "research/note.md", "counts"],
                "research/source.md\t2\n",
                "research/source.md\t2\n",
            ),
            (["tags", "research/note.md", "counts"], "#alpha\t2\n", "#alpha\t2\n"),
        ]
        for args, text in cases:
            response.write_text(text)
            marker.unlink(missing_ok=True)
            res = self.run_cfg(cfg, args)
            if text.strip() in {
                "No matches found.",
                "No backlinks found.",
                "No tags found.",
                "raw value",
            }:
                self.assertEqual(res.code, 0, (args, text, res.err))
                self.assertEqual(res.text, "" if text.strip() != "raw value" else "raw value\n")
                self.assertTrue(marker.exists())
            else:
                self.assertNotEqual(res.code, 0, (args, text, res.text, res.err))
                self.assertNotIn(text.strip(), res.text)
                self.assertTrue(marker.exists(), (args, text))

        for args, text, expected in valid_cases:
            response.write_text(text)
            res = self.run_cfg(cfg, args)
            self.assertEqual(res.code, 0, (args, text, res.err))
            self.assertEqual(res.text, expected)

        # Aggregate total flags are denied before invoking the CLI at all.
        for args in (
            ["backlinks", "research/note.md", "total"],
            ["tags", "research/note.md", "total"],
        ):
            marker.unlink(missing_ok=True)
            res = self.run_cfg(cfg, args)
            self.assertNotEqual(res.code, 0)
            self.assertIn("aggregate", res.err)
            self.assertFalse(marker.exists())

    def test_cli_bounded_output_timeout_and_nonzero_exit(self):
        (self.research / "note.md").write_text("# Note\n")
        big = self.base / "big-output.txt"
        big.write_bytes(b"a" * (MOD.MAX_CLI_OUTPUT_BYTES + 1))
        overflow_cli = self.make_fake_cli(f"cat {shlex.quote(str(big))}\n")
        cfg = self.cli_cfg_with(overflow_cli, timeout=5)
        start = time.monotonic()
        res = self.run_cfg(cfg, ["search", "x"])
        elapsed = time.monotonic() - start
        self.assertNotEqual(res.code, 0)
        self.assertIn("bounded limit", res.err)
        self.assertLess(elapsed, 5.0)

        marker = self.base / "timeout-child-marker.txt"
        timeout_cli = self.make_fake_cli(
            f"(sleep 2; : > {shlex.quote(str(marker))}) &\nsleep 30\n"
        )
        cfg = self.cli_cfg_with(timeout_cli, timeout=1)
        start = time.monotonic()
        res = self.run_cfg(cfg, ["search", "x"])
        elapsed = time.monotonic() - start
        self.assertNotEqual(res.code, 0)
        self.assertIn("timed out", res.err)
        self.assertLess(elapsed, 5.0)
        time.sleep(2.2)
        self.assertFalse(marker.exists(), "timed-out CLI process group survived")

        failing_cli = self.make_fake_cli("printf 'boom-detail\\n' >&2\nexit 7\n")
        cfg = self.cli_cfg_with(failing_cli)
        res = self.run_cfg(cfg, ["search", "x"])
        self.assertNotEqual(res.code, 0)
        self.assertIn("exit code 7", res.err)
        self.assertIn("boom-detail", res.err)

        # Invalid UTF-8 output is rejected rather than replacement-decoded.
        bad_utf8 = self.make_fake_cli("printf 'research/note.md\\n\\377\\n'\n")
        cfg = self.cli_cfg_with(bad_utf8)
        res = self.run_cfg(cfg, ["search", "x"])
        self.assertNotEqual(res.code, 0)
        self.assertIn("invalid UTF-8", res.err)

    # --- launcher integrity and config validation --------------------------

    def test_staged_launcher_integrity_and_isolated_interpreter(self):
        lib_hash = hashlib.sha256(LIB_PATH.read_bytes()).hexdigest()
        for name in WRAPPERS:
            path = BIN_DIR / name
            text = path.read_text()
            self.assertTrue(text.startswith("#!/usr/bin/python3 -I\n"))
            self.assertIn(
                'TRUSTED_LIBRARY = "/opt/openclaw-trusted/librarian/lib/obsidian_broker.py"',
                text,
            )
            self.assertIn(f'LIB_SHA256 = "{lib_hash}"', text)
            self.assertNotIn("os.environ", text)

        temp_dir = self.base / "launcher-test"
        temp_dir.mkdir()
        fake_lib = temp_dir / "broker.py"
        shutil.copyfile(LIB_PATH, fake_lib)
        malicious = temp_dir / "malicious"
        malicious.mkdir()
        (malicious / "types.py").write_text("raise RuntimeError('shadowed stdlib module loaded')\n")
        (malicious / "hashlib.py").write_text("raise RuntimeError('shadowed hashlib loaded')\n")
        launcher = temp_dir / "obsidian-study"
        src = (BIN_DIR / "obsidian-study").read_text()
        src = src.replace(
            "/opt/openclaw-trusted/librarian/lib/obsidian_broker.py", str(fake_lib)
        )
        src = src.replace("#!/usr/bin/python3 -I", f"#!{sys.executable} -I", 1)
        launcher.write_text(src)
        launcher.chmod(0o755)
        env = os.environ.copy()
        env["PYTHONPATH"] = str(malicious)
        env["PYTHONHOME"] = str(malicious)
        env["PYTHONNOUSERSITE"] = "0"
        proc = subprocess.run(
            [str(launcher), "--version"],
            cwd=str(malicious),
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn(f"obsidian-study {MOD.VERSION}", proc.stdout)
        # Arguments after the script name are never interpreted as Python
        # interpreter options.
        injected = subprocess.run(
            [str(launcher), "-c", "print('INJECTED')"],
            cwd=str(malicious),
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertNotEqual(injected.returncode, 0)
        self.assertNotIn("INJECTED", injected.stdout)
        # Tampered library must fail closed with the integrity exit code.
        with fake_lib.open("a") as fh:
            fh.write("\n# tampered\n")
        tampered = subprocess.run(
            [str(launcher), "--version"], capture_output=True, text=True, timeout=30
        )
        self.assertEqual(tampered.returncode, 78)
        self.assertIn("SHA-256 mismatch", tampered.stderr)

    def test_launcher_validator_rejects_group_writable_audit_and_bad_root(self):
        bad = MOD.BrokerConfig(
            source="obsidian-study",
            vault=str(self.vault),
            roots=(str(self.base),),
            audit_dir=str(self.audit),
            **self.audit_meta,
        )
        res = self.run_cfg(bad, ["list"])
        self.assertNotEqual(res.code, 0)
        self.assertIn("configuration error", res.err)


class ExecApprovalsValidatorTests(unittest.TestCase):
    def base_snapshot(self):
        return {
            "path": "/home/node/.openclaw/exec-approvals.json",
            "exists": True,
            "hash": "sha256:baseline-approvals-hash",
            "resolvedDefaults": {
                "security": "full",
                "ask": "off",
                "askFallback": "deny",
                "autoAllowSkills": False,
            },
            "file": {
                "version": 1,
                "defaults": {},
                "agents": {
                    "research": {
                        "allowlist": [
                            {
                                "pattern": "/home/node/.config/bin/openalex",
                                "id": "7adb8290-e52e-4b7a-90e3-d203afb69f6b",
                                "lastUsedAt": 1797848954299,
                                "lastUsedCommand": "/home/node/.config/bin/openalex 'works?search=climate%20downscaling&per-page=1'",
                                "lastResolvedPath": "/home/node/.config/bin/openalex",
                            }
                        ]
                    },
                    "librarian": {
                        "allowlist": [
                            {
                                "pattern": "/home/node/.config/bin/obsidian-research",
                                "id": "81490bde-7344-410e-8091-a061c6458068",
                                "lastUsedAt": 1797767257223,
                                "lastUsedCommand": '/home/node/.config/bin/obsidian-research search "aws qa_qc"',
                                "lastResolvedPath": "/home/node/.config/bin/obsidian-research",
                            },
                            {
                                "pattern": "/home/node/.config/bin/obsidian-cli-research",
                                "id": "a11a2229-6bda-4cda-99fd-03071ce9857b",
                                "lastUsedAt": 1797767253414,
                                "lastUsedCommand": '/home/node/.config/bin/obsidian-cli-research read "research/aws qa_qc.md"',
                                "lastResolvedPath": "/home/node/.config/bin/obsidian-cli-research",
                            },
                            {
                                "pattern": "/home/node/.config/bin/obsidian-study",
                                "id": "7cd5c764-19da-4b15-bf1e-ec77fd3d9e5e",
                                "lastUsedAt": 1798006156190,
                                "lastUsedCommand": '/home/node/.config/bin/obsidian-study read "study/2026-12-23-gnn-demand-forecasting.md"',
                                "lastResolvedPath": "/home/node/.config/bin/obsidian-study",
                            },
                        ]
                    },
                },
            },
            "effectivePolicy": {
                "scopes": [
                    {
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
                ],
                "note": "Effective exec policy is the host approvals policy intersected with requested tools.exec policy.",
            },
        }

    def test_valid_snapshot_and_config_pass(self):
        snap = self.base_snapshot()
        summary = VALIDATOR.validate_approvals_snapshot(snap)
        self.assertTrue(summary["ok"])
        self.assertEqual(summary["librarian_allowlist_entries"], 3)
        config = {
            "agents": {
                "entries": {
                    "librarian": {
                        "skills": [],
                        "tools": {
                            "exec": {"mode": "allowlist", "host": "gateway"},
                            "elevated": {"enabled": False},
                        },
                    }
                }
            }
        }
        VALIDATOR.validate_config(config)

    def test_snapshot_mutations_fail_closed(self):
        def mutate(fn):
            snap = json.loads(json.dumps(self.base_snapshot()))
            fn(snap)
            return snap

        def lib(snap):
            return snap["file"]["agents"]["librarian"]["allowlist"]

        mutations = [
            lambda s: lib(s).pop(),
            lambda s: lib(s).append(dict(lib(s)[0], id="00000000-0000-0000-0000-000000000000")),
            lambda s: lib(s)[0].__setitem__("id", "00000000-0000-0000-0000-000000000000"),
            lambda s: lib(s)[0].__setitem__("pattern", "/home/node/.config/bin/obsidian-other"),
            lambda s: lib(s)[0].__setitem__("argPattern", ".*"),
            lambda s: lib(s)[0].__setitem__("source", "allow-always"),
            lambda s: lib(s)[0].__setitem__("commandText", "obsidian-research"),
            lambda s: lib(s)[0].__setitem__("pattern", "obsidian-research"),
            lambda s: lib(s)[0].__setitem__("lastResolvedPath", "/tmp/other"),
            lambda s: s["file"]["agents"].__setitem__("*", {"allowlist": []}),
            lambda s: s["file"]["agents"].__setitem__("default", {"allowlist": []}),
            lambda s: s["file"]["agents"]["librarian"].__setitem__("mcpTools", []),
            lambda s: s["file"]["agents"]["librarian"].__setitem__("security", "full"),
            lambda s: s["file"].__setitem__("defaults", {"security": "full", "ask": "off"}),
            lambda s: s["file"]["agents"]["research"]["allowlist"].append(
                {"pattern": "/bin/sh", "id": "shadow"}
            ),
            lambda s: s["file"]["agents"]["research"]["allowlist"][0].__setitem__(
                "argPattern", ".*"
            ),
            lambda s: s["effectivePolicy"]["scopes"][0]["host"].__setitem__("requested", "auto"),
            lambda s: s["effectivePolicy"]["scopes"][0]["security"].__setitem__(
                "effective", "full"
            ),
            lambda s: s["effectivePolicy"]["scopes"][0]["ask"].__setitem__(
                "effective", "on-miss"
            ),
            lambda s: s["effectivePolicy"]["scopes"][0].__setitem__(
                "allowedDecisions", ["allow-once", "allow-always", "deny", "other"]
            ),
            lambda s: s["effectivePolicy"].__setitem__("scopes", []),
            lambda s: s.__setitem__("resolvedDefaults", {**s["resolvedDefaults"], "security": "allowlist"}),
            lambda s: s.__setitem__("resolvedDefaults", {**s["resolvedDefaults"], "ask": "always"}),
            lambda s: s.pop("exists"),
            lambda s: s.__setitem__("exists", False),
            lambda s: s.__setitem__("enabled", True),
        ]
        for index, mutate_fn in enumerate(mutations):
            snap = mutate(mutate_fn)
            with self.subTest(index=index):
                with self.assertRaises(VALIDATOR.ValidationError):
                    VALIDATOR.validate_approvals_snapshot(snap)

    def test_config_mutations_fail_closed(self):
        base = {
            "agents": {
                "entries": {
                    "librarian": {
                        "skills": [],
                        "tools": {
                            "exec": {"mode": "allowlist", "host": "gateway"},
                            "elevated": {"enabled": False},
                        },
                    }
                }
            }
        }
        for mutate_fn in (
            lambda c: c["agents"]["entries"]["librarian"].__setitem__("skills", ["x"]),
            lambda c: c["agents"]["entries"]["librarian"]["tools"].__setitem__(
                "exec", {"mode": "full", "host": "gateway"}
            ),
            lambda c: c["agents"]["entries"]["librarian"]["tools"].__setitem__(
                "exec", {"mode": "allowlist", "host": "auto"}
            ),
            lambda c: c["agents"]["entries"]["librarian"]["tools"].__setitem__(
                "elevated", {"enabled": True}
            ),
        ):
            cfg = json.loads(json.dumps(base))
            mutate_fn(cfg)
            with self.assertRaises(VALIDATOR.ValidationError):
                VALIDATOR.validate_config(cfg)
        # Absent elevated is allowed for pre-activation wrapper-only deployment.
        pre = json.loads(json.dumps(base))
        pre["agents"]["entries"]["librarian"]["tools"].pop("elevated")
        VALIDATOR.validate_config(pre)

    def test_cli_exit_codes_and_file_loading(self):
        with tempfile.TemporaryDirectory(prefix="librarian-validator-test-") as tmp:
            tmp_path = Path(tmp)
            snap_path = tmp_path / "approvals.json"
            config_path = tmp_path / "openclaw.json"
            snap_path.write_text(json.dumps(self.base_snapshot()))
            config_path.write_text(
                json.dumps(
                    {
                        "agents": {
                            "entries": {
                                "librarian": {
                                    "skills": [],
                                    "tools": {
                                        "exec": {"mode": "allowlist", "host": "gateway"},
                                        "elevated": {"enabled": False},
                                    },
                                }
                            }
                        }
                    }
                )
            )
            import contextlib, io

            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = VALIDATOR.main([str(snap_path), "--config", str(config_path)])
            self.assertEqual(code, 0)
            self.assertIn('"ok":true', out.getvalue())
            bad = self.base_snapshot()
            bad["file"]["agents"]["librarian"]["allowlist"][0]["argPattern"] = ".*"
            snap_path.write_text(json.dumps(bad))
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                code = VALIDATOR.main([str(snap_path)])
            self.assertEqual(code, 1)
            self.assertIn("validation failed", err.getvalue())
            # Missing existing-approvals file also fails closed.
            missing = self.base_snapshot()
            missing["effectivePolicy"]["scopes"][0]["security"]["effective"] = "full"
            snap_path.write_text(json.dumps(missing))
            with contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(VALIDATOR.main([str(snap_path)]), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
