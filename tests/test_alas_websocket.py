#!/usr/bin/env python3
# -_- coding: utf-8 -_-

"""测试 ScrcpyGate 内置 ALAS WebSocket 通讯模块。"""

import asyncio
import json
import unittest
import warnings

from websockets.exceptions import ConnectionClosedError
from websockets.exceptions import ConnectionClosedOK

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

    def test_build_pywebio_websocket_url_with_manage_app(self):
        """指定 app_name='manage' 时 URL 包含 app=manage。"""
        result = build_pywebio_websocket_url("http://127.0.0.1:22267", app_name="manage")
        self.assertIn("app=manage", result)
        self.assertIn("session=NEW", result)

    def test_build_pywebio_websocket_url_empty_app_name_raises(self):
        """app_name 为空时抛出 ValueError。"""
        with self.assertRaises(ValueError):
            build_pywebio_websocket_url("http://127.0.0.1:22267", app_name="")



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

    def test_extract_config_status_from_chinese_running_text(self):
        """中文运行状态文本应解析为 running。"""
        state = PyWebIOPageState()
        state.apply_message({"command": "output", "spec": {"scope": "header_status", "content": "运行中"}})

        result = extract_config_status(state, 0)

        self.assertEqual(result, "running")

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

    def test_extract_manage_table_configs_parses_alas_rows(self):
        """从真实 config_table 格式中提取 ALAS 插件配置名。"""
        from app.alas_websocket import extract_manage_table_configs

        state = PyWebIOPageState()
        state.apply_message({
            "command": "output",
            "spec": {
                "scope": "#pywebio-scope-config_table",
                "type": "table",
                "data": [
                    ["配置名称", "插件", "操作"],
                    ["挂机-云", "alas", {"type": "buttons", "callback_id": "cb"}],
                    ["非ALAS", "other", {"type": "buttons", "callback_id": "cb2"}],
                ],
            },
        })
        self.assertEqual(extract_manage_table_configs(state), ["挂机-云"])

    def test_extract_manage_table_configs_dedup_preserves_order(self):
        """重复配置名去重并保持顺序。"""
        from app.alas_websocket import extract_manage_table_configs

        state = PyWebIOPageState()
        state.apply_message({
            "command": "output",
            "spec": {
                "scope": "config_table",
                "type": "table",
                "data": [
                    ["配置名称", "插件", "操作"],
                    ["alas", "ALAS", {}],
                    ["alas.json", "alas", {}],
                    ["挂机-云", " alas ", {}],
                ],
            },
        })
        self.assertEqual(extract_manage_table_configs(state), ["alas", "挂机-云"])

    def test_extract_manage_table_configs_handles_edge_cases(self):
        """空表、非list data、缺列行和非法配置名返回空列表不抛异常。"""
        from app.alas_websocket import extract_manage_table_configs

        state = PyWebIOPageState()
        state.apply_message({
            "command": "output",
            "spec": {
                "scope": "config_table",
                "type": "table",
                "data": [["配置名称", "插件"], ["bad/name", "alas"], ["only-name"]],
            },
        })
        self.assertEqual(extract_manage_table_configs(state), [])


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
        """直接 button 属性中的 Stop 应可解析为 stop 控制动作。"""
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

    def test_find_stop_button_from_chinese_full_label(self):
        """中文完整停止按钮标签应可解析为 stop 控制动作。"""
        state = PyWebIOPageState()
        state.apply_message({
            "command": "output",
            "spec": {
                "scope": "scheduler_btn",
                "content": {"callback_id": "cb-scheduler", "buttons": [{"label": "停止 ALAS", "value": "stop"}]},
            },
        })

        result = find_button_action(state, 0, "stop")

        self.assertEqual(result, ("cb-scheduler", "stop"))


class FakeAsyncWebSocket:
    """伪造的异步 WebSocket，支持预置消息队列、recv 超时、连接关闭和发送失败。"""

    def __init__(
        self,
        message_queue=None,
        timeout_after: int = 0,
        close_after_recv: int = 0,
        send_success_before_fail: int = -1,
        fail_recv_after: int = 0,
        fail_recv_exception: Exception | None = None,
        block_on_empty: bool = False,
    ) -> None:
        """初始化伪造 WebSocket。

        Args:
            message_queue: 预置消息队列，recv() 按顺序返回。
            timeout_after: recv 连续超时次数，超过后 raise asyncio.TimeoutError。
            close_after_recv: 收到 close_after_recv 条消息后自动关闭连接。
            send_success_before_fail: 成功发送 N 次后第 N+1 次发送失败，-1 表示永不失败。
            fail_recv_after: 收到 fail_recv_after 条消息后抛出 fail_recv_exception，0 表示不触发。
            fail_recv_exception: fail_recv_after 触发后抛出的异常。
            block_on_empty: 消息队列为空时阻塞等待 unblock() 而不是抛出 TimeoutError。
        """
        self._messages = list(message_queue) if message_queue else []
        self._timeout_after = timeout_after
        self._close_after_recv = close_after_recv
        self._recv_count = 0
        self._timeout_count = 0
        self.send_history: list[str] = []
        self.closed = False
        self.close_code: int | None = None
        self.send_should_fail: bool = False
        self.send_success_before_fail = send_success_before_fail
        self._send_count = 0
        self._fail_recv_after = fail_recv_after
        self._fail_recv_exception = fail_recv_exception
        self._block_on_empty = block_on_empty
        self._block_event = asyncio.Event()

    async def recv(self) -> str:
        """从消息队列中取出下一条消息，支持超时与自动关闭。"""
        if self.closed:
            raise ConnectionClosedOK(None, None)
        if self._close_after_recv and self._recv_count >= self._close_after_recv:
            self.closed = True
            raise ConnectionClosedOK(None, None)
        if self._fail_recv_after and self._recv_count >= self._fail_recv_after:
            exc = self._fail_recv_exception or ConnectionClosedError(None, None)
            raise exc
        if not self._messages:
            if self._block_on_empty:
                self._block_event.clear()
                await self._block_event.wait()
                if self.closed:
                    raise ConnectionClosedOK(None, None)
                raise asyncio.TimeoutError()
            if self._timeout_after and self._timeout_count >= self._timeout_after:
                self._timeout_count = 0
                raise asyncio.TimeoutError()
            self._timeout_count += 1
            raise asyncio.TimeoutError()
        self._recv_count += 1
        self._timeout_count = 0
        message = self._messages.pop(0)
        if isinstance(message, str):
            return message
        return str(message)

    async def send(self, message: str) -> None:
        """发送消息，支持模拟发送失败。"""
        if self.closed:
            raise ConnectionClosedOK(None, None)
        if self.send_should_fail:
            raise ConnectionError("send failed")
        if self.send_success_before_fail >= 0 and self._send_count > self.send_success_before_fail:
            raise ConnectionError("send failed after threshold")
        self._send_count += 1
        self.send_history.append(message)

    async def close(self, code: int = 1000, reason: str = "") -> None:
        """关闭 WebSocket 连接。"""
        self.closed = True
        self.close_code = code
        self._block_event.set()

    def unblock(self) -> None:
        """解除 recv 阻塞，让下一个阻塞的 recv 调用抛出 TimeoutError。"""
        self._block_event.set()


