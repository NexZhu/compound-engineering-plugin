#!/usr/bin/env python3
"""Compute fail-closed, deterministic scope facts for ce-code-review.

The helper never awards lite. It reports counts, path classes, and floors
the skill's Review depth gate reads. `hard_block_full` forces the full
spine: a path class the script can name, a file it could not count, or a
change whose executable non-test lines reach the full floor. Below that
floor, size is a fact the gate reads, never a decision; the agent judges
consequence.
"""

from __future__ import annotations

import argparse
import functools
import hashlib
import json
import os
import posixpath
import re
import stat
import subprocess
import sys
from pathlib import Path


CODE_EXTENSIONS = {
    ".rb", ".py", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".go", ".rs",
    ".java", ".swift", ".kt", ".c", ".cc", ".cpp", ".cs", ".php",
    ".ex", ".exs", ".scala",
    ".sh", ".bash", ".zsh", ".fish", ".ps1", ".pl", ".pm", ".lua", ".dart",
    ".vue", ".svelte",
}

SIGNAL_PATTERNS = {
    "migrations": re.compile(
        r"db/migrate/|schema\.(rb|sql)|/migrations?/|alembic|flyway|liquibase",
        re.I,
    ),
    "frontend": re.compile(
        r"\.(tsx|jsx|vue|svelte|css|scss|html|erb|haml)$|/components?/|stimulus|turbo",
        re.I,
    ),
    "api": re.compile(
        r"/(routes?|controllers?|api|serializers?|graphql)/|\.proto$|openapi|swagger",
        re.I,
    ),
}

# Classes the script can name from paths alone. These force full; they do not
# award lite.
HARD_BLOCK_PATTERNS = {
    "migrations": SIGNAL_PATTERNS["migrations"],
}

# Potential silent-pass guards identified by path. The agent assesses what
# they protect; these signals do not force a depth or select a reviewer.
SILENT_PASS_PATTERNS = {
    "ci": re.compile(
        r"(^|/)\.github/workflows/|(^|/)\.gitlab-ci\.yml$|(^|/)\.gitlab-ci/"
        r"|(^|/)Jenkinsfile$|(^|/)\.circleci/|(^|/)\.buildkite/",
        re.I,
    ),
}

# Executable non-test changed lines at or above this run the full spine; it
# matches the maintainability reviewer's trigger. Below it, consequence decides.
# Whole-file deletions never count toward it; their separate band is an
# inspection cue, not a depth floor.
FULL_EXEC_LINE_MIN = 200

# Conventions recognized: tests?/spec/__tests__ directories; a .test./.spec.
# suffix; a test_*.py / conftest.py Python prefix; and a case-sensitive
# Test/Tests/Spec class-file suffix (Java/C#/Scala/Swift/Kotlin), so that
# Contest.java or Manifest.cs stays production code.
TEST_PATTERN = re.compile(
    r"(^|/)(tests?|spec|__tests__)/"
    r"|(^|/)[^/]+[._-](test|spec)\.[^/]+$"
    r"|(^|/)(test_[^/]+|conftest)\.[^/]+$"
    r"|(?-i:(^|/)[^/]+(Test|Tests|Spec)\.(java|kt|scala|swift|cs)$)",
    re.I,
)
AGENT_SURFACE_PATTERN = re.compile(
    r"(^|/)(skills?|agents?|prompts?|tools?|mcp|commands?)(/|$)|SKILL\.md$|"
    r"(^|/)(AGENTS|CLAUDE|GEMINI)\.md$|\.cursor/|\.codex-plugin/|\.claude-plugin/",
    re.I,
)


def git(*args: str) -> subprocess.CompletedProcess[str]:
    # surrogateescape keeps paths holding non-UTF-8 bytes (Latin-1 filesystems) from crashing the decode.
    return subprocess.run(
        ["git", *args],
        capture_output=True,
        encoding="utf-8",
        errors="surrogateescape",
        check=False,
    )


def valid_commit(ref: str | None) -> bool:
    if not ref:
        return False
    return git("rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}").returncode == 0


