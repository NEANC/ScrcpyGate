import asyncio
import importlib
import os
import shutil
import sys
import tempfile
import threading
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def load_modules(data_dir: Path):
    """在隔离 data_dir 中加载 storage 与 alas 模块。"""
    os.environ["WEB_SCRCPY_DATA_DIR"] = str(data_dir)
    for name in ["app.alas", "app.alas_websocket", "app.storage"]:
        sys.modules.pop(name, None)
    storage = importlib.import_module("app.storage")
    storage.init_db()
    alas = importlib.import_module("app.alas")
    return storage, alas


class FakeManager:
    """用于测试的假 ALAS WebSocket manager。"""

    def __init__(self, snapshot=None):
        self._snapshot = snapshot or {
            "configs": ["fake-a", "fake-b"],
            "statuses": {"fake-a": "running", "fake-b": "idle"},
            "tasks": {"fake-a": "task-1"},
            "control_states": {},
            "last_requested_actions": {},
            "control_errors": {},
        }
        self.stopped = False
        self.stop_count = 0
        self.actions: list[tuple] = []

    def get_snapshot(self):
        return dict(self._snapshot)

    async def stop(self):
        self.stopped = True
        self.stop_count += 1

    async def post_action(self, config_name, action, permission):
        self.actions.append((config_name, action, permission))
        pending_status = "starting" if action == "start" else "stopping"
        if config_name not in self._snapshot["control_states"]:
            self._snapshot["control_states"][config_name] = pending_status
            self._snapshot["last_requested_actions"][config_name] = action
        return True


