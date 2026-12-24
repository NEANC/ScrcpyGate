"""Linux host-only helper. No installation or scanning at import/startup."""
from __future__ import annotations

import argparse
import hashlib
import http.client
import ipaddress
import json
import os
from contextlib import contextmanager
from pathlib import Path
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time

BUNDLE = Path(__file__).resolve().parents[1] / "server/internal/alas/bundle/overlay"
VERSION = "1.0.0"
FILES = {
    "sitecustomize.py": "afb1b967de2041abb29d94b1142b0f4a9a72d0b14927cf2d590b25ba73e1c18e",
    "scrcpygate_runtime.py": "4131c95fd47fba257f7d2e4af05d5dbf9fdc9e3fd62538f32f9d789f2095ade5",
}
ROOT_FILES = ("gui.py", "alas.py", "module/webui/app.py")
SKIP = {"node_modules", "venv", "backups", "backup", "__pycache__", "log", "logs", "proc", "sys", "dev"}


def valid(root):
    return all((root / item).is_file() for item in ROOT_FILES)


def processes():
    for proc in Path("/proc").glob("[0-9]*"):
        try:
            args = (proc / "cmdline").read_bytes().split(b"\0")[:5]
            for arg in args:
                if arg.split(b"/")[-1] == b"gui.py":
                    path = Path(os.fsdecode(arg))
                    yield (path if path.is_absolute() else (proc / "cwd").resolve() / path).resolve().parent
        except OSError:
            continue


def containers():
    if not shutil.which("docker"):
        return []
    try:
        ids = subprocess.check_output(["docker", "ps", "-aq"], timeout=3, stderr=subprocess.DEVNULL).split()[:100]
        if ids:
            return json.loads(subprocess.check_output(["docker", "inspect", *ids], timeout=4, stderr=subprocess.DEVNULL))
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return []


def discover(paths):
    found = {}
    for root in processes():
        if valid(root):
            found[root] = "process"
    for info in containers():
        for mount in info.get("Mounts", []):
            root = Path(mount["Source"]).resolve()
            if valid(root):
                found[root] = "docker:" + info["Name"].lstrip("/")
    budget = 3000
    for parent in paths:
        parent = Path(parent).resolve()
        for current, dirs, files in os.walk(parent):
            budget -= 1
            if budget < 0:
                return found
            root = Path(current)
            if "gui.py" in files and valid(root):
                found.setdefault(root, "directory")
                dirs.clear()
            elif len(root.relative_to(parent).parts) >= 4:
                dirs.clear()
            else:
                dirs[:] = [d for d in dirs if not d.startswith(".") and d not in SKIP
                           and not (root / d).is_symlink() and not os.path.ismount(root / d)]
    return found


def probe(host, port, token=""):
    client = http.client.HTTPConnection(host, port, timeout=2)
    try:
        client.request("GET", "/api/gyre/health", headers={"X-Alas-Gyre-Token": token} if token else {})
        response = client.getresponse()
        if response.status in (401, 403):
            return "auth"
        data = json.loads(response.read(1024 * 1024))
        if response.status == 200 and isinstance(data, dict) and data.get("overlay") and data.get("ok"):
            return "managed" if token else "unprotected"
        return "other"
    except ConnectionRefusedError:
        return "absent"
    except (ValueError, http.client.HTTPException):
        return "other"
    except OSError:
        return "unreachable"
    finally:
        client.close()


def payload(name, source):
    """Verify the exact offline resource also embedded by the Go service."""
    data = ((source or BUNDLE) / name).read_bytes()
    if hashlib.sha256(data).hexdigest() != FILES[name]:
        raise ValueError("Overlay SHA-256 校验失败")
    return data


def prepare(args):
    dest = args.dest
    if dest.exists():
        read_config(args)
        return
    dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent) as folder:
        stage = Path(folder)
        (stage / "overlay").mkdir()
        for name in FILES:
            (stage / "overlay" / name).write_bytes(payload(name, args.source))
        (stage / "config.json").write_text(json.dumps({"api_token": secrets.token_urlsafe(36)}))
        (stage / "manifest.json").write_text(json.dumps(manifest(args)))
        stage.rename(dest)


def manifest(args):
    return dict(root=str(args.root), host=args.host, port=args.port, companion=VERSION, compose=args.service)


def read_config(args):
    dest = args.dest
    if dest.is_symlink() or dest.stat().st_uid != os.getuid() or dest.stat().st_mode & 0o077:
        raise ValueError("Runtime 目录必须为当前用户私有目录")
    if json.loads((dest / "manifest.json").read_text()) != manifest(args):
        raise ValueError("安装记录不匹配，请检查目录、端口和启动方式")
    for name in FILES:
        payload(name, dest / "overlay")
    token = json.loads((dest / "config.json").read_text())["api_token"]
    if not token:
        raise ValueError("Token 为空")
    return token


