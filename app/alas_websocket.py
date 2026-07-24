#!/usr/bin/env python3
# -_- coding: utf-8 -_-

"""ScrcpyGate 内置 ALAS PyWebIO WebSocket 通讯能力。"""

import asyncio
import functools
import json
from dataclasses import dataclass
from typing import Any

import websockets
from websockets.exceptions import ConnectionClosed

from app.alas_embed import websocket_target_url


@dataclass(frozen=True)
class AlasWebSocketPermission:
    """ALAS WebSocket 控制权限上下文。"""

    config_name: str
    can_run: bool
    can_edit: bool
    actor: str = ""
    role: str = ""
    is_admin: bool = False


def build_pywebio_websocket_url(base_url: str, app_name: str = "index") -> str:
    """根据 ALAS Runtime HTTP(S) URL 和 PyWebIO app 构造 WebSocket URL。"""
    if base_url.startswith(("ws://", "wss://")):
        raise ValueError("ALAS Runtime URL must use http or https")
    app = str(app_name or "").strip()
    if not app:
        raise ValueError("PyWebIO app name is required")
    return websocket_target_url(base_url, "", [("app", app), ("session", "NEW")])


class PyWebIOPageState:
    """维护 PyWebIO 页面输出、scope、callback 与 session 状态。"""

    def __init__(self) -> None:
        self.session_id = ""
        self.current_scope = "ROOT"
        self.outputs: list[dict[str, Any]] = []
        self.output_history: list[tuple[int, dict[str, Any]]] = []
        self.output_sequence = 0
        self.callback_ids: list[str] = []
        self.pin_onchange_callbacks: list[str] = []

    def apply_message(self, message: dict[str, Any]) -> bool:
        """应用 PyWebIO 消息，返回 session id 是否变化。"""
        command = message.get("command")
        spec = message.get("spec") or {}
        if command == "set_session_id":
            return self._apply_session_id(spec)
        if command == "output_ctl":
            self._apply_output_ctl(spec)
            return False
        if command == "output":
            self._append_output(spec)
            return False
        if command == "pin_onchange":
            callback_id = spec.get("callback_id") or message.get("task_id")
            if callback_id:
                self.pin_onchange_callbacks.append(str(callback_id))
            return False
        return False

    def _apply_session_id(self, spec: dict[str, Any]) -> bool:
        """应用 session id，并在变化时清空旧页面状态。"""
        session_id = str(spec.get("session_id") or "")
        if not session_id or session_id == self.session_id:
            return False
        self.session_id = session_id
        self.current_scope = "ROOT"
        self.outputs = []
        self.output_history = []
        self.output_sequence = 0
        self.callback_ids = []
        self.pin_onchange_callbacks = []
        return True

    def _append_output(self, spec: dict[str, Any]) -> None:
        """追加 output 并记录单调历史序号。"""
        output = dict(spec)
        output.setdefault("scope", self.current_scope)
        self.outputs.append(output)
        self.output_sequence += 1
        self.output_history.append((self.output_sequence, output))

    def _apply_output_ctl(self, spec: dict[str, Any]) -> None:
        """应用 PyWebIO output_ctl 控制消息。"""
        set_scope = spec.get("set_scope")
        if set_scope:
            self.current_scope = str(set_scope)
        clear_scope = spec.get("clear")
        if clear_scope:
            self._clear_scope(str(clear_scope))
        if spec.get("if_exist") == "clear":
            scope = str(spec.get("scope") or self.current_scope)
            self._clear_scope(scope)
        if "append" in spec:
            payload = spec.get("append")
            if isinstance(payload, dict):
                self._append_output(payload)
        if "replace" in spec:
            scope = str(spec.get("scope") or self.current_scope)
            self._clear_scope(scope)
            payload = spec.get("replace")
            if isinstance(payload, dict):
                payload.setdefault("scope", scope)
                self._append_output(payload)

    def _clear_scope(self, scope: str) -> None:
        """清理指定 scope 的当前输出，保留历史输出边界。"""
        self.outputs = [output for output in self.outputs if output.get("scope") != scope]


