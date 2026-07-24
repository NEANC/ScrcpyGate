import asyncio
import json
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlparse
from urllib.request import Request, build_opener, ProxyHandler

from . import storage
from .alas_embed import resolve_base_url
from .alas_websocket import AlasWebSocketManager, AlasWebSocketPermission

API_PREFIX = "/api/gyre"
VALID_BACKEND_MODES = {"overlay", "websocket"}

_manager: "AlasWebSocketManager | None" = None
_test_manager: "AlasWebSocketManager | None" = None
_manager_loop: "asyncio.AbstractEventLoop | None" = None


def _settings(include_token: bool = False) -> dict:
    data = storage.get_settings()
    legacy_config = data.get("alas_current_config") or "alas"
    result = {
        "enabled": data.get("alas_enabled", "false").lower() in ("1", "true", "yes", "on"),
        "base_url": (data.get("alas_base_url") or "http://127.0.0.1:22267").rstrip("/"),
        # Legacy fallback for old deployments that only had one ALAS config.
        # New UI paths use explicit per-user bindings instead.
        "current_config": legacy_config,
        "token_set": bool(data.get("alas_token")),
        "backend_mode": data.get("alas_backend_mode") or "overlay",
    }
    if include_token:
        result["token"] = data.get("alas_token", "")
    return result


def backend_mode() -> str:
    """返回当前 ALAS 后端模式：overlay 或 websocket。"""
    mode = storage.get_setting("alas_backend_mode") or "overlay"
    return mode if mode in VALID_BACKEND_MODES else "overlay"


def configured() -> bool:
    """返回当前 ALAS 后端是否具备基础连接配置。"""
    settings = _settings(False)
    if not settings.get("enabled"):
        return False
    if backend_mode() == "websocket":
        raw = (settings.get("base_url") or "").strip()
        if not raw:
            return False
        try:
            parsed = urlparse(raw)
        except Exception:
            return False
        return parsed.scheme in ("http", "https") and bool(parsed.netloc)
    return bool(settings.get("token_set"))


def public_settings() -> dict:
    result = _settings(False)
    result.pop("current_config", None)
    return result


def legacy_config_name() -> str:
    return _settings(False).get("current_config") or "alas"


def save_settings(payload: dict) -> None:
    """保存 ALAS 设置，backend_mode 变化时停止旧 WebSocket manager。"""
    old_base_url = storage.get_setting("alas_base_url") or "http://127.0.0.1:22267"
    old_backend_mode = backend_mode()
    target_backend_mode = old_backend_mode
    if "backend_mode" in payload:
        raw_mode = (payload.get("backend_mode") or "").strip().lower()
        if not raw_mode or raw_mode not in VALID_BACKEND_MODES:
            raise ValueError("invalid backend_mode")
        target_backend_mode = raw_mode

    if "enabled" in payload:
        storage.set_setting("alas_enabled", "true" if payload.get("enabled") else "false")
    if payload.get("base_url") is not None:
        raw = str(payload.get("base_url") or "").strip().rstrip("/") or "http://127.0.0.1:22267"
        if target_backend_mode == "websocket":
            parsed = urlparse(raw)
            if parsed.scheme not in ("http", "https") or not parsed.netloc:
                raise ValueError("invalid websocket base_url: must be http:// or https:// with host")
            storage.set_setting("alas_base_url", raw)
        else:
            storage.set_setting("alas_base_url", resolve_base_url(raw))
    raw_default_config = payload.get("default_config", payload.get("current_config"))
    if raw_default_config is not None:
        config = sanitize_config_name(raw_default_config)
        storage.set_setting("alas_current_config", config)
    if payload.get("clear_token"):
        storage.set_setting("alas_token", "")
    elif str(payload.get("api_token") or "").strip():
        token = str(payload.get("api_token") or "").strip()
        if len(token) > 512 or any(ch in token for ch in "\r\n\t "):
            raise ValueError("invalid ALAS token")
        storage.set_setting("alas_token", token)
    if "backend_mode" in payload:
        storage.set_setting("alas_backend_mode", target_backend_mode)

    new_base_url = storage.get_setting("alas_base_url") or "http://127.0.0.1:22267"
    new_backend_mode = backend_mode()

    if _should_stop_manager(old_base_url, old_backend_mode, new_base_url, new_backend_mode):
        _stop_manager_sync()


