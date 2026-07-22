#!/usr/bin/env python3
# -_- coding: utf-8 -_-

"""ScrcpyGate 内置 ALAS PyWebIO WebSocket 通讯能力。"""

from dataclasses import dataclass
from typing import Any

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


def build_pywebio_websocket_url(base_url: str) -> str:
    """根据 ALAS Runtime HTTP(S) URL 构造 PyWebIO WebSocket URL。"""
    if base_url.startswith(("ws://", "wss://")):
        raise ValueError("ALAS Runtime URL must use http or https")
    return websocket_target_url(base_url, "", [("app", "index"), ("session", "NEW")])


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