STATUS_TEXT_MAP = {
    "running": "running",
    "run": "running",
    "运行": "running",
    "运行中": "running",
    "正在运行": "running",
    "idle": "idle",
    "waiting": "idle",
    "空闲": "idle",
    "等待中": "idle",
    "error": "error",
    "failed": "error",
    "错误": "error",
    "异常": "error",
    "update": "update",
    "updating": "update",
    "更新": "update",
    "更新中": "update",
}


def extract_instance_names(state: PyWebIOPageState) -> list[str]:
    """从 ALAS 侧边栏输出中提取配置名称。"""
    names: list[str] = []
    for _, output in state.output_history:
        scope = str(output.get("scope") or "")
        if not scope.startswith("alas-instance-"):
            continue
        content = output.get("content")
        for button in _iter_buttons(content):
            name = str(button.get("label") or button.get("value") or "").strip()
            if name and name not in names:
                names.append(name)
    return names


def extract_manage_table_configs(state: PyWebIOPageState) -> list[str]:
    """从 manage 页 config_table 表格中提取 ALAS 插件配置名。"""
    from app.alas import sanitize_config_name

    names: list[str] = []
    for _, output in state.output_history:
        scope = str(output.get("scope") or "")
        if "config_table" not in scope or output.get("type") != "table":
            continue
        data = output.get("data")
        if not isinstance(data, list):
            continue
        for row in data:
            if not isinstance(row, list) or len(row) < 2:
                continue
            raw_name, raw_plugin = row[0], row[1]
            if str(raw_name).strip() in ("配置名称", "Config", "Name"):
                continue
            if str(raw_plugin or "").strip().lower() != "alas":
                continue
            try:
                name = sanitize_config_name(raw_name)
            except ValueError:
                continue
            if name and name not in names:
                names.append(name)
    return names


def extract_instance_nav_callbacks(state: PyWebIOPageState) -> dict[str, tuple[str, str]]:
    """从 ALAS 侧边栏 buttons 中提取配置导航 callback。"""
    callbacks: dict[str, tuple[str, str]] = {}
    for _, output in state.output_history:
        scope = str(output.get("scope") or "")
        if not scope.startswith("alas-instance-"):
            continue
        content = output.get("content")
        callback_id = _extract_callback_id(content)
        if not callback_id:
            continue
        for button in _iter_buttons(content):
            name = str(button.get("label") or button.get("value") or "").strip()
            value = str(button.get("value") or name)
            if name:
                callbacks[name] = (callback_id, value)
    return callbacks


def extract_config_status(state: PyWebIOPageState, boundary: int) -> str:
    """从导航边界之后的页面输出提取配置运行状态。"""
    outputs = [output for sequence, output in state.output_history if sequence > boundary]
    for output in reversed(outputs):
        scope = str(output.get("scope") or "")
        if scope != "header_status":
            continue
        text = _content_text(output.get("content")).strip().lower()
        if text in STATUS_TEXT_MAP:
            return STATUS_TEXT_MAP[text]
    for output in reversed(outputs):
        scope = str(output.get("scope") or "")
        if scope != "scheduler_btn":
            continue
        for button in _iter_buttons(output.get("content")):
            label = str(button.get("label") or button.get("value") or "")
            if _button_label_matches(label, START_BUTTON_LABELS):
                return "idle"
            if _button_label_matches(label, STOP_BUTTON_LABELS):
                return "running"
    return "disconnected"


def _iter_buttons(content: Any) -> list[dict[str, Any]]:
    """递归提取 PyWebIO content 中的 buttons。"""
    if isinstance(content, dict):
        buttons = content.get("buttons")
        if isinstance(buttons, list):
            return [button for button in buttons if isinstance(button, dict)]
        nested = content.get("content")
        return _iter_buttons(nested)
    if isinstance(content, list):
        result: list[dict[str, Any]] = []
        for item in content:
            result.extend(_iter_buttons(item))
        return result
    return []