def identity(pid):
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        return fields[19] if fields[0] != "Z" else None
    except OSError:
        return None


def managed_pid(args):
    path = args.dest / "process.json"
    if path.exists():
        pid, started = json.loads(path.read_text())
        if pid > 1 and started and started == identity(pid) and os.fsencode(args.root / "gui.py") in Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0"):
            return pid
    return None


def python_for(args):
    if args.python:
        if args.python.is_file() and os.access(args.python, os.X_OK):
            return args.python.absolute()
        raise ValueError("Python 路径不可执行")
    for name in (".pixi/envs/default/bin/python", ".venv/bin/python", "venv/bin/python", "toolkit/python"):
        exe = args.root / name
        if exe.is_file() and os.access(exe, os.X_OK):
            return exe
    raise ValueError("未发现 ALAS 的 Python 环境，请指定 --python")


def compose(args, *command, override=True):
    cmd = ["docker", "compose", "-f", str(args.root / "docker-compose.yml")]
    if override:
        cmd.extend(["-f", str(args.dest / "compose.runtime.json")])
    return subprocess.run([*cmd, *command], cwd=args.root, check=True, stdout=subprocess.PIPE, timeout=45).stdout


def service_ids(args):
    return compose(args, "ps", "-aq", args.service, override=False).split()


def managed_containers(args):
    ids = service_ids(args)
    if not ids:
        return []
    info = json.loads(subprocess.check_output(["docker", "inspect", *ids], timeout=5))
    for item in info:
        if not any(m["Destination"] == "/opt/gyre" and m["Source"] == str(args.dest)
                   and not m["RW"] for m in item["Mounts"]):
            raise ValueError("发现非托管容器，请先手动处理")
    return info


