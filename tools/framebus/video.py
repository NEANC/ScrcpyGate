"""Encode a 1280x720 FB02 source for Gate. Each active Gate stream shares one MPP process."""
import argparse
import array
import ctypes as ct
import fcntl
import mmap
import os
from pathlib import Path
import re
import select
import signal
import socket
import struct
import subprocess
import threading
import time
from contextlib import contextmanager, suppress

from bridge import endpoint, peer_uid

WIDTH, HEIGHT = 1280, 720
HEADER = struct.Struct("!4s5I4Q")
CONFIG, KEY = 1 << 62, 1 << 61
LIMIT = threading.BoundedSemaphore(2)
STOP = threading.Event()


def receive(sock, count):
    buf = bytearray(count)
    view = memoryview(buf)
    while view:
        n = sock.recv_into(view)
        if not n:
            raise EOFError
        view = view[n:]
    return buf


def slot(sock, marker):
    fds = array.array("i")
    try:
        data, rights, flags, _ = sock.recvmsg(1, socket.CMSG_SPACE(4), socket.MSG_CMSG_CLOEXEC)
        for level, kind, payload in rights:
            if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
                fds.frombytes(payload)
        if not data and not fds:
            raise EOFError
        if data != bytes([marker]) or flags & socket.MSG_CTRUNC or len(fds) != 1:
            raise ValueError("invalid slot")
        fd = fds[0]
        # Require SEAL, SHRINK, GROW and FUTURE_WRITE before mapping a producer slot.
        if fcntl.fcntl(fd, fcntl.F_GET_SEALS) & 0x17 != 0x17 or os.fstat(fd).st_size != WIDTH * HEIGHT * 4:
            raise ValueError("invalid shared memory")
        return mmap.mmap(fd, 0, flags=mmap.MAP_SHARED, prot=mmap.PROT_READ)
    finally:
        for fd in fds:
            os.close(fd)


def capture(path):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(3)
        sock.connect(path)
        if peer_uid(sock) != 0:
            raise ValueError("untrusted capture service")
        slots = [slot(sock, 1), None]
        last = 0
        try:
            while True:
                sock.sendall(b"\x04")
                magic, w, h, mode, stride, flags, seq, *_ = HEADER.unpack(receive(sock, HEADER.size))
                idx = (flags >> 1) & 1
                if (magic != b"FB02" or (w, h) != (WIDTH, HEIGHT) or mode != 3 or
                        stride < w * 4 or flags > 15 or (idx and flags & 8) or seq < last):
                    raise ValueError("invalid FB02 header")
                last = seq
                if flags & 8 and slots[1] is not None:
                    slots[1].close()
                    slots[1] = None
                if flags & 4:
                    if slots[idx] is not None:
                        slots[idx].close()
                    slots[idx] = slot(sock, 2)
                if slots[idx] is None:
                    raise ValueError("missing FB02 slot")
                # Release the producer before scaling, encoding or downstream I/O.
                rgb = slots[idx][:w * h * 3 + 64]
                sock.sendall(b"\x05")
                yield rgb
        finally:
            for item in slots:
                if item is not None:
                    item.close()
            with suppress(OSError):
                sock.sendall(b"\0")


def continuous_capture(path):
    """Keep the encoder and FBV1 client while an app hands off its FB02 listener."""
    live = False
    deadline = None
    while True:
        try:
            for rgb in capture(path):
                live = True
                deadline = None
                yield rgb
            return
        except (EOFError, BrokenPipeError, ConnectionResetError, ConnectionRefusedError,
                FileNotFoundError, TimeoutError):
            # Never relax peer, descriptor, seal or frame validation on reconnect.
            now = time.monotonic()
            if not live or (deadline is not None and now >= deadline):
                raise
            if deadline is None:
                deadline = now + 2
            if STOP.wait(0.05):
                return


@contextmanager
def scaler(w, h):
    if (w, h) == (WIDTH, HEIGHT):
        yield lambda rgb: memoryview(rgb)[:w * h * 3]
        return
    lib = ct.CDLL("libswscale.so.6")
    ptr, integer = ct.c_void_p, ct.c_int
    lib.sws_getContext.argtypes = [integer] * 7 + [ptr] * 3
    lib.sws_getContext.restype = ptr
    lib.sws_scale.argtypes = [ptr, ptr, ptr, integer, integer, ptr, ptr]
    lib.sws_freeContext.argtypes = [ptr]
    lib.sws_freeContext.restype = None
    # AV_PIX_FMT_RGB24 = 2, SWS_BILINEAR = 2. Pad both buffers for SIMD reads.
    ctx = lib.sws_getContext(WIDTH, HEIGHT, 2, w, h, 2, 2, None, None, None)
    if not ctx:
        raise ValueError("scaler setup failed")
    try:
        output = bytearray(w * h * 3 + 64)
        dest = (ptr * 4)(ct.addressof(ct.c_char.from_buffer(output)))
        src_stride, dst_stride = (integer * 4)(WIDTH * 3), (integer * 4)(w * 3)

        def resize(rgb):
            src = (ct.c_char_p * 4)(rgb)
            if lib.sws_scale(ctx, src, src_stride, 0, HEIGHT, dest, dst_stride) != h:
                raise ValueError("scaling failed")
            return memoryview(output)[:w * h * 3]

        yield resize
    finally:
        lib.sws_freeContext(ctx)