def sanitize_config_name(value: object) -> str:
    name = str(value or "").strip()
    if name.endswith(".json"):
        name = name[:-5]
    invalid = set('/\\:*?"<>|')
    if not name or name in (".", "..") or any(ch in invalid for ch in name) or "/" in name or "\\" in name or name.startswith("template") or len(name) > 120:
        raise ValueError("invalid config name")
    return name


def _get_manager() -> "AlasWebSocketManager | None":
    """返回当前活跃的 WebSocket manager，优先返回测试钩子。"""
    global _test_manager, _manager
    if _test_manager is not None:
        return _test_manager
    return _manager


async def ensure_manager() -> "AlasWebSocketManager | None":
    """按当前设置确保 WebSocket manager 已创建并启动。"""
    global _manager, _manager_loop
    mode = backend_mode()
    settings = _settings()
    if mode != "websocket" or not configured():
        return None
    if _test_manager is not None:
        return _test_manager
    base_url = settings["base_url"]
    if _manager is not None and getattr(_manager, "base_url", "").rstrip("/") == base_url.rstrip("/"):
        return _manager
    if _manager is not None:
        await _manager.stop()
        _manager = None
    _manager_loop = asyncio.get_running_loop()
    _manager = AlasWebSocketManager(base_url=base_url)
    await _manager.start()
    return _manager


async def init_manager() -> None:
    """由 lifespan startup 调用，根据当前设置创建并启动 WebSocket manager。"""
    await ensure_manager()


async def stop_manager() -> None:
    """由 lifespan shutdown 调用，停止 WebSocket manager 并清理全局状态。"""
    global _manager, _manager_loop, _test_manager
    mgr = _get_manager()
    if mgr is not None:
        await mgr.stop()
    _manager = None
    _test_manager = None
    _manager_loop = None


def _should_stop_manager(old_url: str, old_mode: str, new_url: str, new_mode: str) -> bool:
    """判断是否需要停止旧的 WebSocket manager。"""
    mgr = _get_manager()
    if mgr is None:
        return False
    if old_mode != "websocket" and new_mode != "websocket":
        return False
    if old_url.rstrip("/") != new_url.rstrip("/") or old_mode != new_mode:
        return True
    return False


def _stop_manager_sync() -> None:
    """同步停止当前 WebSocket manager，等待 stop 完成后才清理全局引用。"""
    global _manager, _test_manager, _manager_loop
    mgr = _get_manager()
    if mgr is None:
        return
    loop = _manager_loop
    if loop is not None and loop.is_running():
        # 通过已知的主事件循环调度 stop 并等待完成
        future = asyncio.run_coroutine_threadsafe(mgr.stop(), loop)
        try:
            future.result(timeout=5)
        except Exception:
            pass
    else:
        # 降级：尝试在当前线程获取或创建事件循环
        try:
            loop = asyncio.get_running_loop()
            # 在当前事件循环线程中，使用 run_coroutine_threadsafe 不合适，
            # 改用 create_task + run_until_complete 的组合
            future = asyncio.ensure_future(mgr.stop())
            if not loop.is_running():
                loop.run_until_complete(future)
        except RuntimeError:
            try:
                loop = asyncio.get_event_loop()
                if not loop.is_running():
                    loop.run_until_complete(mgr.stop())
            except RuntimeError:
                loop = asyncio.new_event_loop()
                loop.run_until_complete(mgr.stop())
                loop.close()
    _manager = None
    _test_manager = None
    _manager_loop = None


def request_api(path: str, method: str = "GET", params: dict | None = None, body: object | None = None, timeout: float = 3.0):
    settings = _settings(True)
    if not settings.get("enabled"):
        return None, 400, "ALAS control is disabled"
    if not settings.get("token"):
        return None, 400, "ALAS API token is not configured"
    url = settings["base_url"] + API_PREFIX + "/" + str(path or "").lstrip("/")
    if params:
        url += "?" + urlencode(params)
    data = None
    headers = {"X-Alas-Gyre-Token": settings["token"]}
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    elif method.upper() not in ("GET", "HEAD"):
        data = b""
    opener = build_opener(ProxyHandler({}))
    req = Request(url, data=data, method=method.upper(), headers=headers)
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return json.loads(raw) if raw else {}, resp.getcode(), None
    except HTTPError as exc:
        try:
            raw = exc.read().decode("utf-8", errors="replace")
            payload = json.loads(raw) if raw else {}
            err = payload.get("error") or payload.get("message") or f"ALAS API HTTP {exc.code}"
        except Exception:
            payload = None
            err = f"ALAS API HTTP {exc.code}"
        return payload, exc.code, err
    except (URLError, TimeoutError, OSError) as exc:
        return None, 502, f"ALAS API unreachable: {exc}"
    except json.JSONDecodeError:
        return None, 502, "ALAS API returned invalid JSON"