class ConnectFactoryRecorder:
    """记录 connect factory 被调用的 URL 并返回伪造 WebSocket。"""

    def __init__(self, fake_ws: FakeAsyncWebSocket | None = None) -> None:
        """初始化记录器。

        Args:
            fake_ws: index 连接返回的伪造 WebSocket，None 则自动创建新的。
        """
        self._fake_ws = fake_ws
        self.called_urls: list[str] = []

    async def __call__(self, url: str, **kwargs) -> FakeAsyncWebSocket:
        """记录 URL 并返回伪造 WebSocket。manage 连接返回空 ws，index 连接返回注入的 ws。"""
        self.called_urls.append(url)
        if "app=manage" in url:
            return FakeAsyncWebSocket()
        if self._fake_ws is not None:
            self._fake_ws.closed = False
            return self._fake_ws
        ws = FakeAsyncWebSocket()
        self.called_urls[-1] = (url, ws)
        return ws


class RoutingConnectFactory:
    """按 URL 中 app 参数路由到不同 FakeAsyncWebSocket。"""

    def __init__(self, index_ws, manage_ws=None, manage_error=None):
        self.index_ws = index_ws
        self.manage_ws = manage_ws
        self.manage_error = manage_error
        self.urls = []

    async def __call__(self, url, **kwargs):
        self.urls.append(url)
        if "app=manage" in url:
            if self.manage_error:
                raise self.manage_error
            return self.manage_ws
        return self.index_ws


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
        self.assertEqual(manager.control_states["alas"], "starting")
        self.assertEqual(manager.last_requested_actions["alas"], "start")
        self.assertNotIn("alas", manager.statuses)
        self.assertEqual(snapshot["pending_controls"], [{"config_name": "alas", "action": "start"}])

    async def test_connect_factory_is_used_to_establish_connection(self):
        """manager 使用注入的 connect factory 建立连接，URL 来自 build_pywebio_websocket_url。"""
        fake_ws = FakeAsyncWebSocket()
        recorder = ConnectFactoryRecorder(fake_ws)
        manager = AlasWebSocketManager("http://127.0.0.1:22267", connect_factory=recorder)

        await manager._connect()

        self.assertEqual(len(recorder.called_urls), 1)
        self.assertEqual(recorder.called_urls[0], build_pywebio_websocket_url("http://127.0.0.1:22267"))
        self.assertIs(manager._transport, fake_ws)
        self.assertTrue(manager.transport_available)

    async def test_stop_closes_fake_websocket(self):
        """stop() 会关闭当前 fake WebSocket。"""
        fake_ws = FakeAsyncWebSocket()
        recorder = ConnectFactoryRecorder(fake_ws)
        manager = AlasWebSocketManager("http://127.0.0.1:22267", connect_factory=recorder)
        await manager._connect()

        await manager.stop()

        self.assertTrue(fake_ws.closed)
        self.assertIsNone(manager._transport)
        self.assertFalse(manager.transport_available)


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


class TestAlasWebSocketProtocolLoop(unittest.IsolatedAsyncioTestCase):
    """测试 _recv_message、_send_event、_drain_until 协议循环。"""

    def _make_connected_manager(self, fake_ws: FakeAsyncWebSocket) -> tuple[AlasWebSocketManager, FakeAsyncWebSocket]:
        """创建已连接的 manager 并返回 (manager, fake_ws)。"""
        recorder = ConnectFactoryRecorder(fake_ws)
        manager = AlasWebSocketManager("http://127.0.0.1:22267", connect_factory=recorder)
        return manager, fake_ws

    async def test_recv_message_applies_json_to_page_state(self):
        """_recv_message() 接收 JSON 文本并应用到 PyWebIOPageState。"""
        output_msg = json.dumps({"command": "output", "spec": {"scope": "header_status", "content": "Running"}})
        fake_ws = FakeAsyncWebSocket(message_queue=[output_msg])
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()

        result = await manager._recv_message(timeout=1.0)

        self.assertIsNotNone(result)
        self.assertEqual(result["command"], "output")
        self.assertEqual(len(manager.page_state.outputs), 1)
        self.assertEqual(manager.page_state.outputs[0]["content"], "Running")

    async def test_recv_message_non_json_records_error(self):
        """非 JSON 消息记录 invalid_pywebio_message 到 last_transport_error，不破坏连接。"""
        fake_ws = FakeAsyncWebSocket(message_queue=["not valid json {{{"])
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()

        result = await manager._recv_message(timeout=1.0)

        self.assertIsNone(result)
        self.assertEqual(manager.last_transport_error, "invalid_pywebio_message")
        self.assertFalse(fake_ws.closed)

    async def test_recv_message_non_dict_json_records_error(self):
        """非 dict 的 JSON 值也记录 invalid_pywebio_message。"""
        fake_ws = FakeAsyncWebSocket(message_queue=[json.dumps(["list", "not", "dict"])])
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()

        result = await manager._recv_message(timeout=1.0)

        self.assertIsNone(result)
        self.assertEqual(manager.last_transport_error, "invalid_pywebio_message")
        self.assertFalse(fake_ws.closed)

    async def test_run_script_eval_auto_sends_js_yield(self):
        """run_script(eval=True) 自动发送 js_yield 到 fake WebSocket sent 列表。"""
        run_script_msg = json.dumps({"command": "run_script", "task_id": "task-js", "spec": {"eval": True}})
        fake_ws = FakeAsyncWebSocket(message_queue=[run_script_msg])
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()

        await manager._recv_message(timeout=1.0)

        self.assertEqual(len(fake_ws.send_history), 1)
        sent = json.loads(fake_ws.send_history[0])
        self.assertEqual(sent["event"], "js_yield")
        self.assertEqual(sent["task_id"], "task-js")

    async def test_session_id_change_clears_nav_callbacks(self):
        """session id 变化后清空导航 callback 缓存。"""
        set_session_msg = json.dumps({"command": "set_session_id", "spec": {"session_id": "new-session"}})
        fake_ws = FakeAsyncWebSocket(message_queue=[set_session_msg])
        manager, fake_ws = self._make_connected_manager(fake_ws)
        # 预置导航缓存
        manager.nav_callbacks["alas"] = ("cb-nav", "alas")
        manager.page_state.outputs.append({"content": "old"})

        await manager._connect()
        await manager._recv_message(timeout=1.0)

        self.assertEqual(manager.nav_callbacks, {})
        self.assertEqual(manager.page_state.outputs, [])
        self.assertEqual(manager.page_state.session_id, "new-session")

    async def test_drain_until_returns_last_message_on_predicate_match(self):
        """_drain_until() 在 predicate 满足时返回最后一条消息。"""
        msg1 = json.dumps({"command": "output", "spec": {"scope": "x", "content": "first"}})
        msg2 = json.dumps({"command": "output", "spec": {"scope": "x", "content": "second"}})
        fake_ws = FakeAsyncWebSocket(message_queue=[msg1, msg2])
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()

        def has_two_messages(messages: list[dict]) -> bool:
            return len(messages) >= 2

        result = await manager._drain_until(has_two_messages, timeout=2.0)

        self.assertIsNotNone(result)
        self.assertEqual(result["spec"]["content"], "second")
        self.assertEqual(len(manager.page_state.output_history), 2)

    async def test_drain_until_times_out_when_predicate_never_matches(self):
        """_drain_until() 超时时返回 None。"""
        msg1 = json.dumps({"command": "output", "spec": {"scope": "x", "content": "only"}})
        fake_ws = FakeAsyncWebSocket(message_queue=[msg1])
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()

        def never_true(_messages: list[dict]) -> bool:
            return False

        result = await manager._drain_until(never_true, timeout=1.0)

        self.assertIsNone(result)

    async def test_send_event_serializes_and_sends_json(self):
        """_send_event() JSON 序列化后发送到 transport。"""
        fake_ws = FakeAsyncWebSocket()
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()

        await manager._send_event({"event": "callback", "task_id": "cb-1", "data": "test"})

        self.assertEqual(len(fake_ws.send_history), 1)
        sent = json.loads(fake_ws.send_history[0])
        self.assertEqual(sent["event"], "callback")
        self.assertEqual(sent["task_id"], "cb-1")

    async def test_recv_message_timeout_returns_none(self):
        """_recv_message() 超时返回 None 而不抛异常。"""
        fake_ws = FakeAsyncWebSocket(message_queue=[], timeout_after=0)
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()

        result = await manager._recv_message(timeout=0.1)

        self.assertIsNone(result)