def _extract_callback_id(content: Any) -> str:
    """从 PyWebIO content 中提取 callback id。"""
    if isinstance(content, dict):
        callback_id = content.get("callback_id")
        if callback_id:
            return str(callback_id)
        click_callback_id = content.get("click_callback_id")
        if click_callback_id:
            return str(click_callback_id)
        return _extract_callback_id(content.get("content"))
    if isinstance(content, list):
        for item in content:
            callback_id = _extract_callback_id(item)
            if callback_id:
                return callback_id
    return ""


def _content_text(content: Any) -> str:
    """将 PyWebIO content 转为可匹配文本。"""
    if isinstance(content, str):
        return content
    if isinstance(content, dict):
        return _content_text(content.get("content") or content.get("label") or content.get("value") or "")
    if isinstance(content, list):
        return " ".join(_content_text(item) for item in content)
    return str(content or "")


def _has_header_status_after(state: PyWebIOPageState, boundary: int) -> bool:
    """检查 boundary 之后是否有 header_status scope 的输出。"""
    for sequence, output in state.output_history:
        if sequence > boundary and output.get("scope") == "header_status":
            return True
    return False


@dataclass(frozen=True)
class AlasControlCommand:
    """ALAS 控制命令。"""

    config_name: str
    action: str
    permission: AlasWebSocketPermission


def build_pin_callback_event(callback_id: str, value: str) -> dict[str, Any]:
    """构造 PyWebIO pin/onchange callback 事件。"""
    return {
        "event": "callback",
        "task_id": "main",
        "data": {"callback_id": str(callback_id), "value": str(value)},
    }


def build_buttons_callback_event(callback_id: str, value: str) -> dict[str, Any]:
    """构造 PyWebIO buttons callback 事件。"""
    return {
        "event": "callback",
        "task_id": str(callback_id),
        "data": value,
    }


def validate_control_permission(command: AlasControlCommand) -> str:
    """校验 ALAS 控制命令权限，返回空字符串表示允许。"""
    if command.action not in {"start", "stop"}:
        return "invalid_action"
    permission = command.permission
    if not permission.can_run:
        return "permission_denied"
    if permission.is_admin:
        return ""
    if command.config_name != permission.config_name:
        return "permission_denied"
    return ""


START_BUTTON_LABELS = {"start", "启动", "啟動", "実行", "启动 alas", "啟動 alas", "start alas"}
STOP_BUTTON_LABELS = {"stop", "停止", "中止", "停止 alas", "stop alas"}


def find_button_action(state: PyWebIOPageState, boundary: int, action: str) -> tuple[str, str] | None:
    """查找开始或停止按钮的 callback id 与 value。"""
    labels = START_BUTTON_LABELS if action == "start" else STOP_BUTTON_LABELS
    for sequence, output in state.output_history:
        if sequence <= boundary:
            continue
        if output.get("scope") != "scheduler_btn":
            continue
        content = output.get("content")
        group_callback_id = _extract_callback_id(content)
        for button in _iter_buttons(content):
            label = str(button.get("label") or button.get("value") or "")
            if not _button_label_matches(label, labels):
                continue
            callback_id = str(button.get("callback_id") or group_callback_id or "")
            value = str(button.get("value") or button.get("label") or action)
            if callback_id:
                return callback_id, value
        direct = _extract_direct_button_action(content, labels, action)
        if direct:
            return direct
    return None


