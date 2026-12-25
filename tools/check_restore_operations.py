"""Exercise the actual installer restore command without Docker or live data."""
import io
import json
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
FAKE_DOCKER = """import json, os, sys
from pathlib import Path
root = Path(os.environ["FIXTURE"])
args = sys.argv[1:]
with (root / "requests").open("a") as out:
    out.write(json.dumps(args) + '\\n')
state = (root / "state").read_text()
if args == ["compose", "version", "--short"]: print("2.30.0")
elif args == ["info"] or args == ["compose", "config"]: pass
elif args[:2] == ["container", "ls"]:
    if os.environ.get("UNKNOWN_STATE"): sys.exit(1)
    print(state)
elif args[:2] == ["compose", "stop"]: (root / "state").write_text("exited")
elif args[:2] == ["compose", "up"]: (root / "state").write_text("running")
elif args[0] == "inspect":
    field = args[2]
    if ".State.Status" in field: print(state)
    elif "com.docker.compose.project.working_dir" in field: print(root)
    elif "com.docker.compose.project.config_files" in field: print(root / "compose.yaml")
    elif "com.docker.compose." in field: print("scrcpygate")
    elif "{{.Type}}" in field: print("bind")
    elif "{{.Source}}" in field: print(root / "data")
    elif ".Config.Image" in field: print("scrcpygate:local")
elif args[:2] == ["image", "inspect"]: sys.exit(1)
else: sys.exit(1)
"""


def write_db(path, value):
    with sqlite3.connect(path) as conn:
        conn.execute("create table state(value text)")
        conn.execute("insert into state values (?)", (value,))


@unittest.skipUnless(os.name == "posix" and shutil.which("sh"), "POSIX deploy.sh restore")
class RestoreOperationsChecks(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for name in ("deploy.sh", "compose.yaml", ".env.example"):
            shutil.copyfile(ROOT / name, self.root / name)
        dotenv = self.root / ".env"
        dotenv.write_text("WEB_SCRCPY_DATA_HOST=./data\n")
        dotenv.chmod(0o600)
        self.current = self.root / "data" / "webscrcpy.db"
        self.current.parent.mkdir()
        write_db(self.current, "old")
        candidate = self.root / "backup.sqlite"
        write_db(candidate, "restored")
        self.backup = self.root / "restore.tar.gz"
        with tarfile.open(self.backup, "w:gz") as archive:
            meta = b"format=scrcpygate-backup\nformat_version=1\n"
            manifest = tarfile.TarInfo("./MANIFEST")
            manifest.size = len(meta)
            archive.addfile(manifest, io.BytesIO(meta))
            archive.add(candidate, "./data/webscrcpy.db")
        bindir = self.root / "bin"
        bindir.mkdir()
        commands = {
            "docker": f"#!{sys.executable}\n" + FAKE_DOCKER,
            "chown": "#!/bin/sh\nexit 0\n",
            "cp": """#!/bin/sh
if [ "${COPY_FAIL:-}" = 1 ]; then
    case "$*" in *extract/data/.*) exit 1 ;; esac
fi
exec /bin/cp "$@"
""",
        }
        for name, body in commands.items():
            command = bindir / name
            command.write_text(body)
            command.chmod(0o700)
        self.env = {"PATH": str(bindir) + os.pathsep + os.defpath, "FIXTURE": str(self.root),
                    "HOME": str(self.root / "home")}

    def restore(self, state, *flags, **extra):
        (self.root / "state").write_text(state)
        return subprocess.run(["sh", str(self.root / "deploy.sh"), "--restore", str(self.backup), "--yes", *flags],
                              env={**self.env, **extra}, capture_output=True, text=True, timeout=30)

    def value(self):
        with sqlite3.connect(self.current) as conn:
            return conn.execute("select value from state").fetchone()[0]

    def service_mutations(self):
        calls = [json.loads(line) for line in (self.root / "requests").read_text().splitlines()]
        return [call[:2] for call in calls if call[:2] in (["compose", "up"], ["compose", "stop"])]

    def test_data_only_refuses_running_service(self):
        result = self.restore("running", "--data-only")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("--data-only", result.stderr)
        self.assertEqual(self.value(), "old")
        self.assertEqual(self.service_mutations(), [])

    def test_data_only_refuses_unknown_docker_state(self):
        result = self.restore("exited", "--data-only", UNKNOWN_STATE="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.value(), "old")
        self.assertEqual(self.service_mutations(), [])

    def test_data_only_copy_failure_rolls_back_without_container_mutations(self):
        result = self.restore("exited", "--data-only", COPY_FAIL="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.value(), "old")
        self.assertEqual(self.service_mutations(), [])

    def test_data_only_restores_stopped_service_data(self):
        result = self.restore("exited", "--data-only")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.value(), "restored")
        self.assertEqual(self.service_mutations(), [])

    def test_no_restart_keeps_owned_service_stopped_and_preserves_previous_archive(self):
        data = self.current.parent
        write_db(data / "mirror-history.sqlite3", "history")
        (data / ".android").mkdir()
        (data / ".android/adbkey").write_bytes(b"identity")
        result = self.restore("running", "--no-restart")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.value(), "restored")
        self.assertEqual(self.service_mutations(), [["compose", "stop"]])
        previous, = (self.root / "backups").glob("scrcpygate-pre-restore-*.tar.gz")
        with tarfile.open(previous) as archive:
            self.assertEqual(archive.extractfile("./data/.android/adbkey").read(), b"identity")
            self.assertIn("./data/mirror-history.sqlite3", archive.getnames())
            db = self.root / "pre-restore.sqlite"
            db.write_bytes(archive.extractfile("./data/webscrcpy.db").read())
        with sqlite3.connect(db) as conn:
            self.assertEqual(conn.execute("select value from state").fetchone()[0], "old")


if __name__ == "__main__":
    unittest.main()