FAKE_BOOTSTRAP_MESSAGES = [
    json.dumps({"command": "set_session_id", "spec": {"session_id": "bootstrap-session"}}),
    json.dumps({
        "command": "output",
        "spec": {
            "scope": "alas-instance-list",
            "content": {
                "click_callback_id": "cb-nav-buttons",
                "buttons": [
                    {"label": "alas", "value": "alas"},
                    {"label": "maa", "value": "maa"},
                ],
            },
        },
    }),
    json.dumps({"command": "pin_onchange", "task_id": "pin-cb-degraded", "spec": {}}),
]

FAKE_BOOTSTRAP_MESSAGES_NO_CONFIGS = [
    json.dumps({"command": "set_session_id", "spec": {"session_id": "empty-session"}}),
    json.dumps({"command": "pin_onchange", "task_id": "pin-empty", "spec": {}}),
]

FAKE_BOOTSTRAP_MESSAGES_PIN_ONLY = [
    json.dumps({"command": "set_session_id", "spec": {"session_id": "pin-only-session"}}),
    json.dumps({
        "command": "output",
        "spec": {
            "scope": "alas-instance-list",
            "content": {
                "buttons": [
                    {"label": "alas", "value": "alas"},
                ],
            },
        },
    }),
    json.dumps({"command": "pin_onchange", "task_id": "pin-cb-fallback", "spec": {}}),
]

from app.alas_websocket import _extract_callback_id


class TestExtractCallbackId(unittest.TestCase):
    """测试 _extract_callback_id 识别多种 callback id 字段。"""

    def test_extract_click_callback_id_from_dict(self):
        content = {"click_callback_id": "cb-click", "buttons": []}

        result = _extract_callback_id(content)

        self.assertEqual(result, "cb-click")

    def test_extract_click_callback_id_from_nested_dict(self):
        content = {
            "content": {
                "click_callback_id": "cb-nested-click",
                "buttons": [{"label": "a"}],
            },
        }

        result = _extract_callback_id(content)

        self.assertEqual(result, "cb-nested-click")

    def test_extract_click_callback_id_from_list(self):
        content = [
            {"label": "not a callback"},
            {"click_callback_id": "cb-list-click"},
        ]

        result = _extract_callback_id(content)

        self.assertEqual(result, "cb-list-click")

    def test_extract_prefers_callback_id_over_click_callback_id(self):
        """验证 callback_id 与 click_callback_id 同时存在时优先 callback_id。"""
        content = {
            "callback_id": "cb-primary",
            "click_callback_id": "cb-secondary",
        }

        result = _extract_callback_id(content)

        self.assertEqual(result, "cb-primary")


class TestBootstrap(unittest.IsolatedAsyncioTestCase):
    """测试 _bootstrap() 初始扫描流程。"""

    def _make_connected_manager(self, fake_ws: FakeAsyncWebSocket) -> tuple[AlasWebSocketManager, FakeAsyncWebSocket]:
        """创建已连接的 manager 并返回 (manager, fake_ws)。"""
        recorder = ConnectFactoryRecorder(fake_ws)
        manager = AlasWebSocketManager("http://127.0.0.1:22267", connect_factory=recorder)
        self._recorder = recorder
        return manager, fake_ws

    async def test_bootstrap_populates_configs(self):
        """_bootstrap() 完成后 configs 包含从初始消息提取的配置名。"""
        fake_ws = FakeAsyncWebSocket(message_queue=list(FAKE_BOOTSTRAP_MESSAGES))
        manager, _ = self._make_connected_manager(fake_ws)
        await manager._connect()

        await manager._bootstrap()

        self.assertEqual(manager.configs, ["alas", "maa"])

    async def test_bootstrap_sets_flags(self):
        """_bootstrap() 成功后 bootstrapped/ready/transport_available/connection_state 正确更新。"""
        fake_ws = FakeAsyncWebSocket(message_queue=list(FAKE_BOOTSTRAP_MESSAGES))
        manager, _ = self._make_connected_manager(fake_ws)
        await manager._connect()

        await manager._bootstrap()

        self.assertTrue(manager.bootstrapped)
        self.assertTrue(manager.ready)
        self.assertTrue(manager.transport_available)
        self.assertEqual(manager.connection_state, "connected")

    async def test_bootstrap_empty_configs_degraded(self):
        """配置列表为空时进入 degraded，ready=False 并记录 config_catalog_empty。"""
        fake_ws = FakeAsyncWebSocket(message_queue=list(FAKE_BOOTSTRAP_MESSAGES_NO_CONFIGS))
        manager, _ = self._make_connected_manager(fake_ws)
        await manager._connect()

        await manager._bootstrap()

        self.assertFalse(manager.ready)
        self.assertTrue(manager.bootstrapped)
        self.assertEqual(manager.connection_state, "degraded")
        self.assertEqual(manager.scan_errors.get("config_catalog_empty"), "no_alas_manage_or_instance_configs")

    async def test_bootstrap_nav_callbacks_from_buttons(self):
        """_bootstrap() 从 buttons click_callback_id 提取导航 callback。"""
        fake_ws = FakeAsyncWebSocket(message_queue=list(FAKE_BOOTSTRAP_MESSAGES))
        manager, _ = self._make_connected_manager(fake_ws)
        await manager._connect()

        await manager._bootstrap()

        self.assertEqual(manager.nav_callbacks, {
            "alas": ("cb-nav-buttons", "alas"),
            "maa": ("cb-nav-buttons", "maa"),
        })
        self.assertEqual(manager.pin_nav_callback, "pin-cb-degraded")

    async def test_bootstrap_nav_fallback_to_pin_callback(self):
        """无 buttons callback 时保留 pin/onchange callback 作为降级导航路径。"""
        fake_ws = FakeAsyncWebSocket(message_queue=list(FAKE_BOOTSTRAP_MESSAGES_PIN_ONLY))
        manager, _ = self._make_connected_manager(fake_ws)
        await manager._connect()

        await manager._bootstrap()

        self.assertEqual(manager.nav_callbacks, {})
        self.assertEqual(manager.pin_nav_callback, "pin-cb-fallback")