def _extract_direct_button_action(content: Any, labels: set[str], action: str) -> tuple[str, str] | None:
    """从直接 button content 中提取 callback id 与 value。"""
    if isinstance(content, dict):
        tag = str(content.get("tag") or "").lower()
        label = str(content.get("label") or content.get("value") or content.get("content") or "")
        if tag == "button" and _button_label_matches(label, labels):
            callback_id = _extract_callback_id(content)
            value = str(content.get("value") or content.get("label") or action)
            if callback_id:
                return callback_id, value
        nested = content.get("content")
        return _extract_direct_button_action(nested, labels, action)
    if isinstance(content, list):
        for item in content:
            result = _extract_direct_button_action(item, labels, action)
            if result:
                return result
    return None


def _button_label_matches(label: str, labels: set[str]) -> bool:
    """判断按钮标签是否匹配目标动作。"""
    normalized = label.strip().lower()
    if normalized in labels:
        return True
    if any(char in normalized for char in (" ", "-", "_")):
        first_token = normalized.replace("-", " ").replace("_", " ").split()[0]
        return first_token in labels
    return False


ALAS_STATUS_QUEUED = "queued"
CONNECTION_STOPPED = "stopped"
CONNECTION_CONNECTING = "connecting"
CONNECTION_PAUSED = "paused"
CONNECTION_CONNECTED = "connected"
CONNECTION_DEGRADED = "degraded"
BOOTSTRAP_DRAIN_TIMEOUT = 3.0
SCAN_DRAIN_TIMEOUT = 5.0
FAILURE_THRESHOLD = 3
PAUSE_DURATION = 30.0


