import argparse
from collections import Counter
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tokenize


JAVASCRIPT = {".js", ".cjs", ".mjs"}
EXCEPTIONS = ".comment-exceptions.json"
JS_HELPER = Path(__file__).with_name("comments.mjs").resolve()


def git(*args):
    return subprocess.check_output(["git", *args])


def changed_files(base):
    records = iter(git("diff", "--raw", "-z", "--find-renames", "--diff-filter=AMRT", base, "--")[:-1].split(b"\0"))
    for record in records:
        if not record:
            break
        old_mode, new_mode, _, _, status = record.split()
        before = os.fsdecode(next(records))
        after = os.fsdecode(next(records)) if status.startswith(b"R") else before
        if new_mode.startswith(b"100"):
            yield before if old_mode.startswith(b":100") else None, after


def language(path):
    suffix = Path(path).suffix
    if suffix == ".py":
        return "python"
    if suffix in JAVASCRIPT:
        return "javascript"
    return None


def comments(path, source):
    if language(path) == "python":
        return [
            (token.start[0], token.string)
            for token in tokenize.tokenize(io.BytesIO(source).readline)
            if token.type == tokenize.COMMENT
            and not (token.start == (1, 0) and token.string.startswith("#!"))
        ]
    return json.loads(subprocess.check_output(["node", JS_HELPER, path], input=source))


def load_exceptions():
    path = Path(EXCEPTIONS)
    if not path.exists():
        return {}
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or any(
        not isinstance(entries, list) or any(not isinstance(entry, str) for entry in entries)
        for entries in data.values()
    ):
        raise ValueError(f"{EXCEPTIONS} must map repository paths to lists of exact comment strings")
    return data


def check(base):
    exceptions = load_exceptions()
    violations = 0
    for before, after in changed_files(base):
        dialect = language(after)
        if dialect is None:
            continue
        previous = Counter()
        if before and language(before) == dialect:
            previous.update(text for _, text in comments(before, git("show", f"{base}:{before}")))
        allowance = previous | Counter(exceptions.get(after, []))
        for line, text in comments(after, Path(after).read_bytes()):
            if allowance[text] > 0:
                allowance[text] -= 1
            else:
                print(f"{after}:{line}: new source comment: {text.splitlines()[0]}", file=sys.stderr)
                violations += 1
    return int(violations > 0)


def main():
    parser = argparse.ArgumentParser(description="Reject new JavaScript and Python comments relative to a Git base.")
    parser.add_argument("--base", required=True, help="PR base revision, such as origin/main")
    args = parser.parse_args()
    try:
        os.chdir(os.fsdecode(git("rev-parse", "--show-toplevel")).rstrip("\n"))
        revision = git("rev-parse", "--verify", "--end-of-options", f"{args.base}^{{commit}}").decode().strip()
        base = git("merge-base", revision, "HEAD").decode().strip()
        return check(base)
    except (OSError, ValueError, SyntaxError, tokenize.TokenError, subprocess.CalledProcessError) as error:
        parser.exit(2, f"comment check: {error}\n")


if __name__ == "__main__":
    sys.exit(main())