def status(include_configs: bool = False) -> dict:
    return status_for_config(_settings(True).get("current_config") or "alas", include_configs=include_configs)


def list_configs() -> dict:
    """Return the Runtime config catalog without also querying a config status."""
    if backend_mode() == "websocket":
        mgr = _get_manager()
        if mgr is None:
            return {"ok": False, "configs": [], "runtime_configs": [], "backend_mode": "websocket", "error": "WebSocket manager not available"}
        snapshot = mgr.get_snapshot()
        configs = list(snapshot.get("configs", []))
        return {"ok": True, "configs": configs, "runtime_configs": configs, "backend_mode": "websocket"}
    payload, _, err = request_api("configs", timeout=2.0)
    if err:
        return {"ok": False, "configs": [], "error": err}
    if not isinstance(payload, dict) or not isinstance(payload.get("configs"), list):
        return {"ok": False, "configs": [], "error": "ALAS API returned an invalid config catalog"}
    configs: list[str] = []
    for item in payload["configs"]:
        if not isinstance(item, str):
            continue
        name = item.strip()
        if name and name not in configs:
            configs.append(name)
    return {"ok": True, "configs": configs}


def status_for_config(config_name: str, include_configs: bool = False) -> dict:
    settings = _settings(True)
    config_name = sanitize_config_name(config_name or settings.get("current_config") or "alas")
    mode = settings.get("backend_mode") or "overlay"
    result = {
        "ok": True,
        "settings": public_settings(),
        "configured": configured(),
        "status": "disabled" if not settings.get("enabled") else "disconnected",
        "task": "",
        "config": config_name,
        "configs": [config_name],
    }
    if mode == "websocket":
        return _websocket_status_for_config(result, settings, config_name, include_configs)
    if not settings.get("enabled"):
        return result
    if not settings.get("token_set"):
        result.update({"ok": False, "error": "ALAS API token is not configured"})
        return result
    if include_configs:
        payload, _, err = request_api("configs", timeout=2.0)
        if err:
            result.update({"ok": False, "error": err})
        elif isinstance(payload, dict) and isinstance(payload.get("configs"), list):
            result["configs"] = [str(item) for item in payload["configs"] if str(item)]
    payload, _, err = request_api("status", params={"config": config_name}, timeout=2.0)
    if err:
        result.update({"ok": False, "error": err})
        return result
    if isinstance(payload, dict):
        result["status"] = str(payload.get("status") or "disconnected")
        result["task"] = str(payload.get("task") or "")
        result["config"] = str(payload.get("config") or config_name)
    return result


def _websocket_status_for_config(result: dict, settings: dict, config_name: str, include_configs: bool) -> dict:
    """WebSocket 模式下从 manager snapshot 读取配置状态。"""
    if not settings.get("enabled"):
        return result
    mgr = _get_manager()
    if mgr is None:
        result.update({"ok": False, "status": "disconnected", "error": "WebSocket manager not available"})
        return result
    snapshot = mgr.get_snapshot()
    statuses = snapshot.get("statuses", {})
    tasks = snapshot.get("tasks", {})
    control_errors = snapshot.get("control_errors", {})
    control_states = snapshot.get("control_states", {})
    manager_configs = snapshot.get("configs", [])
    error = str(control_errors.get(config_name) or "")
    if error:
        result.update({"status": "error", "error": error})
    elif config_name in control_states:
        result.update({"status": str(control_states.get(config_name) or "scanning"), "error": ""})
    else:
        result["status"] = statuses.get(config_name, "scanning")
        result.setdefault("error", "")
    result["task"] = tasks.get(config_name, "")
    configs_list = list(manager_configs)
    if config_name not in configs_list:
        configs_list.append(config_name)
    result["configs"] = configs_list
    return result


def control(action: str) -> dict:
    current = _settings(True).get("current_config") or "alas"
    return control_for_config(action, current)


