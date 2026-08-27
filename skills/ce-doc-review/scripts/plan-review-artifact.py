#!/usr/bin/env python3
"""Resolve and append durable ce-doc-review plan-review artifacts."""

from __future__ import annotations

import argparse
import base64
import errno
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
from datetime import date
from pathlib import Path

ROUND_MARKER_RE = re.compile(rb"^<!-- ce-doc-review-round: (\d+) -->\r?$", re.MULTILINE)
ROUND_MARKER_PREFIX = "<!-- ce-doc-review-round:"
ARTIFACT_MARKER_RE = re.compile(rb"^<!-- ce-doc-review-artifact: v2 source-stem=([A-Za-z0-9_-]+) -->$")
LEGACY_ARTIFACT_MARKER_RE = re.compile(rb"^<!-- ce-doc-review-artifact: v1 source=([A-Za-z0-9_-]+) -->$")
CYCLE_MARKER_RE = re.compile(
    rb"^<!-- ce-doc-review-cycle: ([0-9a-f]{64}) payload=([0-9a-f]{64}) -->$"
)
DOCS_ROOT_RE = re.compile(r"^docs_root\s*:\s*(.*?)\s*$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
VALID_STATUS = {"complete", "degraded", "failed"}
LINE_BREAKS = {"\r", "\n", "\v", "\f", "\x85", "\u2028", "\u2029"}


class ContractError(Exception):
    pass


def fail(message: str, code: int = 2) -> int:
    print(message, file=sys.stderr)
    return code


def git_root(source: Path) -> Path | None:
    proc = subprocess.run(
        ["git", "-C", str(source.parent), "rev-parse", "--show-toplevel"],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        return None
    value = proc.stdout.strip()
    return Path(value).resolve() if value else None


def parse_yaml_scalar(raw: str) -> str:
    value = raw.strip()
    if not value:
        return ""
    if value[0] == '"':
        escaped = False
        for index in range(1, len(value)):
            char = value[index]
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                tail = value[index + 1 :].strip()
                if tail and not tail.startswith("#"):
                    raise ContractError(f"invalid docs_root value: {raw.strip()}")
                try:
                    parsed = json.loads(value[: index + 1])
                except json.JSONDecodeError as exc:
                    raise ContractError(f"invalid docs_root value: {raw.strip()}") from exc
                if not isinstance(parsed, str):
                    raise ContractError(f"invalid docs_root value: {raw.strip()}")
                return parsed
        raise ContractError(f"invalid docs_root value: {raw.strip()}")
    if value[0] == "'":
        output: list[str] = []
        index = 1
        while index < len(value):
            char = value[index]
            if char == "'" and index + 1 < len(value) and value[index + 1] == "'":
                output.append("'")
                index += 2
                continue
            if char == "'":
                tail = value[index + 1 :].strip()
                if tail and not tail.startswith("#"):
                    raise ContractError(f"invalid docs_root value: {raw.strip()}")
                return "".join(output)
            output.append(char)
            index += 1
        raise ContractError(f"invalid docs_root value: {raw.strip()}")
    return value.split(" #", 1)[0].strip()


def read_tracked_config(repo: Path) -> str | None:
    config = repo / ".compound-engineering" / "config.yaml"
    try:
        return config.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None
    except UnicodeDecodeError as exc:
        raise ContractError(f"docs_root config is not UTF-8: {config}") from exc
    except OSError as exc:
        raise ContractError(f"could not read docs_root config: {config}: {exc}") from exc


def parse_docs_root(repo: Path) -> str:
    content = read_tracked_config(repo)
    if content is None:
        return "docs"
    for raw_line in content.splitlines():
        if not raw_line or raw_line[0].isspace() or raw_line.lstrip().startswith("#"):
            continue
        match = DOCS_ROOT_RE.match(raw_line)
        if not match:
            continue
        value = parse_yaml_scalar(match.group(1))
        return value or "docs"
    return "docs"


def resolve_docs_root(repo: Path) -> tuple[str, Path]:
    value = parse_docs_root(repo)
    candidate = Path(value)
    if candidate.is_absolute() or ".." in candidate.parts:
        raise ContractError(f"invalid docs_root value: {value}")

    probe = repo
    for component in candidate.parts:
        probe /= component
        if probe.exists() and not probe.is_dir():
            raise ContractError(f"invalid docs_root value: {value}")

    resolved = (repo / candidate).resolve()
    git_dir = (repo / ".git").resolve()
    try:
        relative = resolved.relative_to(repo)
    except ValueError as exc:
        raise ContractError(f"invalid docs_root value: {value}") from exc
    if relative == Path(".") or resolved == git_dir or git_dir in resolved.parents:
        raise ContractError(f"invalid docs_root value: {value}")
    return value, resolved


def has_line_break(value: str) -> bool:
    return any(char in LINE_BREAKS for char in value)

def contains_surrogate(value: object) -> bool:
    if isinstance(value, str):
        return any(0xD800 <= ord(char) <= 0xDFFF for char in value)
    if isinstance(value, list):
        return any(contains_surrogate(item) for item in value)
    if isinstance(value, dict):
        return any(contains_surrogate(key) or contains_surrogate(item) for key, item in value.items())
    return False

def parse_round_number(raw: bytes) -> int:
    if len(raw) > 18:
        raise ContractError("review artifact round marker is too large")
    try:
        return int(raw)
    except ValueError as exc:
        raise ContractError("review artifact round marker is invalid") from exc


def sha256_bytes(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def source_stem_identity(source_relative: str) -> str:
    source = Path(source_relative)
    return source.with_suffix("").as_posix()


def encode_source_identity(source_identity: str) -> str:
    return base64.urlsafe_b64encode(source_identity.encode("utf-8")).decode("ascii").rstrip("=")


def artifact_marker(source_relative: str) -> bytes:
    encoded = encode_source_identity(source_stem_identity(source_relative))
    return f"<!-- ce-doc-review-artifact: v2 source-stem={encoded} -->".encode("ascii")


def decode_source_identity(encoded: bytes) -> str | None:
    try:
        padding = b"=" * (-len(encoded) % 4)
        return base64.urlsafe_b64decode(encoded + padding).decode("utf-8")
    except (ValueError, UnicodeDecodeError):
        return None


def same_supported_source_stem(candidate: str, source_relative: str) -> bool:
    candidate_path = Path(candidate)
    source_path = Path(source_relative)
    return (
        candidate_path.parent == source_path.parent
        and candidate_path.stem == source_path.stem
        and candidate_path.suffix.lower() in {".md", ".html"}
    )


def legacy_header_matches(existing: bytes, source_relative: str) -> bool:
    for line_break in (b"\n", b"\r\n"):
        separator = line_break + line_break
        parts = existing.split(separator, 2)
        if len(parts) < 2:
            continue
        title_prefix = b"# Review of `"
        source_prefix = b"Source: `"
        if not parts[0].startswith(title_prefix) or not parts[0].endswith(b"`"):
            continue
        if not parts[1].startswith(source_prefix) or not parts[1].endswith(b"`"):
            continue
        try:
            candidate = parts[1][len(source_prefix) : -1].decode("utf-8")
        except UnicodeDecodeError:
            continue
        if same_supported_source_stem(candidate, source_relative):
            return ROUND_MARKER_RE.search(existing) is not None
    return False


def validate_existing_artifact(existing: bytes, source_relative: str, artifact: Path) -> None:
    first_line = existing.split(b"\n", 1)[0].rstrip(b"\r")
    marker_matches = ARTIFACT_MARKER_RE.fullmatch(first_line) is not None and first_line == artifact_marker(source_relative)
    legacy_marker = LEGACY_ARTIFACT_MARKER_RE.fullmatch(first_line)
    legacy_source = decode_source_identity(legacy_marker.group(1)) if legacy_marker is not None else None
    legacy_marker_matches = legacy_source is not None and same_supported_source_stem(legacy_source, source_relative)
    if not marker_matches and not legacy_marker_matches and not legacy_header_matches(existing, source_relative):
        raise ContractError(
            f"review artifact path collides with a file not owned by this plan source stem: {artifact}"
        )


def resolve_source(source_arg: str) -> dict[str, object]:
    supplied = Path(source_arg).expanduser()
    if supplied.name.lower().endswith("-review.md"):
        raise ContractError(
            f"review artifact cannot be reviewed as a plan source: {supplied}; use the original plan path"
        )
    source = (Path.cwd() / supplied).resolve() if not supplied.is_absolute() else supplied.resolve()

    repo = git_root(source)
    if repo is None:
        return {
            "eligible": False,
            "reason": "source is not inside a git repository",
            "source_path": str(source),
            "artifact_path": None,
        }

    try:
        source_relative_path = source.relative_to(repo)
    except ValueError:
        return {
            "eligible": False,
            "reason": "source resolves outside its git repository",
            "source_path": str(source),
            "repo_root": str(repo),
            "artifact_path": None,
        }
    source_relative = source_relative_path.as_posix()
    if source.suffix.lower() not in {".md", ".html"} or "plans" not in source_relative_path.parts[:-1]:
        return {
            "eligible": False,
            "reason": "source cannot qualify as an artifact-root plan",
            "source_path": str(source),
            "repo_root": str(repo),
            "artifact_path": None,
        }

    docs_root_value, docs_root = resolve_docs_root(repo)
    plans = (docs_root / "plans").resolve()
    try:
        source.relative_to(plans)
    except ValueError:
        return {
            "eligible": False,
            "reason": "source is outside the resolved artifact plans directory",
            "source_relative": source_relative,
            "repo_root": str(repo),
            "docs_root": docs_root_value,
            "plans_dir": str(plans),
            "artifact_path": None,
        }

    if not source.is_file():
        raise ContractError(f"plan source is not a regular file: {source}")

    artifact = source.with_name(f"{source.stem}-review.md")
    parent = artifact.parent.resolve()
    try:
        parent.relative_to(repo)
    except ValueError as exc:
        raise ContractError(f"review artifact resolves outside the repository: {artifact}") from exc
    source_bytes = source.read_bytes()
    if artifact.exists():
        if not artifact.is_file():
            raise ContractError(f"review artifact is not a regular file: {artifact}")
        validate_existing_artifact(artifact.read_bytes(), source_relative, artifact)

    return {
        "eligible": True,
        "reason": None,
        "source_path": str(source),
        "source_relative": source_relative,
        "docs_root": docs_root_value,
        "plans_dir": str(plans),
        "repo_root": str(repo),
        "artifact_path": str(artifact),
    }


def read_json_object(path: Path, label: str) -> dict[str, object]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ContractError(f"invalid {label}: {exc}") from exc
    if contains_surrogate(value):
        raise ContractError(f"invalid {label}: unpaired Unicode surrogate")
    if not isinstance(value, dict):
        raise ContractError(f"invalid {label}: expected an object")
    return value


def read_receipt(path: Path) -> dict[str, object]:
    receipt = read_json_object(path, "plan review intake receipt")
    if receipt.get("eligible") is not True:
        raise ContractError("invalid plan review intake receipt: eligible must be true")
    for key in ("source_path", "source_relative", "repo_root", "docs_root", "plans_dir", "artifact_path"):
        if not isinstance(receipt.get(key), str) or not receipt[key]:
            raise ContractError(f"invalid plan review intake receipt: {key} must be a non-empty string")

    source = Path(str(receipt["source_path"]))
    repo = Path(str(receipt["repo_root"]))
    artifact = Path(str(receipt["artifact_path"]))
    plans = Path(str(receipt["plans_dir"]))
    source_relative = Path(str(receipt["source_relative"]))
    docs_root_value = str(receipt["docs_root"])
    docs_root_relative = Path(docs_root_value)
    if source_relative.is_absolute() or ".." in source_relative.parts or has_line_break(source_relative.as_posix()):
        raise ContractError("invalid plan review intake receipt: unsafe source_relative")
    if docs_root_relative.is_absolute() or ".." in docs_root_relative.parts or has_line_break(docs_root_value):
        raise ContractError("invalid plan review intake receipt: unsafe docs_root")
    if not source.is_absolute() or not repo.is_absolute() or not artifact.is_absolute() or not plans.is_absolute():
        raise ContractError("invalid plan review intake receipt: paths must be absolute")
    if Path(os.path.normpath(repo / source_relative)) != Path(os.path.normpath(source)):
        raise ContractError("invalid plan review intake receipt: source path does not match source_relative")
    expected_plans = Path(os.path.normpath(repo / docs_root_relative / "plans"))
    if Path(os.path.normpath(plans)) != expected_plans:
        raise ContractError("invalid plan review intake receipt: plans_dir does not match docs_root")
    try:
        source.resolve().relative_to(repo.resolve())
        plans.resolve().relative_to(repo.resolve())
    except ValueError as exc:
        raise ContractError("invalid plan review intake receipt: receipt paths are outside the repository") from exc
    expected_artifact = source.with_name(f"{source.stem}-review.md")
    if artifact != expected_artifact:
        raise ContractError("invalid plan review intake receipt: artifact path does not match source")
    return receipt

def validate_current_plans(receipt: dict[str, object]) -> None:
    source = Path(str(receipt["source_path"]))
    repo = Path(str(receipt["repo_root"]))
    _docs_root_value, docs_root = resolve_docs_root(repo)
    plans = (docs_root / "plans").resolve()
    try:
        source.resolve().relative_to(plans)
    except ValueError as exc:
        raise ContractError(
            "invalid plan review intake receipt: source is outside the current configured plans directory"
        ) from exc






def read_payload(path: Path) -> dict[str, object]:
    payload = read_json_object(path, "review round payload")
    status_value = payload.get("status")
    if status_value not in VALID_STATUS:
        raise ContractError("invalid review round payload: status must be complete, degraded, or failed")
    for key in ("applied_changes", "proposed_fixes", "decisions", "fyi_observations"):
        value = payload.get(key)
        if not isinstance(value, int) or isinstance(value, bool) or value < 0:
            raise ContractError(f"invalid review round payload: {key} must be a non-negative integer")
    coverage = payload.get("coverage")
    if not isinstance(coverage, str) or not coverage.strip():
        raise ContractError("invalid review round payload: coverage must be a non-empty string")
    if has_line_break(coverage):
        raise ContractError("invalid review round payload: coverage must be one logical line")
    result_source_sha256 = payload.get("result_source_sha256")
    if not isinstance(result_source_sha256, str) or not SHA256_RE.fullmatch(result_source_sha256):
        raise ContractError("invalid review round payload: result_source_sha256 must be a lowercase SHA-256 digest")
    producer_cycle_id = payload.get("cycle_id")
    if not isinstance(producer_cycle_id, str) or not SHA256_RE.fullmatch(producer_cycle_id):
        raise ContractError("invalid review round payload: cycle_id must be a lowercase SHA-256 identifier")
    details = payload.get("details", "")
    if not isinstance(details, str):
        raise ContractError("invalid review round payload: details must be a string")
    if ROUND_MARKER_PREFIX in coverage or ROUND_MARKER_PREFIX in details or "<!-- ce-doc-review-cycle:" in details:
        raise ContractError("invalid review round payload: helper-owned markers are reserved")
    round_date = payload.get("date")
    if not isinstance(round_date, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", round_date):
        raise ContractError("invalid review round payload: date must be YYYY-MM-DD")
    try:
        date.fromisoformat(round_date)
    except ValueError as exc:
        raise ContractError("invalid review round payload: date must be a real calendar date") from exc
    return {**payload, "details": details}


def cycle_id(payload: dict[str, object]) -> str:
    return str(payload["cycle_id"])


def canonical_payload_sha256(payload: dict[str, object]) -> str:
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return sha256_bytes(canonical)


def existing_cycle_round(
    existing: bytes | None,
    expected_cycle_id: str,
    expected_payload_sha256: str,
) -> int | None:
    if existing is None:
        return None
    lines = existing.splitlines()
    for index, line in enumerate(lines[:-1]):
        match = CYCLE_MARKER_RE.fullmatch(line)
        if match is None or match.group(1).decode("ascii") != expected_cycle_id:
            continue
        if match.group(2).decode("ascii") != expected_payload_sha256:
            raise ContractError("review cycle identifier was reused with a different payload")
        round_match = re.fullmatch(rb"<!-- ce-doc-review-round: (\d+) -->", lines[index + 1])
        if round_match is None:
            raise ContractError("review cycle marker is not followed by a round marker")
        return parse_round_number(round_match.group(1))
    return None


def render_round(number: int, payload: dict[str, object]) -> str:
    summary = (
        f"## Round {number} — {payload['date']}\n\n"
        "### Summary\n\n"
        f"- Status: {payload['status']}\n"
        f"- Applied changes: {payload['applied_changes']}\n"
        f"- Proposed fixes: {payload['proposed_fixes']}\n"
        f"- Decisions: {payload['decisions']}\n"
        f"- FYI observations: {payload['fyi_observations']}\n"
        f"- Coverage: {payload['coverage']}\n"
    )
    details = payload["details"]
    if not details:
        return f"{summary}\n"
    separator = "" if details.startswith("\n") else "\n"
    ending = "" if details.endswith("\n") else "\n"
    return f"{summary}{separator}{details}{ending}"


def derive_content(
    existing: bytes | None,
    receipt: dict[str, object],
    payload: dict[str, object],
    expected_cycle_id: str,
    expected_payload_sha256: str,
) -> tuple[bytes, int]:
    source_relative = str(receipt["source_relative"])
    if existing is not None:
        validate_existing_artifact(existing, source_relative, Path(str(receipt["artifact_path"])))
        rounds = [parse_round_number(value) for value in ROUND_MARKER_RE.findall(existing)]
        number = max(rounds, default=0) + 1
        if existing.endswith(b"\n\n"):
            separator = b""
        elif existing.endswith(b"\n"):
            separator = b"\n"
        else:
            separator = b"\n\n"
        prefix = existing + separator
    else:
        number = 1
        source_name = Path(str(receipt["source_path"])).name
        prefix = (
            artifact_marker(source_relative)
            + b"\n"
            + f"# Review of `{source_name}`\n\nSource: `{source_relative}`\n\n".encode("utf-8")
        )
    round_text = (
        f"<!-- ce-doc-review-cycle: {expected_cycle_id} payload={expected_payload_sha256} -->\n"
        f"{ROUND_MARKER_PREFIX} {number} -->\n"
        f"{render_round(number, payload)}"
    )
    return prefix + round_text.encode("utf-8"), number


def lock_file(fd: int, artifact: Path) -> None:
    try:
        if os.name == "nt":
            import msvcrt

            if os.fstat(fd).st_size == 0:
                os.write(fd, b"\0")
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except (BlockingIOError, OSError) as exc:
        if getattr(exc, "errno", None) in {errno.EACCES, errno.EAGAIN} or isinstance(exc, BlockingIOError):
            raise ContractError(f"review artifact is locked by another writer: {artifact}") from exc
        raise ContractError(f"could not lock review artifact: {artifact}: {exc}") from exc


def unlock_file(fd: int) -> None:
    if os.name == "nt":
        import msvcrt

        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
    else:
        import fcntl

        fcntl.flock(fd, fcntl.LOCK_UN)


def idempotent_result(
    receipt: dict[str, object],
    payload: dict[str, object],
    expected_cycle_id: str,
    round_number: int,
    existing: bytes,
) -> dict[str, object]:
    return {
        **receipt,
        "round": round_number,
        "status": payload["status"],
        "cycle_id": expected_cycle_id,
        "already_persisted": True,
        "artifact_sha256": sha256_bytes(existing),
    }


def append_artifact(receipt: dict[str, object], payload: dict[str, object]) -> dict[str, object]:
    artifact = Path(str(receipt["artifact_path"]))
    source = Path(str(receipt["source_path"]))
    lock = artifact.with_name(f".{artifact.name}.lock")
    lock_fd: int | None = None
    temp_name: str | None = None
    try:
        lock_fd = os.open(lock, os.O_RDWR | os.O_CREAT, 0o600)
        lock_file(lock_fd, artifact)
        existing = artifact.read_bytes() if artifact.exists() else None
        if existing is not None:
            validate_existing_artifact(existing, str(receipt["source_relative"]), artifact)

        expected_cycle_id = cycle_id(payload)
        expected_payload_sha256 = canonical_payload_sha256(payload)
        persisted_round = existing_cycle_round(existing, expected_cycle_id, expected_payload_sha256)
        if persisted_round is not None and existing is not None:
            return idempotent_result(receipt, payload, expected_cycle_id, persisted_round, existing)

        validate_current_plans(receipt)

        source_bytes = source.read_bytes()
        if sha256_bytes(source_bytes) != payload["result_source_sha256"]:
            raise ContractError(f"plan source changed after review cycle: {source}")

        content, number = derive_content(
            existing,
            receipt,
            payload,
            expected_cycle_id,
            expected_payload_sha256,
        )
        target_mode = (
            stat.S_IMODE(artifact.stat().st_mode)
            if artifact.exists()
            else stat.S_IMODE(source.stat().st_mode) & 0o666
        )

        fd, temp_name = tempfile.mkstemp(prefix=f".{artifact.name}.", dir=artifact.parent)
        with os.fdopen(fd, "wb") as handle:
            handle.write(content)
            handle.flush()
            if hasattr(os, "fchmod"):
                os.fchmod(handle.fileno(), target_mode)
            else:
                os.chmod(temp_name, target_mode)
            os.fsync(handle.fileno())
        os.replace(temp_name, artifact)
        temp_name = None

        return {
            **receipt,
            "round": number,
            "status": payload["status"],
            "cycle_id": expected_cycle_id,
            "already_persisted": False,
            "artifact_sha256": sha256_bytes(content),
        }
    except OSError as exc:
        raise ContractError(f"review artifact append failed for {artifact}: {exc}") from exc
    finally:
        if temp_name is not None:
            try:
                os.unlink(temp_name)
            except FileNotFoundError:
                pass
        if lock_fd is not None:
            try:
                unlock_file(lock_fd)
            except (OSError, ContractError):
                pass
            try:
                os.close(lock_fd)
            except OSError:
                pass


def main() -> int:
    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="command", required=True)
    resolve_parser = subparsers.add_parser("resolve")
    resolve_parser.add_argument("--source", required=True)
    append_parser = subparsers.add_parser("append")
    append_parser.add_argument("--receipt", required=True)
    append_parser.add_argument("--payload", required=True)
    args = parser.parse_args()

    try:
        if args.command == "resolve":
            print(json.dumps(resolve_source(args.source), sort_keys=True))
            return 0
        receipt = read_receipt(Path(args.receipt))
        payload = read_payload(Path(args.payload))
        result = append_artifact(receipt, payload)
        print(json.dumps(result, sort_keys=True))
        return 0
    except ContractError as exc:
        return fail(str(exc))
    except OSError as exc:
        return fail(f"plan review artifact operation failed: {exc}")


if __name__ == "__main__":
    raise SystemExit(main())