class AlasWebSocketManager:
    """管理 ALAS PyWebIO WebSocket 通讯、控制队列与状态快照。"""

    def __init__(
        self,
        base_url: str,
        poll_interval: float = 3.0,
        poll_mode: str = "round_robin",
        pause_duration: float = PAUSE_DURATION,
        bootstrap_drain_timeout: float = BOOTSTRAP_DRAIN_TIMEOUT,
        scan_drain_timeout: float = SCAN_DRAIN_TIMEOUT,
        connect_factory=None,
    ) -> None:
        self.base_url = base_url
        self.poll_interval = poll_interval
        self.poll_mode = poll_mode
        self.pause_duration = pause_duration
        self.bootstrap_drain_timeout = bootstrap_drain_timeout
        self.scan_drain_timeout = scan_drain_timeout
        self._connect_factory = connect_factory or functools.partial(
            websockets.connect, ping_interval=None, close_timeout=1
        )
        self._transport: Any = None
        self.configs: list[str] = []
        self.statuses: dict[str, str] = {}
        self.tasks: dict[str, str] = {}
        self.scan_errors: dict[str, str] = {}
        self.control_errors: dict[str, str] = {}
        self.control_states: dict[str, str] = {}
        self.last_requested_actions: dict[str, str] = {}
        self.connection_state = CONNECTION_STOPPED
        self.ready = False
        self.bootstrapped = False
        self.transport_available = False
        self.last_transport_error = ""
        self.failure_count = 0
        self.consecutive_degraded_count = 0
        self.last_scan_config = ""
        self.initial_scan_completed = False
        self.catalog_source = "empty"
        self.manage_catalog_error = ""
        self.page_state = PyWebIOPageState()
        self.nav_callbacks: dict[str, tuple[str, str]] = {}
        self.pin_nav_callback = ""
        self._pending_controls: list[AlasControlCommand] = []
        self._active_control_targets: set[str] = set()
        self._main_task: asyncio.Task[None] | None = None

    async def post_action(self, config_name: str, action: str, permission: AlasWebSocketPermission) -> bool:
        """提交 ALAS start/stop 控制命令。"""
        command = AlasControlCommand(config_name=config_name, action=action, permission=permission)
        error = validate_control_permission(command)
        if error:
            self.control_errors[config_name] = error
            self.control_states.pop(config_name, None)
            return False
        if config_name in self.control_states:
            return True
        if config_name in self._active_control_targets:
            return True
        if any(item.config_name == config_name for item in self._pending_controls):
            return True
        pending_status = "starting" if action == "start" else "stopping"
        self.control_states[config_name] = pending_status
        self.last_requested_actions[config_name] = action
        self.control_errors.pop(config_name, None)
        self._pending_controls.append(command)
        return True

    def get_snapshot(self) -> dict[str, Any]:
        """返回 ALAS WebSocket manager 当前快照。"""
        return {
            "configs": list(self.configs),
            "statuses": dict(self.statuses),
            "tasks": dict(self.tasks),
            "scan_errors": dict(self.scan_errors),
            "control_errors": dict(self.control_errors),
            "control_states": dict(self.control_states),
            "last_requested_actions": dict(self.last_requested_actions),
            "connection_state": self.connection_state,
            "ready": self.ready,
            "bootstrapped": self.bootstrapped,
            "transport_available": self.transport_available,
            "last_transport_error": self.last_transport_error,
            "failure_count": self.failure_count,
            "consecutive_degraded_count": self.consecutive_degraded_count,
            "pending_controls": self._pending_controls_snapshot(),
            "active_control_targets": sorted(self._active_control_targets),
            "poll_interval": self.poll_interval,
            "poll_mode": self.poll_mode,
            "last_scan_config": self.last_scan_config,
            "initial_scan_completed": self.initial_scan_completed,
            "catalog_source": self.catalog_source,
            "manage_catalog_error": self.manage_catalog_error,
        }

    def get_status_all(self) -> dict[str, str]:
        """返回所有配置状态，初始化扫描期间补充 scanning。"""
        result = dict(self.statuses)
        if not self.initial_scan_completed:
            for config_name in self.configs:
                result.setdefault(config_name, "scanning")
        return result

    async def stop(self) -> None:
        """停止 manager 主任务并关闭 transport。"""
        if self._main_task:
            self._main_task.cancel()
            try:
                await self._main_task
            except asyncio.CancelledError:
                pass
        self.connection_state = CONNECTION_STOPPED
        await self._close_transport()

    def _pending_controls_snapshot(self) -> list[dict[str, str]]:
        """返回控制队列快照。"""
        return [{"config_name": c.config_name, "action": c.action} for c in self._pending_controls]

    def _can_use_current_page_for_config(self, config_name: str) -> bool:
        """判断当前 index 页面是否可归属到单一配置。"""
        return len(self.configs) == 1 and self.configs[0] == config_name

    def _clear_control_state(self, config_name: str) -> None:
        """清理指定配置的 pending 控制状态。"""
        self.control_states.pop(config_name, None)

    def _set_control_error(self, config_name: str, error: str) -> None:
        """记录配置级控制错误，并清理 pending 控制状态。"""
        self.control_errors[config_name] = error
        self._clear_control_state(config_name)

    def _reconcile_control_state(self, config_name: str, status: str) -> None:
        """根据轮询到的最终状态清理 pending 控制状态。"""
        control_state = self.control_states.get(config_name)
        if control_state == "starting" and status == "running":
            self._clear_control_state(config_name)
            return
        if control_state == "stopping" and status == "idle":
            self._clear_control_state(config_name)
            return
        if control_state and status == "error":
            self._clear_control_state(config_name)

    async def _connect(self) -> None:
        """构造 WebSocket URL 并通过 connect factory 建立连接。"""
        url = build_pywebio_websocket_url(self.base_url)
        self._transport = await self._connect_factory(url)
        self.transport_available = True
        self.connection_state = CONNECTION_CONNECTED

    async def _close_transport(self) -> None:
        """关闭当前 WebSocket transport，允许重复调用。"""
        if self._transport is not None:
            try:
                await self._transport.close()
            except Exception:
                pass
            self._transport = None
        self.transport_available = False

    async def _recv_message(self, timeout: float | None = None) -> dict[str, Any] | None:
        """唯一调用 transport recv() 的入口，解析 JSON 并应用页面状态。

        Args:
            timeout: 接收超时秒数，None 表示不设超时。

        Returns:
            解析后的消息 dict，超时或非 JSON 时返回 None。
        """
        try:
            raw = await asyncio.wait_for(self._transport.recv(), timeout=timeout)
        except asyncio.TimeoutError:
            await asyncio.sleep(0)
            return None
        if not isinstance(raw, str):
            raw = str(raw)
        try:
            message = json.loads(raw)
        except (json.JSONDecodeError, TypeError):
            self.last_transport_error = "invalid_pywebio_message"
            return None
        if not isinstance(message, dict):
            self.last_transport_error = "invalid_pywebio_message"
            return None
        session_changed = self.page_state.apply_message(message)
        if session_changed:
            self.nav_callbacks.clear()
            self.pin_nav_callback = None
        if should_reply_js_yield(message):
            await self._send_event(build_js_yield_event(message))
        return message

    async def _send_event(self, event: dict[str, Any]) -> None:
        """JSON 序列化后发送到当前 transport。

        Args:
            event: 待发送的事件 dict。
        """
        raw = json.dumps(event)
        await self._transport.send(raw)

    async def _drain_until(
        self, predicate, timeout: float
    ) -> dict[str, Any] | None:
        """在截止时间前循环调用 _recv_message()，直到 predicate 返回真或超时。

        Args:
            predicate: 接收消息列表（每条是解析后的 dict），返回 True 时停止。
            timeout: 总超时秒数。

        Returns:
            predicate 满足时的最后一条消息，超时时返回 None。
        """
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        messages: list[dict[str, Any]] = []
        last_message: dict[str, Any] | None = None
        while loop.time() < deadline:
            remaining = deadline - loop.time()
            if remaining <= 0:
                break
            message = await self._recv_message(timeout=min(remaining, 0.5))
            if message is not None:
                messages.append(message)
                last_message = message
            if predicate(messages):
                return last_message
        return None

    async def _load_manage_catalog(self) -> list[str]:
        """临时连接 manage app 并读取 ALAS 配置目录。"""
        transport = None
        state = PyWebIOPageState()
        try:
            url = build_pywebio_websocket_url(self.base_url, app_name="manage")
            transport = await self._connect_factory(url)
            loop = asyncio.get_running_loop()
            deadline = loop.time() + self.bootstrap_drain_timeout
            while loop.time() < deadline:
                try:
                    raw = await asyncio.wait_for(transport.recv(), timeout=min(deadline - loop.time(), 0.5))
                except asyncio.TimeoutError:
                    break
                message = json.loads(raw if isinstance(raw, str) else str(raw))
                if not isinstance(message, dict):
                    continue
                state.apply_message(message)
                if should_reply_js_yield(message):
                    await transport.send(json.dumps(build_js_yield_event(message)))
            result = extract_manage_table_configs(state)
            self.manage_catalog_error = ""
            self.scan_errors.pop("manage_catalog_error", None)
            return result
        except Exception as exc:
            self.manage_catalog_error = str(exc)
            self.scan_errors["manage_catalog_error"] = self.manage_catalog_error
            return []
        finally:
            if transport is not None:
                try:
                    await transport.close()
                except Exception as exc:
                    self.manage_catalog_error = self.manage_catalog_error or str(exc)
                    self.scan_errors["manage_catalog_error"] = self.manage_catalog_error

    async def _bootstrap(self) -> None:
        """连接后从初始页面消息提取配置列表与导航 callback。

        优先从 app=manage 临时连接读取 ALAS 配置目录，
        manage 获取失败或为空时 fallback 到 index 页面 alas-instance-* scope。
        配置列表为空时进入 degraded 状态。
        """
        self.page_state = PyWebIOPageState()
        self.nav_callbacks.clear()
        self.pin_nav_callback = ""
        self.configs = []
        self.ready = False
        self.scan_errors.clear()

        manage_configs = await self._load_manage_catalog()
        await self._drain_until(lambda _msgs: False, timeout=self.bootstrap_drain_timeout)
        index_configs = extract_instance_names(self.page_state)
        self.nav_callbacks = extract_instance_nav_callbacks(self.page_state)

        if self.page_state.pin_onchange_callbacks:
            self.pin_nav_callback = self.page_state.pin_onchange_callbacks[-1]

        self.configs = manage_configs or index_configs
        self.catalog_source = "manage" if manage_configs else "index_fallback" if index_configs else "empty"

        if not self.configs:
            self.connection_state = CONNECTION_DEGRADED
            self.scan_errors["config_catalog_empty"] = "no_alas_manage_or_instance_configs"
            self.bootstrapped = True
            return

        self.ready = True
        self.bootstrapped = True
        self.connection_state = CONNECTION_CONNECTED
        if self._can_use_current_page_for_config(self.configs[0]):
            status = extract_config_status(self.page_state, 0)
            if status != "disconnected":
                self.statuses[self.configs[0]] = status

    async def _scan_config(self, config_name: str) -> None:
        """扫描单个配置：发送导航事件，drain 到状态输出或超时，更新状态。

        Args:
            config_name: 要扫描的配置名称。
        """
        boundary = self.page_state.output_sequence

        nav = self.nav_callbacks.get(config_name)
        if nav:
            callback_id, value = nav
            await self._send_event(build_buttons_callback_event(callback_id, value))
        elif self.pin_nav_callback:
            await self._send_event(build_pin_callback_event(self.pin_nav_callback, config_name))
        elif self._can_use_current_page_for_config(config_name):
            status = extract_config_status(self.page_state, 0)
            if status != "disconnected":
                self.statuses[config_name] = status
                self._reconcile_control_state(config_name, status)
            return
        else:
            self.scan_errors[config_name] = "no_nav_callback"
            return

        def has_status(_msgs: list[dict[str, Any]]) -> bool:
            return _has_header_status_after(self.page_state, boundary)

        await self._drain_until(has_status, timeout=self.scan_drain_timeout)

        status = extract_config_status(self.page_state, boundary)
        self.statuses[config_name] = status
        self._reconcile_control_state(config_name, status)

    async def _scan_next_config(self) -> None:
        """按 configs 顺序轮转扫描下一个配置，更新 last_scan_config。"""
        if not self.configs:
            return

        if not self.last_scan_config or self.last_scan_config not in self.configs:
            self.last_scan_config = self.configs[0]
        else:
            idx = self.configs.index(self.last_scan_config)
            next_idx = (idx + 1) % len(self.configs)
            self.last_scan_config = self.configs[next_idx]

        await self._scan_config(self.last_scan_config)

    async def _execute_control(self, command: AlasControlCommand) -> None:
        """执行控制命令：重新校验权限，扫描目标配置定位按钮，发送 callback。

        Args:
            command: 待执行的控制命令。
        """
        error = validate_control_permission(command)
        if error:
            self._set_control_error(command.config_name, error)
            self._remove_pending_control(command)
            return

        self._active_control_targets.add(command.config_name)

        try:
            self._remove_pending_control(command)
            boundary = self.page_state.output_sequence
            current_page_result = None
            if self._can_use_current_page_for_config(command.config_name):
                current_page_result = find_button_action(self.page_state, 0, command.action)
            if current_page_result is None:
                try:
                    await self._scan_config(command.config_name)
                except Exception:
                    self._set_control_error(command.config_name, "no_nav_callback")
                    return

            result = current_page_result or find_button_action(self.page_state, boundary, command.action)
            if result is None:
                self._set_control_error(command.config_name, "button_not_found")
                self._remove_pending_control(command)
                return

            callback_id, value = result

            try:
                await self._send_event(build_buttons_callback_event(callback_id, value))
            except Exception:
                self._set_control_error(command.config_name, "send_failed")
                return

            self._remove_pending_control(command)
        finally:
            self._active_control_targets.discard(command.config_name)

    def _put_control_front(self, command: AlasControlCommand) -> None:
        """发送失败时把命令放回控制队列头。

        Args:
            command: 需要重新入队的控制命令。
        """
        self._pending_controls.insert(0, command)

    def _remove_pending_control(self, command: AlasControlCommand) -> None:
        """从 pending_controls 中移除已处理的命令。

        Args:
            command: 已处理的控制命令。
        """
        try:
            self._pending_controls.remove(command)
        except ValueError:
            pass

    async def _process_one_cycle(self) -> None:
        """处理一个主循环周期：优先执行控制命令，否则轮询。"""
        if self._pending_controls:
            command = self._pending_controls.pop(0)
            await self._execute_control(command)
            return

        if self.poll_mode == "round_robin":
            await self._scan_next_config()
        elif self.poll_mode == "full_scan":
            await self._full_scan()
        else:
            await self._scan_next_config()

    async def _full_scan(self) -> None:
        """串行扫描所有配置，完成后设置 initial_scan_completed=True。"""
        for config_name in self.configs:
            await self._scan_config(config_name)
        self.initial_scan_completed = True

    async def start(self) -> None:
        """启动 ALAS WebSocket manager 主循环。"""
        if self._main_task and not self._main_task.done():
            return
        self.connection_state = CONNECTION_CONNECTING
        self._main_task = asyncio.create_task(self._run_loop())

    async def _pause_after_failure(self, error_code: str) -> None:
        """关闭 transport，设置 paused 状态，等待恢复间隔后返回。

        Args:
            error_code: 触发暂停的错误描述。
        """
        await self._close_transport()
        self.connection_state = CONNECTION_PAUSED
        self.last_transport_error = error_code
        await asyncio.sleep(self.pause_duration)

    async def _run_loop(self) -> None:
        """串行执行连接、bootstrap、扫描、控制和恢复的主循环。

        主循环不并发 recv：每个周期串行执行一次 _process_one_cycle()，
        然后等待 poll_interval。连接异常在内部捕获处理，不产生未处理 task exception。
        """
        try:
            while True:
                if not self.transport_available:
                    if self.failure_count >= FAILURE_THRESHOLD:
                        await self._pause_after_failure("failure_threshold")

                    self.connection_state = CONNECTION_CONNECTING
                    try:
                        await self._connect()
                        await self._bootstrap()
                        await self._full_scan()
                        self.failure_count = 0
                    except (ConnectionClosed, OSError, TimeoutError, asyncio.TimeoutError) as e:
                        self.failure_count += 1
                        self.last_transport_error = str(e)
                        self.transport_available = False
                        await self._close_transport()
                        continue
                    except Exception as e:
                        self.failure_count += 1
                        self.last_transport_error = str(e)
                        self.transport_available = False
                        await self._close_transport()
                        continue

                try:
                    await self._process_one_cycle()
                    await asyncio.sleep(self.poll_interval)
                except (ConnectionClosed, OSError, TimeoutError, asyncio.TimeoutError) as e:
                    self.failure_count += 1
                    self.last_transport_error = str(e)
                    self.transport_available = False
                    await self._close_transport()
                except Exception as e:
                    self.failure_count += 1
                    self.last_transport_error = str(e)
                    self.transport_available = False
                    await self._close_transport()
        except asyncio.CancelledError:
            self.connection_state = CONNECTION_STOPPED
            self.transport_available = False
            await self._close_transport()
            raise


def should_reply_js_yield(message: dict[str, Any]) -> bool:
    """判断 PyWebIO run_script 消息是否需要 js_yield 响应。"""
    if message.get("command") != "run_script":
        return False
    spec = message.get("spec") or {}
    return bool(spec.get("eval")) and bool(message.get("task_id"))


def build_js_yield_event(message: dict[str, Any]) -> dict[str, Any]:
    """构造 PyWebIO js_yield 响应事件。"""
    return {
        "event": "js_yield",
        "task_id": message.get("task_id"),
        "data": None,
    }