FAKE_SCAN_HEADER_STATUS_RUNNING = json.dumps(
    {"command": "output", "spec": {"scope": "header_status", "content": "Running"}}
)
FAKE_SCAN_HEADER_STATUS_IDLE = json.dumps(
    {"command": "output", "spec": {"scope": "header_status", "content": "Idle"}}
)


class TestAlasWebSocketScan(unittest.IsolatedAsyncioTestCase):
    """测试 _scan_config、_scan_next_config、_full_scan 扫描与轮询行为。"""

    def _make_connected_manager(
        self, fake_ws: FakeAsyncWebSocket
    ) -> tuple[AlasWebSocketManager, FakeAsyncWebSocket]:
        """创建已连接的 manager 并返回 (manager, fake_ws)。"""
        recorder = ConnectFactoryRecorder(fake_ws)
        manager = AlasWebSocketManager("http://127.0.0.1:22267", connect_factory=recorder)
        return manager, fake_ws

    async def test_scan_config_sends_buttons_nav_callback(self):
        """_scan_config() 有 buttons callback 时发送 buttons callback 事件。"""
        fake_ws = FakeAsyncWebSocket(message_queue=[FAKE_SCAN_HEADER_STATUS_RUNNING])
        manager, _ = self._make_connected_manager(fake_ws)
        await manager._connect()
        manager.nav_callbacks["alas"] = ("cb-nav-buttons", "alas")

        await manager._scan_config("alas")

        self.assertEqual(len(fake_ws.send_history), 1)
        sent = json.loads(fake_ws.send_history[0])
        self.assertEqual(sent["event"], "callback")
        self.assertEqual(sent["task_id"], "cb-nav-buttons")
        self.assertEqual(sent["data"], "alas")

    async def test_scan_config_fallback_to_pin_callback(self):
        """无 buttons callback 时降级使用 pin/onchange callback 导航。"""
        fake_ws = FakeAsyncWebSocket(message_queue=[FAKE_SCAN_HEADER_STATUS_IDLE])
        manager, _ = self._make_connected_manager(fake_ws)
        await manager._connect()
        manager.pin_nav_callback = "pin-cb-fallback"
        manager.nav_callbacks = {}

        await manager._scan_config("maa")

        self.assertEqual(len(fake_ws.send_history), 1)
        sent = json.loads(fake_ws.send_history[0])
        self.assertEqual(sent["event"], "callback")
        self.assertEqual(sent["task_id"], "main")
        self.assertEqual(sent["data"]["callback_id"], "pin-cb-fallback")
        self.assertEqual(sent["data"]["value"], "maa")

    async def test_scan_config_updates_status_after_navigation(self):
        """导航后输出 header_status 时更新 statuses。"""
        fake_ws = FakeAsyncWebSocket(message_queue=[FAKE_SCAN_HEADER_STATUS_RUNNING])
        manager, _ = self._make_connected_manager(fake_ws)
        await manager._connect()
        manager.nav_callbacks["alas"] = ("cb-nav", "alas")

        await manager._scan_config("alas")

        self.assertEqual(manager.statuses.get("alas"), "running")

    async def test_scan_config_status_boundary_isolation(self):
        """状态只基于导航边界后的消息，导航前旧状态不能污染新配置。"""
        fake_ws = FakeAsyncWebSocket(message_queue=[FAKE_SCAN_HEADER_STATUS_RUNNING])
        manager, _ = self._make_connected_manager(fake_ws)
        await manager._connect()
        # 在导航前预置旧状态（sequence=1 时的 Idle）
        manager.page_state.apply_message(
            {"command": "output", "spec": {"scope": "header_status", "content": "Idle"}}
        )
        manager.nav_callbacks["alas"] = ("cb-nav", "alas")

        await manager._scan_config("alas")

        # 应基于边界后的 Running，而非边界前的 Idle
        self.assertEqual(manager.statuses.get("alas"), "running")

    async def test_scan_next_config_round_robin_one_per_cycle(self):
        """round_robin 模式每轮只扫描一个配置，按 configs 顺序轮转。"""
        fake_ws = FakeAsyncWebSocket(
            message_queue=[FAKE_SCAN_HEADER_STATUS_RUNNING, FAKE_SCAN_HEADER_STATUS_IDLE]
        )
        manager, _ = self._make_connected_manager(fake_ws)
        await manager._connect()
        manager.configs = ["alas", "maa"]
        manager.nav_callbacks = {
            "alas": ("cb-nav", "alas"),
            "maa": ("cb-nav", "maa"),
        }

        await manager._scan_next_config()
        self.assertEqual(manager.last_scan_config, "alas")
        self.assertIn("alas", manager.statuses)

        await manager._scan_next_config()
        self.assertEqual(manager.last_scan_config, "maa")
        self.assertIn("maa", manager.statuses)

        await manager._scan_next_config()
        self.assertEqual(manager.last_scan_config, "alas")

    async def test_full_scan_scans_all_configs(self):
        """full_scan 模式串行扫描所有配置，完成后设置 initial_scan_completed。"""
        fake_ws = FakeAsyncWebSocket(
            message_queue=[
                FAKE_SCAN_HEADER_STATUS_RUNNING,
                FAKE_SCAN_HEADER_STATUS_IDLE,
            ]
        )
        manager, _ = self._make_connected_manager(fake_ws)
        await manager._connect()
        manager.configs = ["alas", "maa"]
        manager.nav_callbacks = {
            "alas": ("cb-nav", "alas"),
            "maa": ("cb-nav", "maa"),
        }

        self.assertFalse(manager.initial_scan_completed)

        await manager._full_scan()

        self.assertTrue(manager.initial_scan_completed)
        self.assertIn("alas", manager.statuses)
        self.assertIn("maa", manager.statuses)


