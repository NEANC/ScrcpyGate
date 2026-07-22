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
