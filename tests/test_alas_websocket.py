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


from app.alas_websocket import extract_config_status
from app.alas_websocket import extract_instance_names
from app.alas_websocket import extract_instance_nav_callbacks


class TestAlasWebSocketExtraction(unittest.TestCase):
    """测试配置、导航 callback 与状态提取。"""

    def test_extract_instance_names_from_alas_instance_scope(self):
        state = PyWebIOPageState()
        state.apply_message({
            "command": "output",
            "spec": {
                "scope": "alas-instance-list",
                "content": {"buttons": [{"label": "alas"}, {"label": "maa"}]},
            },
        })

        self.assertEqual(extract_instance_names(state), ["alas", "maa"])

    def test_extract_instance_nav_callbacks_with_value(self):
        state = PyWebIOPageState()
        state.apply_message({
            "command": "output",
            "spec": {
                "scope": "alas-instance-list",
                "content": {
                    "callback_id": "cb-nav",
                    "buttons": [{"label": "alas", "value": "alas"}],
                },
            },
        })

        callbacks = extract_instance_nav_callbacks(state)

        self.assertEqual(callbacks["alas"], ("cb-nav", "alas"))

    def test_extract_config_status_from_header_status(self):
        state = PyWebIOPageState()
        state.apply_message({"command": "output", "spec": {"scope": "header_status", "content": "Update"}})

        result = extract_config_status(state, 0)

        self.assertEqual(result, "update")

    def test_not_running_does_not_match_running(self):
        state = PyWebIOPageState()
        state.apply_message({"command": "output", "spec": {"scope": "header_status", "content": "not running"}})

        result = extract_config_status(state, 0)

        self.assertEqual(result, "disconnected")

    def test_output_ctl_replace_uses_new_status(self):
        state = PyWebIOPageState()
        state.apply_message({"command": "output", "spec": {"scope": "header_status", "content": "Idle"}})
        state.apply_message({
            "command": "output_ctl",
            "spec": {"scope": "header_status", "replace": {"content": "Running"}},
        })

        result = extract_config_status(state, 0)

        self.assertEqual(result, "running")


from app.alas_websocket import AlasControlCommand
from app.alas_websocket import build_buttons_callback_event
from app.alas_websocket import build_pin_callback_event
from app.alas_websocket import validate_control_permission


class TestAlasWebSocketControl(unittest.TestCase):
    """测试控制事件与权限校验。"""

    def test_build_pin_callback_event(self):
        event = build_pin_callback_event("cb-pin", "alas")

        self.assertEqual(event["event"], "callback")
        self.assertEqual(event["task_id"], "main")
        self.assertEqual(event["data"], {"callback_id": "cb-pin", "value": "alas"})

    def test_build_buttons_callback_event(self):
        event = build_buttons_callback_event("cb-button", "start")

        self.assertEqual(event, {"event": "callback", "task_id": "cb-button", "data": "start"})

    def test_permission_rejects_without_run_permission(self):
        permission = AlasWebSocketPermission(config_name="alas", can_run=False, can_edit=False)
        command = AlasControlCommand(config_name="alas", action="start", permission=permission)

        self.assertEqual(validate_control_permission(command), "permission_denied")

    def test_permission_rejects_other_config_for_non_admin(self):
        permission = AlasWebSocketPermission(config_name="alas", can_run=True, can_edit=False)
        command = AlasControlCommand(config_name="maa", action="stop", permission=permission)

        self.assertEqual(validate_control_permission(command), "permission_denied")

    def test_permission_allows_admin_cross_config(self):
        permission = AlasWebSocketPermission(config_name="alas", can_run=True, can_edit=False, is_admin=True)
        command = AlasControlCommand(config_name="maa", action="stop", permission=permission)

        self.assertEqual(validate_control_permission(command), "")


from app.alas_websocket import find_button_action


class TestAlasWebSocketButtonAction(unittest.TestCase):
    """测试开始/停止按钮 callback 提取。"""

    def test_find_start_button_from_buttons_group(self):
        state = PyWebIOPageState()
        state.apply_message({
            "command": "output",
            "spec": {
                "scope": "scheduler_btn",
                "content": {"callback_id": "cb-scheduler", "buttons": [{"label": "Start", "value": "start"}]},
            },
        })

        result = find_button_action(state, 0, "start")

        self.assertEqual(result, ("cb-scheduler", "start"))

    def test_find_stop_button_from_attributes(self):
        state = PyWebIOPageState()
        state.apply_message({
            "command": "output",
            "spec": {
                "scope": "scheduler_btn",
                "content": {"tag": "button", "label": "Stop", "callback_id": "cb-stop", "value": "stop"},
            },
        })

        result = find_button_action(state, 0, "stop")

        self.assertEqual(result, ("cb-stop", "stop"))


from app.alas_websocket import ALAS_STATUS_QUEUED
from app.alas_websocket import AlasWebSocketManager


class TestAlasWebSocketManager(unittest.IsolatedAsyncioTestCase):
    """测试 ALAS WebSocket manager 快照与控制队列。"""

    async def test_initial_snapshot(self):
        manager = AlasWebSocketManager("http://127.0.0.1:22267")

        snapshot = manager.get_snapshot()

        self.assertEqual(snapshot["connection_state"], "stopped")
        self.assertFalse(snapshot["ready"])
        self.assertEqual(snapshot["configs"], [])
        self.assertEqual(snapshot["pending_controls"], [])

    async def test_post_action_denied_without_callback(self):
        manager = AlasWebSocketManager("http://127.0.0.1:22267")
        permission = AlasWebSocketPermission(config_name="alas", can_run=False, can_edit=False)

        result = await manager.post_action("alas", "start", permission)

        self.assertFalse(result)
        self.assertEqual(manager.control_errors["alas"], "permission_denied")
        self.assertEqual(manager.statuses.get("alas"), None)

    async def test_post_action_queues_allowed_control(self):
        manager = AlasWebSocketManager("http://127.0.0.1:22267")
        permission = AlasWebSocketPermission(config_name="alas", can_run=True, can_edit=False)

        result = await manager.post_action("alas", "start", permission)
        snapshot = manager.get_snapshot()

        self.assertTrue(result)
        self.assertEqual(manager.statuses["alas"], ALAS_STATUS_QUEUED)
        self.assertEqual(snapshot["pending_controls"], [{"config_name": "alas", "action": "start"}])


from app.alas_websocket import build_js_yield_event
from app.alas_websocket import should_reply_js_yield


class TestAlasWebSocketProtocol(unittest.TestCase):
    """测试 PyWebIO 协议辅助函数。"""

    def test_should_reply_js_yield_for_eval_run_script(self):
        message = {"command": "run_script", "task_id": "task-js", "spec": {"eval": True}}

        self.assertTrue(should_reply_js_yield(message))
        self.assertEqual(build_js_yield_event(message), {"event": "js_yield", "task_id": "task-js", "data": None})

    def test_should_not_reply_js_yield_without_eval(self):
        message = {"command": "run_script", "task_id": "task-js", "spec": {"eval": False}}

        self.assertFalse(should_reply_js_yield(message))
