"""Account-scoped external notifications using OnePush providers."""

from __future__ import annotations

import asyncio
import json
import logging
import time
from datetime import datetime, timezone
from urllib.parse import urlsplit

from .. import storage
from ..alas_secrets import decrypt_push_config, encrypt_push_config
from ..device_labels import public_device_label
from ..logging_config import log_event

log = logging.getLogger("webscrcpy.push")
SETTING = "push_onepush_config"
EVENTS = ("device_offline", "account_expiring", "account_expired")
VARIABLES = ("event", "username", "qq", "device", "title", "message", "expires_at", "days")
DEFAULT_TEMPLATE = {"user_id": "{qq}", "title": "{title}", "content": "{message}", "event": "{event}"}


def _valid_url_syntax(url: str) -> bool:
    try:
        if any(ord(char) < 32 or ord(char) == 127 for char in url):
            return False
        parsed = urlsplit(url)
        return (
            parsed.scheme in ("http", "https") and bool(parsed.hostname)
            and not parsed.username and not parsed.password and not parsed.fragment
            and (parsed.port is None or 1 <= parsed.port <= 65535)
        )
    except ValueError:
        return False


def validate_config(payload: dict) -> dict:
    provider = str(payload.get("provider") or "custom").strip()
    if provider not in ("custom", "gocqhttp"):
        raise ValueError("unsupported_provider")
    url = str(payload.get("url") or "").strip()
    if len(url) > 2048 or not _valid_url_syntax(url):
        raise ValueError("invalid_notification_url")
    if provider == "gocqhttp" and urlsplit(url).query:
        raise ValueError("invalid_notification_url")
    events = payload.get("events", [])
    if not isinstance(events, list) or any(event not in EVENTS for event in events):
        raise ValueError("invalid_notification_events")
    headers = payload.get("headers", {})
    if not isinstance(headers, dict) or len(headers) > 8 or any(
        not isinstance(key, str) or not isinstance(value, str) or not key.isascii()
        or not key.replace("-", "").isalnum() or len(key) > 80 or len(value) > 512
        or key.lower() in ("host", "content-length", "connection", "transfer-encoding", "proxy-authorization")
        or "\r" in value or "\n" in value
        for key, value in headers.items()
    ):
        raise ValueError("invalid_notification_headers")
    template = payload.get("template") or DEFAULT_TEMPLATE
    if not isinstance(template, dict) or len(json.dumps(template, ensure_ascii=False)) > 4096:
        raise ValueError("invalid_notification_template")
    method = str(payload.get("method") or "POST").upper()
    if method not in ("GET", "POST"):
        raise ValueError("invalid_notification_method")
    token = str(payload.get("token") or "")
    if len(token) > 512:
        raise ValueError("invalid_notification_token")
    return {
        "provider": provider,
        "url": url,
        "token": token,
        "headers": headers,
        "template": template,
        "method": method,
        "events": list(dict.fromkeys(events)),
        "enabled": payload.get("enabled") is True,
    }


def save_config(payload: dict) -> dict:
    previous = load_config()
    if previous and str(payload.get("provider") or "custom") == previous.get("provider"):
        payload = dict(payload)
        clear = payload.get("clear") if isinstance(payload.get("clear"), list) else []
        for key in ("url", "token", "headers", "template"):
            if not payload.get(key) and key not in clear:
                payload[key] = previous.get(key)
    config = validate_config(payload)
    storage.set_setting(SETTING, encrypt_push_config(json.dumps(config, ensure_ascii=False)))
    return public_config(config)


def load_config() -> dict | None:
    encrypted = storage.get_setting(SETTING)
    if not encrypted:
        return None
    clear = decrypt_push_config(encrypted)
    config = json.loads(clear)
    return config if isinstance(config, dict) else None


def test_samples() -> dict:
    # No real device names, user records or stored webhook secrets.
    return {
        "test": {"title": "ScrcpyGate", "message": "Test notification"},
        "device_offline": {"title": "[测试] 设备离线", "message": "Demo-01", "device": "Demo-01"},
        "account_expiring": {"title": "[测试] 账户即将到期", "message": "3 天 · 示例账户", "days": "3"},
        "account_expired": {"title": "[测试] 账户已到期", "message": "0 天 · 示例账户", "days": "0"},
    }


def public_config(config: dict | None = None) -> dict:
    config = config if config is not None else load_config()
    template = (config or {}).get("template") or DEFAULT_TEMPLATE
    return {
        "configured": bool(config),
        "provider": config.get("provider", "custom") if config else "custom",
        "enabled": bool(config and config.get("enabled")),
        "events": config.get("events", []) if config else [],
        "method": config.get("method", "POST") if config else "POST",
        "endpoint_host": urlsplit(config["url"]).hostname if config else "",
        "variables": VARIABLES,
        "samples": test_samples(),
        "uses_qq": bool(config and config.get("provider") == "gocqhttp") or _replace(template, {"qq": ""}) != template,
        "token_set": bool(config and config.get("token")),
        "headers_set": bool(config and config.get("headers")),
        "template_custom": bool(config and config.get("template") != DEFAULT_TEMPLATE),
        "template_set": bool(config and config.get("template")),
    }


def _replace(value, variables: dict[str, str]):
    if isinstance(value, dict):
        return {key: _replace(item, variables) for key, item in value.items()}
    if isinstance(value, list):
        return [_replace(item, variables) for item in value]
    if isinstance(value, str):
        for key, item in variables.items():
            value = value.replace("{" + key + "}", item)
    return value


def _send(config: dict, variables: dict[str, str]) -> None:
    """Preserve the legacy server's template rendering for the shared transport."""
    from workers.onepush.sender import send

    prepared = dict(config)
    if config["provider"] == "custom":
        prepared["template"] = _replace(config["template"], variables)
    send(prepared, variables)


