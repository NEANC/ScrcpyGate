<div align="center">

<img src="docs/assets/logo.svg" width="88" height="88" alt="ScrcpyGate logo">

# ScrcpyGate

**Share Android devices in a browser. Many viewers, one controller per device.**

[![Builds](https://github.com/Ange-Katrina/ScrcpyGate/actions/workflows/Builds.yml/badge.svg?branch=dev)](https://github.com/Ange-Katrina/ScrcpyGate/actions/workflows/Builds.yml?query=branch%3Adev)
[![Container](https://img.shields.io/badge/GHCR-amd64%20%7C%20arm64-2496ED.svg)](https://github.com/Ange-Katrina/ScrcpyGate/pkgs/container/scrcpygate)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

English · [简体中文](README.zh.md)

[Quick start](#quick-start) · [Screenshots](#screenshots) · [Connect ALAS](#connect-alas) · [Docs](#docs) · [Get help](https://github.com/Ange-Katrina/ScrcpyGate/issues)

</div>

ScrcpyGate is a self-hosted [scrcpy](https://github.com/Genymobile/scrcpy) gateway for Android phones and emulators. Connect devices to one server, then give teammates access to the ones they need. Each viewer needs only a browser.

![ScrcpyGate workbench with a device list, live stream and control toolbar](docs/assets/screenshots/en-US-mirror.webp)

*Captured from a running ScrcpyGate instance with simulated devices and test video. The displayed performance figures are illustrative.*

[Isolated Go preview and rollback](server/PREVIEW.md) · The default deployment remains unchanged.

## Quick start

Use a Linux host that can reach your Android devices. Install Git, Docker Engine and Docker Compose plugin 2.24.0 or later, then run the installer.

```sh
git clone --branch dev --single-branch https://github.com/Ange-Katrina/ScrcpyGate.git
cd ScrcpyGate
docker compose version
./deploy.sh --install
```

1. **Sign in.** Save the password printed by the installer. Open [127.0.0.1:5000](http://127.0.0.1:5000) on the host, sign in as `admin` and change the password. For a remote server, use an [SSH tunnel](docs/deployment/guide.md#quick-start).
2. **Connect a device.** Enable debugging and open **Admin → Devices → Add device**. Enter the ADB address, for example `192.0.2.10:5555`, using the actual connection port. Approve the device prompt if shown. For USB, configure [host networking](docs/deployment/guide.md#host-network-and-usb) first.
3. **Start viewing.** Select the device in the workbench and start the stream. Choose **Acquire control** to send touch or keyboard input.

> [!NOTE]
> The installer pulls the published `dev` image. To build the checkout instead, replace the last command with `./deploy.sh --build-from-source`. Before sharing access, configure an [HTTPS proxy with WebSocket support](docs/deployment/guide.md#security-model) and keep ADB on a private network.

## Screenshots

| Grid view | Device management |
| :---: | :---: |
| ![Four test streams in the grid](docs/assets/screenshots/en-US-grid.webp) | ![Connection status and streaming parameters for a device](docs/assets/screenshots/en-US-devices.webp) |
| **Quality and transport** | **Workbench layout** |
| ![Resolution, frame rate and bitrate controls](docs/assets/screenshots/en-US-quality.webp) | ![Toolbar and status bar settings by role](docs/assets/screenshots/en-US-mirror-admin.webp) |

- **Watch together and take turns.** Grant view and control permissions separately for each device and set account expiry dates. Other viewers stay connected while one person interacts.
- **Find the device that needs attention.** Scan the grid, expand a card for CPU, memory and temperature readings where available, then switch to a single view to interact.
- **Match quality to your connection.** Pick a preset and a fullscreen preference. A still screen can stream well below the configured frame rate cap.
- **Follow automation tasks.** Optionally connect [ALAS](https://github.com/LmeSzinc/AzurLaneAutoScript) to check task status and open its interface from the workbench.

## Connect ALAS

Download the offline ZIP from **ALAS management**. Extract it beside an existing [ALAS](https://github.com/LmeSzinc/AzurLaneAutoScript) installation and run the launcher with the ALAS Python interpreter. Existing Runtime addresses, tokens and bindings remain usable. No Gyre desktop client is required.

Choose **Connection settings → Setup wizard → Enter manually**. Verify the address and token, then bind each account to its device and configuration. See [installation, upgrades and rollback](docs/deployment/guide.md).

The workbench opens the native ALAS interface in a floating window. ScrcpyGate checks the device and configuration binding for regular users. The optional Runtime field API is independent of this interface.

[See network examples, user bindings and troubleshooting →](docs/deployment/guide.md#connect-alas)

## How it works

```mermaid
flowchart LR
    B["Browser"] <-->|HTTPS / WSS| S["ScrcpyGate"]
    S <-->|ADB| D["Android · scrcpy"]
    S -.-> A["ALAS companion (optional)"]
```

The server starts scrcpy on the device over ADB and shares the H.264 stream with connected browsers. It checks device permissions and control ownership before forwarding input.

### Automatic network preset

Select **Auto** in the network presets and save before starting a new stream.
Set the per-device upload budget in the encoder settings or with
`SG_AUTO_UPLINK_MBPS` (default 10). For example, three viewers share 80% of
10 Mbps, giving a target of up to 2.6 Mbps each. Divide a shared uplink among
simultaneously active devices when assigning budgets. This is a target, not
a traffic shaper or an Internet speed test.

Auto uses the optional modified scrcpy servers documented in THIRD_PARTY.md.
The shared encoder responds to viewer count, measured compressed output,
WebSocket round-trip delay, queue pressure and browser WebRTC packet loss.
Viewers that do not answer probes still count toward the shared budget and
queue checks. A lone missed reply does not reduce quality when another
viewer has fresh, healthy feedback. Measured congestion still applies and
recovery is gradual. No playback buffering, resolution or frame-rate changes are
requested. Some hardware encoders may ignore runtime bitrate requests.

By default (`SG_AUTO_RATE_POLICY=shared`), a viewer with sustained high RTT
or reported WebRTC loss can lower the shared target. With `controller_first`,
a uniquely bound, probe-capable controller's feedback takes precedence over
spectators' network reports. All viewers still count toward the budget and
server queue/drop checks. See [configuration and rollback](docs/deployment/configuration.md#automatic-bitrate-feedback).
Select a fixed network preset or follow the quality target to return to
the official scrcpy server on the next stream.

## Docs

| Task | Guides |
| --- | --- |
| Deploy and connect | [Installation guide](docs/deployment/guide.md) · [Docker Compose](docs/deployment/guide.md#docker-compose) · [Standalone Docker](docs/deployment/docker-run.md) |
| Use the workbench | [Keyboard, mouse and rotation](docs/deployment/guide.md#workbench-controls) · [UI layout](docs/contributing/ui-layout.md) |
| Configure access | [Environment and YAML settings](docs/deployment/configuration.md) · [Reverse proxy](docs/deployment/guide.md#security-model) |
| Maintain a deployment | [Backups and recovery](docs/deployment/guide.md#backups-and-recovery) · [Updates](docs/deployment/guide.md#updates) · [Troubleshooting](docs/deployment/guide.md#troubleshooting) |
| Contribute | [Local development](docs/deployment/guide.md#development-uvicorn) · [Contributing](CONTRIBUTING.md) · [CI and releases](docs/deployment/ci-cd.md) |

> [!IMPORTANT]
> Restoring a backup replaces the data directory. Keep `.env` and external secrets separately. Check the archive manifest for `config.yaml`, ADB identity and mirror history before restoring older backups.

## Support and credits

Search [Issues](https://github.com/Ange-Katrina/ScrcpyGate/issues) or open a report with steps to reproduce the problem. Remove device addresses, account details and secrets first. Report vulnerabilities privately through the [security policy](SECURITY.md).

Built with [scrcpy](https://github.com/Genymobile/scrcpy), [FastAPI](https://github.com/fastapi/fastapi) and [Lucide](https://lucide.dev/). ScrcpyGate is licensed under [Apache 2.0](LICENSE). See [third-party notices](THIRD_PARTY.md) for bundled components.
