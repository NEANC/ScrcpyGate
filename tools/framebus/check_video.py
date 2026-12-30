"""Read and decode an existing video.sock as the Gate UID. No device input."""

import argparse
import os
import socket
import struct
import subprocess

from video import CONFIG, KEY, peer_uid, receive


def inspect(path, width, height):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(5)
        client.connect(path)
        if peer_uid(client) != 0:
            raise ValueError("untrusted video service")
        client.sendall(f"FBV1 {width} 20 4000000\n".encode())
        assert struct.unpack("!III", receive(client, 12)) == (0x80000000, width, height)
        stream = bytearray()
        last = 0
        keys = []
        count = 15
        for i in range(count):
            if i == 2:
                client.sendall(b"KKK")
            flags, size = struct.unpack("!QI", receive(client, 12))
            if flags == CONFIG:
                assert 0 < size <= 8 << 20
                stream.extend(receive(client, size))
                flags, size = struct.unpack("!QI", receive(client, 12))
                assert flags & KEY
                keys.append(i)
            else:
                assert flags < KEY
            pts = flags & (KEY - 1)
            assert pts > last and 0 < size <= 8 << 20
            last = pts
            stream.extend(receive(client, size))
        assert keys[0] == 0 and len(keys) > 1 and 2 <= keys[1] <= 10, keys

    rgb = subprocess.check_output(
        ["ffmpeg", "-v", "error", "-xerror", "-i", "-", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"],
        input=stream, timeout=15,
    )
    assert len(rgb) == width * height * 3 * count
    print(f"Decoded {count} frames at {width}x{height}, keyframes {keys}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("socket")
    args = parser.parse_args()
    if os.geteuid() == 0:
        parser.error("run as the unprivileged Gate UID")
    for dimensions in ((1280, 720), (960, 540), (640, 360)):
        inspect(args.socket, *dimensions)
