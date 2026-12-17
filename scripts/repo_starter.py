#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys


TEXT_SUFFIXES = {".md", ".mdx", ".markdown", ".mdc", ".rst", ".adoc", ".txt"}
FEATURE_MAP = "docs/feature-map.json"
CHECK_CONFIG = ".repo-starter.json"
DATABASE_FILE = re.compile(r"\.(?:sqlite3?|db)(?:[.-].*)?$", re.IGNORECASE)
RUNTIME_SUFFIXES = (".srt", ".vtt", ".zst", ".info.json")


def git(root: Path, *args: str) -> bytes:
    return subprocess.check_output(["git", "-C", str(root), *args])


def repository(path: Path) -> Path:
    root = path.resolve()
    if Path(os.fsdecode(git(root, "rev-parse", "--show-toplevel")).strip()).resolve() != root:
        raise ValueError(f"Expected the repository root: {root}")
    return root


def tracked_paths(root: Path, *options: str) -> set[str]:
    return {os.fsdecode(path) for path in git(root, "ls-files", "-z", *options).split(b"\0") if path}


def feature_map_errors(root: Path, tracked: set[str]) -> list[str]:
    manifest = root / FEATURE_MAP
    features = json.loads(manifest.read_text(encoding="utf-8"))
    if not isinstance(features, list) or not features:
        return [f"{FEATURE_MAP}: expected a non-empty list of features"]

    errors = []
    seen = set()
    for index, feature in enumerate(features, 1):
        identifier = feature.get("id") if isinstance(feature, dict) else None
        if not isinstance(identifier, str) or not identifier.strip():
            errors.append(f"{FEATURE_MAP}: feature {index} needs a non-empty id")
            continue
        if identifier in seen:
            errors.append(f"{FEATURE_MAP}: duplicate feature id: {identifier}")
        seen.add(identifier)
        for key in ("code", "tests", "docs"):
            references = feature.get(key, [])
            if (not isinstance(references, list) or (key != "docs" and not references)
                    or any(not isinstance(name, str) or not name.strip() for name in references)):
                errors.append(f"{FEATURE_MAP}: {identifier}: invalid {key} references")
                continue
            for name in references:
                target = root / name
                if name not in tracked or not target.resolve().is_relative_to(root) or not target.is_file():
                    errors.append(f"{FEATURE_MAP}: {identifier}: invalid {key} path: {name}")
                elif key != "docs" and target.suffix.lower() in TEXT_SUFFIXES:
                    errors.append(f"{FEATURE_MAP}: {identifier}: documentation belongs in docs: {name}")
    return errors


def runtime_artifact(name: str) -> bool:
    path = PurePosixPath(name.lower())
    filename = path.name
    if filename == ".env" or (filename.startswith(".env.") and filename != ".env.example"):
        return True
    if {".data", "exports"}.intersection(path.parts[:-1]):
        return True
    return bool(DATABASE_FILE.search(filename) or filename.endswith(RUNTIME_SUFFIXES))


def check(root: Path) -> int:
    root = root.resolve()
    errors = []
    if git(root, "ls-files", "-u", "-z"):
        errors.append("Git index has unresolved merges")
    tracked = tracked_paths(root)
    errors.extend(feature_map_errors(root, tracked))
    config_path = root / CHECK_CONFIG
    config = json.loads(config_path.read_text(encoding="utf-8"))
    if not isinstance(config, dict) or config.get("runtime_data") is not True:
        raise ValueError(f"{CHECK_CONFIG}: runtime_data must be enabled")
    ignored = tracked_paths(root, "-ci", "--exclude-per-directory=.gitignore")
    marker = re.compile(rb"^<<<<<<< .+\r?$|^>>>>>>> .+\r?$", re.MULTILINE)
    for name in sorted(tracked):
        if name in ignored or runtime_artifact(name):
            errors.append(f"{name}: tracked runtime or ignored file")
            continue
        path = root / name
        if path.is_symlink() or not path.is_file():
            continue
        data = path.read_bytes()
        if b"\0" not in data and marker.search(data):
            errors.append(f"{name}: unresolved conflict marker")
    for error in errors:
        print(error, file=sys.stderr)
    return int(bool(errors))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Validate tracked files and feature references.")
    parser.add_argument("command", choices=["check"])
    parser.add_argument("path", type=Path)
    args = parser.parse_args()
    try:
        sys.exit(check(repository(args.path)))
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        parser.exit(2, f"{error}\n")