FAKE_SCHEDULER_BTN_START = json.dumps(
    {
        "command": "output",
        "spec": {
            "scope": "scheduler_btn",
            "content": {
                "callback_id": "cb-scheduler",
                "buttons": [{"label": "Start", "value": "start"}],
            },
        },
    }
)

FAKE_SCHEDULER_BTN_STOP = json.dumps(
    {
        "command": "output",
        "spec": {
            "scope": "scheduler_btn",
            "content": {
                "callback_id": "cb-scheduler",
                "buttons": [{"label": "Stop", "value": "stop"}],
            },
        },
    }
)


class TestAlasWebSocketControlExecution(unittest.IsolatedAsyncioTestCase):
    """测试控制命令真实执行：callback 发送、错误处理与队列回放。"""

    def _make_connected_manager(
        self, fake_ws: FakeAsyncWebSocket
    ) -> tuple[AlasWebSocketManager, FakeAsyncWebSocket]:
        """创建已连接的 manager 并返回 (manager, fake_ws)。"""
        recorder = ConnectFactoryRecorder(fake_ws)
        manager = AlasWebSocketManager("http://127.0.0.1:22267", connect_factory=recorder)
        return manager, fake_ws

    async def test_execute_control_start_sends_start_button_callback(self):
        """_execute_control 执行 start 命令时发送开始按钮 callback。"""
        fake_ws = FakeAsyncWebSocket(
            message_queue=[FAKE_SCHEDULER_BTN_START, FAKE_SCAN_HEADER_STATUS_IDLE]
        )
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()
        manager.configs = ["alas"]
        manager.nav_callbacks["alas"] = ("cb-nav", "alas")
        permission = AlasWebSocketPermission(config_name="alas", can_run=True, can_edit=False)
        command = AlasControlCommand(config_name="alas", action="start", permission=permission)

        await manager._execute_control(command)

        self.assertGreaterEqual(len(fake_ws.send_history), 2)
        button_sent = json.loads(fake_ws.send_history[-1])
        self.assertEqual(button_sent["event"], "callback")
        self.assertEqual(button_sent["task_id"], "cb-scheduler")
        self.assertEqual(button_sent["data"], "start")

    async def test_execute_control_stop_sends_stop_button_callback(self):
        """_execute_control 执行 stop 命令时发送停止按钮 callback。"""
        fake_ws = FakeAsyncWebSocket(
            message_queue=[FAKE_SCHEDULER_BTN_STOP, FAKE_SCAN_HEADER_STATUS_RUNNING]
        )
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()
        manager.configs = ["alas"]
        manager.nav_callbacks["alas"] = ("cb-nav", "alas")
        permission = AlasWebSocketPermission(config_name="alas", can_run=True, can_edit=False)
        command = AlasControlCommand(config_name="alas", action="stop", permission=permission)

        await manager._execute_control(command)

        self.assertGreaterEqual(len(fake_ws.send_history), 2)
        button_sent = json.loads(fake_ws.send_history[-1])
        self.assertEqual(button_sent["event"], "callback")
        self.assertEqual(button_sent["task_id"], "cb-scheduler")
        self.assertEqual(button_sent["data"], "stop")

    async def test_execute_control_permission_denied_no_callback(self):
        """权限拒绝时不发送任何 callback，设置 control_errors。"""
        fake_ws = FakeAsyncWebSocket()
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()
        permission = AlasWebSocketPermission(config_name="alas", can_run=False, can_edit=False)
        command = AlasControlCommand(config_name="alas", action="start", permission=permission)

        await manager._execute_control(command)

        self.assertEqual(len(fake_ws.send_history), 0)
        self.assertEqual(manager.control_errors.get("alas"), "permission_denied")

    async def test_execute_control_button_not_found_sets_error(self):
        """按钮缺失时写入配置级 button_not_found。"""
        fake_ws = FakeAsyncWebSocket(
            message_queue=[FAKE_SCAN_HEADER_STATUS_IDLE]
        )
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()
        manager.configs = ["alas"]
        manager.nav_callbacks["alas"] = ("cb-nav", "alas")
        manager.control_states["alas"] = "starting"
        permission = AlasWebSocketPermission(config_name="alas", can_run=True, can_edit=False)
        command = AlasControlCommand(config_name="alas", action="start", permission=permission)

        await manager._execute_control(command)

        self.assertEqual(manager.control_errors.get("alas"), "button_not_found")
        self.assertNotIn("config_action_callback_not_found", manager.control_errors)

    async def test_execute_control_uses_current_page_without_nav_callback(self):
        """无导航 callback 但当前页已有按钮时，控制命令应直接使用当前页面。"""
        fake_ws = FakeAsyncWebSocket(message_queue=[])
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()
        manager.configs = ["挂机-云"]
        manager.statuses["挂机-云"] = "running"
        manager.page_state.apply_message({
            "command": "output",
            "spec": {
                "scope": "scheduler_btn",
                "content": {"callback_id": "cb-scheduler", "buttons": [{"label": "停止 ALAS", "value": "stop"}]},
            },
        })
        permission = AlasWebSocketPermission(
            config_name="挂机-云", can_run=True, can_edit=True, is_admin=True
        )
        command = AlasControlCommand(config_name="挂机-云", action="stop", permission=permission)

        await manager._execute_control(command)

        self.assertEqual(len(fake_ws.send_history), 1)
        sent = json.loads(fake_ws.send_history[0])
        self.assertEqual(sent, {"event": "callback", "task_id": "cb-scheduler", "data": "stop"})
        self.assertNotIn("config_action_callback_not_found", manager.control_errors)

    async def test_execute_control_active_targets_tracking(self):
        """执行期间 active_control_targets 包含当前配置，执行后移除。"""
        fake_ws = FakeAsyncWebSocket(
            message_queue=[FAKE_SCHEDULER_BTN_START, FAKE_SCAN_HEADER_STATUS_IDLE]
        )
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()
        manager.configs = ["alas"]
        manager.nav_callbacks["alas"] = ("cb-nav", "alas")
        permission = AlasWebSocketPermission(config_name="alas", can_run=True, can_edit=False)
        command = AlasControlCommand(config_name="alas", action="start", permission=permission)

        self.assertEqual(manager._active_control_targets, set())

        await manager._execute_control(command)

        self.assertEqual(manager._active_control_targets, set())
        snapshot = manager.get_snapshot()
        self.assertEqual(snapshot["active_control_targets"], [])

    async def test_put_control_front_re_enqueues_command(self):
        """_put_control_front 将命令放回队列头，下次 pop 优先取出。"""
        manager = AlasWebSocketManager("http://127.0.0.1:22267")
        permission = AlasWebSocketPermission(config_name="alas", can_run=True, can_edit=False)
        cmd1 = AlasControlCommand(config_name="alas", action="start", permission=permission)
        cmd2 = AlasControlCommand(config_name="maa", action="stop", permission=permission)

        manager._pending_controls.append(cmd1)
        manager._pending_controls.append(cmd2)

        first = manager._pending_controls.pop(0)
        self.assertEqual(first.config_name, "alas")

        manager._put_control_front(first)

        next_cmd = manager._pending_controls.pop(0)
        self.assertEqual(next_cmd.config_name, "alas")

    async def test_execute_control_send_failure_records_error_and_clears_pending(self):
        """传输失败后写入 send_failed，不把命令放回队列。"""
        fake_ws = FakeAsyncWebSocket(
            message_queue=[FAKE_SCHEDULER_BTN_START, FAKE_SCAN_HEADER_STATUS_IDLE],
            send_success_before_fail=0,
        )
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()
        manager.configs = ["alas"]
        manager.nav_callbacks["alas"] = ("cb-nav", "alas")
        manager.control_states["alas"] = "starting"
        manager.last_requested_actions["alas"] = "start"
        permission = AlasWebSocketPermission(config_name="alas", can_run=True, can_edit=False)
        command = AlasControlCommand(config_name="alas", action="start", permission=permission)
        manager._pending_controls.append(command)

        await manager._execute_control(command)

        self.assertEqual(manager.control_errors.get("alas"), "send_failed")
        self.assertNotIn("alas", manager.control_states)
        self.assertEqual(manager.get_snapshot()["pending_controls"], [])

    async def test_control_queue_priority_over_polling(self):
        """控制队列中的命令优先于轮询被执行。"""
        fake_ws = FakeAsyncWebSocket(
            message_queue=[FAKE_SCHEDULER_BTN_START, FAKE_SCAN_HEADER_STATUS_IDLE]
        )
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()
        manager.configs = ["alas", "maa"]
        manager.nav_callbacks["alas"] = ("cb-nav", "alas")
        permission = AlasWebSocketPermission(config_name="alas", can_run=True, can_edit=False)
        command = AlasControlCommand(config_name="alas", action="start", permission=permission)
        manager._pending_controls.append(command)

        await manager._process_one_cycle()

        self.assertGreaterEqual(len(fake_ws.send_history), 1)
        last_sent = json.loads(fake_ws.send_history[-1])
        self.assertEqual(last_sent["event"], "callback")

    async def test_execute_control_button_not_found_sets_config_error_and_clears_pending(self):
        """按钮缺失时写入配置级 button_not_found，并清理 pending 状态。"""
        fake_ws = FakeAsyncWebSocket(message_queue=[FAKE_SCAN_HEADER_STATUS_IDLE])
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()
        manager.configs = ["alas"]
        manager.nav_callbacks["alas"] = ("cb-nav", "alas")
        manager.control_states["alas"] = "starting"
        manager.last_requested_actions["alas"] = "start"
        permission = AlasWebSocketPermission(config_name="alas", can_run=True, can_edit=False)
        command = AlasControlCommand(config_name="alas", action="start", permission=permission)

        await manager._execute_control(command)

        self.assertEqual(manager.control_errors.get("alas"), "button_not_found")
        self.assertNotIn("alas", manager.control_states)
        self.assertNotIn("config_action_callback_not_found", manager.control_errors)
        self.assertEqual(manager.get_snapshot()["active_control_targets"], [])

    async def test_scan_config_reconciles_starting_when_running(self):
        """扫描到 running 后清理 starting pending。"""
        fake_ws = FakeAsyncWebSocket(message_queue=[FAKE_SCAN_HEADER_STATUS_RUNNING])
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()
        manager.configs = ["alas"]
        manager.nav_callbacks["alas"] = ("cb-nav", "alas")
        manager.control_states["alas"] = "starting"
        manager.last_requested_actions["alas"] = "start"

        await manager._scan_config("alas")

        self.assertEqual(manager.statuses["alas"], "running")
        self.assertNotIn("alas", manager.control_states)

    async def test_scan_config_reconciles_stopping_when_idle(self):
        """扫描到 idle 后清理 stopping pending。"""
        fake_ws = FakeAsyncWebSocket(message_queue=[FAKE_SCAN_HEADER_STATUS_IDLE])
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()
        manager.configs = ["alas"]
        manager.nav_callbacks["alas"] = ("cb-nav", "alas")
        manager.control_states["alas"] = "stopping"
        manager.last_requested_actions["alas"] = "stop"

        await manager._scan_config("alas")

        self.assertEqual(manager.statuses["alas"], "idle")
        self.assertNotIn("alas", manager.control_states)

    async def test_execute_control_success_keeps_pending_until_scan_confirms(self):
        """按钮 callback 发送成功后保留 pending，等待轮询确认。"""
        fake_ws = FakeAsyncWebSocket(
            message_queue=[FAKE_SCHEDULER_BTN_START, FAKE_SCAN_HEADER_STATUS_IDLE]
        )
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()
        manager.configs = ["alas"]
        manager.nav_callbacks["alas"] = ("cb-nav", "alas")
        manager.control_states["alas"] = "starting"
        manager.last_requested_actions["alas"] = "start"
        permission = AlasWebSocketPermission(config_name="alas", can_run=True, can_edit=False)
        command = AlasControlCommand(config_name="alas", action="start", permission=permission)

        await manager._execute_control(command)

        self.assertEqual(manager.control_states["alas"], "starting")
        self.assertNotIn("alas", manager.control_errors)

    async def test_execute_control_permission_denied_clears_control_state(self):
        """权限拒绝时清除 control_states。"""
        fake_ws = FakeAsyncWebSocket()
        manager, fake_ws = self._make_connected_manager(fake_ws)
        await manager._connect()
        manager.control_states["alas"] = "starting"
        permission = AlasWebSocketPermission(config_name="alas", can_run=False, can_edit=False)
        command = AlasControlCommand(config_name="alas", action="start", permission=permission)

        await manager._execute_control(command)

        self.assertNotIn("alas", manager.control_states)
        self.assertEqual(manager.control_errors.get("alas"), "permission_denied")

    async def test_post_action_start_sets_starting_without_queued_status(self):
        """post_action(start) 设置 starting，且不覆盖真实运行状态为 queued。"""
        manager = AlasWebSocketManager("http://127.0.0.1:22267")
        manager.statuses["alas"] = "idle"
        permission = AlasWebSocketPermission(config_name="alas", can_run=True, can_edit=False)

        result = await manager.post_action("alas", "start", permission)

        self.assertTrue(result)
        self.assertEqual(manager.control_states["alas"], "starting")
        self.assertEqual(manager.last_requested_actions["alas"], "start")
        self.assertEqual(manager.statuses["alas"], "idle")
        self.assertEqual(manager.get_snapshot()["control_states"], {"alas": "starting"})
        self.assertEqual(manager.get_snapshot()["last_requested_actions"], {"alas": "start"})

    async def test_post_action_stop_sets_stopping_without_queued_status(self):
        """post_action(stop) 设置 stopping，且不覆盖真实运行状态为 queued。"""
        manager = AlasWebSocketManager("http://127.0.0.1:22267")
        manager.statuses["alas"] = "running"
        permission = AlasWebSocketPermission(config_name="alas", can_run=True, can_edit=False)

        result = await manager.post_action("alas", "stop", permission)

        self.assertTrue(result)
        self.assertEqual(manager.control_states["alas"], "stopping")
        self.assertEqual(manager.last_requested_actions["alas"], "stop")
        self.assertEqual(manager.statuses["alas"], "running")

    async def test_post_action_duplicate_pending_does_not_enqueue_twice(self):
        """同一配置已有 pending 时返回成功但不重复入队。"""
        manager = AlasWebSocketManager("http://127.0.0.1:22267")
        permission = AlasWebSocketPermission(config_name="alas", can_run=True, can_edit=False)

        first = await manager.post_action("alas", "start", permission)
        second = await manager.post_action("alas", "stop", permission)

        self.assertTrue(first)
        self.assertTrue(second)
        self.assertEqual(manager.control_states["alas"], "starting")
        self.assertEqual(manager.last_requested_actions["alas"], "start")
        self.assertEqual(manager.get_snapshot()["pending_controls"], [{"config_name": "alas", "action": "start"}])


