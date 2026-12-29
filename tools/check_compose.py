"""Validate both entry points without Docker Engine or a real .env."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class ComposeTests(unittest.TestCase):
    def render(self, file, **env):
        """Use an empty project directory so the operator's configuration cannot affect the result."""
        standalone = os.getenv("SCRCPYGATE_TEST_COMPOSE") or shutil.which("docker-compose")
        command = [standalone] if standalone else ["docker", "compose"]
        if not shutil.which(command[0]):
            self.skipTest("Compose unavailable")
        with tempfile.TemporaryDirectory() as directory:
            shutil.copyfile(ROOT / file, Path(directory, file))
            host = {key: os.environ[key] for key in ("PATH", "HOME", "SYSTEMROOT", "USERPROFILE") if key in os.environ}
            result = subprocess.run(
                [*command, "-f", file, "config", "--format", "json"], cwd=directory,
                check=True, capture_output=True, timeout=30, env={**host, **env},
            )
            return json.loads(result.stdout)

    def test_gateway(self):
        """HTTP stays on loopback and the WebRTC UDP listener is published."""
        base = self.render("compose.yaml")
        self.assertEqual(set(base["services"]), {"scrcpygate"})
        gateway = base["services"]["scrcpygate"]
        self.assertNotIn("SCRCPYGATE_FULL", gateway["environment"])
        self.assertEqual(gateway["image"], "ghcr.io/neanc/scrcpygate:latest")
        self.assertNotIn("build", gateway)
        port, media = gateway["ports"]
        self.assertEqual((media["published"], media["target"], media["protocol"]), ("5001", 5001, "udp"))
        self.assertEqual(gateway["environment"]["SCRCPYGATE_WS_ONLY"], "false")
        self.assertEqual((port["host_ip"], port["published"], port["target"]), ("127.0.0.1", "5000", 5000))
        self.assertFalse(gateway.get("privileged"))
        self.assertEqual(gateway["cap_drop"], ["ALL"])

    def test_use_loaded_image(self):
        """Both entry points can consume a locally imported gateway without a build context."""
        for name in ("compose.yaml", "compose.full.yaml"):
            model = self.render(name, SCRCPYGATE_IMAGE="scrcpygate-ci:amd64")
            self.assertEqual(model["services"]["scrcpygate"]["image"], "scrcpygate-ci:amd64")

    def test_full(self):
        """The gateway and native ALAS have separate storage and only ReDroid needs privilege."""
        url = "https://gate.example.org"
        model = self.render("compose.full.yaml", PUBLIC_BASE_URL=url, WEB_SCRCPY_PORT="15400")
        services = model["services"]
        self.assertEqual(set(services), {"scrcpygate", "redroid", "alas"})
        gateway, alas, redroid = (services[key] for key in ("scrcpygate", "alas", "redroid"))
        self.assertEqual(gateway["image"], "ghcr.io/neanc/scrcpygate:latest")
        self.assertEqual(gateway["ports"][0]["published"], "15400")
        for service in services.values():
            self.assertFalse(service.get("depends_on"))
            self.assertNotIn("build", service)
            self.assertIsNone(service.get("entrypoint"))
        self.assertNotIn("PYTHONPATH", alas["environment"])
        self.assertIn(alas["healthcheck"]["start_period"], {"1m", "1m0s"})
        for service, source, target in ((gateway, "data", "/app/data"), (redroid, "redroid", "/data")):
            mount, = service["volumes"]
            self.assertEqual((mount["type"], mount["source"], mount["target"]), ("volume", source, target))
        self.assertEqual(gateway["environment"]["PUBLIC_BASE_URL"], url)
        self.assertEqual(gateway["environment"]["SCRCPYGATE_FULL"], "true")
        self.assertTrue(redroid["privileged"])
        self.assertIn("sys.boot_completed", str(redroid["healthcheck"]))
        self.assertEqual(set(gateway["cap_drop"]), {"ALL"})
        self.assertFalse(alas.get("privileged"))
        self.assertFalse(redroid.get("ports") or alas.get("ports"))
        self.assertEqual(alas["image"], "ghcr.io/neanc/alas-alpine-runtime:latest")
        self.assertEqual(redroid["image"], "redroid/redroid:12.0.0-latest")
        self.assertIsNone(alas.get("command"))
        mount, = alas["volumes"]
        self.assertEqual((mount["type"], mount["target"]), ("bind", "/AzurLaneAutoScript"))
        self.assertEqual(Path(mount["source"]).name, "AzurLaneAutoScript")
        self.assertFalse(mount.get("bind", {}).get("create_host_path"))
        self.assertFalse(mount.get("read_only"))
        self.assertNotIn("PUBLIC_BASE_URL", alas["environment"])
        self.assertNotEqual(model["name"], self.render("compose.yaml")["name"])

    def test_independent_services(self):
        """An existing ALAS checkout and pinned services need no gateway rebuild or source access."""
        with tempfile.TemporaryDirectory(prefix="ALAS checkout ") as checkout:
            services = self.render("compose.full.yaml", ALAS_REPO_PATH=checkout,
                                   ALAS_IMAGE="alas:local", REDROID_IMAGE="redroid:local")["services"]
            self.assertEqual(services["alas"]["image"], "alas:local")
            self.assertEqual(Path(services["alas"]["volumes"][0]["source"]), Path(checkout))
            self.assertEqual(services["redroid"]["image"], "redroid:local")
            self.assertEqual(services["scrcpygate"], self.render("compose.full.yaml")["services"]["scrcpygate"])

    def test_same_gateway(self):
        """Both files accept the same port and transport overrides without a sibling YAML file."""
        env = {"SG_RTC_UDP_PORT": "16500", "SCRCPYGATE_WS_ONLY": "true", "WEB_SCRCPY_BIND": "10.0.0.8"}
        gateway = self.render("compose.full.yaml", **env)["services"]["scrcpygate"]
        del gateway["environment"]["SCRCPYGATE_FULL"]
        self.assertEqual(gateway, self.render("compose.yaml", **env)["services"]["scrcpygate"])
        self.assertEqual(gateway["ports"][1]["target"], 16500)
        self.assertEqual(gateway["environment"]["WEB_SCRCPY_BIND"], gateway["ports"][0]["host_ip"])
        self.assertEqual(gateway["environment"]["SCRCPYGATE_WS_ONLY"], "true")
