"""Proxy one Android instance's native capture and input sockets to a single Gate UID."""

from contextlib import ExitStack, contextmanager, suppress
import os
from pathlib import Path
import selectors
import signal
import socket
import struct
import sys
import threading

LIMIT = threading.BoundedSemaphore(16)


def peer_uid(sock):
    return struct.unpack("3i", sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[1]


@contextmanager
def endpoint(path, uid):
    """Bind a new endpoint exclusively. Never unlink a pre-existing socket."""
    parent = path.parent.stat()
    if (os.geteuid() != 0 or uid <= 0 or not path.is_absolute() or path.parent.is_symlink()
            or parent.st_uid != 0 or parent.st_mode & 0o022):
        raise ValueError("require root, a positive Gate UID and a protected, root-owned directory")
    with socket.socket(socket.AF_UNIX) as listener:
        listener.bind(str(path))
        bound = path.lstat()
        try:
            os.chown(path, uid, -1)
            os.chmod(path, 0o600)
            listener.listen(16)
            yield listener
        finally:
            with suppress(FileNotFoundError):
                if os.path.samestat(bound, path.lstat()):
                    path.unlink()


def relay(client, upstream, capture):
    with selectors.DefaultSelector() as selector:
        selector.register(client, selectors.EVENT_READ)
        selector.register(upstream, selectors.EVENT_READ)
        while True:
            ready = selector.select(40)
            if not ready:
                return
            for key, _ in ready:
                if key.fileobj is client:
                    # Plain recv discards any incoming ancillary data.
                    msg = client.recv(4096)
                    if not msg:
                        return
                    upstream.sendall(msg)
                    continue
                msg, fds, flags, _ = socket.recv_fds(upstream, 4096, 1, socket.MSG_CMSG_CLOEXEC)
                try:
                    if not msg or flags & socket.MSG_CTRUNC or len(fds) > 1:
                        return
                    if not fds:
                        client.sendall(msg)
                    elif capture and msg[-1] in (1, 2):
                        # A header can share this read with the marker. Attach
                        # rights only to the marker so ReadFull cannot lose them.
                        client.sendall(msg[:-1])
                        socket.send_fds(client, [msg[-1:]], fds)
                    else:
                        return
                finally:
                    for fd in fds:
                        os.close(fd)


def handle(client, target):
    try:
        with client, socket.socket(socket.AF_UNIX) as upstream:
            client.settimeout(3)
            upstream.settimeout(3)
            upstream.connect(str(target))
            if peer_uid(upstream) == 0:
                relay(client, upstream, target.name == "capture.sock")
    except OSError:
        pass
    finally:
        LIMIT.release()


def main(source, destination, uid):
    if not source.is_absolute() or source.resolve() == destination.resolve():
        raise ValueError("use separate absolute native and Gate socket directories")
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    os.umask(0o077)
    with ExitStack() as stack, selectors.DefaultSelector() as listeners:
        for name in ("capture.sock", "input.sock"):
            listener = stack.enter_context(endpoint(destination / name, uid))
            listeners.register(listener, selectors.EVENT_READ, source / name)
        while not stop.is_set():
            for key, _ in listeners.select(0.25):
                client, _ = key.fileobj.accept()
                if peer_uid(client) != uid or not LIMIT.acquire(blocking=False):
                    client.close()
                    continue
                threading.Thread(target=handle, args=(client, key.data), daemon=True).start()


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]), int(sys.argv[3]))