class TestAlasWebSocketRunLoop(unittest.IsolatedAsyncioTestCase):
    """测试主循环 _run_loop() 的连接、扫描、控制、暂停和恢复。"""

    FAKE_BOOTSTRAP_AND_SCAN = (
        FAKE_BOOTSTRAP_MESSAGES
        + [FAKE_SCAN_HEADER_STATUS_RUNNING, FAKE_SCAN_HEADER_STATUS_IDLE]
    )
    FAKE_CYCLE_SCAN_ALAS = [FAKE_SCAN_HEADER_STATUS_RUNNING]
    FAKE_CYCLE_SCAN_MAA = [FAKE_SCAN_HEADER_STATUS_IDLE]

    def _make_manager(
        self,
        fake_ws: FakeAsyncWebSocket | None = None,
        poll_interval: float = 0.01,
        pause_duration: float = 0.01,
        bootstrap_drain_timeout: float = 0.05,
        scan_drain_timeout: float = 0.1,
        **kwargs,
    ) -> tuple[AlasWebSocketManager, FakeAsyncWebSocket]:
        """创建 manager，注入 connect factory 并设置短轮询/暂停间隔。"""
        ws = fake_ws or FakeAsyncWebSocket()
        recorder = ConnectFactoryRecorder(ws)
        manager = AlasWebSocketManager(
            "http://127.0.0.1:22267",
            poll_interval=poll_interval,
            connect_factory=recorder,
            pause_duration=pause_duration,
            bootstrap_drain_timeout=bootstrap_drain_timeout,
            scan_drain_timeout=scan_drain_timeout,
            **kwargs,
        )
        return manager, ws

    async def _wait_for_state(
        self,
        manager: AlasWebSocketManager,
        condition,
        timeout: float = 5.0,
    ) -> bool:
        """轮询等待 manager 满足条件，超时返回 False。

        Args:
            manager: 要检查的 manager。
            condition: 可调用对象，接受 manager 返回 bool。
            timeout: 最大等待秒数。
        """
        deadline = asyncio.get_running_loop().time() + timeout
        while asyncio.get_running_loop().time() < deadline:
            if condition(manager):
                return True
            await asyncio.sleep(0.01)
        return False

    async def test_start_completes_bootstrap_and_full_scan(self):
        """start() 后主循环自动完成连接、bootstrap 与全扫描。"""
        fake_ws = FakeAsyncWebSocket(message_queue=list(self.FAKE_BOOTSTRAP_AND_SCAN))
        manager, fake_ws = self._make_manager(fake_ws)

        await manager.start()
        await self._wait_for_state(
            manager,
            lambda m: m.bootstrapped and m.initial_scan_completed,
            timeout=3.0,
        )

        self.assertTrue(manager.bootstrapped)
        self.assertTrue(manager.initial_scan_completed)
        self.assertEqual(manager.configs, ["alas", "maa"])
        self.assertIn("alas", manager.statuses)
        self.assertIn("maa", manager.statuses)
        self.assertEqual(manager.connection_state, "connected")

        await manager.stop()

    async def test_loop_processes_pending_control(self):
        """主循环优先执行控制队列中的命令。"""
        bootstrap_and_control = list(self.FAKE_BOOTSTRAP_AND_SCAN)
        fake_ws = FakeAsyncWebSocket(message_queue=bootstrap_and_control)
        manager, fake_ws = self._make_manager(fake_ws, poll_interval=0.05)

        permission = AlasWebSocketPermission(config_name="alas", can_run=True, can_edit=False)

        await manager.start()
        await self._wait_for_state(
            manager,
            lambda m: m.bootstrapped and m.initial_scan_completed,
            timeout=3.0,
        )

        await manager.post_action("alas", "start", permission)

        await asyncio.sleep(0.3)

        await manager.stop()

        snapshot = manager.get_snapshot()
        self.assertEqual(snapshot["pending_controls"], [])

    async def test_failure_threshold_triggers_pause(self):
        """传输失败达到 FAILURE_THRESHOLD 时进入 paused 状态。"""
        fake_ws = FakeAsyncWebSocket(
            message_queue=list(self.FAKE_BOOTSTRAP_AND_SCAN),
            fail_recv_after=5,
            fail_recv_exception=ConnectionClosedError(None, None),
        )
        manager, fake_ws = self._make_manager(fake_ws, poll_interval=0.01, pause_duration=0.2)

        await manager.start()

        await self._wait_for_state(
            manager,
            lambda m: m.connection_state == "paused",
            timeout=3.0,
        )

        self.assertGreaterEqual(manager.failure_count, 1)
        await manager.stop()

    async def test_pause_then_reconnect_and_resume_scanning(self):
        """暂停后重新连接、bootstrap、全扫描，然后恢复正常轮询。"""
        first_ws = FakeAsyncWebSocket(
            message_queue=list(self.FAKE_BOOTSTRAP_AND_SCAN),
            fail_recv_after=5,
            fail_recv_exception=ConnectionClosedError(None, None),
        )
        manager, first_ws = self._make_manager(
            first_ws, poll_interval=0.01, pause_duration=0.3,
            bootstrap_drain_timeout=0.02,
        )

        await manager.start()

        await self._wait_for_state(
            manager,
            lambda m: m.connection_state == "paused",
            timeout=3.0,
        )

        first_ws._messages.extend(FAKE_BOOTSTRAP_MESSAGES + self.FAKE_BOOTSTRAP_AND_SCAN + self.FAKE_CYCLE_SCAN_ALAS)
        first_ws._fail_recv_after = 0
        first_ws._fail_recv_exception = None

        await self._wait_for_state(
            manager,
            lambda m: m.bootstrapped and m.initial_scan_completed and m.connection_state == "connected",
            timeout=3.0,
        )

        self.assertTrue(manager.transport_available)
        self.assertIn(manager.connection_state, ("connected", "degraded"))

        await manager.stop()

    async def test_stop_cancels_pending_recv(self):
        """stop() 可取消等待中的 recv 并关闭 transport。"""
        fake_ws = FakeAsyncWebSocket(
            message_queue=list(self.FAKE_BOOTSTRAP_AND_SCAN),
            block_on_empty=True,
        )
        manager, fake_ws = self._make_manager(fake_ws, poll_interval=0.01)

        await manager.start()
        await self._wait_for_state(
            manager,
            lambda m: m.bootstrapped and m.initial_scan_completed,
            timeout=3.0,
        )
        await asyncio.sleep(0.05)

        await manager.stop()

        self.assertEqual(manager.connection_state, "stopped")
        self.assertIsNone(manager._transport)
        self.assertFalse(manager.transport_available)
        self.assertTrue(manager._main_task is None or manager._main_task.done())

    async def test_connection_exception_no_unhandled_task_error(self):
        """连接异常在主循环内被捕获，不产生未处理 task exception。"""
        fake_ws = FakeAsyncWebSocket(
            message_queue=list(self.FAKE_BOOTSTRAP_AND_SCAN),
            fail_recv_after=5,
            fail_recv_exception=ConnectionClosedError(None, None),
        )
        manager, fake_ws = self._make_manager(fake_ws, poll_interval=0.01, pause_duration=0.01)

        with warnings.catch_warnings(record=True) as captured_warnings:
            warnings.simplefilter("always")
            await manager.start()

            await self._wait_for_state(
                manager,
                lambda m: m.failure_count >= 3,
                timeout=3.0,
            )

            await manager.stop()

        task_warnings = [
            w for w in captured_warnings
            if "coroutine" in str(w.message).lower() or "task" in str(w.message).lower()
        ]
        self.assertEqual(
            len(task_warnings),
            0,
            f"unexpected task/coroutine warnings: {[str(w.message) for w in task_warnings]}",
        )
        self.assertGreaterEqual(manager.failure_count, 3)


