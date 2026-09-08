#!/usr/bin/env python3
"""Unit-level checks for peer-job-runner.py that need in-process monkeypatching.

Driven by tests/skills/peer-job-runner.test.ts (which hard-asserts this file
passes). Two concerns live here because they cannot be exercised from the CLI
surface:

- Ownership check (mandatory): a job-state or result file whose fstat uid does
  not match the current euid must be reported "unreadable" and its content must
  NEVER be emitted — for both the `status` and `result` paths. Simulated by
  patching os.fstat on the opened descriptor.
- Job-id collision: the atomic os.mkdir claim must regenerate the id on
  collision, with bounded retries.
"""
import ast
import ctypes
from ctypes import wintypes
import errno
import importlib.util
import io
import json
import ntpath
import os
import stat as stat_mod
import subprocess
import sys
import tempfile
import time
import types
import unittest
from contextlib import ExitStack, contextmanager, redirect_stderr, redirect_stdout
from unittest import mock

IS_WINDOWS = sys.platform == "win32"

_HERE = os.path.dirname(os.path.abspath(__file__))
RUNNER_PATH = os.environ.get("PEER_JOB_RUNNER") or os.path.normpath(
    os.path.join(
        _HERE, "..", "..", "skills", "ce-doc-review", "scripts",
        "peer-job-runner.py",
    )
)