def unique_merge_base(base: str, head: str) -> str | None:
    result = git("merge-base", "--all", base, head)
    candidates = [line for line in result.stdout.splitlines() if line]
    if result.returncode != 0 or len(candidates) != 1:
        return None
    return candidates[0]


DEFAULT_DOCS_ROOT = "docs"


def normalize_docs_root(docs_root: str | None) -> str:
    """Fall back to the default root for an unset, empty, or unsubstituted value.

    The calling skill substitutes a resolved path for the ``<root>`` placeholder
    before invoking this script. If that substitution is missing — the value is
    empty, or still contains angle brackets (a literal ``<root>``) — treat it as
    unset and use the default ``docs``, which is exactly the block's unset
    behavior. This keeps the common default-config case correct even when the
    caller forgets to substitute.
    """
    if not docs_root or "<" in docs_root or ">" in docs_root:
        return DEFAULT_DOCS_ROOT
    return docs_root


@functools.lru_cache(maxsize=None)
def repo_root() -> Path:
    """The repository root, matching how docs_root is resolved everywhere else.

    docs_root is repo-relative (``<repo-root>/<docs_root>``), so the corpus
    check must resolve against the git toplevel, not the current working
    directory. ce-code-review can run from a subdirectory (``git diff`` still
    works there), where ``Path.cwd()`` would join docs_root under the subdir and
    wrongly report the corpus absent. Fall back to cwd when git can't answer.
    """
    # fsdecode, not git()'s UTF-8: the toplevel is reused as a filesystem path and must round-trip to its bytes.
    result = subprocess.run(
        ["git", "rev-parse", "--show-toplevel"], capture_output=True, check=False
    )
    toplevel = os.fsdecode(result.stdout.strip())
    if result.returncode == 0 and toplevel:
        return Path(toplevel).resolve()
    return Path.cwd().resolve()


def has_learnings_corpus(docs_root: str | None) -> bool:
    """Whether a `<docs_root>/solutions` learnings corpus exists.

    docs_root is the artifact root resolved by the calling skill (default
    ``docs``). Guard it the way the skill-prose rule does: normalize an
    unset/placeholder value to the default, and treat a value that is absolute
    or escapes the repository as absent rather than probing an out-of-repo path.
    """
    docs_root = normalize_docs_root(docs_root)
    if os.path.isabs(docs_root):
        return False
    repo = repo_root()
    candidate = (repo / docs_root / "solutions").resolve()
    if repo not in candidate.parents and candidate != repo:
        return False
    return candidate.is_dir()


PACKS_RESOLVER = Path(__file__).resolve().parent / "packs-resolve.py"
# Parse-only mode does no git or cache work, so this bound only guards against a
# wedged interpreter; the helper is meant to be cheap and must never hang scope.
PACKS_RESOLVER_TIMEOUT = 30.0


