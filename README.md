<div align="center">

<img src="docs/assets/logo.svg" width="88" height="88" alt="ScrcpyGate logo">

# ScrcpyGate

**Share Android devices in a browser. Many viewers, one controller per device.**

[![Builds](https://github.com/NEANC/ScrcpyGate/actions/workflows/Builds.yml/badge.svg?branch=master)](https://github.com/NEANC/ScrcpyGate/actions/workflows/Builds.yml?query=branch%3Amaster)
[![Container](https://img.shields.io/badge/GHCR-amd64%20%7C%20arm64-2496ED.svg)](https://github.com/users/NEANC/packages/container/package/scrcpygate)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

English · [简体中文](README.zh.md)

[Quick start](#quick-start) · [Screenshots](#screenshots) · [Connect ALAS](#connect-alas) · [Docs](#docs) · [Get help](#support-and-credits)

</div>

[Local clients, web delivery controls and optional RDS networking](deploy/sg-rdc/README.en.md)

[NEANC](https://github.com/NEANC/ScrcpyGate) maintains this fork of [Ange-Katrina/ScrcpyGate](https://github.com/Ange-Katrina/ScrcpyGate) independently.

ScrcpyGate is a self-hosted [scrcpy](https://github.com/Genymobile/scrcpy) gateway for Android phones and emulators. Connect devices to one server, then give teammates access to the ones they need. Each viewer needs only a browser.

![ScrcpyGate workbench with a device list, live stream and control toolbar](docs/assets/screenshots/en-US-mirror.webp)

*Captured from a running ScrcpyGate instance with simulated devices and test video. The displayed performance figures are illustrative.*

## Quick start

Use Docker Engine with Compose 2.24+ in an empty directory. **Choose one deployment.** Both use the latest stable release (`ghcr.io/neanc/scrcpygate:latest`). To follow verified `master` builds, set `SCRCPYGATE_IMAGE=ghcr.io/neanc/scrcpygate:edge` in `.env`. You can also [run each container separately](docs/deployment/guide.md#docker-run).

### Gateway only

Use [compose.yaml](compose.yaml) with an existing emulator or phone. Only ScrcpyGate starts. ALAS is off by default.

```sh
curl -fLO https://raw.githubusercontent.com/NEANC/ScrcpyGate/master/compose.yaml
docker compose up -d --wait
```

In **Devices → Add device**, enter an ADB address. A bare IP uses port `5555`. The name is optional. For wireless debugging use the device's connection port and accept the authorization prompt. You can [connect ALAS](#connect-alas) later.

### Gateway, ALAS and ReDroid

Choose [compose.full.yaml](compose.full.yaml) on a Linux x86_64 host with BinderFS and PSI. Only ReDroid runs privileged. Compose connects three independently upgradable services.

[`ghcr.io/neanc/alas-alpine-runtime:latest`](https://github.com/NEANC/Linux-X86-Conda-or-Pixi-ALAS/tree/master/Docker) supplies the runtime only. Clone ALAS once. To reuse an existing checkout, set `ALAS_REPO_PATH=/path/to/AzurLaneAutoScript` in `.env` and skip the clone. **If you used the old `alas` volume, [migrate your profiles first](docs/deployment/guide.md#upgrade-from-earlier-versions).**

```sh
curl -fLO https://raw.githubusercontent.com/NEANC/ScrcpyGate/master/compose.full.yaml
git clone --depth 1 https://github.com/LmeSzinc/AzurLaneAutoScript.git AzurLaneAutoScript
docker compose -f compose.full.yaml up -d --wait
```

When you create the first administrator, the gateway assigns `ReDroid 01` and the `alas` profile to `admin` in its own database. In a fresh ALAS profile, change the emulator serial from `auto` to `redroid:5555`. The gateway does not install games or start tasks.

### Sign in and share access

**Before exposing the gateway**, open [the login page](http://127.0.0.1:5000/login) locally or through an [SSH tunnel](docs/deployment/guide.md#quick-start). Choose and confirm a password for `admin` (at least 12 characters by default). You will enter the workbench immediately. Existing accounts keep their passwords.

Proxy HTTPS and WebSockets to `127.0.0.1:5000`. Set `PUBLIC_BASE_URL=https://gate.example.com` in `.env` with your domain and recreate the gateway. Keep ADB and ALAS private. Both files publish UDP 5001 for WebRTC. If direct UDP is unavailable, streaming continues over WebSocket. [Nginx example](docs/deployment/guide.md#security-model)

Local password login works by default. Existing users can [link an OIDC account](docs/deployment/configuration.md#oidc-single-sign-on) after deployment to use Pocket ID passkeys directly or sign in through Tinyauth. Device and ALAS permissions stay with the local account.

## Screenshots

| Multi-device previews | Device management |
| :---: | :---: |
| ![Four test streams in the grid](docs/assets/screenshots/en-US-grid.webp) | ![Connection status and streaming parameters for a device](docs/assets/screenshots/en-US-devices.webp) |
| **Quality and transport** | **Workbench layout** |
| ![Resolution, frame rate and bitrate controls](docs/assets/screenshots/en-US-quality.webp) | ![Toolbar and status bar settings by role](docs/assets/screenshots/en-US-mirror-admin.webp) |

- **Watch together and take turns.** Grant view and control permissions separately for each device and set account expiry dates. Other viewers stay connected while one person interacts.
- **Operate several devices.** In **Console**, administrators can control each preview independently or synchronize input across devices they control.
- **Match quality to your connection.** Pick a preset and a fullscreen preference. A still screen can stream well below the configured frame rate cap.
- **Manage automation.** Check status, start or stop an assigned [ALAS](https://github.com/LmeSzinc/AzurLaneAutoScript) instance and edit its settings. Administrators can open the native WebUI for logs and advanced controls.

## Connect ALAS

The full deployment is already connected. For a standalone gateway, enable ALAS in **ALAS management → Connection settings**. Enter a WebUI address reachable from the gateway, such as `http://192.168.1.20:22267`, and the WebUI password if configured. Test the connection and save.

Under **Config directory**, match administrator devices by ADB address or assign a user, device and profile manually. The gateway talks to ALAS over its native WebSocket. Regular users only see authorized profiles. **Native WebUI** opens the complete ALAS site for administrators through the gateway.

The retired API token cannot replace the WebUI password. [Migrate existing profiles](docs/deployment/guide.md#upgrade-from-earlier-versions) before upgrading.

[See network examples, user bindings and troubleshooting →](docs/deployment/guide.md#connect-alas)

## How it works

```mermaid
flowchart LR
    B["Browser"] <-->|HTTPS / WSS| P["Reverse proxy"]
    P <-->|HTTP / WS| S["ScrcpyGate · 5000"]
    B <-.->|WebRTC · UDP 5001| S
    S <-->|ADB| D["ReDroid or your device"]
    S -.->|Native WebSocket| A["Optional ALAS"]
    A -.->|On demand| D
```

The server starts scrcpy on the device over ADB and shares the H.264 stream with connected browsers. It checks device permissions and control ownership before forwarding input.

### Automatic network preset

The **Auto** network preset is enabled by default.
Set the per-device upload budget in the encoder settings or with
`SG_AUTO_UPLINK_MBPS` (default 10). For example, three viewers share 80% of
10 Mbps, giving a target of up to 2.6 Mbps each. Divide a shared uplink among
simultaneously active devices when assigning budgets. This is a target, not
a traffic shaper or an Internet speed test.

Auto uses the modified scrcpy 5.1 server documented in THIRD_PARTY.md.
The shared encoder responds to viewer count, measured viewer traffic, sustained
encoder overshoot, playback backlog, WebSocket round-trip delay and WebRTC
packet loss, jitter and retransmission requests. Open **Stream diagnostics**
to compare the encoder target, encoded video, total device egress and local
receive rate, or to check control write time alongside the next displayed frame.
Viewers that do not answer probes still count toward the shared budget and
queue checks. A lone missed reply does not reduce quality when another
viewer has fresh, healthy feedback. Measured congestion still applies and
recovery is gradual. No playback buffering, resolution or frame-rate changes are
requested. Some hardware encoders may ignore runtime bitrate requests.

By default (`SG_AUTO_RATE_POLICY=controller_first`), fresh feedback from a
uniquely matched controller takes precedence over spectators' network reports.
Otherwise the gateway uses shared feedback. All viewers still count toward the budget and
server queue/drop checks. See [configuration and rollback](docs/deployment/configuration.md#automatic-bitrate-feedback).
Select a fixed network preset or follow the quality target to disable automatic
bitrate on the next stream. Go raw streams and Go WebRTC keep keyframe requests enabled.

## Docs

| Task | Guides |
| --- | --- |
| Deploy and connect | [Installation guide](docs/deployment/guide.md) · [Docker Compose](docs/deployment/guide.md#docker-compose) · [Standalone Docker](docs/deployment/docker-run.md) · [Optional FrameBus on Linux](docs/deployment/framebus.md) |
| Use the workbench | [Console and linked view](docs/deployment/multiview.md) · [Keyboard, mouse and rotation](docs/deployment/guide.md#workbench-controls) · [UI layout](docs/contributing/ui-layout.md) |
| Configure access | [Optional settings](docs/deployment/configuration.md) · [Reverse proxy](docs/deployment/guide.md#security-model) |
| Maintain a deployment | [Backups and recovery](docs/deployment/guide.md#backups-and-recovery) · [Updates](docs/deployment/guide.md#updates) · [Troubleshooting](docs/deployment/guide.md#troubleshooting) |
| Contribute | [Local development](docs/deployment/guide.md#development) · [Contributing](CONTRIBUTING.md) · [CI and releases](docs/deployment/ci-cd.md) |

The frontend is built with Node.js 24, Vue 3, TypeScript, and Tailwind CSS.
Docker builds embed the compiled assets in the Go gateway. No Node.js service
is required at runtime. See the [contributing guide](CONTRIBUTING.md) for frontend checks.

> [!IMPORTANT]
> **Upgrading to 1.2.0** — Keep the project name. Stop the project and back up all volumes, `.env` and external keys before replacing your Compose file. Test any [bind mount migration](server/PREVIEW.md) on a copy.
>
> **Full deployments** now use a separate ALAS checkout. [Copy your ALAS configuration](docs/deployment/guide.md#upgrade-from-earlier-versions) before replacing `compose.full.yaml`. The new runtime does not import the old `alas` volume automatically. Gateway-only deployments can skip this step.

## Support and credits

When contacting the [maintainer](https://github.com/NEANC), include the image version and reproduction steps. Remove device addresses, account details and secrets first. Report vulnerabilities privately through the [security policy](SECURITY.md).

Built with [scrcpy](https://github.com/Genymobile/scrcpy) and [Lucide](https://lucide.dev/). ScrcpyGate is licensed under [Apache 2.0](LICENSE). See [third-party notices](THIRD_PARTY.md) for bundled components.
