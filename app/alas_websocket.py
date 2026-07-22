#!/usr/bin/env python3
# -_- coding: utf-8 -_-

"""ScrcpyGate 内置 ALAS PyWebIO WebSocket 通讯能力。"""

from dataclasses import dataclass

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