def _enqueue(event_key: str, username: str, event: str, data: dict) -> None:
    with storage.db_connect() as conn:
        conn.execute(
            "INSERT OR IGNORE INTO push_deliveries(event_key,username,event,data_json,created_at) VALUES(?,?,?,?,?)",
            (event_key, username, event, json.dumps(data, ensure_ascii=False), int(time.time())),
        )
        conn.commit()


def queue_device_offline(device_id: str, device_name: str, incident: int) -> None:
    if not (config := load_config()) or not config.get("enabled") or "device_offline" not in config["events"]:
        return
    with storage.db_connect() as conn:
        users = conn.execute(
            "SELECT DISTINCT u.username FROM users u LEFT JOIN user_devices ud ON ud.username=u.username "
            "WHERE u.qq!='' AND u.enabled=1 AND (u.expires_at IS NULL OR u.expires_at>?) "
            "AND (u.role='admin' OR (ud.device_id=? AND ud.can_view=1))",
            (int(time.time()), device_id),
        ).fetchall()
        if not users:
            return
        device = conn.execute("SELECT address FROM devices WHERE id=?", (device_id,)).fetchone()
    name = public_device_label(device_name, address=device["address"] if device else "", device_id=device_id)
    for user in users:
        _enqueue(f"device_offline:{device_id}:{incident}:{user['username']}", user["username"],
                 "device_offline", {"device": name})


def queue_account_events() -> None:
    if not (config := load_config()) or not config.get("enabled"):
        return
    with storage.db_connect() as conn:
        users = conn.execute(
            "SELECT username,qq,expires_at,enabled,role FROM users "
            "WHERE qq!='' AND enabled=1 AND expires_at IS NOT NULL"
        ).fetchall()
    for user in users:
        payload = storage.user_expiration_payload(user)
        state = payload.get("expiration_state")
        event = f"account_{state}"
        if event not in config["events"] or state not in ("expiring", "expired"):
            continue
        expires = int(user["expires_at"])
        days = max(0, (int(payload.get("remaining_seconds") or 0) + 86399) // 86400)
        _enqueue(f"{event}:{user['username']}:{expires}", user["username"], event,
                 {"expires_at": expires, "days": days})


def deliver_pending() -> None:
    config = load_config()
    if not config or not config.get("enabled"):
        return
    now = int(time.time())
    with storage.db_connect() as conn:
        conn.execute("DELETE FROM push_deliveries WHERE created_at<? OR username NOT IN (SELECT username FROM users)",
                     (now - 90 * 86400,))
        rows = conn.execute(
            "SELECT p.*,u.qq,u.enabled,u.expires_at FROM push_deliveries p JOIN users u ON u.username=p.username "
            "WHERE p.state='pending' AND p.next_attempt_at<=? AND u.qq!='' ORDER BY p.id LIMIT 8", (now,),
        ).fetchall()
        conn.commit()
    for row in rows:
        event = row["event"]
        data = json.loads(row["data_json"])
        stale = (
            event not in config["events"]
            or not bool(row["enabled"])
            or (event.startswith("account_") and data.get("expires_at") != row["expires_at"])
            or (event == "account_expiring" and now >= int(data.get("expires_at") or 0))
            or (event == "device_offline" and (
                now - row["created_at"] > 3600
                or (row["expires_at"] is not None and row["expires_at"] <= now)
            ))
        )
        if stale:
            with storage.db_connect() as conn:
                conn.execute("UPDATE push_deliveries SET state='skipped' WHERE id=?", (row["id"],))
                conn.commit()
            continue
        title = {"device_offline": "设备离线", "account_expiring": "账户即将到期", "account_expired": "账户已到期"}[event]
        expires_at = (
            datetime.fromtimestamp(int(data["expires_at"]), tz=timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
            if data.get("expires_at") else ""
        )
        # A pending alert can have been queued by an older version.
        if event == "device_offline" and data.get("device"):
            data["device"] = public_device_label(data["device"])
        message = data.get("device", "") if event == "device_offline" else f"{data.get('days', 0)} 天 · {expires_at}"
        variables = {key: str(value) for key, value in {
            "event": event, "username": row["username"], "qq": row["qq"],
            "device": data.get("device", ""), "title": title, "message": message,
            "expires_at": expires_at, "days": data.get("days", ""),
        }.items()}
        try:
            _send(config, variables)
            state, next_at = "sent", 0
        except (ValueError, OSError, RuntimeError, ImportError) as exc:
            state = "failed" if row["attempts"] >= 5 else "pending"
            next_at = now + min(3600, 60 * 2 ** min(row["attempts"], 6))
            log_event(log, "PUSH_SEND_FAILED", level=logging.WARNING, error_type=type(exc).__name__, event=event)
        with storage.db_connect() as conn:
            conn.execute(
                "UPDATE push_deliveries SET state=?,attempts=attempts+1,next_attempt_at=? WHERE id=?",
                (state, next_at, row["id"]),
            )
            conn.commit()


def recent_deliveries() -> list[dict]:
    with storage.db_connect() as conn:
        rows = conn.execute(
            "SELECT username,event,state,attempts,created_at,next_attempt_at FROM push_deliveries ORDER BY id DESC LIMIT 20"
        ).fetchall()
    return [dict(row) for row in rows]


async def push_loop() -> None:
    while True:
        try:
            await asyncio.to_thread(queue_account_events)
            await asyncio.to_thread(deliver_pending)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log_event(log, "PUSH_SWEEP_FAILED", level=logging.WARNING, error_type=type(exc).__name__)
        await asyncio.sleep(60)