def start(args):
    if args.service:
        # Standard upstream host-network compose only. Preserve the original file.
        managed_containers(args)
        model = json.loads(compose(args, "config", "--format", "json", override=False))
        service = model["services"][args.service]
        if service.get("network_mode") != "host" or service.get("entrypoint") or service.get("command"):
            raise ValueError("仅支持官方 host 网络 Compose 默认启动命令")
        overlay = {"services": {args.service: {
            "environment": {"PYTHONPATH": "/opt/gyre/overlay", "SCRCPYGATE_ALAS_CONFIG": "/opt/gyre/config.json"},
            "volumes": [str(args.dest) + ":/opt/gyre:ro"],
            "command": ["python", "gui.py", "--host", args.host, "--port", str(args.port)],
        }}}
        (args.dest / "compose.runtime.json").write_text(json.dumps(overlay))
        compose(args, "up", "-d", "--no-deps", "--no-build", "--pull", "never", args.service)
        return
    python = python_for(args)
    env = dict(os.environ, ALAS_ROOT=str(args.root), SCRCPYGATE_ALAS_CONFIG=str(args.dest / "config.json"),
               PYTHONPATH=str(args.dest / "overlay"), PATH=str(python.parent) + os.pathsep + os.environ["PATH"])
    env.pop("ALAS_GYRE_API_TOKEN", None)
    with (args.dest / "runtime.log").open("ab") as log:
        proc = subprocess.Popen([str(python), "-u", str(args.root / "gui.py"), "--host", args.host, "--port", str(args.port)],
            cwd=args.root, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
    (args.dest / "process.json").write_text(json.dumps([proc.pid, identity(proc.pid)]))
    return proc


def stop(args):
    read_config(args)
    if args.service:
        if (args.dest / "compose.runtime.json").is_file():
            for item in managed_containers(args):
                subprocess.run(["docker", "stop", item["Id"]], check=True, timeout=45)
                subprocess.run(["docker", "rm", item["Id"]], check=True, timeout=10)
        return
    pid = managed_pid(args)
    if pid:
        os.kill(pid, signal.SIGTERM)
        for _ in range(80):
            if not managed_pid(args):
                return
            time.sleep(.1)
        raise ValueError("服务仍在退出，未强制终止")


def resolve_port(args):
    if args.root:
        config = args.root / "config/deploy.yaml"
        if not args.port and config.is_file():
            match = re.search(r"(?m)^\s*WebuiPort:\s*(\d+)", config.read_text())
            if match:
                args.port = int(match[1])
    args.port = args.port or 22267
    if not 1 <= args.port <= 65535:
        raise ValueError("端口无效")


def detect(args):
    resolve_port(args)
    base = {"url": f"http://{args.host}:{args.port}"}
    if not args.root:
        found = discover(args.search or ["/opt", "/srv", "/data", Path.home(), "/home"])
        return dict(base, state="choose" if found else probe(args.host, args.port),
                    roots=[str(root) for root in list(found)[:10]])
    if not valid(args.root):
        return dict(base, state="missing")
    base["roots"] = [str(args.root)]
    if args.dest.exists():
        token = read_config(args)
        status = probe(args.host, args.port)
        if status == "auth":
            status = probe(args.host, args.port, token)
        if status != "absent":
            return dict(base, state=status)
    else:
        status = probe(args.host, args.port)
        if status != "absent":
            return dict(base, state=status)
    if args.root in processes():
        return dict(base, state="busy")
    for item in containers():
        if any(Path(m["Source"]).resolve() == args.root for m in item["Mounts"]):
            if item["State"]["Running"] or not args.service:
                return dict(base, state="busy")
    if args.service:
        if any(item["State"]["Running"] for item in managed_containers(args)):
            return dict(base, state="busy")
    else:
        python_for(args)
    return dict(base, state="stopped" if args.dest.exists() else "available")


@contextmanager
def exclusive(args):
    # Only the Linux deployment command needs the POSIX directory lock.
    import fcntl

    if not args.root:
        raise ValueError("请指定可信 ALAS 目录")
    fd = os.open(args.root, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


REQUIRED_STATE = {"install": "available", "start": "stopped", "link": "managed"}


def perform(args, action):
    with exclusive(args):
        status = detect(args)
        if status["state"] != REQUIRED_STATE[action]:
            return {"state": "interrupted"}
        if action == "install":
            prepare(args)
            return dict(status, state="stopped")
        if action == "link":
            return dict(status, token=read_config(args))
        token = read_config(args)
        proc = start(args)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if proc and proc.poll() is not None:
                break
            if probe(args.host, args.port, token) == "managed":
                break
            time.sleep(.25)
        else:
            stop(args)
            raise ValueError("启动超时，已停止本次实例")
        if proc and proc.poll() is not None:
            raise ValueError("ALAS 启动失败，请检查 runtime.log")
        return dict(status, state="managed")


def gate(args, action):
    cmd = [sys.executable if args.gate == "local" else "python", "-u", "-m", "app.runtime_setup", action]
    return cmd if args.gate == "local" else ["docker", "exec", "-i", args.gate, *cmd]


def assist(args):
    with subprocess.Popen(gate(args, "assist"), stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as bridge:
        if bridge.stdout.readline().strip() != "ready":
            raise ValueError("无法连接 ScrcpyGate")
        print("助手已就绪，10 分钟内请在 ALAS 管理页面点击检测。Ctrl+C 退出。", flush=True)
        expected = None
        for line in bridge.stdout:
            try:
                if line.strip() == "detect":
                    result = detect(args)
                    expected = result["state"]
                elif line.strip() in REQUIRED_STATE and REQUIRED_STATE[line.strip()] == expected:
                    expected = None
                    result = perform(args, line.strip())
                    expected = result["state"]
                else:
                    raise ValueError("未知操作")
            except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
                print("操作失败", str(exc) if isinstance(exc, ValueError) else type(exc).__name__)
                result = {"state": "failed"}
            print(json.dumps(result), file=bridge.stdin, flush=True)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["scan", "assist", "install", "start", "link", "status", "stop", "rollback"])
    parser.add_argument("--root", type=Path)
    parser.add_argument("--search", type=Path, action="append")
    parser.add_argument("--python", type=Path)
    parser.add_argument("--source", type=Path, help="本地 ScrcpyGate 配套模块目录，仍校验 SHA-256")
    parser.add_argument("--service", help="官方 docker-compose.yml 中的 ALAS 服务名")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int)
    parser.add_argument("--gate", default="scrcpygate", help="容器名或 local")
    parser.add_argument("--dest", type=Path)
    args = parser.parse_args()
    if args.service and not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]*", args.service):
        parser.error("无效的服务名")
    ip = ipaddress.IPv4Address(args.host)
    if not (ip.is_loopback or ip.is_private) or ip.is_unspecified or ip.is_link_local:
        parser.error("只允许回环或内网监听地址")
    if args.root:
        args.root = args.root.resolve()
        args.dest = (args.dest or args.root.with_name(args.root.name + ".scrcpygate-runtime")).absolute()
        if args.root in args.dest.resolve().parents or args.root == args.dest.resolve():
            parser.error("Runtime 目录应位于 ALAS 源码外")
    if args.action in ("stop", "rollback"):
        resolve_port(args)
    if args.action == "assist":
        assist(args)
    elif args.action in ("scan", "status"):
        print(json.dumps(detect(args), ensure_ascii=False, indent=2))
    elif not args.root:
        parser.error("请指定 --root")
    elif args.action in REQUIRED_STATE:
        result = perform(args, args.action)
        if result["state"] == "interrupted":
            raise ValueError("状态不符，未执行操作，请通过 status 检查")
        if args.action == "link":
            subprocess.run(gate(args, "connect"), input=json.dumps(result), text=True, check=True)
        else:
            print(result["state"], result["url"], "凭据位于", args.dest / "config.json")
    else:
        with exclusive(args):
            stop(args)
            if args.action == "rollback":
                target = args.dest.with_name(args.dest.name + ".backup-" + str(time.time_ns()))
                args.dest.rename(target)
                print("已停用并归档", target)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