def load_runner():
    spec = importlib.util.spec_from_file_location("peer_job_runner", RUNNER_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


MOD = load_runner()
REAL_FSTAT = os.fstat

# Patching IS_WINDOWS alone leaves MOD.os.path as host posixpath on Ubuntu CI,
# so Windows drive strings break abspath/dirname/basename/normcase (#1268 / PR
# #1292 Codex P1). Delegate those ops to ntpath while simulating Windows.
_WIN_PATH_ATTRS = ("abspath", "normcase", "dirname", "basename", "join")


@contextmanager
def windows_ntpath():
    """Patch MOD.os.path path ops to ntpath (portable Windows path semantics)."""
    with ExitStack() as stack:
        for name in _WIN_PATH_ATTRS:
            stack.enter_context(
                mock.patch.object(MOD.os.path, name, getattr(ntpath, name))
            )
        yield ntpath


@contextmanager
def windows_platform(*, isfile_side_effect=None):
    """IS_WINDOWS=True + ntpath path ops; optional isfile mock."""
    with mock.patch.object(MOD, "IS_WINDOWS", True):
        with windows_ntpath():
            if isfile_side_effect is None:
                yield ntpath
            else:
                with mock.patch.object(
                    MOD.os.path, "isfile", side_effect=isfile_side_effect
                ):
                    yield ntpath


def _nt_exists(*paths):
    """isfile side_effect: True when path matches any of the given Windows paths."""
    want = {ntpath.normcase(p) for p in paths}

    def _check(p):
        return ntpath.normcase(p) in want

    return _check


def uid_mismatch_fstat(only_devino=None):
    """A fake os.fstat reporting a foreign uid — for every fd, or only for the
    file identified by (st_dev, st_ino) when only_devino is given."""

    def fake(fd):
        st = REAL_FSTAT(fd)
        if only_devino is None or (st.st_dev, st.st_ino) == only_devino:
            return types.SimpleNamespace(
                st_uid=st.st_uid + 1, st_mode=st.st_mode, st_size=st.st_size
            )
        return st

    return fake


def make_done_job():
    """A fabricated terminal job dir (status=done) with a published result."""
    root = tempfile.mkdtemp(prefix="peer-unit-")
    job_dir = os.path.join(root, "job")
    os.mkdir(job_dir, 0o700)
    result = os.path.join(root, "result.json")
    content = '{"producer_job_id":"job","secret":"SECRET-CONTENT"}'
    with open(result, "w") as f:
        f.write(content)
    with open(os.path.join(job_dir, "result.json"), "w") as f:
        f.write(content)
    meta = {
        "job_id": "job",
        "skill": "ce-doc-review",
        "run_id": "run1",
        "result_path": result,
    }
    with open(os.path.join(job_dir, "meta.json"), "w") as f:
        json.dump(meta, f)
    with open(os.path.join(job_dir, "status"), "w") as f:
        f.write("done\n")
    return job_dir, os.path.join(job_dir, "result.json")


def run_main(argv):
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = MOD.main(argv)
    return code, out.getvalue(), err.getvalue()


class OwnershipCheck(unittest.TestCase):
    # These tests patch os.fstat.st_uid. On Windows ownership uses the file
    # owner SID on the opened HANDLE, so a uid mismatch mock is inert.
    @unittest.skipIf(IS_WINDOWS, "uid ownership mock is POSIX-only")
    def test_status_reports_unreadable_on_uid_mismatch(self):
        job_dir, _ = make_done_job()
        with mock.patch("os.fstat", uid_mismatch_fstat()):
            code, out, err = run_main(["status", job_dir])
        self.assertEqual(out.strip(), "unreadable")
        self.assertNotIn("done", out)
        self.assertNotIn("SECRET", out + err)

    @unittest.skipIf(IS_WINDOWS, "uid ownership mock is POSIX-only")
    def test_result_refuses_when_job_state_not_ours(self):
        job_dir, _ = make_done_job()
        with mock.patch("os.fstat", uid_mismatch_fstat()):
            code, out, err = run_main(["result", job_dir])
        self.assertEqual(code, 4)
        self.assertEqual(out, "")
        self.assertNotIn("SECRET", out + err)

    @unittest.skipIf(IS_WINDOWS, "uid ownership mock is POSIX-only")
    def test_result_refuses_when_result_file_not_ours(self):
        job_dir, result = make_done_job()
        st = os.stat(result)
        with mock.patch(
            "os.fstat", uid_mismatch_fstat((st.st_dev, st.st_ino))
        ):
            code, out, err = run_main(["result", job_dir])
        self.assertEqual(code, 4)
        self.assertEqual(out, "")
        self.assertNotIn("SECRET", out + err)

    def test_control_owned_job_emits_content(self):
        # Control: without the patch the same fabricated job succeeds, proving
        # the tests above exercise the ownership check and nothing else.
        job_dir, _ = make_done_job()
        code, out, err = run_main(["result", job_dir])
        self.assertEqual(code, 0)
        self.assertIn("SECRET-CONTENT", out)


class CollisionClaim(unittest.TestCase):
    def test_second_claim_regenerates_id(self):
        jobs_root = tempfile.mkdtemp(prefix="peer-claim-")
        ids = iter(["fixed", "fixed", "fresh"])
        with mock.patch.object(MOD, "mint_job_id", lambda: next(ids)):
            id1, dir1 = MOD.claim_job_dir(jobs_root)
            id2, _ = MOD.claim_job_dir(jobs_root)
        self.assertEqual(id1, "fixed")
        self.assertEqual(id2, "fresh")
        # Windows ignores Unix mode bits on mkdir; ACL privacy is covered by
        # the Windows smoke / ownership path, not st_mode.
        if not IS_WINDOWS:
            self.assertEqual(stat_mod.S_IMODE(os.stat(dir1).st_mode), 0o700)

    def test_claim_is_bounded_when_ids_never_free(self):
        jobs_root = tempfile.mkdtemp(prefix="peer-claim-")
        with mock.patch.object(MOD, "mint_job_id", lambda: "stuck"):
            MOD.claim_job_dir(jobs_root)
            with self.assertRaises(MOD.RunnerError):
                MOD.claim_job_dir(jobs_root)


class StartMetadataPreclaim(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory(prefix="peer-preclaim-")
        self.addCleanup(root.cleanup)
        self.root = root.name
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(mock.patch.dict(os.environ, {"CE_PEER_JOBS_ROOT": self.root}))
        self.stack.enter_context(mock.patch.object(MOD.atexit, "register", self.addCleanup))
        self.detach = self.stack.enter_context(
            mock.patch.object(MOD, "detach_supervisor", return_value=True))
        self.stack.enter_context(mock.patch.object(MOD.shutil, "which", return_value=sys.executable))
        self.args = MOD.build_parser().parse_args([
            "start", "--skill", "ce-doc-review", "--run-id", "run1", "--no-sweep",
            "--label", "review-1", "--input-digest", "digest",
            "--result-path", "result.json", "--result-sidecar", "sidecar.json",
        ])
        self.worker = ["peer-worker", '雪"\\']

    def metadata_size(self):
        meta = {
            "job_id": "20260908T120000Z-00000000",
            "skill": self.args.skill,
            "run_id": self.args.run_id,
            "label": self.args.label,
            "input_digest": self.args.input_digest,
            "started_at": "2026-09-08T12:00:00Z",
            "worker_argv": [sys.executable] + self.worker[1:],
            "result_path": os.path.abspath(self.args.result_path),
            "result_sidecars": [os.path.abspath(value) for value in self.args.result_sidecar],
            "attest_result_job_id": self.args.attest_result_job_id,
            "sweep_enabled": not self.args.no_sweep,
            "supervision": MOD.cfg(self.args.skill),
        }
        return len((json.dumps(meta, indent=2) + "\n").encode())

    def test_oversized_resolved_metadata_never_reaches_claim(self):
        # Only the fully resolved JSON (absolute paths, escaping, and the fixed
        # job ID) crosses this boundary; deleting a rejected claim is too late.
        cap = self.metadata_size() - 1
        self.assertLess(len(json.dumps(self.worker).encode()), cap)
        with mock.patch.object(MOD, "META_READ_CAP", cap), mock.patch.object(
            MOD, "claim_job_dir", side_effect=AssertionError("job claim reached")
        ) as claim:
            with self.assertRaisesRegex(MOD.RunnerError, "metadata exceeds"):
                MOD.cmd_start(self.args, self.worker)
            claim.assert_not_called()
        self.detach.assert_not_called()

    def test_exact_cap_accepts_collision_replacement_id(self):
        jobs_root = os.path.join(self.root, self.args.skill, self.args.run_id, "jobs")
        first = "20260908T120000Z-00000000"
        second = "20260908T120000Z-ffffffff"
        os.makedirs(os.path.join(jobs_root, first), mode=0o700)
        cap = self.metadata_size()
        with mock.patch.object(MOD, "META_READ_CAP", cap), mock.patch.object(
            MOD, "mint_job_id", side_effect=[first, second]
        ), redirect_stdout(io.StringIO()) as out:
            self.assertEqual(MOD.cmd_start(self.args, self.worker), 0)
        self.assertEqual(out.getvalue().strip(), second)
        with open(os.path.join(jobs_root, second, "meta.json"), "rb") as source:
            metadata = source.read()
        self.assertEqual(len(metadata), cap)
        self.assertEqual(json.loads(metadata)["job_id"], second)
        self.detach.assert_called_once()

    def test_existing_identity_remains_idempotent_for_oversized_retry(self):
        job_id = "20260908T120000Z-00000000"
        job_dir = os.path.join(self.root, self.args.skill, self.args.run_id, "jobs", job_id)
        os.makedirs(job_dir, mode=0o700)
        MOD.create_exclusive(os.path.join(job_dir, "meta.json"), json.dumps({
            "job_id": job_id, "label": self.args.label, "input_digest": self.args.input_digest,
        }).encode())
        MOD.create_exclusive(os.path.join(job_dir, "status"), b"done\n")
        with mock.patch.object(MOD, "claim_job_dir") as claim, redirect_stdout(io.StringIO()) as out:
            self.assertEqual(MOD.cmd_start(self.args, ["peer-worker", "x" * MOD.META_READ_CAP]), 0)
        self.assertEqual(out.getvalue().strip(), job_id)
        claim.assert_not_called()
        self.detach.assert_not_called()


class WindowsAclUpdate(unittest.TestCase):
    def setUp(self):
        # Execute the shipped Windows-only helper on every host; native smoke
        # separately verifies the actual Win32 mutation and resulting DACL.
        with open(RUNNER_PATH, encoding="utf-8") as source:
            tree = ast.parse(source.read())
        helper = next(node for node in ast.walk(tree)
                      if isinstance(node, ast.FunctionDef) and node.name == "_win_harden_acl")
        self.api = mock.Mock()
        self.kernel = mock.Mock()
        self.verify = mock.Mock(return_value=True)
        def convert(sddl, revision, out, size):
            ctypes.cast(out, ctypes.POINTER(ctypes.c_void_p))[0] = 1234
            return True
        def get_dacl(descriptor, present, acl, defaulted):
            ctypes.cast(present, ctypes.POINTER(wintypes.BOOL))[0] = True
            ctypes.cast(acl, ctypes.POINTER(ctypes.c_void_p))[0] = 5678
            return True
        self.api.ConvertStringSecurityDescriptorToSecurityDescriptorW.side_effect = convert
        self.api.GetSecurityDescriptorDacl.side_effect = get_dacl
        self.api.SetSecurityInfo.return_value = 0
        self.scope = {
            "ctypes": ctypes, "wintypes": wintypes, "os": os,
            "_advapi32": self.api, "_kernel32": self.kernel,
            "_win_identity_sids": lambda: {"S-1-5-21-123"},
            "_win_private_handle_acl": self.verify,
            "_SDDL_REVISION_1": 1, "_SE_FILE_OBJECT": 1,
            "_DACL_SECURITY_INFORMATION": 4,
            "_PROTECTED_DACL_SECURITY_INFORMATION": 0x80000000,
        }
        exec(compile(ast.Module(body=[helper], type_ignores=[]), RUNNER_PATH, "exec"), self.scope)

    def test_handle_update_sets_complete_protected_acl_once_then_verifies(self):
        self.assertTrue(self.scope["_win_harden_acl"]("unused-path", handle=42))
        self.api.SetSecurityInfo.assert_called_once()
        args = self.api.SetSecurityInfo.call_args.args
        self.assertEqual(args[0].value, 42)
        self.assertEqual(args[2], 0x80000004)
        self.assertEqual(args[5].value, 5678)
        self.api.SetNamedSecurityInfoW.assert_not_called()
        self.verify.assert_called_once_with(42)
        self.kernel.LocalFree.assert_called_once()

    def test_failed_update_never_mutates_by_path_or_reports_success(self):
        self.api.SetSecurityInfo.return_value = 5
        self.assertFalse(self.scope["_win_harden_acl"]("unused-path", handle=42))
        self.api.SetSecurityInfo.assert_called_once()
        self.api.SetNamedSecurityInfoW.assert_not_called()
        self.verify.assert_not_called()
        self.kernel.LocalFree.assert_called_once()

    def test_failed_verification_is_not_success(self):
        self.verify.return_value = False
        self.assertFalse(self.scope["_win_harden_acl"]("unused-path", handle=42))


class WindowsStartLock(unittest.TestCase):
    def _windows_mocks(self, locking):
        fake_msvcrt = types.SimpleNamespace(
            LK_NBLCK=1,
            LK_UNLCK=2,
            get_osfhandle=lambda fd: fd,
            locking=locking,
        )
        stack = ExitStack()
        stack.enter_context(mock.patch.object(
            MOD, "_win_open_start_lock",
            side_effect=lambda path: os.open(path, os.O_RDWR | os.O_CREAT | MOD.O_BINARY, 0o600),
            create=True,
        ))
        return stack, fake_msvcrt

    def test_windows_start_lock_acquires_hardens_and_releases(self):
        root = tempfile.mkdtemp(prefix="peer-start-lock-")
        jobs_root = os.path.join(root, "jobs")
        os.mkdir(jobs_root)
        calls = []
        hardened = []
        stack, fake_msvcrt = self._windows_mocks(lambda fd, op, count: calls.append((op, count)))
        with stack:
            stack.enter_context(mock.patch.object(MOD, "IS_WINDOWS", True))
            stack.enter_context(mock.patch.object(MOD, "msvcrt", fake_msvcrt, create=True))
            stack.enter_context(mock.patch.object(MOD, "_win_harden_acl", side_effect=lambda path, handle=None: hardened.append((path, handle)) or True, create=True))
            stack.enter_context(mock.patch.object(MOD, "_win_owns_path", return_value=True, create=True))
            stack.enter_context(mock.patch.object(MOD, "_win_owns_handle", return_value=True, create=True))
            stack.enter_context(mock.patch.object(MOD.os, "write", side_effect=OSError(errno.EACCES, "competing byte lock")))
            real_stat = MOD.os.stat
            def metadata_stat(path, *args, **kwargs):
                result = real_stat(path, *args, **kwargs)
                if stat_mod.S_ISREG(result.st_mode):
                    return types.SimpleNamespace(st_mode=result.st_mode, st_dev=0, st_ino=0)
                return result
            stack.enter_context(mock.patch.object(MOD.os, "stat", side_effect=metadata_stat))
            fd = MOD.acquire_start_lock(jobs_root, types.SimpleNamespace(label="review", input_digest="digest"))
            MOD.release_start_lock(fd)
        self.assertEqual(hardened[-1], (os.path.join(jobs_root, ".start-locks", MOD.hashlib.sha256(b"review\0digest").hexdigest()), fd))
        self.assertEqual(calls, [(fake_msvcrt.LK_NBLCK, 1), (fake_msvcrt.LK_UNLCK, 1)])

    def test_windows_start_lock_retries_contention(self):
        root = tempfile.mkdtemp(prefix="peer-start-lock-")
        jobs_root = os.path.join(root, "jobs")
        os.mkdir(jobs_root)
        calls = []
        def locking(fd, op, count):
            calls.append(op)
            if op == 1 and calls.count(1) == 1:
                raise OSError(errno.EACCES, "busy")
        stack, fake_msvcrt = self._windows_mocks(locking)
        with stack:
            stack.enter_context(mock.patch.object(MOD, "IS_WINDOWS", True))
            stack.enter_context(mock.patch.object(MOD, "msvcrt", fake_msvcrt, create=True))
            stack.enter_context(mock.patch.object(MOD, "_win_harden_acl", return_value=True, create=True))
            stack.enter_context(mock.patch.object(MOD, "_win_owns_path", return_value=True, create=True))
            stack.enter_context(mock.patch.object(MOD, "_win_owns_handle", return_value=True, create=True))
            stack.enter_context(mock.patch.object(MOD.time, "sleep", return_value=None))
            fd = MOD.acquire_start_lock(jobs_root, types.SimpleNamespace(label="review", input_digest="digest"))
            MOD.release_start_lock(fd)
        self.assertEqual(calls.count(fake_msvcrt.LK_NBLCK), 2)

    def test_windows_start_lock_closes_fd_on_unowned_file(self):
        root = tempfile.mkdtemp(prefix="peer-start-lock-")
        jobs_root = os.path.join(root, "jobs")
        os.mkdir(jobs_root)
        stack, fake_msvcrt = self._windows_mocks(lambda fd, op, count: None)
        real_close = MOD.os.close
        closed = []
        with stack:
            stack.enter_context(mock.patch.object(MOD, "IS_WINDOWS", True))
            stack.enter_context(mock.patch.object(MOD, "msvcrt", fake_msvcrt, create=True))
            stack.enter_context(mock.patch.object(MOD, "_win_harden_acl", return_value=True, create=True))
            stack.enter_context(mock.patch.object(MOD, "_win_owns_path", return_value=True, create=True))
            stack.enter_context(mock.patch.object(MOD, "_win_owns_handle", return_value=False, create=True))
            stack.enter_context(mock.patch.object(MOD.os, "close", side_effect=lambda fd: (closed.append(fd), real_close(fd))[1]))
            with self.assertRaises(MOD.RunnerError):
                MOD.acquire_start_lock(jobs_root, types.SimpleNamespace(label="review", input_digest="digest"))
        self.assertEqual(len(closed), 1)

    def test_windows_start_lock_rejects_acl_hardening_failure_before_locking(self):
        root = tempfile.mkdtemp(prefix="peer-start-lock-")
        jobs_root = os.path.join(root, "jobs")
        os.mkdir(jobs_root)
        os.mkdir(os.path.join(jobs_root, ".start-locks"))
        lock_calls = []
        hardened = []
        closed = []
        real_close = MOD.os.close
        def harden(path, handle=None):
            hardened.append(path)
            return len(hardened) == 1
        stack, fake_msvcrt = self._windows_mocks(lambda fd, op, count: lock_calls.append(op))
        with stack:
            stack.enter_context(mock.patch.object(MOD, "IS_WINDOWS", True))
            stack.enter_context(mock.patch.object(MOD, "msvcrt", fake_msvcrt, create=True))
            stack.enter_context(mock.patch.object(MOD, "_win_harden_acl", side_effect=harden, create=True))
            stack.enter_context(mock.patch.object(MOD, "_win_owns_path", return_value=True, create=True))
            stack.enter_context(mock.patch.object(MOD, "_win_owns_handle", return_value=True, create=True))
            stack.enter_context(mock.patch.object(MOD.os, "close", side_effect=lambda fd: (closed.append(fd), real_close(fd))[1]))
            with self.assertRaises(MOD.RunnerError):
                MOD.acquire_start_lock(jobs_root, types.SimpleNamespace(label="review", input_digest="digest"))
        self.assertEqual(len(hardened), 2)
        self.assertTrue(hardened[0].endswith(".start-locks"))
        self.assertTrue(hardened[1].endswith(os.path.join(".start-locks", MOD.hashlib.sha256(b"review\0digest").hexdigest())))
        self.assertEqual(len(closed), 1)
        self.assertEqual(lock_calls, [])

    def test_windows_start_lock_non_contention_error_fails_immediately(self):
        root = tempfile.mkdtemp(prefix="peer-start-lock-")
        jobs_root = os.path.join(root, "jobs")
        os.mkdir(jobs_root)
        calls = []
        def locking(fd, op, count):
            calls.append(op)
            raise OSError(errno.EIO, "io failure")
        stack, fake_msvcrt = self._windows_mocks(locking)
        with stack:
            stack.enter_context(mock.patch.object(MOD, "IS_WINDOWS", True))
            stack.enter_context(mock.patch.object(MOD, "msvcrt", fake_msvcrt, create=True))
            stack.enter_context(mock.patch.object(MOD, "_win_harden_acl", return_value=True, create=True))
            stack.enter_context(mock.patch.object(MOD, "_win_owns_path", return_value=True, create=True))
            stack.enter_context(mock.patch.object(MOD, "_win_owns_handle", return_value=True, create=True))
            with mock.patch.object(MOD.time, "sleep") as sleep:
                with self.assertRaises(OSError):
                    MOD.acquire_start_lock(jobs_root, types.SimpleNamespace(label="review", input_digest="digest"))
        self.assertEqual(calls, [fake_msvcrt.LK_NBLCK])
        sleep.assert_not_called()



class StartLockHardening(unittest.TestCase):
    @unittest.skipIf(IS_WINDOWS, "POSIX mode bits are unavailable")
    def test_permissive_existing_lock_fails_closed(self):
        root = tempfile.mkdtemp(prefix="peer-start-lock-")
        jobs_root = os.path.join(root, "jobs")
        locks_root = os.path.join(jobs_root, ".start-locks")
        os.makedirs(locks_root)
        args = types.SimpleNamespace(label="review", input_digest="digest")
        key = MOD.hashlib.sha256(b"review\0digest").hexdigest()
        lock_path = os.path.join(locks_root, key)
        with open(lock_path, "wb") as handle:
            handle.write(b"\0")
        os.chmod(lock_path, 0o644)
        with self.assertRaises(MOD.RunnerError):
            MOD.acquire_start_lock(jobs_root, args)

    @unittest.skipIf(IS_WINDOWS, "fcntl is POSIX-only")
    def test_non_contention_lock_error_fails_immediately(self):
        root = tempfile.mkdtemp(prefix="peer-start-lock-")
        jobs_root = os.path.join(root, "jobs")
        os.mkdir(jobs_root)
        args = types.SimpleNamespace(label="review", input_digest="digest")
        lock = mock.Mock(side_effect=OSError(errno.EIO, "io failure"))
        with mock.patch.object(MOD.fcntl, "flock", lock):
            with mock.patch.object(MOD.time, "sleep") as sleep:
                with self.assertRaises(OSError):
                    MOD.acquire_start_lock(jobs_root, args)
        sleep.assert_not_called()

    def test_lock_descriptor_is_non_inheritable(self):
        root = tempfile.mkdtemp(prefix="peer-start-lock-")
        jobs_root = os.path.join(root, "jobs")
        os.mkdir(jobs_root)
        fd = MOD.acquire_start_lock(jobs_root, types.SimpleNamespace(label="review", input_digest="digest"))
        try:
            self.assertFalse(os.get_inheritable(fd))
        finally:
            MOD.release_start_lock(fd)

    def test_still_inheritable_descriptor_is_rejected(self):
        root = tempfile.mkdtemp(prefix="peer-start-lock-")
        jobs_root = os.path.join(root, "jobs")
        os.mkdir(jobs_root)
        with mock.patch.object(MOD.os, "get_inheritable", return_value=True):
            with self.assertRaises(MOD.RunnerError):
                MOD.acquire_start_lock(jobs_root, types.SimpleNamespace(label="review", input_digest="digest"))

class SafeTokenAllDots(unittest.TestCase):
    def test_all_dot_tokens_rejected_but_dotted_names_allowed(self):
        # "." / ".." / "..." pass the charset regex yet are path components that
        # escape the jobs root; they must be rejected outright.
        self.assertFalse(MOD._is_safe_token("."))
        self.assertFalse(MOD._is_safe_token(".."))
        self.assertFalse(MOD._is_safe_token("..."))
        self.assertTrue(MOD._is_safe_token("a.b"))

    def test_resolve_job_dir_rejects_dotdot(self):
        # With a populated <root>/<skill>/<run>/jobs tree, a glob for ".." would
        # match the run dir itself — resolve must raise before globbing.
        root = tempfile.mkdtemp(prefix="peer-resolve-")
        os.makedirs(os.path.join(root, "ce-doc-review", "run1", "jobs"))
        with mock.patch.dict(os.environ, {"CE_PEER_JOBS_ROOT": root}):
            with self.assertRaises(MOD.RunnerError):
                MOD.resolve_job_dir("..")


class PosixDetachPreflight(unittest.TestCase):
    def test_returns_silently_when_fork_and_setsid_present(self):
        self.assertIsNone(MOD._require_detach_support())

    def test_blocks_before_jobs_root_base_when_fork_setsid_missing(self):
        # Regression (#1186 review): a non-win32 Python missing os.fork/os.setsid
        # alongside os.geteuid/os.getuid must reject via _require_detach_support()
        # before ever calling jobs_root_base() -- otherwise jobs_root_base()'s
        # unrelated "effective user ID is unavailable" error fires first and the
        # clearer #1243 message never shows on the default (no CE_PEER_JOBS_ROOT)
        # invocation path. Native Windows now takes the supported detach path
        # (guarded by IS_WINDOWS, which is False here), so this exercises only the
        # embedded/non-win32-without-fork case. (#1184 closed; tracker is #1243.)
        if not hasattr(os, "fork") or not hasattr(os, "setsid"):
            self.skipTest("os.fork/os.setsid unavailable — cannot delete them")
        real_fork, real_setsid = os.fork, os.setsid
        del os.fork
        del os.setsid
        try:
            with mock.patch.object(
                MOD,
                "jobs_root_base",
                side_effect=AssertionError(
                    "jobs_root_base must not run before the POSIX detach check"
                ),
            ):
                with self.assertRaises(MOD.RunnerError) as cm:
                    MOD.cmd_start(None, None)
            message = str(cm.exception)
            self.assertIn("os.fork/os.setsid", message)
            self.assertIn("1243", message)
        finally:
            os.fork = real_fork
            os.setsid = real_setsid


class PidRunningZombie(unittest.TestCase):
    @unittest.skipUnless(hasattr(os, "fork"), "os.fork is POSIX-only")
    def test_zombie_leader_counts_as_not_running(self):
        # A just-exited leader is briefly a <defunct> zombie: os.kill(pid, 0)
        # still succeeds, but the worker is gone. _pid_running must report it
        # dead so reap classifies died-without-result, not timeout. This test
        # process is the child's parent and never reaps it until the finally,
        # so the zombie is stable (no init-reap race).
        pid = os.fork()
        if pid == 0:
            os._exit(0)  # child exits immediately -> unreaped zombie
        try:
            deadline = time.monotonic() + 3.0
            state = ""
            while time.monotonic() < deadline:
                state = subprocess.run(
                    ["ps", "-o", "state=", "-p", str(pid)],
                    capture_output=True, text=True, check=False,
                ).stdout.strip()
                if state.startswith("Z"):
                    break
                time.sleep(0.02)
            self.assertTrue(
                state.startswith("Z"), f"child never became a zombie (state={state!r})"
            )
            self.assertTrue(MOD._pid_alive(pid))  # kill -0 succeeds for a zombie
            self.assertFalse(MOD._pid_running(pid))  # ...but it is not running
        finally:
            os.waitpid(pid, 0)  # reap the zombie


class DetachSupportBranch(unittest.TestCase):
    """Platform branch selection (#1243). Testable on ANY host because
    _require_detach_support's win32 branch returns before touching a _win_*
    helper -- those names exist only when the module is imported under
    sys.platform == "win32", so patching IS_WINDOWS is safe only for the
    branches that do not reach them."""

    @staticmethod
    def _drop_posix_process_apis():
        saved = (getattr(os, "fork", None), getattr(os, "setsid", None))
        for name in ("fork", "setsid"):
            if hasattr(os, name):
                delattr(os, name)
        return saved

    @staticmethod
    def _restore_posix_process_apis(saved):
        fork, setsid = saved
        if fork is not None:
            os.fork = fork
        if setsid is not None:
            os.setsid = setsid

    def test_win32_supported_without_fork_or_setsid(self):
        # Native Windows lacks both APIs yet is now a supported detach host.
        saved = self._drop_posix_process_apis()
        try:
            with mock.patch.object(MOD, "IS_WINDOWS", True):
                self.assertIsNone(MOD._require_detach_support())
        finally:
            self._restore_posix_process_apis(saved)

    def test_non_win32_without_fork_still_rejected(self):
        # An embedded/non-win32 Python missing the POSIX APIs must still fail
        # closed with the actionable #1243 pointer.
        saved = self._drop_posix_process_apis()
        try:
            with mock.patch.object(MOD, "IS_WINDOWS", False):
                with self.assertRaises(MOD.RunnerError) as cm:
                    MOD._require_detach_support()
            self.assertIn("os.fork/os.setsid", str(cm.exception))
            self.assertIn("1243", str(cm.exception))
        finally:
            self._restore_posix_process_apis(saved)


class ReapMarkerBranch(unittest.TestCase):
    """The `.reap` marker replaces SIGTERM on Windows, where there is no
    directed signal to a detached console-less supervisor. The marker must be
    inert on POSIX so the signal path keeps its exact prior behavior."""

    def _job_dir(self):
        return tempfile.mkdtemp(prefix="peer-reap-unit-")

    def test_marker_is_inert_off_windows(self):
        job_dir = self._job_dir()
        open(os.path.join(job_dir, ".reap"), "w").close()
        with mock.patch.object(MOD, "IS_WINDOWS", False):
            self.assertFalse(MOD._reap_requested({"reap": False}, job_dir))

    def test_marker_requests_reap_on_windows(self):
        job_dir = self._job_dir()
        with mock.patch.object(MOD, "IS_WINDOWS", True):
            self.assertFalse(MOD._reap_requested({"reap": False}, job_dir))
            open(os.path.join(job_dir, ".reap"), "w").close()
            self.assertTrue(MOD._reap_requested({"reap": False}, job_dir))

    def test_signal_flag_wins_on_both_platforms(self):
        job_dir = self._job_dir()
        for is_windows in (True, False):
            with mock.patch.object(MOD, "IS_WINDOWS", is_windows):
                self.assertTrue(MOD._reap_requested({"reap": True}, job_dir))

    def test_interruptible_sleep_returns_early_on_marker(self):
        job_dir = self._job_dir()
        open(os.path.join(job_dir, ".reap"), "w").close()
        with mock.patch.object(MOD, "IS_WINDOWS", True):
            start = time.monotonic()
            MOD._interruptible_sleep(5.0, {"reap": False}, job_dir)
            self.assertLess(time.monotonic() - start, 1.0)


class ClassifyExitWithPendingReap(unittest.TestCase):
    """Pending-.reap / SIGTERM-flag policy when the worker already exited.

    Covers the Windows race Codex found (kill exit must not become "failed")
    and the Bugbot follow-up (a natural done must not become "timeout").
    """

    def _conf(self):
        return {
            "result_max": 1024 * 1024,
            "log_max": 1024 * 1024,
            "poll": 2.0,
            "grace": 5.0,
            "idle": None,
            "hard": 60.0,
        }

    def test_pending_reap_preserves_successful_done(self):
        job_dir = tempfile.mkdtemp(prefix="peer-classify-")
        result = tempfile.NamedTemporaryFile(delete=False)
        result.write(b'{"producer_job_id":"job","ok":true}')
        result.close()
        try:
            state, reason = MOD.classify_exit_with_pending_reap(
                0, result.name, self._conf(), True, job_dir
            )
            self.assertEqual(state, "done")
            self.assertIn("exited 0", reason)
        finally:
            os.unlink(result.name)

    def test_pending_reap_rewrites_non_done_to_timeout(self):
        # Kill / fallback path: non-zero exit with no result would be "failed".
        state, reason = MOD.classify_exit_with_pending_reap(
            1, None, self._conf(), True
        )
        self.assertEqual(state, "timeout")
        self.assertIn("reaped on request", reason)

    def test_no_pending_reap_uses_classify_exit(self):
        state, reason = MOD.classify_exit_with_pending_reap(
            7, None, self._conf(), False
        )
        self.assertEqual(state, "failed")
        self.assertIn("exited 7", reason)

    def test_windows_reap_wait_covers_one_poll_interval(self):
        # cmd_reap's Windows wait must be at least poll+0.25 — the default
        # min(grace, 1.0) alone is shorter than the default 2s poll and races.
        conf = self._conf()  # poll=2.0, grace=5.0
        wait_budget = min(conf["grace"], 1.0)
        wait_budget = max(wait_budget, conf["poll"] + 0.25)
        self.assertGreaterEqual(wait_budget, conf["poll"])
        self.assertGreater(wait_budget, 1.0)


class PopenArgvBranch(unittest.TestCase):
    """Windows CreateProcess cannot honor shebang; bare *.sh must go through
    a preferred non-WSL bash at spawn time (#1268). meta.json still records
    the caller argv for authorize-dispatch (ce-work bare adapter)."""

    GIT_BASH = r"C:\Program Files\Git\bin\bash.exe"
    SYSTEM32_BASH = r"C:\Windows\System32\bash.exe"
    SYSNATIVE_BASH = r"C:\Windows\Sysnative\bash.exe"

    def test_posix_passthrough(self):
        argv = ["/tmp/cross-model-work.sh", "a", "b"]
        with mock.patch.object(MOD, "IS_WINDOWS", False):
            self.assertEqual(MOD._popen_argv(argv), argv)

    def test_windows_wraps_bare_shell_script(self):
        argv = [r"C:\skills\ce-work\scripts\cross-model-work.sh", "a", "b"]
        with windows_platform():
            with mock.patch.object(
                MOD, "_resolve_windows_posix_shell", return_value=self.GIT_BASH
            ):
                self.assertEqual(
                    MOD._popen_argv(argv),
                    [self.GIT_BASH] + argv,
                )

    def test_windows_rewrites_bare_bash_prefix(self):
        # Review skills launch as `bash script.sh`; bare name must not stay
        # on PATH (System32 WSL) — rewrite to preferred absolute Git Bash.
        argv = ["bash", "/tmp/cross-model-adversarial-review.sh", "x"]
        with windows_platform():
            with mock.patch.object(
                MOD, "_resolve_windows_posix_shell", return_value=self.GIT_BASH
            ):
                self.assertEqual(
                    MOD._popen_argv(argv),
                    [self.GIT_BASH, argv[1], "x"],
                )

    def test_windows_missing_shell_raises(self):
        argv = [r"C:\skills\ce-work\scripts\cross-model-work.sh"]
        with windows_platform():
            with mock.patch.object(
                MOD,
                "_resolve_windows_posix_shell",
                side_effect=MOD.RunnerError("no usable Git Bash"),
            ):
                with self.assertRaises(MOD.RunnerError):
                    MOD._popen_argv(argv)

    def test_windows_env_exe_passthrough_without_bash(self):
        # env without a bash/sh token must stay unchanged (no false wrap).
        argv = ["env", "CE_PEER_HARD_SECS=", "python", "x.py"]
        with windows_platform():
            with mock.patch.object(
                MOD, "_resolve_windows_posix_shell", return_value=self.GIT_BASH
            ) as resolve:
                self.assertEqual(MOD._popen_argv(argv), argv)
                resolve.assert_not_called()

    def test_windows_rewrites_env_prefixed_bash(self):
        # Production cross-model: start -- env VAR=… bash script.sh
        argv = [
            "env",
            "CROSS_MODEL_HOST_HARNESS=claude",
            "CROSS_MODEL_FIXED_ROUTE=codex",
            "bash",
            r"C:\skills\ce-code-review\scripts\cross-model-adversarial-review.sh",
            "x",
        ]
        with windows_platform():
            with mock.patch.object(
                MOD, "_resolve_windows_posix_shell", return_value=self.GIT_BASH
            ):
                self.assertEqual(
                    MOD._popen_argv(argv),
                    [
                        "env",
                        "CROSS_MODEL_HOST_HARNESS=claude",
                        "CROSS_MODEL_FIXED_ROUTE=codex",
                        self.GIT_BASH,
                        argv[4],
                        "x",
                    ],
                )

    def test_windows_rewrites_env_prefixed_bash_after_unusual_assignment_names(self):
        for assignment in ("=x", "1=x", "a-b=x"):
            with self.subTest(assignment=assignment):
                argv = ["env", assignment, "bash", "script.sh"]
                with windows_platform():
                    with mock.patch.object(
                        MOD,
                        "_resolve_windows_posix_shell",
                        return_value=self.GIT_BASH,
                    ):
                        self.assertEqual(
                            MOD._popen_argv(argv),
                            ["env", assignment, self.GIT_BASH, "script.sh"],
                        )

    def test_windows_rewrites_env_assignment_after_option_terminator(self):
        for terminator in ("-", "--"):
            for assignment in ("-S=x", "--split-string=x"):
                with self.subTest(terminator=terminator, assignment=assignment):
                    argv = ["env", terminator, assignment, "bash", "script.sh"]
                    with windows_platform():
                        with mock.patch.object(
                            MOD,
                            "_resolve_windows_posix_shell",
                            return_value=self.GIT_BASH,
                        ):
                            self.assertEqual(
                                MOD._popen_argv(argv),
                                [
                                    "env", terminator, assignment,
                                    self.GIT_BASH, "script.sh",
                                ],
                            )

    def test_windows_rewrites_after_option_like_assignment_in_assignment_phase(self):
        for assignment in ("-S=x", "--split-string=x"):
            with self.subTest(assignment=assignment):
                argv = ["env", "A=1", assignment, "bash", "script.sh"]
                with windows_platform():
                    with mock.patch.object(
                        MOD,
                        "_resolve_windows_posix_shell",
                        return_value=self.GIT_BASH,
                    ):
                        self.assertEqual(
                            MOD._popen_argv(argv),
                            [
                                "env", "A=1", assignment,
                                self.GIT_BASH, "script.sh",
                            ],
                        )

    def test_windows_env_prefixed_bash_missing_shell_raises(self):
        argv = ["env", "FOO=1", "bash", "script.sh"]
        with windows_platform():
            with mock.patch.object(
                MOD,
                "_resolve_windows_posix_shell",
                side_effect=MOD.RunnerError("no usable Git Bash"),
            ):
                with self.assertRaises(MOD.RunnerError):
                    MOD._popen_argv(argv)

    def test_windows_keeps_absolute_non_wsl_bash(self):
        # Portable / non-well-known absolute bash must not be substituted (#1292 P2).
        portable = r"C:\PortableGit\bin\bash.exe"
        argv = [portable, "script.sh", "x"]
        with windows_platform(isfile_side_effect=_nt_exists(portable)):
            with mock.patch.object(
                MOD, "_resolve_windows_posix_shell", return_value=self.GIT_BASH
            ) as resolve:
                self.assertEqual(MOD._popen_argv(argv), argv)
                resolve.assert_not_called()

    def test_windows_rewrites_absolute_system32_bash(self):
        argv = [self.SYSTEM32_BASH, "script.sh"]
        with windows_platform(isfile_side_effect=_nt_exists(self.SYSTEM32_BASH)):
            with mock.patch.dict(
                os.environ, {"SystemRoot": r"C:\Windows"}, clear=False
            ):
                with mock.patch.object(
                    MOD, "_resolve_windows_posix_shell", return_value=self.GIT_BASH
                ):
                    self.assertEqual(
                        MOD._popen_argv(argv),
                        [self.GIT_BASH, "script.sh"],
                    )

    def test_windows_rewrites_absolute_sysnative_bash(self):
        argv = [self.SYSNATIVE_BASH, "script.sh"]
        with windows_platform(isfile_side_effect=_nt_exists(self.SYSNATIVE_BASH)):
            with mock.patch.dict(
                os.environ, {"SystemRoot": r"C:\Windows"}, clear=False
            ):
                with mock.patch.object(
                    MOD, "_resolve_windows_posix_shell", return_value=self.GIT_BASH
                ):
                    self.assertEqual(
                        MOD._popen_argv(argv),
                        [self.GIT_BASH, "script.sh"],
                    )

    def test_windows_keeps_env_prefixed_absolute_non_wsl_bash(self):
        portable = r"C:\PortableGit\bin\bash.exe"
        argv = ["env", "FOO=1", portable, "script.sh"]
        with windows_platform(isfile_side_effect=_nt_exists(portable)):
            with mock.patch.object(
                MOD, "_resolve_windows_posix_shell", return_value=self.GIT_BASH
            ) as resolve:
                self.assertEqual(MOD._popen_argv(argv), argv)
                resolve.assert_not_called()

    def test_windows_absolute_bash_missing_raises(self):
        missing = r"C:\Missing\PortableGit\bin\bash.exe"
        argv = [missing, "script.sh"]
        with windows_platform(isfile_side_effect=_nt_exists()):
            with mock.patch.object(
                MOD, "_resolve_windows_posix_shell", return_value=self.GIT_BASH
            ) as resolve:
                with self.assertRaises(MOD.RunnerError) as ctx:
                    MOD._popen_argv(argv)
                resolve.assert_not_called()
        self.assertIn("does not exist", str(ctx.exception).lower())


class WindowsPosixShellResolve(unittest.TestCase):
    """#1268: prefer Git Bash over System32 WSL bash; fail closed otherwise.

    Runs under ntpath path ops so Ubuntu CI matches native Windows semantics
    (PR #1292 Codex P1).
    """

    GIT_BASH = r"C:\Program Files\Git\bin\bash.exe"
    SYSTEM32_BASH = r"C:\Windows\System32\bash.exe"
    SYSNATIVE_BASH = r"C:\Windows\Sysnative\bash.exe"
    PATH_GIT_BASH = r"C:\Tools\Git\bin\bash.exe"
    LOCAL_GIT_BASH = r"C:\Users\me\AppData\Local\Programs\Git\bin\bash.exe"

    def test_well_known_paths_prefer_distinct_programw6432_root(self):
        with windows_ntpath():
            with mock.patch.dict(os.environ, {
                "ProgramW6432": r"C:\Program Files",
                "ProgramFiles": r"C:\Program Files (x86)",
                "ProgramFiles(x86)": r"C:\Program Files (x86)",
                "LOCALAPPDATA": "",
            }, clear=False):
                paths = MOD._git_bash_well_known_paths()
        self.assertEqual(paths, [
            r"C:\Program Files\Git\bin\bash.exe",
            r"C:\Program Files\Git\usr\bin\bash.exe",
            r"C:\Program Files (x86)\Git\bin\bash.exe",
            r"C:\Program Files (x86)\Git\usr\bin\bash.exe",
        ])

    def test_well_known_paths_deduplicate_matching_program_roots(self):
        with windows_ntpath():
            with mock.patch.dict(os.environ, {
                "ProgramW6432": r"C:\Program Files",
                "ProgramFiles": r"C:\Program Files",
                "ProgramFiles(x86)": r"C:\Program Files (x86)",
                "LOCALAPPDATA": "",
            }, clear=False):
                paths = MOD._git_bash_well_known_paths()
        self.assertEqual(len(paths), 4)
        self.assertEqual(paths[0], r"C:\Program Files\Git\bin\bash.exe")

    def test_prefers_git_bash_when_system32_first_on_path(self):
        with windows_platform(
            isfile_side_effect=_nt_exists(self.GIT_BASH, self.SYSTEM32_BASH)
        ):
            with mock.patch.dict(os.environ, {
                "CE_PEER_BASH": "",
                "CLAUDE_CODE_GIT_BASH_PATH": "",
                "SystemRoot": r"C:\Windows",
                "ProgramFiles": r"C:\Program Files",
                "ProgramFiles(x86)": r"C:\Program Files (x86)",
                "LOCALAPPDATA": "",
                "PATH": r"C:\Windows\System32",
            }, clear=False):
                with mock.patch.object(
                    MOD, "_windows_path_shell_candidates",
                    return_value=[self.SYSTEM32_BASH],
                ):
                    got = MOD._resolve_windows_posix_shell()
        self.assertEqual(ntpath.normcase(got), ntpath.normcase(self.GIT_BASH))

    def test_ce_peer_bash_overrides_path(self):
        override = r"C:\Custom\Git\bin\bash.exe"
        with windows_platform(isfile_side_effect=_nt_exists(override)):
            with mock.patch.dict(os.environ, {
                "CE_PEER_BASH": override,
                "CLAUDE_CODE_GIT_BASH_PATH": "",
                "SystemRoot": r"C:\Windows",
            }, clear=False):
                with mock.patch.object(
                    MOD, "_windows_path_shell_candidates",
                    return_value=[self.SYSTEM32_BASH],
                ):
                    got = MOD._resolve_windows_posix_shell()
        self.assertEqual(ntpath.normcase(got), ntpath.normcase(override))

    def test_claude_code_git_bash_path_when_ce_unset(self):
        override = r"D:\Tools\Git\bin\bash.exe"
        with windows_platform(isfile_side_effect=_nt_exists(override)):
            with mock.patch.dict(os.environ, {
                "CE_PEER_BASH": "",
                "CLAUDE_CODE_GIT_BASH_PATH": override,
                "SystemRoot": r"C:\Windows",
            }, clear=False):
                with mock.patch.object(
                    MOD, "_windows_path_shell_candidates",
                    return_value=[self.SYSTEM32_BASH],
                ):
                    got = MOD._resolve_windows_posix_shell()
        self.assertEqual(ntpath.normcase(got), ntpath.normcase(override))

    def test_whitespace_only_env_falls_through(self):
        with windows_platform(isfile_side_effect=_nt_exists(self.GIT_BASH)):
            with mock.patch.dict(os.environ, {
                "CE_PEER_BASH": "   ",
                "CLAUDE_CODE_GIT_BASH_PATH": "\t",
                "SystemRoot": r"C:\Windows",
                "ProgramFiles": r"C:\Program Files",
                "ProgramFiles(x86)": r"C:\Program Files (x86)",
                "LOCALAPPDATA": "",
            }, clear=False):
                with mock.patch.object(
                    MOD, "_windows_path_shell_candidates", return_value=[]
                ):
                    got = MOD._resolve_windows_posix_shell()
        self.assertEqual(ntpath.normcase(got), ntpath.normcase(self.GIT_BASH))

    def test_path_walk_skips_system32_then_finds_later_bash(self):
        # shutil.which would stop at System32; walk must keep going (#1268 review).
        with windows_platform(
            isfile_side_effect=_nt_exists(self.SYSTEM32_BASH, self.PATH_GIT_BASH)
        ):
            with mock.patch.dict(os.environ, {
                "CE_PEER_BASH": "",
                "CLAUDE_CODE_GIT_BASH_PATH": "",
                "SystemRoot": r"C:\Windows",
                "ProgramFiles": r"C:\Program Files",
                "ProgramFiles(x86)": r"C:\Program Files (x86)",
                "LOCALAPPDATA": "",
            }, clear=False):
                with mock.patch.object(
                    MOD, "_windows_path_shell_candidates",
                    return_value=[self.SYSTEM32_BASH, self.PATH_GIT_BASH],
                ):
                    got = MOD._resolve_windows_posix_shell()
        self.assertEqual(ntpath.normcase(got), ntpath.normcase(self.PATH_GIT_BASH))

    def test_localappdata_well_known_git(self):
        with windows_platform(
            isfile_side_effect=_nt_exists(self.SYSTEM32_BASH, self.LOCAL_GIT_BASH)
        ):
            with mock.patch.dict(os.environ, {
                "CE_PEER_BASH": "",
                "CLAUDE_CODE_GIT_BASH_PATH": "",
                "SystemRoot": r"C:\Windows",
                "ProgramFiles": r"C:\Program Files",
                "ProgramFiles(x86)": r"C:\Program Files (x86)",
                "LOCALAPPDATA": r"C:\Users\me\AppData\Local",
            }, clear=False):
                with mock.patch.object(
                    MOD, "_windows_path_shell_candidates",
                    return_value=[self.SYSTEM32_BASH],
                ):
                    got = MOD._resolve_windows_posix_shell()
        self.assertEqual(ntpath.normcase(got), ntpath.normcase(self.LOCAL_GIT_BASH))

    def test_rejects_system32_only(self):
        with windows_platform(isfile_side_effect=_nt_exists(self.SYSTEM32_BASH)):
            with mock.patch.dict(os.environ, {
                "CE_PEER_BASH": "",
                "CLAUDE_CODE_GIT_BASH_PATH": "",
                "SystemRoot": r"C:\Windows",
                "ProgramFiles": r"C:\Program Files",
                "ProgramFiles(x86)": r"C:\Program Files (x86)",
                "LOCALAPPDATA": "",
            }, clear=False):
                with mock.patch.object(
                    MOD, "_windows_path_shell_candidates",
                    return_value=[self.SYSTEM32_BASH],
                ):
                    with self.assertRaises(MOD.RunnerError) as ctx:
                        MOD._resolve_windows_posix_shell()
        msg = str(ctx.exception).lower()
        self.assertIn("git", msg)
        self.assertTrue(
            "ce_peer_bash" in msg or "claude_code_git_bash_path" in msg
        )

    def test_rejects_sysnative_only(self):
        with windows_platform(isfile_side_effect=_nt_exists(self.SYSNATIVE_BASH)):
            with mock.patch.dict(os.environ, {
                "CE_PEER_BASH": "",
                "CLAUDE_CODE_GIT_BASH_PATH": "",
                "SystemRoot": r"C:\Windows",
                "ProgramFiles": r"C:\Missing",
                "ProgramFiles(x86)": r"C:\Missing (x86)",
                "LOCALAPPDATA": "",
            }, clear=False):
                with mock.patch.object(
                    MOD, "_windows_path_shell_candidates",
                    return_value=[self.SYSNATIVE_BASH],
                ):
                    with self.assertRaises(MOD.RunnerError):
                        MOD._resolve_windows_posix_shell()

    def test_missing_override_falls_through(self):
        with windows_platform(isfile_side_effect=_nt_exists(self.GIT_BASH)):
            with mock.patch.dict(os.environ, {
                "CE_PEER_BASH": r"C:\Missing\bash.exe",
                "CLAUDE_CODE_GIT_BASH_PATH": "",
                "SystemRoot": r"C:\Windows",
                "ProgramFiles": r"C:\Program Files",
                "LOCALAPPDATA": "",
            }, clear=False):
                with mock.patch.object(
                    MOD, "_windows_path_shell_candidates", return_value=[]
                ):
                    got = MOD._resolve_windows_posix_shell()
        self.assertEqual(ntpath.normcase(got), ntpath.normcase(self.GIT_BASH))

    def test_is_system32_wsl_bash(self):
        with windows_ntpath():
            with mock.patch.dict(os.environ, {"SystemRoot": r"C:\Windows"}, clear=False):
                self.assertTrue(MOD._is_system32_wsl_bash(self.SYSTEM32_BASH))
                self.assertTrue(MOD._is_system32_wsl_bash(self.SYSNATIVE_BASH))
                self.assertFalse(MOD._is_system32_wsl_bash(self.GIT_BASH))

    def test_prefer_keeps_absolute_portable(self):
        portable = r"C:\PortableGit\bin\bash.exe"
        with windows_platform(isfile_side_effect=_nt_exists(portable)):
            with mock.patch.object(
                MOD, "_resolve_windows_posix_shell", return_value=self.GIT_BASH
            ) as resolve:
                got = MOD._prefer_windows_posix_shell(portable)
                resolve.assert_not_called()
        self.assertEqual(ntpath.normcase(got), ntpath.normcase(portable))

    def test_prefer_rewrites_system32_via_resolver(self):
        with windows_platform(isfile_side_effect=_nt_exists(self.SYSTEM32_BASH)):
            with mock.patch.dict(
                os.environ, {"SystemRoot": r"C:\Windows"}, clear=False
            ):
                with mock.patch.object(
                    MOD, "_resolve_windows_posix_shell", return_value=self.GIT_BASH
                ):
                    got = MOD._prefer_windows_posix_shell(self.SYSTEM32_BASH)
        self.assertEqual(ntpath.normcase(got), ntpath.normcase(self.GIT_BASH))

    def test_prefer_bare_delegates_to_resolver(self):
        with windows_platform():
            with mock.patch.object(
                MOD, "_resolve_windows_posix_shell", return_value=self.GIT_BASH
            ) as resolve:
                got = MOD._prefer_windows_posix_shell("bash")
                resolve.assert_called_once_with()
        self.assertEqual(ntpath.normcase(got), ntpath.normcase(self.GIT_BASH))

    def test_env_bash_index_finds_token_after_assignments(self):
        argv = ["env", "A=1", "B=2", "bash", "script.sh"]
        self.assertEqual(MOD._env_bash_index(argv), (3, None))
        self.assertEqual(MOD._env_bash_index(["env", "python", "x.py"]), (-1, None))
        self.assertEqual(MOD._env_bash_index(["bash", "x.sh"]), (-1, None))

    def test_env_bash_index_does_not_match_assignment_value_as_command(self):
        for assignment in (r"FOO=C:\tools\bash", r"FOO=C:\tools\sh.exe"):
            with self.subTest(assignment=assignment):
                self.assertEqual(
                    MOD._env_bash_index(["env", assignment, "bash", "script.sh"]),
                    (2, None),
                )

    def test_windows_popen_preserves_assignment_value_ending_in_shell_name(self):
        for assignment in (r"FOO=C:\tools\bash", r"FOO=C:\tools\sh.exe"):
            argv = ["env", assignment, "bash", "script.sh"]
            with self.subTest(assignment=assignment):
                with windows_platform():
                    with mock.patch.object(
                        MOD,
                        "_resolve_windows_posix_shell",
                        return_value=self.GIT_BASH,
                    ):
                        self.assertEqual(
                            MOD._popen_argv(argv),
                            ["env", assignment, self.GIT_BASH, "script.sh"],
                        )

    def test_env_bash_index_skips_chdir_operand(self):
        # -C / --chdir take DIR; a directory named bash must not be treated as
        # the command, and bash after a real DIR must still be found (#1292 P2).
        self.assertEqual(
            MOD._env_bash_index(["env", "-C", "bash", "python", "x.py"]), (-1, None)
        )
        self.assertEqual(
            MOD._env_bash_index(["env", "-C", "/tmp", "bash", "script.sh"]), (3, None)
        )
        self.assertEqual(
            MOD._env_bash_index(
                ["env", "--chdir", "bash", "python", "x.py"]
            ),
            (-1, None),
        )
        self.assertEqual(
            MOD._env_bash_index(
                ["env", "--chdir=/tmp", "bash", "script.sh"]
            ),
            (2, None),
        )

    def test_env_bash_index_classifies_attached_chdir_before_shell_name(self):
        for option in (r"--chdir=C:\tools\bash", r"-CC:\tools\sh.exe"):
            with self.subTest(option=option):
                self.assertEqual(
                    MOD._env_bash_index(["env", option, "bash", "script.sh"]),
                    (2, None),
                )

    def test_env_bash_index_does_not_parse_options_after_terminator(self):
        cases = (
            (["env", "--", "-0", "bash"], (-1, None)),
            (["env", "--", r"--chdir=C:\tools\bash", "bash"], (3, None)),
            (["env", "-", "-S=x", "bash"], (3, None)),
            (["env", "A=1", "-S=x", "bash"], (3, None)),
        )
        for argv, expected in cases:
            with self.subTest(argv=argv):
                self.assertEqual(MOD._env_bash_index(argv), expected)

    def test_windows_popen_rejects_env_split_string_forms(self):
        cases = (
            ["env", "-S", "bash script.sh"],
            ["env", "--split-string", "bash script.sh"],
            ["env", "-Sbash script.sh"],
            ["env", "--split-string=bash script.sh"],
            ["env", "-S", "python x.py"],
        )
        with windows_platform():
            for argv in cases:
                with self.subTest(argv=argv):
                    with self.assertRaises(MOD.RunnerError) as ctx:
                        MOD._popen_argv(argv)
                    self.assertIn("split-string", str(ctx.exception))

    def test_windows_popen_rejects_abbreviated_and_unknown_env_long_options(self):
        cases = (
            ["env", "--chd", "/tmp", "bash", "script.sh"],
            ["env", "--unse", "FOO", "bash", "script.sh"],
            ["env", "--split-s", "bash script.sh"],
            ["env", "--unknown", "bash", "script.sh"],
        )
        with windows_platform():
            for argv in cases:
                with self.subTest(argv=argv):
                    with mock.patch.object(
                        MOD,
                        "_resolve_windows_posix_shell",
                        side_effect=AssertionError("must fail before shell resolution"),
                    ):
                        with self.assertRaises(MOD.RunnerError) as ctx:
                            MOD._popen_argv(argv)
                    self.assertIn("unsupported env long option", str(ctx.exception))

    def test_env_bash_index_accepts_exact_no_operand_long_options(self):
        for option in (
            "--ignore-environment",
            "--debug",
            "--block-signal",
            "--block-signal=PIPE",
            "--default-signal",
            "--default-signal=PIPE",
            "--ignore-signal",
            "--ignore-signal=PIPE",
            "--list-signal-handling",
        ):
            with self.subTest(option=option):
                self.assertEqual(
                    MOD._env_bash_index(["env", option, "bash", "script.sh"]),
                    (2, None),
                )

    def test_windows_popen_rewrites_bash_after_exact_no_operand_long_options(self):
        for option in (
            "--ignore-environment",
            "--debug",
            "--block-signal",
            "--block-signal=PIPE",
            "--default-signal",
            "--default-signal=PIPE",
            "--ignore-signal",
            "--ignore-signal=PIPE",
            "--list-signal-handling",
        ):
            argv = ["env", option, "bash", "script.sh"]
            with self.subTest(option=option):
                with windows_platform():
                    with mock.patch.object(
                        MOD,
                        "_resolve_windows_posix_shell",
                        return_value=self.GIT_BASH,
                    ):
                        self.assertEqual(
                            MOD._popen_argv(argv),
                            ["env", option, self.GIT_BASH, "script.sh"],
                        )

    def test_env_bash_index_skips_unset_attached(self):
        self.assertEqual(
            MOD._env_bash_index(["env", "-u", "FOO", "bash", "script.sh"]), (3, None)
        )
        self.assertEqual(
            MOD._env_bash_index(["env", "--unset=FOO", "bash", "script.sh"]), (2, None)
        )

    def test_env_bash_index_parses_clustered_options_with_separate_operands(self):
        self.assertEqual(
            MOD._env_bash_index(["env", "-iu", "FOO", "bash", "script.sh"]),
            (3, None),
        )
        self.assertEqual(
            MOD._env_bash_index(["env", "-iC", "/tmp", "bash", "script.sh"]),
            (3, None),
        )

    def test_env_bash_index_parses_clustered_options_with_attached_operands(self):
        self.assertEqual(
            MOD._env_bash_index(["env", "-iuFOO", "bash", "script.sh"]),
            (2, None),
        )
        self.assertEqual(
            MOD._env_bash_index(["env", "-iC/tmp", "bash", "script.sh"]),
            (2, None),
        )

    def test_windows_popen_rejects_unsupported_env_short_option_clusters(self):
        cases = (["env", "-iSvalue", "bash"], ["env", "-ix", "bash"])
        with windows_platform():
            for argv in cases:
                with self.subTest(argv=argv):
                    with self.assertRaises(MOD.RunnerError):
                        MOD._popen_argv(argv)

    def test_windows_popen_rejects_env_null_option_before_shell_resolution(self):
        cases = (
            ["env", "-0", "bash", "script.sh"],
            ["env", "-i0", "bash", "script.sh"],
            ["env", "-0v", "bash", "script.sh"],
            ["env", "--null", "bash", "script.sh"],
        )
        with windows_platform():
            for argv in cases:
                with self.subTest(argv=argv):
                    with mock.patch.object(
                        MOD,
                        "_resolve_windows_posix_shell",
                        side_effect=AssertionError("must fail before shell resolution"),
                    ):
                        with self.assertRaises(MOD.RunnerError) as ctx:
                            MOD._popen_argv(argv)
                    self.assertIn("-0/--null", str(ctx.exception))

    def test_windows_popen_rewrites_shell_after_attached_chdir(self):
        for option in (r"--chdir=C:\tools\bash", r"-CC:\tools\sh.exe"):
            argv = ["env", option, "bash", "script.sh"]
            with self.subTest(option=option):
                with windows_platform():
                    with mock.patch.object(
                        MOD,
                        "_resolve_windows_posix_shell",
                        return_value=self.GIT_BASH,
                    ):
                        self.assertEqual(
                            MOD._popen_argv(argv),
                            ["env", option, self.GIT_BASH, "script.sh"],
                        )

    def test_windows_popen_rewrites_bash_after_clustered_env_options(self):
        for argv in (
            ["env", "-iu", "FOO", "bash", "script.sh"],
            ["env", "-iC", r"C:\workdir", "bash", "script.sh"],
        ):
            with self.subTest(argv=argv):
                with windows_platform():
                    with mock.patch.object(
                        MOD,
                        "_resolve_windows_posix_shell",
                        return_value=self.GIT_BASH,
                    ):
                        expected = list(argv)
                        expected[-2] = self.GIT_BASH
                        self.assertEqual(MOD._popen_argv(argv), expected)

    def test_windows_popen_rewrites_bash_after_chdir(self):
        argv = ["env", "-C", r"C:\workdir", "bash", "script.sh", "x"]
        with windows_platform():
            with mock.patch.object(
                MOD, "_resolve_windows_posix_shell", return_value=self.GIT_BASH
            ):
                self.assertEqual(
                    MOD._popen_argv(argv),
                    [
                        "env",
                        "-C",
                        r"C:\workdir",
                        self.GIT_BASH,
                        "script.sh",
                        "x",
                    ],
                )

    def test_windows_popen_does_not_rewrite_chdir_named_bash(self):
        argv = ["env", "-C", "bash", "python", "x.py"]
        with windows_platform():
            with mock.patch.object(
                MOD, "_resolve_windows_posix_shell", return_value=self.GIT_BASH
            ) as resolve:
                self.assertEqual(MOD._popen_argv(argv), argv)
                resolve.assert_not_called()

class StaleRunRetention(unittest.TestCase):
    def test_only_settled_aged_runs_are_removed(self):
        with tempfile.TemporaryDirectory(prefix="peer-sweep-") as root:
            old = time.time() - MOD.SWEEP_AGE_SECS - 60
            states = ("done", "failed", "starting", "running", "unreadable", "never-started")
            runs = {}
            for state in states:
                run = os.path.join(root, state)
                job = os.path.join(run, "jobs", "job")
                os.makedirs(job, mode=0o700)
                if state in MOD.TERMINAL_STATES:
                    MOD.write_terminal(job, state, "settled")
                elif state == "starting":
                    MOD.create_exclusive(os.path.join(job, ".launch-attempted"))
                elif state == "running":
                    MOD.create_exclusive(os.path.join(job, "pid"), b"{}")
                elif state == "unreadable":
                    MOD.create_exclusive(os.path.join(job, "status"), b"invalid")
                os.utime(run, (old, old))
                runs[state] = run
            MOD.sweep_stale_runs(root, keep=os.path.join(root, "current"))
            for state, run in runs.items():
                self.assertEqual(os.path.exists(run), state not in MOD.TERMINAL_STATES, state)

    def test_unreadable_job_discovery_preserves_run(self):
        with tempfile.TemporaryDirectory(prefix="peer-sweep-") as root:
            run = os.path.join(root, "old")
            jobs = os.path.join(run, "jobs")
            os.makedirs(jobs, mode=0o700)
            old = time.time() - MOD.SWEEP_AGE_SECS - 60
            os.utime(run, (old, old))
            real_scandir = os.scandir

            def unreadable(path):
                if path == jobs:
                    raise PermissionError("job discovery denied")
                return real_scandir(path)

            with mock.patch.object(MOD.os, "scandir", side_effect=unreadable):
                MOD.sweep_stale_runs(root, keep=os.path.join(root, "current"))
            self.assertTrue(os.path.isdir(run))

    def test_run_lock_excludes_start_through_discovery_and_deletion(self):
        with tempfile.TemporaryDirectory(prefix="peer-sweep-") as root:
            run = os.path.join(root, "old")
            job = os.path.join(run, "jobs", "job")
            os.makedirs(job, mode=0o700)
            MOD.write_terminal(job, "done", "settled")
            old = time.time() - MOD.SWEEP_AGE_SECS - 60
            os.utime(run, (old, old))
            checked = []
            real_state, real_rmtree = MOD.job_state, MOD.shutil.rmtree

            def assert_start_excluded(phase):
                with mock.patch.object(MOD.time, "monotonic", side_effect=[0, 31]):
                    with self.assertRaisesRegex(MOD.RunnerError, "timed out"):
                        MOD.acquire_start_lock(root, types.SimpleNamespace(label="run", input_digest="old"))
                checked.append(phase)

            def state(path):
                assert_start_excluded("discovery")
                return real_state(path)

            def delete(path):
                assert_start_excluded("deletion")
                real_rmtree(path)

            with mock.patch.object(MOD, "job_state", side_effect=state):
                with mock.patch.object(MOD.shutil, "rmtree", side_effect=delete):
                    MOD.sweep_stale_runs(root, keep=os.path.join(root, "current"))
            self.assertEqual(checked, ["discovery", "deletion"])
            self.assertFalse(os.path.exists(run))
            fd = MOD.acquire_start_lock(root, types.SimpleNamespace(label="run", input_digest="old"))
            MOD.release_start_lock(fd)


class InterruptedStart(unittest.TestCase):
    def test_interrupted_parent_recovers_one_unpublished_supervisor(self):
        self.check_interrupted_start()

    @unittest.skipIf(IS_WINDOWS, "dual default roots are POSIX-only")
    def test_interrupted_fallback_launch_recovers_after_primary_transition(self):
        self.check_interrupted_start(default_roots=True)

    def check_interrupted_start(self, default_roots=False):
        with tempfile.TemporaryDirectory(prefix="peer-interrupted-") as root:
            runner_path = os.path.join(root, "runner.py")
            ready = os.path.join(root, "ready")
            release = os.path.join(root, "release")
            count = os.path.join(root, "count")
            with open(RUNNER_PATH, encoding="utf-8") as source:
                runner_source = source.read()
            anchor = '    flag = {"reap": False}'
            self.assertEqual(runner_source.count(anchor), 1)
            gate = (
                '    open(os.environ["TEST_READY"], "w").close()\n'
                '    deadline = time.monotonic() + 15\n'
                '    while not os.path.exists(os.environ["TEST_RELEASE"]):\n'
                '        if time.monotonic() >= deadline: raise RuntimeError("test gate expired")\n'
                '        time.sleep(0.01)\n'
            )
            if default_roots:
                main_anchor = 'if __name__ == "__main__":'
                self.assertEqual(runner_source.count(main_anchor), 1)
                runner_source = runner_source.replace(main_anchor,
                    'DEFAULT_ROOT = os.environ["TEST_PRIMARY"]\n'
                    'if os.environ.get("TEST_FALLBACK"):\n'
                    '    _private_root_usable = lambda path: False\n' + main_anchor)
            with open(runner_path, "w", encoding="utf-8") as target:
                target.write(runner_source.replace(anchor, gate + anchor))
            env = {**os.environ, "CE_PEER_JOBS_ROOT": os.path.join(root, "jobs"),
                   "TEST_READY": ready, "TEST_RELEASE": release,
                   "CE_PEER_POLL_SECS": "0.05", "CE_PEER_GRACE_SECS": "0.1"}
            jobs_base = env["CE_PEER_JOBS_ROOT"]
            if default_roots:
                env.update(CE_PEER_JOBS_ROOT="", CE_WORK_RUNS_ROOT="", TMPDIR=root,
                           TEST_PRIMARY=os.path.join(root, "primary"), TEST_FALLBACK="1")
                jobs_base = os.path.join(root, f"compound-engineering-{MOD._EFFECTIVE_UID}")
            command = [sys.executable, runner_path]
            start = ["start", "--skill", "ce-doc-review", "--run-id", "run1",
                     "--label", "review-1", "--input-digest", "fixed-attempt", "--",
                     sys.executable, "-c", 'import sys; open(sys.argv[1], "a").write("x")', count]
            parent = subprocess.Popen(command + start, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

            def invoke(*args):
                return subprocess.run(command + list(args), env=env, capture_output=True, text=True, timeout=10)

            job_id = None
            try:
                deadline = time.monotonic() + 10
                while not os.path.exists(ready) and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertTrue(os.path.exists(ready), "detached supervisor never reached the gate")
                parent.kill()
                parent.communicate(timeout=5)
                if default_roots:
                    env.pop("TEST_FALLBACK")
                recovered = invoke(*start)
                self.assertEqual(recovered.returncode, 0, recovered.stderr)
                job_id = recovered.stdout.strip()
                self.assertTrue(job_id)
                self.assertEqual(invoke("status", "--skill", "ce-doc-review", job_id).stdout.strip(), "starting")
                self.assertEqual(invoke("wait", "--skill", "ce-doc-review", "--max-secs", "0.1", job_id).stdout.strip(), "starting")
                reaped = invoke("reap", "--skill", "ce-doc-review", job_id)
                self.assertEqual(reaped.returncode, 2)
                self.assertIn("unresolved launch", reaped.stderr)
                self.assertEqual(invoke("result", "--skill", "ce-doc-review", job_id, "--terminal").returncode, 2)
                self.assertFalse(os.path.exists(count))
                evidence = invoke("status", "--json", "--evidence", "--skill", "ce-doc-review", job_id)
                self.assertEqual(evidence.returncode, 0, evidence.stderr)
                row, = json.loads(evidence.stdout)
                job_dir = os.path.join(jobs_base, "ce-doc-review", "run1", "jobs", job_id)
                self.assertEqual(row, {
                    "ref": job_id, "job_dir": job_dir, "state": "starting",
                    "producer_job_id": job_id, "input_digest": "fixed-attempt",
                    "run_id": "run1", "result_path": None, "result_sidecars": [],
                })
                meta_path = os.path.join(job_dir, "meta.json")
                with open(meta_path, "rb") as source:
                    metadata = source.read()
                # A reserved, not-yet-published launch cannot be ruled out by
                # unreadable metadata. Neither recovery nor evidence invents
                # an identity or launches another worker.
                try:
                    for invalid in (metadata + b" " * MOD.META_READ_CAP, b"{", b"[]",
                                    json.dumps({"job_id": "wrong-job"}).encode()):
                        with open(meta_path, "wb") as target:
                            target.write(invalid)
                        blocked = invoke(*start)
                        self.assertEqual(blocked.returncode, 1, blocked.stderr)
                        self.assertIn("cannot identify existing job", blocked.stderr)
                        self.assertEqual(blocked.stdout, "")
                        evidence = invoke("status", "--json", "--evidence", job_id)
                        self.assertEqual(evidence.returncode, 1, evidence.stderr)
                        self.assertEqual(evidence.stdout, "")
                        self.assertFalse(os.path.exists(count))
                    self.assertEqual(sorted(os.listdir(os.path.dirname(job_dir))), [".start-locks", job_id])
                finally:
                    with open(meta_path, "wb") as target:
                        target.write(metadata)
                # A different normal start must not sweep this aged reservation.
                run_dir = os.path.join(jobs_base, "ce-doc-review", "run1")
                old = time.time() - MOD.SWEEP_AGE_SECS - 60
                os.utime(run_dir, (old, old))
                other = invoke("start", "--skill", "ce-doc-review", "--run-id", "next-run", "--", "missing-peer-worker-for-preflight")
                self.assertNotEqual(other.returncode, 0)
                self.assertTrue(os.path.isdir(run_dir))
                self.assertEqual(invoke(*start).stdout.strip(), job_id)
                open(release, "w").close()
                self.assertEqual(invoke("wait", "--skill", "ce-doc-review", "--max-secs", "8", job_id).stdout.strip(), "done")
                self.assertEqual(invoke(*start).stdout.strip(), job_id)
                with open(count) as worker_count:
                    self.assertEqual(worker_count.read(), "x")
            finally:
                open(release, "w").close()
                if parent.poll() is None:
                    parent.kill()
                parent.communicate(timeout=5)
                if job_id:
                    invoke("wait", "--skill", "ce-doc-review", "--max-secs", "8", job_id)
                    invoke("reap", "--skill", "ce-doc-review", job_id)


@unittest.skipIf(IS_WINDOWS, "dual default roots are POSIX-only")
class DefaultRootRecovery(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="peer-root-recovery-")
        self.addCleanup(self.temp.cleanup)
        self.root = self.temp.name
        self.primary = os.path.join(self.root, "primary")
        self.fallback = os.path.join(self.root, "fallback")
        os.mkdir(self.fallback, 0o700)
        self.env = {**os.environ, "CE_PEER_JOBS_ROOT": "", "CE_WORK_RUNS_ROOT": "",
                    "TMPDIR": self.fallback, "TEST_PRIMARY": self.primary,
                    "CE_PEER_POLL_SECS": "0.05", "CE_PEER_GRACE_SECS": "0.1"}
        self.wrapper = os.path.join(self.root, "invoke.py")
        with open(self.wrapper, "w", encoding="utf-8") as target:
            target.write(f'''import importlib.util, os, sys, time
spec = importlib.util.spec_from_file_location("runner", {RUNNER_PATH!r})
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)
runner.DEFAULT_ROOT = os.environ["TEST_PRIMARY"]
if os.environ.get("TEST_FALLBACK"):
    runner._private_root_usable = lambda path: False
if os.environ.get("TEST_LOCK_ENTERED"):
    acquire = runner.acquire_start_lock
    def observed(root, args):
        if args.label == "cross-root-run":
            open(os.environ["TEST_LOCK_ENTERED"], "w").close()
        return acquire(root, args)
    runner.acquire_start_lock = observed
if os.environ.get("TEST_READY"):
    claim = runner.claim_job_dir
    def gated(root):
        result = claim(root)
        open(os.environ["TEST_READY"], "w").close()
        deadline = time.monotonic() + 10
        while not os.path.exists(os.environ["TEST_RELEASE"]):
            if time.monotonic() > deadline: raise RuntimeError("claim gate expired")
            time.sleep(0.01)
        return result
    runner.claim_job_dir = gated
sys.exit(runner.main(sys.argv[1:]))
''')
        self.count = os.path.join(self.root, "count")
        self.start = ["start", "--skill", "ce-doc-review", "--run-id", "run1",
                      "--label", "review-1", "--input-digest", "fixed-attempt", "--",
                      sys.executable, "-c", 'import sys; open(sys.argv[1], "a").write("x")', self.count]

    def invoke(self, *args, env=None):
        return subprocess.run([sys.executable, self.wrapper, *args], env=env or self.env,
                              capture_output=True, text=True, timeout=15)

    def wait_file(self, path):
        deadline = time.monotonic() + 10
        while not os.path.exists(path) and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertTrue(os.path.exists(path), path)

    def assert_one_worker(self, job_id):
        settled = self.invoke("wait", "--skill", "ce-doc-review", "--max-secs", "8", job_id)
        self.assertEqual(settled.stdout.strip(), "done", settled.stderr)
        with open(self.count) as source:
            self.assertEqual(source.read(), "x")

    def test_fallback_launch_recovers_when_primary_becomes_usable(self):
        first = self.invoke(*self.start, env={**self.env, "TEST_FALLBACK": "1"})
        self.assertEqual(first.returncode, 0, first.stderr)
        recovered = self.invoke(*self.start)
        self.assertEqual(recovered.returncode, 0, recovered.stderr)
        self.assertEqual(recovered.stdout, first.stdout)
        self.assertFalse(os.path.exists(os.path.join(self.primary, "ce-doc-review", "run1")))
        self.assert_one_worker(first.stdout.strip())

    def test_opposite_creation_roots_serialize_before_claim(self):
        ready = os.path.join(self.root, "ready")
        release = os.path.join(self.root, "release")
        entered = os.path.join(self.root, "entered")
        first = subprocess.Popen([sys.executable, self.wrapper, *self.start],
            env={**self.env, "TEST_FALLBACK": "1", "TEST_READY": ready, "TEST_RELEASE": release},
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        second = None
        try:
            self.wait_file(ready)
            second = subprocess.Popen([sys.executable, self.wrapper, *self.start],
                env={**self.env, "TEST_LOCK_ENTERED": entered},
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            self.wait_file(entered)
            self.assertIsNone(second.poll())
            self.assertFalse(os.path.exists(os.path.join(self.primary, "ce-doc-review", "run1")))
            open(release, "w").close()
            out1, err1 = first.communicate(timeout=15)
            out2, err2 = second.communicate(timeout=15)
            self.assertEqual(first.returncode, 0, err1)
            self.assertEqual(second.returncode, 0, err2)
            self.assertEqual(out1, out2)
            self.assert_one_worker(out1.strip())
        finally:
            open(release, "w").close()
            for proc in (first, second):
                if proc is not None:
                    if proc.poll() is None:
                        proc.kill()
                    proc.communicate(timeout=5)

    def test_ambiguous_roots_and_unreadable_identity_refuse(self):
        first = self.invoke(*self.start, env={**self.env, "TEST_FALLBACK": "1"})
        self.assertEqual(first.returncode, 0, first.stderr)
        job_id = first.stdout.strip()
        self.assert_one_worker(job_id)
        fallback_root = os.path.join(self.fallback, f"compound-engineering-{MOD._EFFECTIVE_UID}")
        metadata = os.path.join(fallback_root, "ce-doc-review", "run1", "jobs", job_id, "meta.json")
        with open(metadata, "w") as target:
            target.write("{")
        blocked = self.invoke(*self.start)
        self.assertEqual(blocked.returncode, 1, blocked.stderr)
        self.assertIn("cannot identify existing job", blocked.stderr)
        os.mkdir(os.path.join(self.primary, "ce-doc-review", "run1"), 0o700)
        blocked = self.invoke(*self.start)
        self.assertEqual(blocked.returncode, 1, blocked.stderr)
        self.assertIn("ambiguous run namespace", blocked.stderr)
        with open(self.count) as source:
            self.assertEqual(source.read(), "x")

    def test_inaccessible_candidate_refuses_without_claim(self):
        os.mkdir(self.primary, 0o700)
        with mock.patch.dict(os.environ, self.env):
            with mock.patch.object(MOD, "DEFAULT_ROOT", self.primary):
                skill_dir = MOD.skill_runs_root("ce-doc-review")
                MOD.ensure_owned_dirs(self.primary, skill_dir)
                real_check = MOD._check_owned_dir

                def denied(path, *args, **kwargs):
                    if path == self.primary:
                        raise PermissionError("candidate identity inaccessible")
                    return real_check(path, *args, **kwargs)

                args = types.SimpleNamespace(skill="ce-doc-review", run_id="run1", input_digest="fixed-attempt")
                with mock.patch.object(MOD, "_check_owned_dir", side_effect=denied):
                    with self.assertRaisesRegex(PermissionError, "identity inaccessible"):
                        MOD.acquire_run_namespace(args, skill_dir)
                self.assertFalse(os.path.exists(os.path.join(skill_dir, "run1")))

    def test_explicit_overrides_keep_attempt_namespaces_isolated(self):
        for skill, override in (("ce-doc-review", "CE_PEER_JOBS_ROOT"), ("ce-work", "CE_WORK_RUNS_ROOT")):
            start = list(self.start)
            start[start.index("--skill") + 1] = skill
            ids = []
            for name in ("one", "two"):
                env = {**self.env, override: os.path.join(self.root, skill + name)}
                first = self.invoke(*start, env=env)
                self.assertEqual(first.returncode, 0, first.stderr)
                recovered = self.invoke(*start, env=env)
                self.assertEqual(recovered.returncode, 0, recovered.stderr)
                self.assertEqual(first.stdout, recovered.stdout)
                job_id = first.stdout.strip()
                ids.append(job_id)
                settled = self.invoke("wait", "--skill", skill, "--max-secs", "8", job_id, env=env)
                self.assertEqual(settled.stdout.strip(), "done", settled.stderr)
            self.assertNotEqual(*ids)


class BinaryRoundTrip(unittest.TestCase):
    """Windows CPython opens os.open() descriptors in CRT *text* mode: writes
    expand \\n -> \\r\\n and reads stop at the first 0x1A (Ctrl-Z EOF), which
    silently corrupts and truncates a peer's published result. O_BINARY is 0 on
    POSIX, so this asserts byte-exactness identically on both platforms."""

    def test_control_bytes_survive_create_exclusive_and_read_owned(self):
        job_dir = tempfile.mkdtemp(prefix="peer-binary-unit-")
        path = os.path.join(job_dir, "result.bin")
        payload = b'{"a":1}\nline\r\nbefore\x1aafter\n'
        MOD.create_exclusive(path, payload)
        with open(path, "rb") as f:
            self.assertEqual(f.read(), payload)  # write was not translated
        self.assertEqual(MOD.read_owned(path, 4096), payload)  # nor truncated


class HardDefaultFromCrossModel(unittest.TestCase):
    """Supervisor hard window derives from CROSS_MODEL_HARD_SECS (#1271).

    Explicit CE_PEER_HARD_SECS still wins (ce-work / elevation). Empty string
    is treated as unset by _env_num, so tests can clear without deleting keys
    that a parent process may have set.
    """

    def test_floor_when_knob_unset(self):
        with mock.patch.dict(
            os.environ, {"CE_PEER_HARD_SECS": "", "CROSS_MODEL_HARD_SECS": ""}
        ):
            self.assertEqual(MOD.cfg()["hard"], 1230.0)

    def test_raises_with_knob(self):
        with mock.patch.dict(
            os.environ,
            {"CE_PEER_HARD_SECS": "", "CROSS_MODEL_HARD_SECS": "2000"},
        ):
            self.assertEqual(MOD.cfg()["hard"], 2030.0)

    def test_floor_beats_low_knob(self):
        with mock.patch.dict(
            os.environ,
            {"CE_PEER_HARD_SECS": "", "CROSS_MODEL_HARD_SECS": "100"},
        ):
            self.assertEqual(MOD.cfg()["hard"], 1230.0)

    def test_explicit_ce_peer_hard_wins(self):
        with mock.patch.dict(
            os.environ,
            {"CE_PEER_HARD_SECS": "7200", "CROSS_MODEL_HARD_SECS": "2000"},
        ):
            self.assertEqual(MOD.cfg()["hard"], 7200.0)

    def test_empty_ce_peer_hard_clears_stale_ambient(self):
        # Cross-model start prefixes use CE_PEER_HARD_SECS= so a leftover
        # numeric value cannot undercut derivation (#1271 / Bugbot).
        with mock.patch.dict(
            os.environ,
            {"CE_PEER_HARD_SECS": "", "CROSS_MODEL_HARD_SECS": "2000"},
        ):
            self.assertEqual(MOD.cfg()["hard"], 2030.0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
