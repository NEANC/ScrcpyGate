"""Entrypoint for an existing ALAS interpreter. Initialization never starts ALAS."""
import argparse
import json
import os
from pathlib import Path
import runpy
import secrets
import sys

HERE = Path(__file__).resolve().parent
CONFIG = HERE / "config.json"


def main():
    """Keep configuration beside the launcher and load ALAS only on an explicit start."""
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("init", "start"))
    parser.add_argument("root", type=Path, nargs="?")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=22267)
    args = parser.parse_args()
    if args.action == "init":
        if not args.root or not (args.root / "gui.py").is_file() or not 0 < args.port < 65536:
            parser.error("Specify a valid ALAS directory and port")
        settings = dict(root=str(args.root.resolve()), host=args.host, port=args.port,
                        api_token=secrets.token_urlsafe(36))
        with os.fdopen(os.open(CONFIG, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w", encoding="utf8") as f:
            json.dump(settings, f, indent=2)
        print(f"Open {CONFIG} locally to read api_token. ALAS has not been started.")
        return
    settings = json.loads(CONFIG.read_text(encoding="utf8"))
    root = Path(settings["root"]).resolve(strict=True)
    os.chdir(root)
    os.environ["ALAS_ROOT"] = str(root)
    sys.path.insert(0, str(HERE / "overlay"))
    from scrcpygate_runtime import install
    install(CONFIG)
    sys.path.insert(0, str(root))
    sys.argv = [str(root / "gui.py"), "--host", settings["host"], "--port", str(settings["port"])]
    runpy.run_path(sys.argv[0], run_name="__main__")


if __name__ == "__main__":
    main()
