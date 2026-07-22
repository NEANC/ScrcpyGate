#!/usr/bin/env python3
# -_- coding: utf-8 -_-

"""测试 ScrcpyGate 内置 ALAS WebSocket 通讯模块。"""

import unittest

from app.alas_websocket import AlasWebSocketPermission
from app.alas_websocket import build_pywebio_websocket_url


class TestAlasWebSocketUrl(unittest.TestCase):
    """测试 ALAS PyWebIO WebSocket URL 构造。"""

    def test_build_pywebio_websocket_url_from_http(self):
        result = build_pywebio_websocket_url("http://127.0.0.1:22267")

        self.assertEqual(result, "ws://127.0.0.1:22267/?app=index&session=NEW")

    def test_build_pywebio_websocket_url_from_https(self):
        result = build_pywebio_websocket_url("https://alas.example.com")

        self.assertEqual(result, "wss://alas.example.com/?app=index&session=NEW")

    def test_build_pywebio_websocket_url_rejects_ws_runtime(self):
        with self.assertRaises(ValueError):
            build_pywebio_websocket_url("ws://127.0.0.1:22267")


class TestAlasWebSocketPermission(unittest.TestCase):
    """测试 ALAS WebSocket 权限上下文。"""

    def test_permission_defaults(self):
        permission = AlasWebSocketPermission(config_name="alas", can_run=True, can_edit=False)

        self.assertEqual(permission.config_name, "alas")
        self.assertTrue(permission.can_run)
        self.assertFalse(permission.can_edit)
        self.assertEqual(permission.actor, "")
        self.assertEqual(permission.role, "")
        self.assertFalse(permission.is_admin)


from app.alas_websocket import PyWebIOPageState


class TestPyWebIOPageState(unittest.TestCase):
    """测试 PyWebIO 页面状态维护。"""

    def test_apply_output_records_monotonic_history(self):
        state = PyWebIOPageState()

        state.apply_message({"command": "output", "spec": {"scope": "header_status", "content": "Running"}})
        state.apply_message({"command": "output", "spec": {"scope": "header_status", "content": "Idle"}})

        self.assertEqual(len(state.output_history), 2)
        self.assertEqual(state.output_history[0][0], 1)
        self.assertEqual(state.output_history[1][0], 2)

    def test_output_ctl_set_scope_and_clear(self):
        state = PyWebIOPageState()

        state.apply_message({"command": "output_ctl", "spec": {"set_scope": "scheduler_btn"}})
        state.apply_message({"command": "output", "spec": {"content": "Start"}})
        state.apply_message({"command": "output_ctl", "spec": {"clear": "scheduler_btn"}})

        self.assertEqual(state.current_scope, "scheduler_btn")
        self.assertEqual(state.outputs, [])
        self.assertEqual(len(state.output_history), 1)

    def test_set_session_id_resets_state(self):
        state = PyWebIOPageState()
        state.apply_message({"command": "output", "spec": {"scope": "x", "content": "old"}})

        changed = state.apply_message({"command": "set_session_id", "spec": {"session_id": "new-session"}})

        self.assertTrue(changed)
        self.assertEqual(state.session_id, "new-session")
        self.assertEqual(state.outputs, [])
        self.assertEqual(state.output_history, [])