class TestBootstrapManageCatalog(unittest.IsolatedAsyncioTestCase):
    """测试 _bootstrap() 从 manage 读取配置目录。"""

    async def test_bootstrap_uses_manage_catalog_when_available(self):
        """manage catalog 有配置时优先使用 manage configs。"""
        import json
        from app.alas_websocket import AlasWebSocketManager

        index_ws = FakeAsyncWebSocket(message_queue=[])
        manage_ws = FakeAsyncWebSocket(message_queue=[json.dumps({
            "command": "output",
            "spec": {
                "scope": "#pywebio-scope-config_table",
                "type": "table",
                "data": [["配置名称", "插件"], ["挂机-云", "alas"]],
            },
        })])
        manager = AlasWebSocketManager(
            "http://127.0.0.1:22267",
            connect_factory=RoutingConnectFactory(index_ws, manage_ws),
            bootstrap_drain_timeout=0.01,
        )
        await manager._connect()
        await manager._bootstrap()
        self.assertEqual(["挂机-云"], manager.configs)
        self.assertEqual("manage", manager.catalog_source)

    async def test_bootstrap_manage_catalog_uses_current_index_status(self):
        """manage catalog 有配置且 index 首屏已有状态时，应同步当前配置状态。"""
        import json
        from app.alas_websocket import AlasWebSocketManager

        index_ws = FakeAsyncWebSocket(message_queue=[json.dumps({
            "command": "output",
            "spec": {"scope": "header_status", "content": "运行中"},
        })])
        manage_ws = FakeAsyncWebSocket(message_queue=[json.dumps({
            "command": "output",
            "spec": {
                "scope": "#pywebio-scope-config_table",
                "type": "table",
                "data": [["配置名称", "插件"], ["挂机-云", "alas"]],
            },
        })])
        manager = AlasWebSocketManager(
            "http://127.0.0.1:22267",
            connect_factory=RoutingConnectFactory(index_ws, manage_ws),
            bootstrap_drain_timeout=0.01,
        )
        await manager._connect()
        await manager._bootstrap()

        self.assertEqual("running", manager.statuses.get("挂机-云"))

    async def test_bootstrap_fallback_to_index_when_manage_empty(self):
        """manage catalog 为空时 fallback 到旧 alas-instance-* 配置。"""
        import json
        from app.alas_websocket import AlasWebSocketManager

        index_ws = FakeAsyncWebSocket(message_queue=[json.dumps({
            "command": "output",
            "spec": {
                "scope": "alas-instance-0",
                "content": {"buttons": [{"label": "alas"}], "callback_id": "nav"},
            },
        })])
        manage_ws = FakeAsyncWebSocket(message_queue=[])
        manager = AlasWebSocketManager(
            "http://127.0.0.1:22267",
            connect_factory=RoutingConnectFactory(index_ws, manage_ws),
            bootstrap_drain_timeout=0.01,
        )
        await manager._connect()
        await manager._bootstrap()
        self.assertEqual(["alas"], manager.configs)
        self.assertEqual("index_fallback", manager.catalog_source)

    async def test_bootstrap_manage_ws_closed_after_bootstrap(self):
        """manage 临时 WebSocket 在 _bootstrap() 后被关闭，主 index 保持打开。"""
        import json
        from app.alas_websocket import AlasWebSocketManager

        index_ws = FakeAsyncWebSocket(message_queue=[])
        manage_ws = FakeAsyncWebSocket(message_queue=[json.dumps({
            "command": "output",
            "spec": {
                "scope": "#pywebio-scope-config_table",
                "type": "table",
                "data": [["配置名称", "插件"], ["挂机-云", "alas"]],
            },
        })])
        manager = AlasWebSocketManager(
            "http://127.0.0.1:22267",
            connect_factory=RoutingConnectFactory(index_ws, manage_ws),
            bootstrap_drain_timeout=0.01,
        )
        await manager._connect()
        await manager._bootstrap()
        self.assertTrue(manage_ws.closed)
        self.assertIs(manager._transport, index_ws)
        self.assertFalse(index_ws.closed)

    async def test_bootstrap_manage_error_fallback_and_records_error(self):
        """manage 连接失败时不阻断 index fallback，并记录 manage_catalog_error。"""
        import json
        from app.alas_websocket import AlasWebSocketManager

        index_ws = FakeAsyncWebSocket(message_queue=[json.dumps({
            "command": "output",
            "spec": {
                "scope": "alas-instance-0",
                "content": {"buttons": [{"label": "alas"}], "callback_id": "nav"},
            },
        })])
        factory = RoutingConnectFactory(index_ws, manage_error=OSError("manage unavailable"))
        manager = AlasWebSocketManager(
            "http://127.0.0.1:22267",
            connect_factory=factory,
            bootstrap_drain_timeout=0.01,
        )
        await manager._connect()
        await manager._bootstrap()
        self.assertEqual(["alas"], manager.configs)
        self.assertIn("manage_catalog_error", manager.scan_errors)
        self.assertEqual("index_fallback", manager.catalog_source)
