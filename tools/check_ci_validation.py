"""Regression tests for CI source validation, operating on disposable Git worktrees."""

from contextlib import redirect_stdout
import io
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tools import ci


class SourceValidationTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="scrcpygate-ci-")))
        self.enterContext(patch.object(ci, "ROOT", self.root))
        self.git("init", "-q")
        (self.root / "VERSION").write_text("1.2.3\n", encoding="utf-8")

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.root, check=True, capture_output=True)

    def track(self, name, content):
        path = self.root / name
        path.write_text(content, encoding="utf-8")
        self.git("add", "--", "VERSION", name)
        return path

    def test_browser_tests_are_sources_only_under_frontend(self):
        (self.root / "frontend/tests").mkdir(parents=True)
        self.track("frontend/tests/button.test.ts", "export {}")
        ci.check_files()
        self.track("frontend/tests/private.txt", "private")
        with self.assertRaisesRegex(ValueError, "private.txt"):
            ci.check_files()

    def test_checks_regular_files_and_keeps_report_count(self):
        self.track("source.py", "READY = True\n")
        self.track("payload.json", "{}\n")
        self.track("readme.md", "Title\n")
        out = io.StringIO()
        with redirect_stdout(out):
            ci.check_files()
        self.assertIn("Checked 4 tracked files;", out.getvalue())

    def test_only_root_agents_file_is_shared(self):
        """Keep local instructions out of the project except for the root AGENTS.md."""
        self.track("AGENTS.md", "Project rules\n")
        with redirect_stdout(io.StringIO()):
            ci.check_files()
        (self.root / "server").mkdir()
        self.track("server/AGENTS.md", "Local rules\n")
        with self.assertRaisesRegex(ValueError, r"Workspace-only files are tracked: server/AGENTS\.md"):
            ci.check_files()

    def test_missing_non_source_file_fails(self):
        path = self.track("readme.md", "Title\n")
        path.unlink()
        with self.assertRaisesRegex(ValueError, r"Tracked paths missing or not regular files: readme\.md"):
            ci.check_files()

    def test_non_file_replacement_fails(self):
        path = self.track("readme.md", "Title\n")
        path.unlink()
        path.mkdir()
        with self.assertRaisesRegex(ValueError, r"Tracked paths missing or not regular files: readme\.md"):
            ci.check_files()

    def test_checks_version_file_as_regular_source_before_reading_it(self):
        self.track("notes.md", "Notes\n")
        (self.root / "VERSION").unlink()
        with self.assertRaisesRegex(ValueError, "Tracked paths missing or not regular files: VERSION"):
            ci.check_files()


class ImagePublicationTests(unittest.TestCase):
    """Only the independent repository can move the public gateway tags."""

    def metadata(self, ref, event="push", repository="NEANC/ScrcpyGate"):
        """Use a deterministic checkout version without reading a live repository."""
        with patch.object(ci, "source_version", return_value="3.0.0"):
            return ci.image_metadata(event, ref, "d" * 40, repository)

    def test_master_publishes_to_the_project(self):
        """Automatic and manual builds must agree on the image consumed by Compose."""
        for event in ("push", "workflow_dispatch"):
            data = self.metadata("refs/heads/master", event)
            self.assertEqual(data["version"], "3.0.0-dev.master.g" + "d" * 12)
            self.assertEqual(data["image"], "ghcr.io/neanc/scrcpygate")
            self.assertEqual(data["publish"], "true")
            self.assertIn(data["image"] + ":latest", data["tags"])
            self.assertIn(data["image"] + ":sha-" + "d" * 40, data["tags"])

    def test_other_sources_never_publish(self):
        """A fork, old branch or PR cannot publish this gateway."""
        for ref, event, repo in (
            ("heads/dev", "push", "NEANC/ScrcpyGate"),
            ("heads/dev-WebRTC", "workflow_dispatch", "NEANC/ScrcpyGate"),
            ("heads/main", "push", "NEANC/ScrcpyGate"),
            ("heads/main", "workflow_dispatch", "NEANC/ScrcpyGate"),
            ("heads/master", "push", "other/ScrcpyGate"),
            ("pull/1/merge", "pull_request", "NEANC/ScrcpyGate"),
        ):
            data = self.metadata("refs/" + ref, event, repo)
            self.assertEqual((data["publish"], data["tags"]), ("false", []))

    def test_tag_does_not_move_master(self):
        """Rebuilding a release must never downgrade the rolling tag."""
        data = self.metadata("refs/tags/v3.0.0")
        self.assertEqual(data["version"], "3.0.0")
        self.assertIn(data["image"] + ":v3.0.0", data["tags"])
        self.assertNotIn(data["image"] + ":latest", data["tags"])
        with self.assertRaises(ValueError):
            self.metadata("refs/tags/v2.11.1")
