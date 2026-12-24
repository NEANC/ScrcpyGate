"""Keep the public Go runtime editor schema in sync with the Python reference."""

import argparse
import json
from pathlib import Path

from app import runtime_settings as runtime


def main():
    """Export declared rules only, without local environment or saved settings."""
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    dest = Path(__file__).resolve().parents[1] / "server/internal/config/runtime.json"
    fields = []
    for name, (group, zh, en, rule) in runtime.FIELDS.items():
        default = runtime.BASE[name]
        area = next(area for area, groups in runtime.PAGE_GROUPS.items() if group in groups)
        fields.append(dict(name=name, group=group, area=area, kind=type(default).__name__,
                           zh=zh, en=en, default=default, rule=rule))
    value = json.dumps(fields, ensure_ascii=False, indent=2) + "\n"
    if args.check:
        if value != dest.read_text(encoding="utf-8"):
            raise SystemExit("Refresh runtime.json with python -m tools.export_runtime")
    else:
        dest.write_text(value, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