def declared_packs() -> tuple[bool | None, int]:
    """Whether the local `compound.yaml` declares Compound Packs, from that file alone.

    Runs the sibling resolver in `--declared-only` mode, which parses the
    `uses:` list from the root `compound.yaml` and shape-checks each entry with no
    git or cache work. Its `declared` is true when any entry parsed or the block
    is malformed -- a broken declaration is still one the learnings pass must
    surface in Coverage. ``None`` means the helper could not tell (resolver
    missing, crashed, timed out, or answered without `declared`); the caller
    then falls closed to reading that file's `uses:` key itself. The second
    value keeps the `pack_roots` output slot and is always 0: nothing resolves
    here.
    """
    if not PACKS_RESOLVER.is_file():
        return None, 0
    try:
        proc = subprocess.run(
            [sys.executable, str(PACKS_RESOLVER), "--declared-only"],
            capture_output=True,
            text=True,
            check=False,
            cwd=repo_root(),
            timeout=PACKS_RESOLVER_TIMEOUT,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None, 0
    if proc.returncode != 0:
        return None, 0
    try:
        data = json.loads(proc.stdout)
    except ValueError:
        return None, 0
    declared = data.get("declared") if isinstance(data, dict) else None
    if not isinstance(declared, bool):
        return None, 0
    return declared, 0


def repo_signals(docs_root: str | None, local_scope: bool) -> dict[str, object]:
    """Facts about the repo, not the diff: present in every result shape.

    `declared_packs` describes the local checkout's config, which is not the
    reviewed tree's config in remote scope, so it is evaluated only when
    `local_scope` is true and reported as ``None`` otherwise.
    """
    learnings_corpus = has_learnings_corpus(docs_root)
    declared, pack_roots = declared_packs() if local_scope else (None, 0)
    return {
        "has_learnings_corpus": learnings_corpus,
        "declared_packs": declared,
        "pack_roots": pack_roots,
    }


def fail_closed(reason: str, signals: dict[str, object]) -> dict[str, object]:
    return {
        "status": "unknown",
        "reason": reason,
        "exec_lines": None,
        "exec_nontest_lines": None,
        "unclassified_lines": {},
        "changed_lines": None,
        "uncounted_files": 1,
        "changed_files": [],
        "signals": [],
        "hard_block_classes": ["unknown-scope"],
        "hard_block_full": True,
        "silent_pass_classes": [],
        "size_band": "unknown",
        "deleted_files": [],
        "deleted_exec_nontest_lines": None,
        "deleted_band": "unknown",
        "test_files_changed": False,
        "agent_surface": False,
        **signals,
    }


def size_band_for(exec_nontest_lines: int | None) -> str:
    """Band the executable non-test lines: `large` is a full-spine floor.

    Sources the extension list cannot name are not banded; they are reported
    in `unclassified_lines` for the gate's consequence judgment.
    """
    if exec_nontest_lines is None:
        return "unknown"
    if exec_nontest_lines >= FULL_EXEC_LINE_MIN:
        return "large"
    return "small"


def deleted_band_for(deleted_files: list[str], deleted_exec_nontest_lines: int) -> str:
    if not deleted_files:
        return "none"
    if deleted_exec_nontest_lines >= FULL_EXEC_LINE_MIN:
        return "large"
    return "small"


def matching_classes(
    files: list[str], patterns: dict[str, re.Pattern[str]]
) -> list[str]:
    return [
        name
        for name, pattern in patterns.items()
        if any(pattern.search(file) for file in files)
    ]


def numstat_path(name: str) -> str:
    """Return the destination path from a `git diff --numstat` rename display name."""
    if " => " not in name:
        return name
    if "{" in name and "}" in name:
        prefix, rest = name.split("{", 1)
        old_new, suffix = rest.split("}", 1)
        _, new = old_new.split(" => ", 1)
        # A collapsed segment (`a/{b => }/c`) leaves an empty side, so the
        # rebuilt path would carry `//` and miss every path-class pattern.
        return re.sub(r"/{2,}", "/", f"{prefix}{new}{suffix}")
    _, new = name.split(" => ", 1)
    return new


HUNK_RE = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")


def unquote_git_path(token: str) -> str:
    if len(token) >= 2 and token[0] == '"' and token[-1] == '"':
        inner = token[1:-1]
        out = bytearray()
        i = 0
        while i < len(inner):
            ch = inner[i]
            if ch == "\\" and i + 1 < len(inner):
                nxt = inner[i + 1]
                if nxt in "01234567" and i + 3 < len(inner):
                    out.append(int(inner[i + 1 : i + 4], 8))
                    i += 4
                    continue
                esc = {"n": b"\n", "t": b"\t", "r": b"\r", '"': b'"', "\\": b"\\"}.get(nxt)
                if esc is not None:
                    out.extend(esc)
                    i += 2
                    continue
            out.extend(ch.encode("utf-8", errors="surrogateescape"))
            i += 1
        return out.decode("utf-8", errors="surrogateescape")
    return token


def split_c_quoted_prefix(s: str) -> tuple[str, str] | None:
    if not s.startswith('"'):
        return None
    i = 1
    while i < len(s):
        ch = s[i]
        if ch == "\\":
            i += 2
            continue
        if ch == '"':
            return s[: i + 1], s[i + 1 :]
        i += 1
    return None


def parse_diff_git_paths(rest: str) -> list[str]:
    quoted = split_c_quoted_prefix(rest)
    if quoted is not None:
        left, tail = quoted
        if tail.startswith(" ") and tail[1:]:
            return [left, tail[1:]]
        return []
    if rest.endswith('"'):
        idx = rest.find(' "')
        while idx != -1:
            candidate = rest[idx + 1 :]
            q = split_c_quoted_prefix(candidate)
            if q is not None and q[1] == "":
                return [rest[:idx], candidate]
            idx = rest.find(' "', idx + 1)
    if len(rest) >= 5 and len(rest) % 2 == 1:
        mid = len(rest) // 2
        if rest[mid] == " ":
            left, right = rest[:mid], rest[mid + 1 :]
            if left.startswith("a/") and right.startswith("b/") and left[2:] == right[2:]:
                return [left, right]
    hits: list[int] = []
    pos = rest.find(" b/", 2)
    while pos != -1:
        hits.append(pos)
        pos = rest.find(" b/", pos + 1)
    if len(hits) == 1:
        p = hits[0]
        return [rest[:p], rest[p + 1 :]]
    parts = rest.split()
    if len(parts) == 2:
        return parts
    return []


DRIVE_PREFIX_RE = re.compile(r"^[A-Za-z]:")


def has_dot_git_segment(rel_path: str) -> bool:
    return any(part.rstrip(". ").lower() == ".git" for part in rel_path.replace("\\", "/").split("/"))


def clean_patch_rel_path(raw: str, strip_ab: bool = True) -> str | None:
    p = unquote_git_path(raw.strip())
    if p in ("", "/dev/null"):
        return None
    if strip_ab and (p.startswith("a/") or p.startswith("b/")):
        p = p[2:]
    if "\x00" in p or "\\" in p or p.startswith("/") or os.path.isabs(p) or DRIVE_PREFIX_RE.match(p):
        raise ValueError("patch path escapes repository root")
    norm = posixpath.normpath(p)
    if (
        norm in (".", "..")
        or norm.startswith("/")
        or norm.startswith("../")
        or os.path.isabs(norm)
        or any(DRIVE_PREFIX_RE.match(seg) for seg in norm.split("/"))
        or has_dot_git_segment(norm)
    ):
        raise ValueError("patch path escapes repository root")
    return norm


def split_lf_lines(text: str) -> list[str]:
    """Split strictly on LF (\\n), stripping at most one trailing CR (\\r) per line.

    Unlike str.splitlines(), this never splits mid-line on bare CR, form feed,
    vertical tab, or Unicode line separators, preserving unified-diff @@ hunk
    line counts.
    """
    if text.endswith("\n"):
        text = text[:-1]
    if not text:
        return []
    return [raw[:-1] if raw.endswith("\r") else raw for raw in text.split("\n")]


def parse_patch_entries(text: str) -> tuple[list[dict[str, object]], str | None, str | None]:
    """Parse unified/git diff text into validated file entries.

    Returns (entries, error_class, error_reason). `error_class` is None on
    success, `"scope_invalid"` on path-escape/traversal errors, or
    `"patch_integrity"` when no valid file entries exist.
    """
    entries: list[dict[str, object]] = []
    current: dict[str, object] | None = None
    in_hunk = False
    old_rem = 0
    new_rem = 0

    def start_entry(from_git_header: bool) -> dict[str, object]:
        nonlocal current
        entry: dict[str, object] = {
            "from_git": from_git_header,
            "old_path": None,
            "new_path": None,
            "deleted": False,
            "old_mode": "",
            "new_mode": "",
            "binary": False,
            "added": 0,
            "deleted_lines": 0,
            "saw_minus": False,
            "saw_hunk": False,
        }
        entries.append(entry)
        current = entry
        return entry

    try:
        for line in split_lf_lines(text):
            if in_hunk and current is not None:
                if line.startswith(" ") and old_rem > 0 and new_rem > 0:
                    old_rem -= 1
                    new_rem -= 1
                    if old_rem <= 0 and new_rem <= 0:
                        in_hunk = False
                    continue
                if line.startswith("-") and old_rem > 0:
                    current["deleted_lines"] = int(current["deleted_lines"]) + 1
                    old_rem -= 1
                    if old_rem <= 0 and new_rem <= 0:
                        in_hunk = False
                    continue
                if line.startswith("+") and new_rem > 0:
                    current["added"] = int(current["added"]) + 1
                    new_rem -= 1
                    if old_rem <= 0 and new_rem <= 0:
                        in_hunk = False
                    continue
                if line.startswith("\\"):
                    continue
                if line == "" and old_rem > 0 and new_rem > 0:
                    old_rem -= 1
                    new_rem -= 1
                    if old_rem <= 0 and new_rem <= 0:
                        in_hunk = False
                    continue
                in_hunk = False

            hm = HUNK_RE.match(line)
            if hm is not None:
                old_rem = int(hm.group(2)) if hm.group(2) is not None else 1
                new_rem = int(hm.group(4)) if hm.group(4) is not None else 1
                in_hunk = old_rem > 0 or new_rem > 0
                if current is not None:
                    current["saw_hunk"] = True
                continue

            if line.startswith("diff --git "):
                entry = start_entry(from_git_header=True)
                toks = parse_diff_git_paths(line[len("diff --git ") :])
                if len(toks) == 2:
                    entry["old_path"] = clean_patch_rel_path(toks[0], strip_ab=True)
                    entry["new_path"] = clean_patch_rel_path(toks[1], strip_ab=True)
            elif current is not None and line.startswith("deleted file mode "):
                current["deleted"] = True
                current["old_mode"] = line[len("deleted file mode ") :].strip()
                current["new_mode"] = "000000"
            elif current is not None and line.startswith("new file mode "):
                current["new_mode"] = line[len("new file mode ") :].strip()
            elif current is not None and line.startswith("old mode "):
                current["old_mode"] = line[len("old mode ") :].strip()
            elif current is not None and line.startswith("new mode "):
                current["new_mode"] = line[len("new mode ") :].strip()
            elif current is not None and line.startswith("index "):
                parts = line.split()
                if len(parts) >= 3 and not current["new_mode"] and not current["old_mode"]:
                    current["new_mode"] = parts[2]
            elif current is not None and line.startswith("rename from "):
                current["old_path"] = clean_patch_rel_path(line[len("rename from ") :], strip_ab=False)
            elif current is not None and line.startswith("rename to "):
                current["new_path"] = clean_patch_rel_path(line[len("rename to ") :], strip_ab=False)
            elif current is not None and line.startswith("copy from "):
                current["old_path"] = clean_patch_rel_path(line[len("copy from ") :], strip_ab=False)
            elif current is not None and line.startswith("copy to "):
                current["new_path"] = clean_patch_rel_path(line[len("copy to ") :], strip_ab=False)
            elif line.startswith("--- "):
                raw = line[4:].split("\t", 1)[0]
                if current is None or current["saw_minus"] or current["saw_hunk"]:
                    start_entry(from_git_header=False)
                assert current is not None
                current["saw_minus"] = True
                cleaned = clean_patch_rel_path(raw, strip_ab=True)
                if cleaned is not None:
                    current["old_path"] = cleaned
            elif line.startswith("+++ "):
                if current is None:
                    start_entry(from_git_header=False)
                assert current is not None
                raw = line[4:].split("\t", 1)[0]
                if unquote_git_path(raw.strip()) == "/dev/null":
                    current["deleted"] = True
                    current["new_path"] = None
                else:
                    cleaned = clean_patch_rel_path(raw, strip_ab=True)
                    if cleaned is not None:
                        current["new_path"] = cleaned
            elif current is not None and (
                line == "GIT binary patch" or line.startswith("Binary files ")
            ):
                current["binary"] = True
    except ValueError as exc:
        return [], "scope_invalid", str(exc)

    valid_entries = [
        entry
        for entry in entries
        if isinstance(entry["old_path"] if entry["deleted"] else (entry["new_path"] or entry["old_path"]), str)
    ]
    if not valid_entries:
        return [], "patch_integrity", "patch file contains no valid diff headers"
    return valid_entries, None, None


def load_and_verify_patch(
    patch_path: str, expected_sha256: str | None
) -> tuple[bytes, list[dict[str, object]], str | None, str | None]:
    """Read, fstat-verify, SHA-256-verify, and parse a caller-supplied patch."""
    if not patch_path:
        return b"", [], "patch_integrity", "empty --patch-file path"
    try:
        with open(patch_path, "rb") as f:
            st = os.fstat(f.fileno())
            if not stat.S_ISREG(st.st_mode) or st.st_size == 0:
                return b"", [], "patch_integrity", "patch file is missing, unreadable, or empty"
            data = f.read()
    except OSError:
        return b"", [], "patch_integrity", "patch file is missing, unreadable, or empty"
    if not data:
        return b"", [], "patch_integrity", "patch file is missing, unreadable, or empty"

    if expected_sha256 is not None:
        expected = expected_sha256.strip().lower()
        if len(expected) != 64 or any(c not in "0123456789abcdef" for c in expected):
            return b"", [], "patch_integrity", "invalid --patch-sha256 format"
        actual = hashlib.sha256(data).hexdigest()
        if actual != expected:
            return (
                b"",
                [],
                "patch_integrity",
                f"patch file SHA-256 mismatch (expected {expected[:12]}..., got {actual[:12]}...)",
            )

    text = data.decode("utf-8", errors="surrogateescape")
    entries, err_class, err_reason = parse_patch_entries(text)
    if err_reason is not None:
        return b"", [], err_class, err_reason
    return data, entries, None, None


def parse_patch_file(
    patch_path: str, expected_sha256: str | None
) -> tuple[list[tuple[str, int | None, int | None, bool, bool]], str | None]:
    """Parse a unified/git patch into (path, added, deleted, is_deleted, is_exec_mode) rows.

    Returns (rows, None) on success or ([], error_reason) on any integrity/scope failure.
    """
    _data, entries, _err_class, err_reason = load_and_verify_patch(patch_path, expected_sha256)
    if err_reason is not None:
        return [], err_reason

    rows: list[tuple[str, int | None, int | None, bool, bool]] = []
    for entry in entries:
        is_deleted = bool(entry["deleted"])
        resolved = entry["old_path"] if is_deleted else (entry["new_path"] or entry["old_path"])
        if not isinstance(resolved, str) or not resolved:
            continue
        old_mode = str(entry["old_mode"])
        new_mode = str(entry["new_mode"])
        effective_mode = old_mode if new_mode == "000000" else (new_mode or old_mode)
        is_exec_mode = effective_mode.endswith("755")
        if entry["binary"]:
            rows.append((resolved, None, None, is_deleted, is_exec_mode))
        else:
            rows.append((resolved, int(entry["added"]), int(entry["deleted_lines"]), is_deleted, is_exec_mode))

    return rows, None


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True)
    parser.add_argument("--head")
    parser.add_argument("--patch-file")
    parser.add_argument("--patch-sha256")
    parser.add_argument("--docs-root", default="docs")
    args = parser.parse_args()

    # Remote scope (pr-remote / branch-remote) always passes --head, even when a
    # best-effort fetch left it empty; the local config is not that tree's config.
    repo = repo_signals(args.docs_root, local_scope=args.head is None)

    if args.patch_file is not None and args.head is not None:
        print(json.dumps(fail_closed("cannot combine --patch-file with --head", repo), sort_keys=True))
        return 0
    if args.patch_sha256 is not None and args.patch_file is None:
        print(json.dumps(fail_closed("--patch-sha256 requires --patch-file", repo), sort_keys=True))
        return 0

    if not valid_commit(args.base):
        print(json.dumps(fail_closed("invalid base endpoint", repo), sort_keys=True))
        return 0
    if args.head is not None and not valid_commit(args.head):
        print(json.dumps(fail_closed("invalid head endpoint", repo), sort_keys=True))
        return 0

    rows: list[tuple[str, int | None, int | None, bool, bool]] = []
    if args.patch_file is not None:
        rows, err = parse_patch_file(args.patch_file, args.patch_sha256)
        if err is not None:
            print(json.dumps(fail_closed(err, repo), sort_keys=True))
            return 0
    else:
        diff_args = [args.base]
        if args.head:
            merge_base = unique_merge_base(args.base, args.head)
            if merge_base is None:
                print(json.dumps(fail_closed("merge base unavailable or ambiguous", repo), sort_keys=True))
                return 0
            diff_args = [merge_base, args.head]

        # Unquoted non-ASCII paths keep extension checks and manifest paths usable.
        numstat = git("-c", "core.quotePath=false", "diff", "--numstat", *diff_args)
        raw = git("-c", "core.quotePath=false", "diff", "--raw", *diff_args)
        if numstat.returncode != 0 or raw.returncode != 0:
            print(json.dumps(fail_closed("git diff failed", repo), sort_keys=True))
            return 0

        executable_mode_paths: set[str] = set()
        deleted_paths: set[str] = set()
        for line in raw.stdout.splitlines():
            if "\t" not in line:
                continue
            meta, path_field = line.split("\t", 1)
            fields = meta.lstrip(":").split(" ")
            if len(fields) < 2:
                continue
            if fields[-1] == "D":
                deleted_paths.add(path_field)
            old_mode, new_mode = fields[0], fields[1]
            mode = old_mode if new_mode == "000000" else new_mode
            if not mode.endswith("755"):
                continue
            for path in path_field.split("\t"):
                executable_mode_paths.add(path)

        for line in numstat.stdout.splitlines():
            parts = line.split("\t")
            if len(parts) < 3:
                continue
            added_s, deleted_s, name = parts[0], parts[1], parts[2]
            resolved_name = numstat_path(name)
            added_n: int | None = int(added_s) if added_s.isdigit() else None
            deleted_n: int | None = int(deleted_s) if deleted_s.isdigit() else None
            rows.append(
                (
                    resolved_name,
                    added_n,
                    deleted_n,
                    resolved_name in deleted_paths,
                    resolved_name in executable_mode_paths,
                )
            )

    files: list[str] = []
    executable_lines = 0
    executable_nontest_lines = 0
    unclassified_lines: dict[str, int] = {}
    changed_lines = 0
    uncounted = 0
    deleted_files: list[str] = []
    deleted_exec_nontest_lines = 0
    for resolved_name, added_n, deleted_n, is_deleted, is_exec_mode in rows:
        files.append(resolved_name)
        ext = Path(resolved_name).suffix.lower()
        is_exec = ext in CODE_EXTENSIONS or is_exec_mode
        is_test = bool(TEST_PATTERN.search(resolved_name))
        if is_deleted:
            deleted_files.append(resolved_name)
            if deleted_n is not None:
                changed_lines += deleted_n
                if is_exec and not is_test:
                    deleted_exec_nontest_lines += deleted_n
            continue
        if added_n is None or deleted_n is None:
            uncounted += 1
            continue
        total = added_n + deleted_n
        changed_lines += total
        if is_exec:
            executable_lines += total
            if not is_test:
                executable_nontest_lines += total
        elif not is_test:
            unclassified_lines[ext] = unclassified_lines.get(ext, 0) + total

    files = sorted(set(files))
    deleted_files = sorted(set(deleted_files))
    signals = matching_classes(files, SIGNAL_PATTERNS)
    hard_block_classes = matching_classes(files, HARD_BLOCK_PATTERNS)
    silent_pass_classes = matching_classes(files, SILENT_PASS_PATTERNS)
    if uncounted:
        hard_block_classes.append("uncounted")
    band = size_band_for(executable_nontest_lines)

    result = {
        "status": "complete",
        "reason": None,
        "exec_lines": executable_lines,
        "exec_nontest_lines": executable_nontest_lines,
        "unclassified_lines": unclassified_lines,
        "changed_lines": changed_lines,
        "uncounted_files": uncounted,
        "changed_files": files,
        "signals": signals,
        "hard_block_classes": hard_block_classes,
        "hard_block_full": bool(hard_block_classes) or band != "small",
        "silent_pass_classes": silent_pass_classes,
        "size_band": band,
        "deleted_files": deleted_files,
        "deleted_exec_nontest_lines": deleted_exec_nontest_lines,
        "deleted_band": deleted_band_for(deleted_files, deleted_exec_nontest_lines),
        "test_files_changed": any(TEST_PATTERN.search(file) for file in files),
        "agent_surface": any(AGENT_SURFACE_PATTERN.search(file) for file in files),
        **repo,
    }
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
