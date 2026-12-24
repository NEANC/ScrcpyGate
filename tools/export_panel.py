"""Freeze the current branch's native ALAS UI for the Go binary, without a Python runtime."""

import argparse
import json
from pathlib import Path

from app import alas, alas_embed_content, alas_visibility, i18n


def assets():
    """Export only public UI strings, styles and scripts. Keep session values as placeholders."""
    for locale in ("zh-CN", "en-US"):
        token = i18n.set_current_locale(locale)
        try:
            full = i18n.browser_payload_json()
            ui = json.loads(full)
            ui["messages"] = {k: ui["messages"][k] for k in ("meta", "common", "alas")}
            small = json.dumps(ui, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
            shell = alas_embed_content.embed_shell_html("SG_TITLE", "SG_URL", "SG_MESSAGE")
            yield f"shell-{locale}.html", shell.replace(full, small)
        finally:
            i18n.reset_current_locale(token)
    child = alas_embed_content.filter_user_html(
        "<head></head>", "SG_CONFIG", "SG_DEVICE", gateway_context="SG_CONTEXT",
        hidden_matches=[{"key": "SG_KEY", "match": "SG_MATCH"}],
    )
    child = child.split("</head>", 1)[0].removeprefix("<head>")
    child = child.replace('[{"key": "SG_KEY", "match": "SG_MATCH"}]', "SG_FEATURES")
    assert "SG_FEATURES" in child
    yield "child.html", child
    groups = alas.feature_switches()
    features = {
        "hardcoded": True, "groups": groups, "total": sum(g["total"] for g in groups),
        "enabled_count": sum(g["enabled_count"] for g in groups),
    }
    yield "features.json", json.dumps(features, ensure_ascii=False, separators=(",", ":"))
    yield "hidden.json", json.dumps(alas.hidden_feature_targets(), ensure_ascii=False, indent=2)
    yield "visibility.json", json.dumps(alas_visibility.visibility_snapshot(), ensure_ascii=False, indent=2)


def main():
    """Regenerate assets or fail if the checked-in copy drifted."""
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    check = parser.parse_args().check
    dest = Path(__file__).resolve().parents[1] / "server/internal/alas/panel"
    dest.mkdir(exist_ok=True)
    for name, value in assets():
        path = dest / name
        value = "\n".join(line.rstrip() for line in value.strip().splitlines()) + "\n"
        if check:
            if value != path.read_text(encoding="utf-8"):
                raise SystemExit(f"Refresh {name} with python -m tools.export_panel")
        else:
            path.write_text(value, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
