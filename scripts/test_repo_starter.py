import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]


class RepositoryChecks(unittest.TestCase):
    def test_staged_paths_and_feature_evidence(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def git(*args):
                subprocess.run(["git", *args], cwd=root, check=True)

            def check():
                return subprocess.run(
                    [sys.executable, ROOT / "scripts/repo_starter.py", "check", "."],
                    cwd=root, capture_output=True, text=True,
                )

            git("init", "-q")
            for name in (".gitignore", ".repo-starter.json"):
                (root / name).write_bytes((ROOT / name).read_bytes())
            (root / "docs").mkdir()
            manifest = root / "docs/feature-map.json"
            feature = {"id": "login", "code": ["app.js"], "tests": ["test.js"], "docs": ["guide.md"]}
            manifest.write_text(json.dumps([feature]))
            for name in ("app.js", "test.js", "guide.md", "config.example.json", ".env.example"):
                (root / name).touch()
            git("add", ".gitignore", ".repo-starter.json", "docs/feature-map.json",
                "app.js", "test.js", "guide.md", "config.example.json", ".env.example")
            clean = check()
            self.assertEqual(clean.returncode, 0, clean.stderr)

            private = ("config.json", "chrome-profile/Cookies", "downloads/file.pdf", ".env.local",
                       "playwright/.auth/state.json", "archive.sqlite3-wal", "text-cache/body.txt")
            for name in private:
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.touch()
            git("add", "-f", "--", *private)
            (root / "local.js").touch()
            (root / "app.js").write_text("<<<<<<< branch\n")
            manifest.write_text(json.dumps([feature, dict(feature, tests=["guide.md", "local.js"])]))
            result = check()
            self.assertEqual(result.returncode, 1, result.stderr)
            for name in private:
                self.assertIn(f"{name}: tracked runtime", result.stderr)
            for reason in ("duplicate feature id", "documentation belongs in docs",
                           "invalid tests path: local.js", "unresolved conflict marker"):
                self.assertIn(reason, result.stderr)


if __name__ == "__main__":
    unittest.main()
