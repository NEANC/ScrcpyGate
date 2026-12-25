"""Exercise the release manifest CLI with a clean temporary Git checkout."""
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

from tools import release_manifest


LAN_INPUTS = {"compose.rtc.lan.yaml", "rtc/build.sh", "rtc/check_lab.py", "rtc/env.lan.example"}


@unittest.skipUnless(os.name == "posix" and shutil.which("git"), "requires local Git and POSIX")
class ReleaseManifestChecks(unittest.TestCase):
    def setUp(self):
        temp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.repo = temp / "repo"
        self.repo.mkdir()
        self.output = temp / "candidate.json"
        bindir = temp / "bin"
        bindir.mkdir()
        docker = bindir / "docker"
        metadata = json.dumps({"Id": "sha256:" + "a" * 64, "Architecture": "arm64", "Os": "linux"})
        docker.write_text(f"#!{sys.executable}\nimport sys\n"
                          f"assert sys.argv[1:4] == ['image', 'inspect', 'scrcpygate:local']\n"
                          f"print({metadata!r})\n")
        docker.chmod(0o700)
        self.env = {**os.environ, "PATH": str(bindir) + os.pathsep + os.environ["PATH"],
                    "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
        for name in {*release_manifest.ROOT_FILES, *LAN_INPUTS, ".gitignore",
                     *(f"{d}/input.txt" for d in release_manifest.ROOT_DIRECTORIES)}:
            path = self.repo / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("*.local\n" if name == ".gitignore" else "tracked fixture\n", encoding="utf-8")
        self.git("init", "-q")
        self.git("add", ".")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture")

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.repo, env=self.env, check=True,
                              capture_output=True, text=True, timeout=15)

    def manifest(self):
        return subprocess.run([sys.executable, release_manifest.__file__, "--root", str(self.repo),
                               "--output", str(self.output)], cwd=self.repo, env=self.env,
                              capture_output=True, text=True, timeout=15)

    def manifest_paths(self):
        result = self.manifest()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(stat.S_IMODE(self.output.stat().st_mode), 0o600)
        return {item["path"] for item in json.loads(self.output.read_text())["files"]}

    def test_lan_preset_and_build_tools_are_manifest_inputs(self):
        self.assertTrue((LAN_INPUTS | {"compose.go.yaml"}) <= self.manifest_paths())

    def test_clean_status_does_not_admit_ignored_files(self):
        (self.repo / "app/operator.local").write_text("synthetic local-only marker")
        self.assertEqual(self.git("status", "--porcelain").stdout, "")
        paths = self.manifest_paths()
        self.assertIn("app/input.txt", paths)
        self.assertNotIn("app/operator.local", paths)

    def test_modified_checkout_still_rejected(self):
        (self.repo / "app/input.txt").write_text("changed\n")
        result = self.manifest()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("a clean git worktree", result.stderr)
        self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