def control_for_config(action: str, config_name: str) -> dict:
    current = sanitize_config_name(config_name)
    if action == "toggle":
        current_status = status_for_config(current, False).get("status")
        action = "stop" if current_status == "running" else "restart"
    if action == "restart":
        payload, code, err = request_api("restart", method="POST", params={"config": current}, timeout=8.0)
        if err and code == 404:
            request_api("stop", method="POST", params={"config": current}, timeout=5.0)
            payload, code, err = request_api("start", method="POST", params={"config": current}, timeout=8.0)
    else:
        payload, code, err = request_api(action, method="POST", params={"config": current}, timeout=8.0)
    if err:
        return {"ok": False, "error": err, "status_code": code}
    return {"ok": True, "action": action, "config": current, "result": payload, "alas": status_for_config(current, False)}


def control_for_config_with_permission(action: str, config_name: str, permission: dict) -> dict:
    """根据权限上下文控制 ALAS 配置。

    WebSocket 模式：toggle 转换为 start/stop（不执行 restart），通过 manager post_action() 提交。
    Overlay 模式：沿用原有 control_for_config() 路径。
    """
    mode = backend_mode()
    if mode == "websocket":
        current = sanitize_config_name(config_name)
        if action == "toggle":
            current_status = status_for_config(current, False).get("status")
            action = "stop" if current_status == "running" else "start"
        mgr = _get_manager()
        if mgr is None:
            return {"ok": False, "error": "WebSocket manager not available", "config": current}
        ws_perm = AlasWebSocketPermission(
            config_name=permission.get("config_name", current),
            can_run=bool(permission.get("can_run", False)),
            can_edit=bool(permission.get("can_edit", False)),
            is_admin=bool(permission.get("is_admin", False)),
        )
        loop = _manager_loop
        if loop is not None and loop.is_running():
            future = asyncio.run_coroutine_threadsafe(mgr.post_action(current, action, ws_perm), loop)
        else:
            # 降级：尝试在当前线程获取事件循环（测试或非标准调用路径）
            try:
                loop = asyncio.get_event_loop()
            except RuntimeError:
                loop = asyncio.new_event_loop()
                asyncio.set_event_loop(loop)
            future = asyncio.run_coroutine_threadsafe(mgr.post_action(current, action, ws_perm), loop)
        try:
            success = future.result(timeout=5)
        except Exception:
            success = False
        snapshot = mgr.get_snapshot() if success else {}
        control_states = snapshot.get("control_states", {}) if isinstance(snapshot, dict) else {}
        last_actions = snapshot.get("last_requested_actions", {}) if isinstance(snapshot, dict) else {}
        actual_action = str(last_actions.get(current) or action)
        pending_status = str(control_states.get(current) or ("starting" if actual_action == "start" else "stopping"))
        alas_status = status_for_config(current, False) if success else {"ok": False, "status": "error", "config": current}
        return {
            "ok": success,
            "action": actual_action,
            "config": current,
            "queued": success,
            "pending_status": pending_status if success else "",
            "alas": alas_status,
        }
    return control_for_config(action, config_name)


def get_config(config_name: str | None = None) -> dict:
    if backend_mode() == "websocket":
        return {
            "ok": False,
            "unsupported": True,
            "backend_mode": "websocket",
            "error": "WebSocket 模式暂不支持读取或编辑 ALAS 配置 JSON",
        }
    current = sanitize_config_name(config_name or _settings(True).get("current_config") or "alas")
    payload, code, err = request_api("config", params={"config": current}, timeout=4.0)
    if err:
        return {"ok": False, "error": err, "status_code": code}
    return {"ok": True, "config": current, "data": payload.get("data", payload) if isinstance(payload, dict) else payload}


def save_config(source: str, target: str, data: object, update_current: bool = True) -> dict:
    if backend_mode() == "websocket":
        return {
            "ok": False,
            "unsupported": True,
            "backend_mode": "websocket",
            "error": "WebSocket 模式暂不支持读取或编辑 ALAS 配置 JSON",
        }
    source = sanitize_config_name(source)
    target = sanitize_config_name(target)
    st = status_for_config(target, False).get("status")
    if st == "running":
        return {"ok": False, "error": "Stop ALAS before saving config", "status_code": 409}
    payload, code, err = request_api("config", method="PUT", params={"config": source, "target": target}, body={"data": data}, timeout=6.0)
    if err:
        return {"ok": False, "error": err, "status_code": code}
    if update_current:
        storage.set_setting("alas_current_config", target)
    return {"ok": True, "config": target, "result": payload, "alas": status_for_config(target, True)}
