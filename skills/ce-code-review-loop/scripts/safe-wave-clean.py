#!/usr/bin/env python3
"""Safely quarantine, verify, and unlink attributed review artifacts."""

from __future__ import annotations

import hashlib
import json
import os
import secrets
import stat
import sys
from pathlib import PurePosixPath


def emit(value: dict[str, object]) -> None:
    print(json.dumps(value, separators=(",", ":")))


def record(fd: int, path: str) -> dict[str, object]:
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        raise OSError("non-regular artifact")
    digest = hashlib.sha256()
    while True:
        chunk = os.read(fd, 1024 * 1024)
        if not chunk:
            break
        digest.update(chunk)
    return {
        "path": path,
        "kind": "file",
        "mode": stat.S_IMODE(info.st_mode),
        "size": info.st_size,
        "sha256": digest.hexdigest(),
    }


def components(path: str) -> tuple[list[str], str] | None:
    pure = PurePosixPath(path)
    parts = list(pure.parts)
    if pure.is_absolute() or not parts or any(part in {"", ".", ".."} for part in parts):
        return None
    return parts[:-1], parts[-1]


def open_parent(root_fd: int, parents: list[str]) -> tuple[int, list[int]]:
    current = root_fd
    opened: list[int] = []
    flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
    for component in parents:
        current = os.open(component, flags, dir_fd=current)
        opened.append(current)
    return current, opened


def close_all(fds: list[int]) -> None:
    for fd in reversed(fds):
        try:
            os.close(fd)
        except OSError:
            pass


def restore_without_replace(quarantine_fd: int, quarantine_name: str, parent_fd: int, leaf: str) -> bool:
    try:
        os.link(
            quarantine_name,
            leaf,
            src_dir_fd=quarantine_fd,
            dst_dir_fd=parent_fd,
            follow_symlinks=False,
        )
    except OSError:
        return False
    try:
        os.unlink(quarantine_name, dir_fd=quarantine_fd)
    except OSError:
        return False
    return True


def main() -> int:
    if len(sys.argv) != 3:
        emit({"status": "malformed", "reason": "arguments"})
        return 0
    required = {os.open, os.rename, os.unlink, os.mkdir, os.rmdir, os.link}
    if not required.issubset(os.supports_dir_fd) or not hasattr(os, "O_DIRECTORY"):
        emit({"status": "concurrent_change", "reason": "safe_filesystem_primitives_unavailable"})
        return 0

    repo = os.path.realpath(sys.argv[1])
    try:
        with open(sys.argv[2], encoding="utf-8") as handle:
            requested = json.load(handle)
    except (OSError, json.JSONDecodeError):
        emit({"status": "malformed", "reason": "artifacts"})
        return 0
    if not isinstance(requested, list):
        emit({"status": "malformed", "reason": "artifacts"})
        return 0

    root_flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
    try:
        root_fd = os.open(repo, root_flags)
    except OSError:
        emit({"status": "concurrent_change", "reason": "repository"})
        return 0

    quarantine_name = f".ce-code-review-loop-clean-{secrets.token_hex(16)}"
    removed: list[str] = []
    try:
        os.mkdir(quarantine_name, mode=0o700, dir_fd=root_fd)
        quarantine_fd = os.open(quarantine_name, root_flags, dir_fd=root_fd)
    except OSError:
        os.close(root_fd)
        emit({"status": "concurrent_change", "changed_paths": [quarantine_name]})
        return 0

    try:
        for index, expected in enumerate(requested):
            path = expected.get("path") if isinstance(expected, dict) else None
            split = components(path) if isinstance(path, str) else None
            if split is None:
                emit({"status": "malformed", "reason": "artifacts", "removed_paths": removed})
                return 0
            parents, leaf = split
            opened: list[int] = []
            quarantine_leaf = f"{index}-{secrets.token_hex(16)}"
            try:
                parent_fd, opened = open_parent(root_fd, parents)
                os.rename(leaf, quarantine_leaf, src_dir_fd=parent_fd, dst_dir_fd=quarantine_fd)
            except OSError:
                emit({"status": "concurrent_change", "changed_paths": removed + [path]})
                return 0

            try:
                artifact_fd = os.open(
                    quarantine_leaf,
                    os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0),
                    dir_fd=quarantine_fd,
                )
                try:
                    captured = record(artifact_fd, path)
                finally:
                    os.close(artifact_fd)
            except OSError:
                captured = None

            if captured != expected:
                restored = restore_without_replace(quarantine_fd, quarantine_leaf, parent_fd, leaf)
                result: dict[str, object] = {
                    "status": "concurrent_change",
                    "changed_paths": removed + [path],
                }
                if not restored:
                    result["preserved_paths"] = [f"{quarantine_name}/{quarantine_leaf}"]
                emit(result)
                return 0

            try:
                os.unlink(quarantine_leaf, dir_fd=quarantine_fd)
            except OSError:
                emit({
                    "status": "concurrent_change",
                    "changed_paths": removed + [path],
                    "preserved_paths": [f"{quarantine_name}/{quarantine_leaf}"],
                })
                return 0
            finally:
                close_all(opened)
            removed.append(path)

        try:
            os.rmdir(quarantine_name, dir_fd=root_fd)
        except OSError:
            emit({"status": "concurrent_change", "changed_paths": removed + [quarantine_name]})
            return 0
        emit({"status": "cleaned", "removed_paths": sorted(removed)})
        return 0
    finally:
        os.close(quarantine_fd)
        os.close(root_fd)


if __name__ == "__main__":
    raise SystemExit(main())