@contextmanager
def encoder(command):
    # A socket pair lets both the input and output have bounded I/O times.
    io, child = socket.socketpair()
    with io, child:
        io.settimeout(2)
        proc = subprocess.Popen(command, stdin=child, stdout=child)
        child.close()
        try:
            yield io
        finally:
            io.close()
            try:
                proc.wait(timeout=0.25)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


def packets(unit, pts):
    starts = [m.end() for m in re.finditer(b"\0\0\1", unit)]
    if not starts or starts[-1] == len(unit):
        raise ValueError("bad Annex B")
    types = [unit[i] & 31 for i in starts]
    if 5 not in types:
        if 1 not in types:
            raise ValueError("missing slice")
        yield pts, unit
        return
    # MPP emits SPS, PPS, optional SEI, then the IDR slices.
    if types[:2] != [7, 8]:
        raise ValueError("missing SPS/PPS")
    cut = starts[2] - 3
    if unit[cut - 1] == 0:
        cut -= 1
    yield CONFIG, unit[:cut]
    yield KEY | pts, unit[cut:]


def request(client):
    line = bytearray()
    deadline = time.monotonic() + 2
    while len(line) < 48 and not line.endswith(b"\n"):
        client.settimeout(deadline - time.monotonic())
        line.extend(receive(client, 1))
    match = re.fullmatch(rb"FBV1 ([0-9]+) ([0-9]+) ([0-9]+)\n", line)
    if not match:
        raise ValueError("invalid request")
    w, fps, bitrate = map(int, match.groups())
    if not (114 <= w <= WIDTH and 1 <= fps <= 30 and 10000 <= bitrate <= 100000000):
        raise ValueError("unsupported video options")
    w &= ~1
    h = 2 * round(w * HEIGHT / WIDTH / 2)
    client.settimeout(2)
    return w, h, fps, bitrate


def stream(client, args):
    w, h, fps, bitrate = request(client)
    command = [args.encoder, *map(str, (w, h, fps, bitrate))]
    frames = continuous_capture(args.capture)
    try:
        with scaler(w, h) as resize:
            first = True
            while not STOP.is_set():
                with encoder(command) as io:
                    started = due = time.monotonic()
                    pending = False
                    while not STOP.is_set():
                        ready, _, _ = select.select([client], [], [], max(0, due - time.monotonic()))
                        if ready:
                            data = client.recv(256)
                            if not data or data.strip(b"K"):
                                return
                            # Keep one pending request, including during the cooldown.
                            pending = True
                            if STOP.wait(max(0, due - time.monotonic())):
                                return
                        now = time.monotonic()
                        if pending and now - started >= 0.35:
                            break
                        due = max(now, due) + 1 / fps
                        frame = next(frames, None)
                        if frame is None:
                            return
                        io.sendall(resize(frame))
                        length, = struct.unpack("!I", receive(io, 4))
                        if not 0 < length <= 8 << 20:
                            raise ValueError("bad access unit size")
                        unit = receive(io, length)
                        if first:
                            client.sendall(struct.pack("!III", 0x80000000, w, h))
                            first = False
                        for flags, payload in packets(unit, int(now * 1_000_000)):
                            client.sendall(struct.pack("!QI", flags, len(payload)))
                            client.sendall(payload)
                            if flags & KEY:
                                pending = False
    finally:
        frames.close()


def handle(client, args):
    try:
        with client:
            stream(client, args)
    except (EOFError, OSError, ValueError):
        pass
    finally:
        LIMIT.release()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--capture", required=True)
    parser.add_argument("--encoder", required=True)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--uid", type=int, required=True)
    args = parser.parse_args()
    path = args.output
    if (path.name != "video.sock" or not Path(args.capture).is_absolute()
            or not Path(args.encoder).is_absolute() or path.parent.resolve() == Path(args.capture).parent.resolve()):
        parser.error("use absolute paths and a separate directory for video.sock")
    os.umask(0o077)
    signal.signal(signal.SIGTERM, lambda *_: STOP.set())
    with endpoint(path, args.uid) as listener:
        listener.settimeout(0.25)
        while not STOP.is_set():
            try:
                client, _ = listener.accept()
            except socket.timeout:
                continue
            if peer_uid(client) != args.uid or not LIMIT.acquire(blocking=False):
                client.close()
                continue
            threading.Thread(target=handle, args=(client, args)).start()


if __name__ == "__main__":
    main()
