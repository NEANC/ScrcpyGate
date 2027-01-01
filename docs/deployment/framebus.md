# Optional FrameBus integration on Linux

[Back to README](../../README.md) · [简体中文](framebus.zh.md)

Use this only for an Android instance that already exposes FrameBus **FB02** and **INP1** on the same Linux kernel as ScrcpyGate. The [host tools](../../tools/framebus/) are optional. They do not change the gateway image, default Compose services, or Android installation. Unmapped devices keep their existing scrcpy and WebRTC settings.

| Configuration | Video | Capture and input |
| --- | --- | --- |
| No mapping | Existing scrcpy transport | Existing controls and browser screenshots |
| Mapped, scrcpy selected | Existing scrcpy transport | Native PNG and INP1 touch/keys when available. Other commands stay on scrcpy. |
| Mapped, FrameBus selected | Local H.264 over WebSocket raw-v2, no scrcpy launch | INP1 touch, keys, right-click Back and vertical wheel gestures. No text injection, clipboard, system panels or WebRTC. |

A failed input handshake can fall back to scrcpy only when scrcpy is already active. An input sent without a confirmed reply is never replayed. A failed direct video connection does not start scrcpy. A missing screenshot socket still allows a screenshot of the playing video.

## Prepare one instance

This example uses the synthetic registered **device address** `screen-a`. Substitute the exact address stored in ScrcpyGate, including any port. Use distinct paths and service names for every instance. Run host commands from `tools/framebus/` on a trusted Linux machine.

- The Android service owns `/srv/framebus/screen-a/native/` as root, mode `0700`. Confirm that `capture.sock` and `input.sock` work there. The bridge relays capture file descriptors and input over Unix sockets.
- The examples expect Python 3.11 or later, systemd and a non-root gateway with **host UID 100**. Verify the actual host UID, including any namespace mapping, and edit both unit files before installation. Use a dedicated UID. Any process sharing it can interact with the device.
- Keep service code, both directory trees and their parent directories under trusted root control. Only mount the separate `gate/` directory into the gateway. Read-only mounts still permit input. A TCP forward cannot transfer the capture descriptors.

### Install the bridge

Check for existing units with `systemctl cat screen-a-bridge.service screen-a-video.service`. Pick new names if either exists. These first-install commands stop on existing directories or links. Review each unit before running it as root.

```sh
python3 -EsB test_bridge.py
(
  set -eu
  sudo test -S /srv/framebus/screen-a/native/capture.sock
  sudo test -S /srv/framebus/screen-a/native/input.sock
  sudo mkdir -m 0711 /srv/framebus/screen-a/gate
  sudo mkdir -m 0755 /opt/scrcpygate-framebus
  sudo install -m 0644 bridge.py screen-a-bridge.service /opt/scrcpygate-framebus/
  sudo ln -s /opt/scrcpygate-framebus/screen-a-bridge.service /etc/systemd/system/
  sudo systemctl daemon-reload
  sudo systemctl start screen-a-bridge.service
)
```

The relay tests use socket pairs. The endpoint ownership test runs only as root. The bridge and video service only accept the configured UID, and the gateway checks that each service has UID 0. The sockets are mode `0600`. Check ownership with `sudo ls -ln /srv/framebus/screen-a/gate`.

### Add direct video on a compatible board

Skip this section for scrcpy video. The [reference service](../../tools/framebus/video.py) targets a **1280×720 landscape** RGB888 source and the [Rockchip MPP encoder](../../tools/framebus/framebus-mpp.c). It needs a C compiler, MPP headers and libraries, `libswscale.so.6` for resizing, and access to MPP and DMA devices. Review the include paths, linker paths and unit's device allowlist against the board. The checks also require FFmpeg and ffprobe.

```sh
(
  set -eu
  test ! -e framebus-mpp
  cc -O3 -Wall -I/usr/local/include/rockchip framebus-mpp.c -L/usr/local/lib -lrockchip_mpp -o framebus-mpp
  python3 -EsB check_encoder.py
  sudo install -m 0755 framebus-mpp /opt/scrcpygate-framebus/
  sudo install -m 0644 video.py check_video.py screen-a-video.service /opt/scrcpygate-framebus/
  sudo ln -s /opt/scrcpygate-framebus/screen-a-video.service /etc/systemd/system/
  sudo systemctl daemon-reload
  sudo systemctl start screen-a-video.service
)
```

On an idle test device, run the following as the gateway's unprivileged host UID. It opens three streams in sequence and checks keyframes, sizes and decoding without sending device input or saving images.

```sh
python3 -EsB /opt/scrcpygate-framebus/check_video.py /srv/framebus/screen-a/gate/video.sock
```

## Configure ScrcpyGate

Merge this fragment into the existing Compose service and recreate only the gateway using your usual Compose files. Preserve its other settings and volumes. Omit `FRAMEBUS_VIDEO_DEVICES` to keep scrcpy as the default video source.

```yaml
services:
  scrcpygate:
    environment:
      FRAMEBUS_DEVICES: '{"screen-a":"/run/framebus/screen-a"}'
      FRAMEBUS_VIDEO_DEVICES: '["screen-a"]'
    volumes:
      - /srv/framebus/screen-a/gate:/run/framebus/screen-a:ro
```

In **Runtime settings**, select the device under **Scope**, then **Video encoder → Video source**. Only mapped Linux devices have this option. Save the choice, close all viewers of that device and start a new stream. Restore the field default to inherit the environment setting again. Under **Stream diagnostics**, check for FrameBus and raw-v2. Administrators can request a still preview without starting video. A full PNG requires an active viewer and device access.

Direct streams share one encoder per active gateway capture. Size and rate are chosen when the connection opens, up to 1280×720 and 30 fps. Automatic bitrate adaptation is unavailable. The service accepts `FBV1 <width> <fps> <bits-per-second>\n`, replies with three big-endian 32-bit values `0x80000000, width, height`, then sends a big-endian 64-bit microsecond timestamp with flags, a 32-bit payload length and Annex B data per packet. Bits 62 and 61 mark configuration and IDR respectively. The gateway sends `K` to request a keyframe.

## Troubleshooting and removal

- Check `sudo journalctl -u screen-a-bridge -u screen-a-video -n 50`, host UID mapping, directory traversal and the mount. If startup reports an occupied socket, verify the previous process has stopped before clearing a stale endpoint. Never remove a live socket. After verification, optionally enable the installed units with `systemctl enable`.
- To return to scrcpy, select it for the device and restart viewing. Remove its environment entries and mount, then recreate the gateway. Stop and disable only the example units you installed once no clients use them. Leave the Android sockets and existing device data in place.
