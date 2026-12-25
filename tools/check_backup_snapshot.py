"""Exercise the backup command against interrupted transfers and synthetic SQLite data."""
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
DOCKER = """import os, sys, shutil
from pathlib import Path
args = sys.argv[1:]
root = Path(os.environ['FIXTURE'])
if args == ['compose', 'version', '--short']: print('2.30.0')
elif args == ['info'] or args == ['compose', 'config']: pass
elif args[:2] == ['container', 'ls']:
    if os.environ.get('STATE_CHECK_FAIL'): sys.exit(1)
    print(os.environ['CONTAINER_STATE'])
elif args[0] == 'inspect':
    fmt = args[2]
    if '.State.Status' in fmt: print(os.environ['CONTAINER_STATE'])
    elif '{{.Type}}' in fmt: print('bind')
    elif '{{.Source}}' in fmt: print(root / ('other-data' if os.environ.get('WRONG_MOUNT') else 'data'))
    elif '.Config.Image' in fmt: print('scrcpygate:local')
elif args[0] == 'exec': pass
elif args[0] == 'cp':
    dest = Path(args[-1])
    if os.environ.get('PARTIAL_COPY') or os.environ.get('FAIL_DB') == dest.name:
        dest.write_bytes(b'partial')
        sys.exit(1)
    shutil.copyfile(root / 'data' / dest.name, dest)
else: sys.exit(1)
"""


@unittest.skipUnless(os.name == "posix" and shutil.which("sh"), "POSIX deployment CLI")
class BackupSnapshotTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for name in ("deploy.sh", "compose.yaml", ".env.example"):
            shutil.copyfile(ROOT / name, self.dir / name)
        (self.dir / ".env").write_text("WEB_SCRCPY_DATA_HOST=./data\n")
        (self.dir / ".env").chmod(0o600)
        (self.dir / "bin").mkdir()
        (self.dir / "data").mkdir()
        self.backups = self.dir / "backups"
        self.backups.mkdir()
        self.old = self.backups / "scrcpygate-backup-20200101-000000.tar.gz"
        self.old.write_bytes(b"previous archive marker")
        self.target = self.backups / "scrcpygate-backup-20300101-000000.tar.gz"
        with sqlite3.connect(self.dir / "data/webscrcpy.db") as conn:
            conn.execute("create table snapshot(value text)")
            conn.execute("insert into snapshot values ('usable')")
        fake = self.dir / "bin/docker"
        fake.write_text(f"#!{sys.executable}\n" + DOCKER)
        fake.chmod(0o700)
        self.env = {"PATH": str(fake.parent) + os.pathsep + os.defpath, "FIXTURE": str(self.dir),
                    "HOME": str(self.dir / "home"), "CONTAINER_STATE": "running"}

    def backup(self, **extra):
        return subprocess.run(["sh", str(self.dir / "deploy.sh"), "--backup", str(self.target), "--keep", "1"],
                              env={**self.env, **extra}, capture_output=True, text=True, timeout=30)

    def test_interrupted_docker_copy_never_becomes_a_backup(self):
        result = self.backup(PARTIAL_COPY="1")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse(self.target.exists())
        self.assertFalse(self.target.with_suffix(".gz.sha256").exists())
        self.assertEqual(self.old.read_bytes(), b"previous archive marker")

    def test_running_snapshot_and_stopped_copy_restore_real_sqlite(self):
        for state, mode in (("running", "online-backup"), ("exited", "file-copy")):
            with self.subTest(state=state):
                result = self.backup(CONTAINER_STATE=state)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                with tarfile.open(self.target) as archive:
                    self.assertIn(f"sqlite_mode={mode}\n".encode(), archive.extractfile("./MANIFEST").read())
                    output = self.dir / f"{state}.sqlite"
                    output.write_bytes(archive.extractfile("./data/webscrcpy.db").read())
                with sqlite3.connect(output) as conn:
                    self.assertEqual(conn.execute("select value from snapshot").fetchone()[0], "usable")
                self.target.unlink()

    def test_history_and_adb_identity_are_an_all_or_nothing_snapshot(self):
        """Keep both databases and only the two ADB identity files in each archive."""
        data = self.dir / "data"
        history = "mirror-history.sqlite3"
        (data / history).write_bytes((data / "webscrcpy.db").read_bytes())
        (data / "config.yaml").write_text("service: {}")
        (data / ".android").mkdir()
        for name in ("adbkey", "adbkey.pub", "other"):
            (data / ".android" / name).write_text(name)
        self.assertNotEqual(self.backup(FAIL_DB=history).returncode, 0)
        self.assertFalse(self.target.exists())
        self.assertTrue(self.old.exists())
        for state in ("running", "exited"):
            result = self.backup(CONTAINER_STATE=state)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            with tarfile.open(self.target) as archive:
                manifest = archive.extractfile("./MANIFEST").read().decode()
                for name in (history, "config.yaml", ".android/adbkey", ".android/adbkey.pub"):
                    self.assertIn(f"file={name} bytes=", manifest)
                    self.assertEqual(archive.extractfile("./data/" + name).read(), (data / name).read_bytes())
                self.assertNotIn("./data/.android/other", archive.getnames())
                self.assertEqual(archive.getmember("./data/.android/adbkey").mode & 0o077, 0)
            self.target.unlink()
        (data / ".android/adbkey").unlink()
        (data / ".android/adbkey").symlink_to(data / ".android/other")
        self.assertNotEqual(self.backup().returncode, 0)
        self.assertFalse(self.target.exists())

    def test_indeterminate_or_mismatched_running_container_fails_closed(self):
        for env in ({"CONTAINER_STATE": "restarting"}, {"STATE_CHECK_FAIL": "1"}, {"WRONG_MOUNT": "1"}):
            with self.subTest(env=env):
                self.target.unlink(missing_ok=True)
                self.old.write_bytes(b"previous archive marker")
                result = self.backup(**env)
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertFalse(self.target.exists())
                self.assertTrue(self.old.exists())


if __name__ == "__main__":
    unittest.main()
