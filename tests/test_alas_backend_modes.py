import importlib
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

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
        }
        self.stopped = False
        self.stop_count = 0

    def get_snapshot(self):
        return dict(self._snapshot)

    async def stop(self):
        self.stopped = True
        self.stop_count += 1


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


if __name__ == "__main__":
    unittest.main()
