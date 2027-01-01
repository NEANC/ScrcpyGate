"""On-board integration check. Requires a built framebus-mpp, FFmpeg and ffprobe."""

import json
from pathlib import Path
import re
import struct
import subprocess as sp


ENCODER = str(Path(__file__).resolve().with_name("framebus-mpp"))


def check_stream(width, height, fps):
    # Two regions distinguish RGB from BGR and expose row-stride mismatches.
    row = b"\xff\x00\x00" * (width // 2) + b"\x00\x00\xff" * (width // 2)
    rgb = row * height
    count = 2 * fps + 1
    stream = bytearray()
    with sp.Popen(
        [ENCODER, str(width), str(height), str(fps), "2000000"],
        stdin=sp.PIPE, stdout=sp.PIPE,
    ) as proc:
        for index in range(count):
            proc.stdin.write(rgb)
            proc.stdin.flush()
            # Require each access unit before sending the next frame.
            size, = struct.unpack(">I", proc.stdout.read(4))
            assert 0 < size <= len(rgb)
            unit = proc.stdout.read(size)
            assert len(unit) == size
            types = [nal[0] & 31 for nal in re.split(b"\x00\x00\x01", unit)[1:]]
            if index % fps == 0:
                assert types.index(7) < types.index(8) < types.index(5)
            else:
                assert 1 in types and 5 not in types
            stream.extend(unit)
        proc.stdin.close()
        assert proc.stdout.read() == b""
        assert proc.wait() == 0

    probe = sp.check_output(
        ["ffprobe", "-v", "error", "-show_streams", "-of", "json", "-"], input=stream
    )
    video, = json.loads(probe)["streams"]
    assert video["codec_name"] == "h264" and video["has_b_frames"] == 0
    assert (video["width"], video["height"]) == (width, height)
    assert video["r_frame_rate"] == f"{fps}/1"
    decoded = sp.check_output(
        ["ffmpeg", "-v", "error", "-xerror", "-i", "-", "-f", "rawvideo",
         "-pix_fmt", "rgb24", "-"], input=stream
    )
    assert len(decoded) == len(rgb) * count
    for start in range(0, len(decoded), len(row)):
        red, green, blue = decoded[start:start + 3]
        assert red > 230 and max(green, blue) < 25
        end = start + len(row)
        red, green, blue = decoded[end - 3:end]
        assert blue > 230 and max(red, green) < 25
    print(f"Passed {width}x{height} at {fps} FPS")


if __name__ == "__main__":
    for size in [(640, 360, 30), (960, 540, 10), (1280, 720, 10), (854, 482, 10)]:
        check_stream(*size)
    for width, data in [("639", b""), ("640", b"partial frame")]:
        result = sp.run([ENCODER, width, "360", "10", "2000000"], input=data,
                        stdout=sp.PIPE, timeout=5, check=False)
        assert result.returncode > 0 and not result.stdout
