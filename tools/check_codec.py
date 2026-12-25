"""Offline checks for the Android probe and stream startup. Run python -m tools.check_codec."""
import asyncio
import json
import os
import tempfile
from threading import Barrier
import unittest
import zipfile
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

from app import codec_probe as probe, mirror_runtime as runtime
from app.adb_monitor import AdbDeviceMonitor
from scrcpy import Scrcpy

REPORT = dict(name="OMX.example.avc", min=1, max=4000000, cbr=True, vbr=False,
              hardware=True, sizes={"1280x720@30": True})
DEVICE = {"id": "test", "address": "test-serial", "enabled": True}


class CodecChecks(unittest.TestCase):
    def test_probed_limits(self):
        sizes = {"1920x1080@60": False, "1080x1920@60": False, "1920x1080@30": True, "1280x720@30": True}
        self.assertEqual(probe.supported_limits({"sizes": sizes}, 1920, 60), (1920, 30))
        sizes["1080x1920@30"] = False
        self.assertEqual(probe.supported_limits({"sizes": sizes}, 1920, 60), (1920, 30))
        sizes["1920x1080@30"] = False
        self.assertEqual(probe.supported_limits({"sizes": sizes}, 1920, 60), (1280, 30))
        self.assertEqual(probe.supported_limits(None, 1920, 60), (1920, 60))
        self.assertEqual(probe.supported_limits({"sizes": sizes}, 640, 1), (640, 1))

    def test_asymmetric_and_incomplete_codec_reports(self):
        for landscape, portrait in ((True, False), (False, True), (False, None)):
            sizes = {"1920x1080@30": landscape, "1080x1920@30": portrait,
                     "1280x720@30": True, "720x1280@30": False}
            for size, fps in ((1920, 30), (1280, 30), (1600, 45), (1920, 0)):
                self.assertEqual(probe.supported_limits({"sizes": sizes}, size, fps), (size, fps))
        report = {"sizes": {"1920x1080@30": False, "1080x1920@30": False}}
        self.assertEqual(probe.supported_limits(report, 1920, 30), (1920, 30))
        self.assertEqual(probe.supported_limits(report, 1920, 30, retry=True), (960, 24))

    def test_grid_and_defaults(self):
        from app.services import domain_helpers as helpers
        from app.video_options import VideoOptionError, public_video_options
        with patch.object(helpers.storage, "get_settings", return_value={}), \
                patch.object(helpers.storage, "get_user_video_preference", return_value=None):
            opts = helpers.user_video_options("test")
            self.assertEqual((opts["video_bit_rate"], opts["max_fps"]), (3000000, 30))
            grid = public_video_options(helpers.grid_video_options("test"))
            self.assertEqual((grid["profile"], grid["max_size"], grid["max_fps"], grid["video_bit_rate"]),
                             ("grid", 640, 1, 500000))
            for fps in (0, 31, True, "1"):
                with self.assertRaises(VideoOptionError):
                    helpers.grid_video_options("test", fps)
            with self.assertRaises(VideoOptionError):
                helpers.user_video_options("test", {"profile": "custom", "max_fps": 1})

    def test_parallel_setup_cleans_forward_on_push_failure(self):
        server = Scrcpy()
        server.device_address = "test"
        barrier = Barrier(2, timeout=2)

        def push():
            barrier.wait()
            return False

        def forward():
            barrier.wait()
            server.local_port = 12345

        with patch.object(server.adb_manager, "get_device_state", return_value="device"), \
                patch.object(server, "push_server_to_device", push), \
                patch.object(server, "setup_adb_forward", forward), \
                patch("scrcpy._remove_adb_forward", return_value=True) as remove:
            self.assertFalse(server.scrcpy_start(None, 3000000))
            remove.assert_called_once_with(server.adb_path, "test", 12345)
            self.assertIsNone(server.local_port)

    def test_bundle(self):
        with zipfile.ZipFile(probe.JAR) as jar:
            dex = jar.read("classes.dex")
            self.assertTrue(dex.startswith(b"dex\n"))
            self.assertIn(b"LCodecProbe;", dex)

    def test_go_preview_probe(self):
        """Both standalone packages must install the probe where the Go monitor opens it."""
        root = Path(__file__).resolve().parents[1]
        probe_path = "app/codec/codec-probe.jar"
        stage = (root / "Dockerfile").read_text().split(" AS go-preview", 1)[1].split("\nFROM ", 1)[0]
        self.assertIn(probe_path, stage)
        self.assertIn(probe_path, (root / "tools/build-preview.ps1").read_text(encoding="utf-8-sig"))

    def test_policy(self):
        report = probe.parse_report(json.dumps(REPORT))
        self.assertEqual(probe.resolve(report, 6000000, "cbr")["bitrate"], 4000000)
        self.assertEqual(probe.resolve(report, 2000000, "vbr")["mode"], "auto")
        self.assertEqual(probe.resolve(None, 2000000, "cbr")["mode"], "auto")
        for change in [dict(name="bad;name"), dict(max=-1), dict(min=True)]:
            with self.assertRaises(ValueError):
                probe.parse_report(json.dumps({**REPORT, **change}))

    def test_cache_and_cleanup(self):
        fingerprint = "a"
        pushes = []
        cleaned = []

        def command(args, device_id, timeout):
            self.assertEqual(device_id, DEVICE["address"])
            if args[1] == "getprop":
                return True, fingerprint
            if args[0] == "push":
                pushes.append(args[-1])
            elif args[1] == "rm":
                cleaned.append(args[-1])
            elif args[1] == "chmod":
                self.assertEqual(args[2], "444")
            elif fingerprint == "timeout":
                raise TimeoutError()
            else:
                return True, json.dumps(REPORT)
            return True, ""

        with tempfile.TemporaryDirectory() as tmp, patch.object(probe.storage_core, "DATA_DIR", Path(tmp)), \
                patch.object(probe.ADBManager, "_run_adb_command", side_effect=command):
            for fingerprint in ("a", "a", "b"):
                self.assertEqual(probe.discover("test", DEVICE["address"]), REPORT)
            self.assertEqual(len(pushes), 2)
            self.assertEqual(probe.discover("test", DEVICE["address"], True), REPORT)
            fingerprint = "timeout"
            self.assertIsNone(probe.discover("test", DEVICE["address"]))
            self.assertEqual(len(pushes), 4)
            self.assertEqual(pushes, cleaned)


