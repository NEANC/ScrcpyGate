"""Regression checks for explicit ALAS onboarding."""
from contextlib import nullcontext
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from app import runtime_setup as setup
from deploy import runtime


class SetupTests(unittest.TestCase):
    def test_first_visit_is_read_only(self):
        settings = dict(enabled=False, token_set=False, base_url=setup.DEFAULT)
        with patch.object(setup.alas, "public_settings", return_value=settings), \
                patch.object(setup.storage, "get_setting", return_value="false") as skip, \
                patch.object(setup, "probe") as probe, patch.object(setup, "request_host") as host:
            self.assertTrue(setup.initial())
            skip.return_value = "true"
            self.assertFalse(setup.initial())
            skip.return_value = "false"
            settings["token_set"] = True
            self.assertFalse(setup.initial())
            probe.assert_not_called()
            host.assert_not_called()

    def test_invalid_or_unprotected_runtime_preserves_settings(self):
        with patch.object(setup.storage, "update_settings") as update, \
                patch.object(setup, "probe", side_effect=["unprotected", "auth", "auth"]) as probe:
            for state in ("unprotected", "auth"):
                self.assertEqual(setup.connect(setup.DEFAULT, "bad", replace=True)["state"], state)
            self.assertEqual(probe.call_count, 3)
            update.assert_not_called()

    def test_each_step_requires_a_distinct_action(self):
        with tempfile.TemporaryDirectory() as folder:
            args = SimpleNamespace(root=Path(folder))
            lock = patch.object(runtime, "exclusive") if os.name == "nt" else nullcontext()
            with lock, \
                    patch.object(runtime, "detect", return_value={"state": "available"}), \
                    patch.object(runtime, "prepare") as prepare, patch.object(runtime, "start") as start, \
                    patch.object(runtime, "read_config") as token:
                self.assertEqual(runtime.perform(args, "link")["state"], "interrupted")
                self.assertEqual(runtime.perform(args, "start")["state"], "interrupted")
                prepare.assert_not_called()
                self.assertEqual(runtime.perform(args, "install")["state"], "stopped")
                prepare.assert_called_once()
                start.assert_not_called()
                token.assert_not_called()

    def test_local_bundle_matches_published_sources(self):
        """Ensure the deployment helper reads only pinned offline companion files."""
        for name in ("sitecustomize.py", "scrcpygate_runtime.py"):
            self.assertEqual(runtime.payload(name, None), (runtime.BUNDLE / name).read_bytes())

    def test_bad_overlay_is_never_installed(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            args = SimpleNamespace(source=root, dest=root / "runtime")
            (root / "sitecustomize.py").write_bytes(b"wrong digest")
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                runtime.prepare(args)
            self.assertFalse(args.dest.exists())

    def test_stop_refuses_unrelated_container(self):
        with tempfile.TemporaryDirectory() as folder:
            args = SimpleNamespace(dest=Path(folder), service="ALAS")
            (args.dest / "compose.runtime.json").touch()
            with patch.object(runtime, "read_config"), patch.object(runtime, "service_ids", return_value=[b"id"]), \
                    patch.object(runtime.subprocess, "check_output", return_value=b'[{"Mounts":[]}]'), \
                    patch.object(runtime.subprocess, "run") as run:
                with self.assertRaises(ValueError):
                    runtime.stop(args)
                run.assert_not_called()