class AlasBackendModesTests(unittest.TestCase):
    """ALAS 后端模式切换测试。"""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="scrcpygate-backend-"))
        self._clean_test_hook()

    def tearDown(self):
        self._clean_test_hook()
        shutil.rmtree(self.tmp, ignore_errors=True)
        os.environ.pop("WEB_SCRCPY_DATA_DIR", None)

    def _clean_test_hook(self):
        """清理测试钩子，避免跨测试污染。"""
        try:
            import app.alas as alas_mod
            alas_mod._test_manager = None
        except Exception:
            pass

    def _run_websocket_control(self, alas, action: str, config_name: str) -> dict:
        """在线程事件循环中执行 WebSocket 控制调用。"""
        loop = asyncio.new_event_loop()
        original_get_event_loop = asyncio.get_event_loop
        asyncio.get_event_loop = lambda: loop
        thread = threading.Thread(target=loop.run_forever, daemon=True)
        thread.start()
        try:
            return alas.control_for_config_with_permission(action, config_name, {
                "config_name": config_name,
                "can_run": True,
                "can_edit": False,
                "is_admin": False,
            })
        finally:
            loop.call_soon_threadsafe(loop.stop)
            thread.join(timeout=2)
            asyncio.get_event_loop = original_get_event_loop

    def test_default_backend_mode_is_overlay(self):
        """默认 backend_mode 应为 overlay。"""
        _, alas = load_modules(self.tmp)
        settings = alas._settings()
        self.assertEqual(settings.get("backend_mode"), "overlay")
        pub = alas.public_settings()
        self.assertEqual(pub.get("backend_mode"), "overlay")

    def test_invalid_backend_mode_raises_value_error(self):
        """非法 backend_mode 保存时抛出 ValueError。"""
        _, alas = load_modules(self.tmp)
        with self.assertRaises(ValueError):
            alas.save_settings({"backend_mode": "invalid_mode"})
        with self.assertRaises(ValueError):
            alas.save_settings({"backend_mode": ""})
        with self.assertRaises(ValueError):
            alas.save_settings({"backend_mode": None})

    def test_overlay_mode_configured_requires_token(self):
        """overlay 模式 configured 仍要求 token。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_base_url", "http://127.0.0.1:22267")
        storage.set_setting("alas_backend_mode", "overlay")
        storage.set_setting("alas_token", "")

        result = alas.status_for_config("test-config")
        self.assertFalse(result["configured"])

    def test_websocket_mode_configured_does_not_require_token(self):
        """websocket 模式 configured 不要求 token。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_base_url", "http://127.0.0.1:22267")
        storage.set_setting("alas_backend_mode", "websocket")
        storage.set_setting("alas_token", "")

        result = alas.status_for_config("test-config")
        self.assertTrue(result["configured"])

    def test_websocket_status_reads_manager_snapshot(self):
        """WebSocket 模式 status_for_config() 从 manager snapshot 读取状态。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_base_url", "http://127.0.0.1:22267")
        storage.set_setting("alas_backend_mode", "websocket")
        storage.set_setting("alas_current_config", "fake-a")

        fake = FakeManager()
        alas._test_manager = fake

        result = alas.status_for_config("fake-a")
        self.assertTrue(result["ok"])
        self.assertEqual(result["status"], "running")
        self.assertEqual(result["config"], "fake-a")
        self.assertIn("fake-a", result["configs"])
        self.assertIn("fake-b", result["configs"])

        result_b = alas.status_for_config("fake-b")
        self.assertEqual(result_b["status"], "idle")

    def test_websocket_list_configs_reads_manager_snapshot(self):
        """WebSocket 模式 list_configs() 从 manager snapshot 读取 configs。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_base_url", "http://127.0.0.1:22267")
        storage.set_setting("alas_backend_mode", "websocket")

        fake = FakeManager()
        alas._test_manager = fake

        result = alas.list_configs()
        self.assertTrue(result["ok"])
        self.assertEqual(result["configs"], ["fake-a", "fake-b"])

    def test_websocket_list_configs_returns_runtime_configs(self):
        """WebSocket 模式 list_configs() 返回 configs、runtime_configs 和 backend_mode。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_base_url", "http://127.0.0.1:22267")
        storage.set_setting("alas_backend_mode", "websocket")

        fake = FakeManager()
        fake._snapshot["configs"] = ["alas", "归属 3"]
        alas._test_manager = fake

        result = alas.list_configs()

        self.assertTrue(result["ok"])
        self.assertEqual(["alas", "归属 3"], result["configs"])
        self.assertEqual(["alas", "归属 3"], result["runtime_configs"])
        self.assertEqual("websocket", result["backend_mode"])

    def test_websocket_status_reads_manager_snapshot_without_token(self):
        """WebSocket 模式 status_for_config() 从 fake manager snapshot 读取 running/task，且不返回 Token 错误。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_base_url", "http://127.0.0.1:22267")
        storage.set_setting("alas_backend_mode", "websocket")
        storage.set_setting("alas_token", "")

        fake = FakeManager()
        fake._snapshot["configs"] = ["alas"]
        fake._snapshot["statuses"] = {"alas": "running"}
        fake._snapshot["tasks"] = {"alas": "主线图"}
        alas._test_manager = fake

        result = alas.status_for_config("alas", False)

        self.assertTrue(result["ok"])
        self.assertEqual("running", result["status"])
        self.assertEqual("主线图", result["task"])
        self.assertNotIn("Token", result.get("error", ""))

    def test_websocket_config_json_is_unsupported(self):
        """WebSocket 模式 get_config() 和 save_config() 返回 unsupported=True，不返回 Token 错误。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_base_url", "http://127.0.0.1:22267")
        storage.set_setting("alas_backend_mode", "websocket")
        storage.set_setting("alas_token", "")

        loaded = alas.get_config("alas")
        self.assertTrue(loaded.get("unsupported"))
        self.assertNotIn("Token", loaded.get("error", ""))

        saved = alas.save_config("alas", "alas", {"foo": "bar"})
        self.assertTrue(saved.get("unsupported"))
        self.assertNotIn("Token", saved.get("error", ""))

    def test_websocket_list_configs_exposes_chinese_config_names_as_runtime(self):
        """WebSocket 模式 list_configs() 将中文配置名通过 runtime_configs 暴露，不要求 token。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_base_url", "http://127.0.0.1:22267")
        storage.set_setting("alas_backend_mode", "websocket")
        storage.set_setting("alas_token", "")

        fake = FakeManager()
        fake._snapshot["configs"] = ["挂机-云"]
        alas._test_manager = fake

        result = alas.list_configs()

        self.assertTrue(result["ok"])
        self.assertEqual(["挂机-云"], result["configs"])
        self.assertEqual(["挂机-云"], result["runtime_configs"])
        self.assertEqual("websocket", result["backend_mode"])
        self.assertNotIn("Token", str(result))

    def test_save_settings_stops_old_manager_on_url_or_mode_change(self):
        """切换 base_url 或 backend_mode 会停止旧 manager。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_base_url", "http://127.0.0.1:22267")
        storage.set_setting("alas_backend_mode", "websocket")
        storage.set_setting("alas_token", "")

        fake = FakeManager()
        alas._test_manager = fake

        # mock resolve_base_url 避免真实网络请求
        alas.resolve_base_url = lambda raw: "http://192.168.1.1:22267"
        alas.save_settings({"base_url": "http://192.168.1.1:22267"})

        self.assertTrue(fake.stopped)

    def test_save_settings_valid_backend_mode_saved(self):
        """合法的 backend_mode 值应被保存。"""
        storage, alas = load_modules(self.tmp)
        alas.save_settings({"backend_mode": "websocket"})
        self.assertEqual(storage.get_setting("alas_backend_mode"), "websocket")

        alas.save_settings({"backend_mode": "overlay"})
        self.assertEqual(storage.get_setting("alas_backend_mode"), "overlay")


    def test_websocket_configured_does_not_require_token_explicit(self):
        """WebSocket 模式 configured() 在 enabled 且 base_url 为 HTTP URL 时返回 true，Token 为空不影响。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_base_url", "http://192.168.5.18:22267")
        storage.set_setting("alas_backend_mode", "websocket")
        storage.set_setting("alas_token", "")

        self.assertTrue(alas.configured())
        self.assertFalse(alas.public_settings()["token_set"])

    def test_overlay_configured_requires_token_explicit(self):
        """Overlay 模式 configured() 仍要求 token。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_backend_mode", "overlay")
        storage.set_setting("alas_token", "")

        self.assertFalse(alas.configured())

    def test_ensure_manager_replaces_stale_base_url_manager(self):
        """ensure_manager() 遇到残留的不同 base_url manager 时防御性 stop 并重建。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_base_url", "http://192.168.5.18:22267")
        storage.set_setting("alas_backend_mode", "websocket")

        first = FakeManager()
        first.base_url = "http://127.0.0.1:22267"
        alas._manager = first

        async def exercise():
            second = await alas.ensure_manager()
            self.assertTrue(first.stopped)
            self.assertIsNot(first, second)

        asyncio.run(exercise())

    def test_websocket_toggle_running_becomes_stop(self):
        """WebSocket 模式 toggle：running 状态转换为 stop。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_base_url", "http://127.0.0.1:22267")
        storage.set_setting("alas_backend_mode", "websocket")
        storage.set_setting("alas_current_config", "fake-a")

        fake = FakeManager()
        alas._test_manager = fake

        loop = asyncio.new_event_loop()
        original_get_event_loop = asyncio.get_event_loop
        asyncio.get_event_loop = lambda: loop

        t = threading.Thread(target=loop.run_forever, daemon=True)
        t.start()
        try:
            result = alas.control_for_config_with_permission("toggle", "fake-a", {
                "config_name": "fake-a", "can_run": True, "can_edit": False, "is_admin": False,
            })
            self.assertEqual(result["action"], "stop")
            self.assertTrue(result["ok"])
            self.assertEqual(fake._snapshot["control_states"]["fake-a"], "stopping")
            self.assertIn("pending_status", result)
        finally:
            loop.call_soon_threadsafe(loop.stop)
            t.join(timeout=2)
            asyncio.get_event_loop = original_get_event_loop

    def test_websocket_toggle_non_running_becomes_start(self):
        """WebSocket 模式 toggle：非 running 状态转换为 start。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_base_url", "http://127.0.0.1:22267")
        storage.set_setting("alas_backend_mode", "websocket")
        storage.set_setting("alas_current_config", "fake-b")

        fake = FakeManager()  # fake-b status is "idle"
        alas._test_manager = fake

        loop = asyncio.new_event_loop()
        original_get_event_loop = asyncio.get_event_loop
        asyncio.get_event_loop = lambda: loop

        t = threading.Thread(target=loop.run_forever, daemon=True)
        t.start()
        try:
            result = alas.control_for_config_with_permission("toggle", "fake-b", {
                "config_name": "fake-b", "can_run": True, "can_edit": False, "is_admin": False,
            })
            self.assertEqual(result["action"], "start")
            self.assertTrue(result["ok"])
            self.assertEqual(fake._snapshot["control_states"]["fake-b"], "starting")
            self.assertIn("pending_status", result)
        finally:
            loop.call_soon_threadsafe(loop.stop)
            t.join(timeout=2)
            asyncio.get_event_loop = original_get_event_loop

    def test_websocket_status_prefers_control_state(self):
        """WebSocket 状态合成优先返回 pending 控制状态。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_base_url", "http://127.0.0.1:22267")
        storage.set_setting("alas_backend_mode", "websocket")
        fake = FakeManager()
        fake._snapshot["statuses"]["fake-a"] = "running"
        fake._snapshot["control_states"]["fake-a"] = "stopping"
        alas._test_manager = fake

        result = alas.status_for_config("fake-a", False)

        self.assertEqual(result["status"], "stopping")
        self.assertEqual(result["error"], "")

    def test_websocket_status_prefers_control_error(self):
        """WebSocket 状态合成优先返回配置级控制错误。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_base_url", "http://127.0.0.1:22267")
        storage.set_setting("alas_backend_mode", "websocket")
        fake = FakeManager()
        fake._snapshot["statuses"]["fake-a"] = "idle"
        fake._snapshot["control_errors"]["fake-a"] = "button_not_found"
        alas._test_manager = fake

        result = alas.status_for_config("fake-a", False)

        self.assertEqual(result["status"], "error")
        self.assertEqual(result["error"], "button_not_found")

    def test_websocket_toggle_running_returns_stopping_contract(self):
        """WebSocket toggle running -> stop，响应包含 stopping 合约。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_base_url", "http://127.0.0.1:22267")
        storage.set_setting("alas_backend_mode", "websocket")
        fake = FakeManager()
        alas._test_manager = fake

        result = self._run_websocket_control(alas, "toggle", "fake-a")

        self.assertTrue(result["ok"])
        self.assertTrue(result["queued"])
        self.assertEqual(result["action"], "stop")
        self.assertEqual(result["pending_status"], "stopping")
        self.assertEqual(result["alas"]["status"], "stopping")

    def test_websocket_toggle_idle_returns_starting_contract(self):
        """WebSocket toggle idle -> start，响应包含 starting 合约。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_base_url", "http://127.0.0.1:22267")
        storage.set_setting("alas_backend_mode", "websocket")
        fake = FakeManager()
        alas._test_manager = fake

        result = self._run_websocket_control(alas, "toggle", "fake-b")

        self.assertTrue(result["ok"])
        self.assertTrue(result["queued"])
        self.assertEqual(result["action"], "start")
        self.assertEqual(result["pending_status"], "starting")
        self.assertEqual(result["alas"]["status"], "starting")

    def test_overlay_mode_toggle_uses_restart_semantics(self):
        """Overlay 模式 toggle 继续使用 restart 语义（不经过 post_action）。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_base_url", "http://127.0.0.1:22267")
        storage.set_setting("alas_backend_mode", "overlay")
        storage.set_setting("alas_token", "test-token")

        traced: list[tuple] = []

        def fake_request_api(path, method="GET", params=None, body=None, timeout=3.0):
            traced.append((path, method, params))
            return {"ok": True}, 200, None

        alas.request_api = fake_request_api
        alas.status_for_config = lambda cn, include=False: {
            "ok": True, "configured": True, "status": "running",
            "task": "", "config": cn,
            "settings": alas.public_settings(), "configs": [cn],
        }

        result = alas.control_for_config_with_permission("toggle", "test-cfg", {
            "config_name": "test-cfg", "can_run": True, "can_edit": False, "is_admin": False,
        })
        self.assertTrue(result["ok"])
        # Overlay 模式下 running 的 toggle 转换为 stop（由 control_for_config 内部处理）
        # control_for_config("toggle", ...) 会先查状态再决定 action
        # 这里 status_for_config 返回 "running"，所以 action 变为 "stop"
        self.assertIn(result["action"], ("stop", "restart"))


def _reset_app_modules():
    """重置 app 模块以避免跨测试污染。"""
    for name in list(sys.modules):
        if name.startswith("app."):
            sys.modules.pop(name, None)


class AlasAdminRouteTests(unittest.TestCase):
    """ALAS 管理员路由 test_alas_backend_modes.py mixin - 测试 API 端点行为。"""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="scrcpygate-admin-route-"))
        os.environ["WEB_SCRCPY_DATA_DIR"] = str(self.tmp)
        os.environ["ALLOWED_HOSTS"] = "testserver"
        os.environ["SESSION_COOKIE_SECURE"] = "false"
        os.environ["EXPERIMENTAL_ALAS_WEBSOCKET_ENABLED"] = "true"
        _reset_app_modules()

        import app.storage as storage_mod
        import app.security as security_mod
        import app.alas as alas_mod

        storage_mod.init_db()
        storage_mod.upsert_user("admin", "AdminPass123", "admin")

        # 模拟 resolve_base_url 避免真实网络请求
        alas_mod.resolve_base_url = lambda raw, _probe=None: raw or "http://127.0.0.1:22267"

        self.storage = storage_mod
        self.security = security_mod
        self.alas = alas_mod

        import app.main as main_mod

        self.main = main_mod
        self.client = TestClient(self.main.app)

    def tearDown(self):
        os.environ.pop("WEB_SCRCPY_DATA_DIR", None)
        os.environ.pop("ALLOWED_HOSTS", None)
        os.environ.pop("SESSION_COOKIE_SECURE", None)
        os.environ.pop("EXPERIMENTAL_ALAS_WEBSOCKET_ENABLED", None)
        _reset_app_modules()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _login_admin(self):
        """以 admin 身份登录并返回 session。"""
        session = self.storage.create_session("admin")
        self.client.cookies.set("wsid", session["sid"])
        return session

    def _admin_headers(self, csrf_token):
        """返回带 CSRF token 的 headers。"""
        return {"x-csrf-token": csrf_token}

    def _setup_websocket_mode(self, session):
        """配置 ALAS 为 WebSocket 模式。"""
        payload = {"enabled": True, "base_url": "http://127.0.0.1:22267", "backend_mode": "websocket"}
        return self.client.put(
            "/api/admin/alas",
            json=payload,
            headers=self._admin_headers(session["csrf_token"]),
        )

    def test_admin_save_backend_mode(self):
        """PUT /api/admin/alas 保存 backend_mode 应返回 200 且持久化。"""
        session = self._login_admin()
        resp = self.client.put(
            "/api/admin/alas",
            json={"enabled": True, "base_url": "http://127.0.0.1:22267", "backend_mode": "websocket"},
            headers=self._admin_headers(session["csrf_token"]),
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertTrue(data["ok"])
        self.assertEqual(data["backend_mode"], "websocket")
        self.assertEqual(data["settings"]["backend_mode"], "websocket")

        saved = self.storage.get_setting("alas_backend_mode")
        self.assertEqual(saved, "websocket")

    def test_admin_save_invalid_backend_mode_returns_400(self):
        """PUT /api/admin/alas 非法 backend_mode 应返回 400。"""
        session = self._login_admin()
        for bad_value in ("invalid", "overlay_websocket", ""):
            resp = self.client.put(
                "/api/admin/alas",
                json={"enabled": True, "backend_mode": bad_value},
                headers=self._admin_headers(session["csrf_token"]),
            )
            self.assertEqual(resp.status_code, 400, f"backend_mode={bad_value!r} should fail")

    def test_websocket_configs_merges_runtime_and_bound(self):
        """WebSocket 模式 GET /api/admin/alas/configs 合并 runtime 与 bound configs。"""
        session = self._login_admin()
        self._setup_websocket_mode(session)

        resp = self.client.get("/api/admin/alas/configs")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertIn("configs", data)
        self.assertIn("runtime_configs", data)
        self.assertIn("bound_configs", data)
        self.assertIsInstance(data["runtime_configs"], list)
        self.assertIsInstance(data["bound_configs"], list)

    def test_websocket_configs_no_token_required(self):
        """WebSocket 模式不要求 token 即可读取 runtime configs。"""
        session = self._login_admin()
        self._setup_websocket_mode(session)
        self.storage.set_setting("alas_token", "")

        resp = self.client.get("/api/admin/alas/configs")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertIn("runtime_configs", data)
        self.assertNotIn("ALAS API token", data.get("error", ""))

    def test_save_websocket_settings_starts_manager_before_reading_configs(self):
        """运行中保存 WebSocket 设置后应启动 manager 并读取 runtime configs。"""

        class FakeStartedManager(FakeManager):
            """记录启动状态的假 WebSocket manager。"""

            instances = []

            def __init__(self, base_url, **kwargs):
                super().__init__({"configs": ["alas"], "statuses": {"alas": "idle"}, "tasks": {}})
                self.base_url = base_url
                self.started = False
                FakeStartedManager.instances.append(self)

            async def start(self):
                """记录 manager 已启动。"""
                self.started = True

        session = self._login_admin()
        self.alas.AlasWebSocketManager = FakeStartedManager

        resp = self.client.put(
            "/api/admin/alas",
            json={
                "enabled": True,
                "base_url": "http://192.168.5.18:22267",
                "backend_mode": "websocket",
            },
            headers=self._admin_headers(session["csrf_token"]),
        )
        self.assertEqual(resp.status_code, 200)

        resp = self.client.get("/api/admin/alas/configs")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertNotIn("WebSocket manager not available", data.get("error", ""))
        self.assertIn("alas", data["runtime_configs"])
        self.assertTrue(FakeStartedManager.instances[0].started)
        self.assertEqual(FakeStartedManager.instances[0].base_url, "http://192.168.5.18:22267")

    def test_overlay_configs_requires_token(self):
        """Overlay 模式无 token 时 runtime_configs 为空。"""
        session = self._login_admin()
        self.client.put(
            "/api/admin/alas",
            json={"enabled": True, "base_url": "http://127.0.0.1:22267", "backend_mode": "overlay"},
            headers=self._admin_headers(session["csrf_token"]),
        )
        self.storage.set_setting("alas_token", "")

        resp = self.client.get("/api/admin/alas/configs")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data["runtime_configs"], [])

    def test_websocket_overview_includes_pending_without_running_count(self):
        """后台 overview 包含 starting/stopping，但 running_count 只统计 running。"""
        self.storage.set_setting("alas_enabled", "true")
        self.storage.set_setting("alas_base_url", "http://127.0.0.1:22267")
        self.storage.set_setting("alas_backend_mode", "websocket")
        self.storage.upsert_user("alice", "AlicePass123", "user")
        self.storage.set_user_alas_config("alice", "fake-a", True, True)

        fake = FakeManager()
        fake._snapshot["control_states"]["fake-a"] = "starting"
        self.alas._test_manager = fake

        async def exercise():
            return await self.main.admin_alas_overview(self.storage.list_user_alas_bindings())

        result = asyncio.run(exercise())

        self.assertEqual(result["config_statuses"][0]["status"], "starting")
        self.assertEqual(result["running_count"], 0)
        self.assertEqual(result["config_count"], 2)


class AlasSaveSettingsTests(unittest.TestCase):
    """ALAS save_settings 行为测试。"""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="scrcpygate-save-"))
        os.environ["WEB_SCRCPY_DATA_DIR"] = str(self.tmp)
        os.environ["SESSION_COOKIE_SECURE"] = "false"

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)
        os.environ.pop("WEB_SCRCPY_DATA_DIR", None)
        os.environ.pop("SESSION_COOKIE_SECURE", None)

    def test_websocket_save_settings_does_not_probe_runtime(self):
        """WebSocket 模式保存 base_url 不进行同步网络探测。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_backend_mode", "websocket")

        # 保存一个不可达的 URL，不应抛异常（因为不做探测）
        alas.save_settings({"base_url": "http://10.255.255.1:22267"})
        self.assertEqual("http://10.255.255.1:22267", storage.get_setting("alas_base_url"))

        # 无效 URL 格式应抛出 ValueError
        with self.assertRaises(ValueError):
            alas.save_settings({"base_url": "ftp://invalid"})

    def test_switch_to_websocket_save_settings_does_not_probe_runtime(self):
        """从 Overlay 切换到 WebSocket 并保存 base_url 时不进行同步网络探测。"""
        storage, alas = load_modules(self.tmp)
        storage.set_setting("alas_enabled", "true")
        storage.set_setting("alas_backend_mode", "overlay")

        def fail_probe(_raw):
            raise RuntimeError("probe called")

        alas.resolve_base_url = fail_probe
        alas.save_settings({
            "backend_mode": "websocket",
            "base_url": "http://10.255.255.1:22267",
        })

        self.assertEqual("websocket", storage.get_setting("alas_backend_mode"))
        self.assertEqual("http://10.255.255.1:22267", storage.get_setting("alas_base_url"))


if __name__ == "__main__":
    unittest.main()