class CaptureChecks(unittest.IsolatedAsyncioTestCase):
    async def test_first_frame_signal(self):
        with patch.object(runtime.storage, "get_settings", return_value={}):
            session = runtime.MirrorSession("test", DEVICE["address"], asyncio.get_running_loop())
        for mode in ("raw", "legacy", "protocol"):
            session._reset_video_state(mode)
            session.running = True
            session.config_packet = b"config"
            session.last_keyframe_at = 1
            session.stream_health = "healthy"
            generation = session._advance_video_generation()
            session.publish_nal(b"idr", True, b"config", generation - 1)
            self.assertFalse(session._startup_signal.is_set())
            waiting = asyncio.create_task(session._wait_for_stream_health(mode, timeout=1))
            await asyncio.sleep(0)
            if mode == "legacy":
                session.publish_nal(b"idr", True, b"config", generation)
            else:
                session.publish_access_unit(b"idr", keyframe=True, contains_config=True, generation=generation)
            self.assertTrue(session._startup_signal.is_set())
            self.assertTrue(await waiting)
            self.assertTrue(await session._wait_for_stream_health(mode, timeout=1))

    async def test_monitor(self):
        monitor = AdbDeviceMonitor()
        monitor.autoconnect = False
        monitor.codec_probe = True
        online = dict(ok=True, state="online", detail="")
        with patch.object(runtime.storage, "get_device", return_value=DEVICE), \
                patch.object(monitor, "_probe", return_value=online), \
                patch.object(probe, "discover", return_value=REPORT) as discover:
            await monitor.ensure_connected(DEVICE)
            discover.assert_not_called()
            self.assertEqual((await monitor.ensure_connected(DEVICE, capture=True))["codec"], REPORT)
            await monitor.ensure_connected(DEVICE)
            self.assertEqual(discover.call_count, 1)
            await monitor.reconnect_device("test")
            self.assertEqual(discover.call_count, 2)

    async def test_grid_route(self):
        from fastapi import HTTPException
        from app.routers import mirror

        def mock(obj, name, value):
            return self.enterContext(patch.object(obj, name, return_value=value))

        mock(mirror.security, "verify_csrf", None)
        mock(mirror.security, "require_active_user", {"username": "test"})
        mock(mirror, "resolve_device_or_404", "phone")
        mock(mirror.storage, "user_can", True)
        mock(mirror.storage, "get_settings", {})
        mock(mirror.storage, "get_user_video_preference", {"profile": "sharp"})
        persist = mock(mirror.storage, "set_user_video_preference", None)
        all_sessions = mock(mirror, "public_sessions_for_user", {})
        mock(mirror, "audit_request", None)
        mock(mirror.manager, "reserve_viewer", "reservation")
        mock(mirror.manager, "refresh_viewer_reservation", True)
        start = mock(mirror.manager, "start", True)
        body = mock(mirror, "parse_body", {"profile": "grid", "max_fps": 5})
        self.assertTrue((await mirror.api_mirror_start("phone", None))["ok"])
        video = start.call_args.args[1]
        self.assertEqual((video["max_size"], video["max_fps"], video["video_bit_rate"]), (640, 5, 500000))
        for extra in ({"save_preference": True}, {"video_bit_rate": 9000000}, {"max_fps": 0}):
            body.return_value = {"profile": "grid", **extra}
            with self.assertRaises(HTTPException) as error:
                await mirror.api_mirror_start("phone", None)
            self.assertEqual(error.exception.status_code, 400)
        self.assertEqual(start.await_count, 1)
        persist.assert_not_called()
        all_sessions.assert_awaited_once()
        body.return_value = {}
        phone = Mock(device_id="phone")
        phone.snapshot.return_value = {"address": "internal", "running": True}
        mock(mirror.storage, "public_device_id", "public")
        with patch.object(mirror.manager, "sessions", {"phone": phone, "other": Mock()}):
            response = await mirror.api_mirror_start("public", None, compact=True)
        self.assertEqual(response["sessions"], {"public": {"device_id": "public", "running": True}})
        self.assertTrue(response["viewer_stop"]["viewer_hidden_stop_enabled"])
        all_sessions.assert_awaited_once()

    async def test_webrtc_and_classic_sessions_share_one_process(self):
        settings = {runtime.rt.key("phone"): '{"webrtc": true}'}

        def start(server, callback, bitrate, size, fps, **kwargs):
            server.video_bit_rate, server.max_size, server.max_fps = bitrate, size, fps
            server.stream_mode = kwargs["stream_mode"]
            return True

        with (patch.dict(os.environ, SG_RTC_TARGET="", SG_RTC_BRIDGE=__file__, SG_RTC_AGENT=__file__),
              patch.object(runtime, "SCRCPY_SERVER_VERSION", "3.1"),
              patch.object(runtime.storage, "get_settings", return_value=settings),
              patch.object(runtime.storage, "get_setting", side_effect=lambda key, default="": default),
              patch.object(runtime.adb_monitor, "ensure_connected", AsyncMock(return_value={"ok": True})),
              patch.object(Scrcpy, "scrcpy_start", start)):
            sessions = [runtime.MirrorSession(key, key, asyncio.get_running_loop()) for key in ("phone", "other")]
            for session in sessions:
                session._wait_for_stream_health = AsyncMock(return_value=True)
                self.assertTrue(await session.start({"video_bit_rate": 3000000, "max_size": 1280, "max_fps": 30}))
            for session, expected in zip(sessions, ("5.1", "3.1")):
                self.assertEqual(session.scrcpy.server_version, expected)
                self.assertEqual(session.scrcpy.webrtc_override, expected == "5.1")
                self.assertEqual(session.protocol_demuxer.session_headers, expected == "5.1")
                self.assertIn(f"Server {expected} ", session.scrcpy._build_server_command())

    async def test_web_version_and_master_switch_apply_only_on_new_capture(self):
        settings = {runtime.rt.key("phone"): '{"webrtc": true}'}
        options = {"video_bit_rate": 3000000, "max_size": 1280, "max_fps": 30}

        def start(server, callback, bitrate, size, fps, **kwargs):
            server.video_bit_rate, server.max_size, server.max_fps = bitrate, size, fps
            server.stream_mode = kwargs["stream_mode"]
            return True

        async def capture(device, version, rtc, mode="raw"):
            session = runtime.MirrorSession(device, device, asyncio.get_running_loop())
            session._wait_for_stream_health = AsyncMock(return_value=True)
            self.assertTrue(await session.start(dict(options, scrcpy_stream_mode=mode)))
            self.assertEqual(session.scrcpy.server_version, version)
            self.assertIs(session.scrcpy.webrtc_override, rtc)
            self.assertEqual(session.protocol_demuxer.session_headers, version == "5.1")
            self.assertIn(f"Server {version} ", session.scrcpy._build_server_command())
            return session

        with (patch.dict(os.environ, SG_RTC_TARGET="", SG_RTC_BRIDGE=__file__, SG_RTC_AGENT=__file__),
              patch.object(runtime, "SCRCPY_SERVER_VERSION", "3.1"),
              patch.object(runtime.rt, "_live", {}), patch.object(runtime.rt, "_inherited", {}),
              patch.object(runtime.storage, "get_settings", return_value=settings),
              patch.object(runtime.storage, "get_setting", return_value="raw,protocol"),
              patch.object(runtime.adb_monitor, "ensure_connected", AsyncMock(return_value={"ok": True})),
              patch.object(Scrcpy, "scrcpy_start", start)):
            runtime.rt.install({"SG_RTC_ENABLED": True, "SCRCPY_SERVER_VERSION": "3.1"})
            live = await capture("phone", "5.1", True)
            await capture("other", "3.1", False)
            await capture("phone", "3.1", False, "protocol")
            runtime.rt.install({"SG_RTC_ENABLED": False, "SCRCPY_SERVER_VERSION": "3.1"})
            self.assertTrue(await live.start(options))
            self.assertTrue(live.scrcpy.webrtc_override)
            self.assertEqual(live.scrcpy.server_version, "5.1")
            await capture("phone", "3.1", False)
            runtime.rt.install({"SG_RTC_ENABLED": False, "SCRCPY_SERVER_VERSION": "5.1"})
            await capture("phone", "5.1", False)
            await capture("other", "5.1", False, "protocol")
            runtime.rt.install({})
            await capture("other", "3.1", False)

    async def test_start(self):
        for fail_first in (False, True):
            commands = []

            def start(server, callback, bitrate, size, fps, **kwargs):
                server.video_bit_rate, server.max_size, server.max_fps = bitrate, size, fps
                commands.append(server._build_server_command())
                return not fail_first or len(commands) > 1

            report = dict(REPORT, sizes={"1920x1080@60": False, "1280x720@30": True})
            status = dict(ok=True, codec=report, address=DEVICE["address"])
            with patch.object(runtime.storage, "get_settings", return_value={}), \
                    patch.object(runtime.storage, "get_setting", side_effect=lambda key, default="": default), \
                    patch.object(runtime.adb_monitor, "ensure_connected", AsyncMock(return_value=status)), \
                    patch.object(runtime.rt, "_live", {"SCRCPY_BITRATE_MODE": "cbr",
                                                        "SCRCPY_I_FRAME_INTERVAL": 7,
                                                        "SCRCPY_LOW_LATENCY_ENCODER_HINTS": False}), \
                    patch.object(Scrcpy, "scrcpy_start", start):
                session = runtime.MirrorSession("test", DEVICE["address"], asyncio.get_running_loop())
                session._wait_for_stream_health = AsyncMock(return_value=True)
                self.assertTrue(await session.start({"video_bit_rate": 6000000, "max_size": 1920, "max_fps": 60}))
                self.assertIn("send_frame_meta=true", commands[0])
                for command in commands:
                    self.assertRegex(command, r"i-frame-interval=7[, ]")
                    self.assertNotIn("priority=0", command)
                self.assertIn("video_encoder=OMX.example.avc", commands[0])
                self.assertIn("bitrate-mode=2", commands[0])
                self.assertIn("video_bit_rate=4000000", commands[-1])
                self.assertIn("max_size=1920 max_fps=60", commands[0])
                if fail_first:
                    self.assertIn("max_size=1280 max_fps=30", commands[-1])
                    self.assertEqual(session.encoder["size_reason"], "retry")
                self.assertEqual(session.encoder["limit_source"], "encoder")
                self.assertEqual(session._video_payload()["video_bit_rate"], 6000000)
                self.assertEqual(session._video_payload()["encoder"]["bitrate"], 4000000)
                if fail_first:
                    self.assertNotIn("video_encoder=", commands[-1])
                    self.assertNotIn("bitrate-mode=", commands[-1])
                self.assertTrue(await session.start({"video_bit_rate": 6000000, "max_size": 1920, "max_fps": 60}))
                self.assertEqual(len(commands), 2 if fail_first else 1)


if __name__ == "__main__":
    unittest.main()
