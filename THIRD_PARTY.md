# Third-Party Components

ScrcpyGate bundles a few third-party runtime assets so Docker deployments can run without downloading them at container startup.

## Original web-scrcpy Project

- Upstream: https://github.com/baixin1228/web-scrcpy
- Purpose: Original Web-Scrcpy project and implementation reference for browser-based scrcpy access.

ScrcpyGate is a FastAPI/WebSocket refactor and productized gateway built with its own authentication, authorization, video-profile, ALAS, and deployment layers. Keep upstream attribution visible when publishing derivative releases.

## scrcpy-server

- File: `scrcpy-server`
- Version: `v3.1`
- Upstream: https://github.com/Genymobile/scrcpy/releases/tag/v3.1
- Purpose: Android-side scrcpy server used for screen capture and control.
- License: Apache License 2.0; the upstream copyright notice is retained in `LICENSE`.
- SHA-256: `958f0944a62f23b1f33a16e9eb14844c1a04b882ca175a738c16d23cb22b86c0`

The protocol version in `scrcpy.py` must match this bundled server version.

Upstream releases are watched by `.github/workflows/Upstream-Canary.yml`: on a weekly
schedule it compares this documented version with upstream's latest release, and when
upstream is ahead it builds an untested canary image (`scrcpy-<version>-canary`, `canary`)
from the official `scrcpy-server-v<version>` asset, verifies that asset against upstream's
`SHA256SUMS.txt`, smoke-runs the image, and opens an issue asking for human verification.
Promotion is always manual: validate mirroring and control with the canary image, replace
the bundled `scrcpy-server`, update the Version and SHA-256 above, then tag `v*` so
`Builds.yml` publishes the official image. `latest` never moves from the canary workflow.

## Go transport libraries

- [pgaskin/go-adb](https://github.com/pgaskin/go-adb) provides the Go ADB host, device socket and file transfer clients. The version is pinned in `server/go.mod` and its MIT license is included with the Go builds.
- [Loupe v0.16.0](https://github.com/bmcreations/loupe/blob/v0.16.0/internal/scrcpy/protocol.go), copyright 2026 Brandon McAnsh, Apache License 2.0 (see [LICENSE](LICENSE)). ScrcpyGate adapts the Go stream and packet readers in `server/internal/scrcpy/protocol.go` for optional metadata, scrcpy 5.1 session records, microsecond timestamps and bounded payloads. It uses the existing Android servers packaged with ScrcpyGate.

## Android platform-tools

- Directory: `adb/linux/`
- Version: Android SDK Platform-Tools `36.0.0` (see `adb/linux/source.properties`).
- Purpose: Linux ADB binaries and support files used inside the Docker image.
- Notices: `adb/linux/NOTICE.txt`
- Bundled `adb` SHA-256: `372d800c04c3272729afade8a85d95a70fb1c7e74062d9ab17a92eb7b618096c`

The Docker image also installs Alpine's `android-tools` and runs the `adb` found on
`PATH` (`/usr/bin/adb`). The bundled `adb` above is a glibc build, so it does not
execute inside that musl-based image; it stays for non-Alpine hosts that point
`ADB_PATH` at it.

## jMuxer

- File: `static/vendor/jmuxer.min.js`
- Version: `v2.0.7`
- Upstream: https://github.com/webstream-labs/jmuxer/tree/v2.0.7
- Purpose: H264 remuxing and MSE playback in the browser.
- License: MIT (`static/vendor/JMUXER_LICENSE`)
- SHA-256 of the checked-in LF file: `4c5f204d50f114d116ff6884f4282c1e77d593ccb03c332c98488c07ca315e92`

Git normalizes the file to LF. The previously listed SHA-256 `70381d825b1a2462885fb797bb952692e20993bc76d8f5cf5e13d7d4b0a2d6ae`
corresponds to the same content with CRLF line endings.
Update the version, hash, and bundled license when replacing this file.

## Lucide Icons

- Files: `static/vendor/lucide.min.js`, `static/icons/lucide.svg`, `static/icons/LUCIDE_LICENSE`
- Upstream: https://github.com/lucide-icons/lucide
- Purpose: Self-hosted interface icons used by the ScrcpyGate shell.
- License: ISC

Only the symbols used by the product shell are vendored. Keep the bundled ISC
license and this attribution when updating or redistributing the sprite.

## OnePush

- Package: `onepush==1.10.0` (`requirements.txt`)
- Upstream: https://github.com/y1ndan/onepush
- Purpose: Provider formatting for optional account-scoped external notifications.
- License: MIT; installed from PyPI during image build, not vendored in this repository.

## PyYAML

- Package: `PyYAML==6.0.3` (`requirements.txt`)
- Upstream: https://github.com/yaml/pyyaml
- Purpose: Safely update the recipient field in ALAS's native OnePush YAML configuration.
- License: MIT; installed from PyPI during image build.

## maxminddb

- Package: `maxminddb==3.2.0` (`requirements.txt`)
- Upstream: https://github.com/maxmind/MaxMind-DB-Reader-python
- Purpose: Read local MaxMind DB (MMDB) files for the optional region restriction
  feature. The reader never performs network lookups; it opens a local file.
- License: Apache License 2.0

## HTTPX

- Package: `httpx==0.28.1` (`requirements.txt`)
- Upstream: https://github.com/encode/httpx
- Purpose: GeoIP downloads through explicitly configured HTTP/HTTPS forward proxies,
  with TLS certificate verification and bounded official-host redirects.
- License: BSD 3-Clause; the installed distribution includes its license notice.

## GeoLite2 City and Country data (not bundled)

- Region restrictions and access attribution can download **GeoLite2-City**
  (default), **GeoLite2-Country**, or both at runtime, as selected
  in the admin console. Country codes determine access policy; available region and city
  names are used for display only. **No MMDB file is shipped with this
  repository or the container image**. The default download source is the third-party
  [P3TERX/GeoLite.mmdb release mirror](https://github.com/P3TERX/GeoLite.mmdb/releases),
  which requires no download credentials. Asset sizes and SHA-256 digests from GitHub
  release metadata are verified; this verifies transfer integrity, not a MaxMind signature.
  The optional official MaxMind source requires a license key. No key is bundled: it is
  supplied with `GEO_ACCOUNT_ID` through the `GEO_LICENSE_KEY` environment variable,
  or configured through the admin console in a private data-volume file. It is
  never written to SQLite, logs, responses, or image layers. See the README for
  file permissions and backup handling.
- The mirror identifies MaxMind as the database owner and links the GeoLite2 EULA
  and CC BY-SA 4.0. Using a mirror does not replace applicable data-license obligations:
  https://www.maxmind.com/en/geolite2/eula and https://creativecommons.org/licenses/by-sa/4.0/.
  Direct downloads from MaxMind require a MaxMind account and license key.
- Attribution requirement: applications using GeoLite2 data must be accompanied
  by the notice *"This product includes GeoLite2 data created by MaxMind,
  available from https://www.maxmind.com"*. The admin console shows this
  attribution in the region-restriction card, and it must stay in place when the
  feature is used.
- Version retention: MaxMind's EULA requires ceasing use and destroying old versions
  within 30 days after an updated version is released. ScrcpyGate additionally applies
  a conservative 30-day build-age cutoff and cleans its managed active/backup files.
  Operators maintain externally managed files and archived backups; the application
  does not delete files from an external read-only directory.
- Operators who may not redistribute or host the data can mount an external
  read-only directory (`./geoip:/app/data/geoip:ro`) and set
  `GEO_UPDATE_ENABLED=false`; the in-container updater then stays off and only
  reads the file the operator provides.

## Optional scrcpy-server-v5.1

Official [v5.1 Android server](https://github.com/Genymobile/scrcpy/releases/tag/v5.1), Apache-2.0.
SHA-256 from upstream install_release.sh is 7adb82c9634e015df3b34d7eef44a2a0fde4cd2a5d302a886e438e47f15c1739.
For standard streams, select 5.1 or 3.1 under Quality & transfer → Runtime settings → Transport and connections.
The next capture uses the selected version. Inherit restores the deployment default (SCRCPY_SERVER_VERSION).
WebRTC uses 5.1. Browser scroll messages retain 3.1 units.

## Automatic bitrate variants

scrcpy-server-auto-3.1 and scrcpy-server-auto-5.1 are modified Apache-2.0 builds of
[Genymobile scrcpy](https://github.com/Genymobile/scrcpy) v3.1 and v5.1. Each archive
contains the upstream license. Automatic bitrate uses private message 125
(big-endian bitrate). WebRTC also selects the marked 5.1 build for fixed rates
so it can request a sync frame (126, no payload) without restarting capture.
Both operations call MediaCodec.setParameters on the encoder thread.
The modified source is generated by tools/build_auto_server.py. To rebuild with a local
upstream checkout, Android SDK and JDK, run
`python tools/build_auto_server.py <scrcpy-repo> <sdk-platform-dir> <build-tools-dir>`.
The upstream checkout must contain both pinned commits.

## Go preview

The optional Go service uses chi for routing, coder/websocket for browser streams,
maxminddb-golang for local IP metadata, go.yaml.in/yaml for configuration,
golang.org/x/crypto and x/net for credentials and HTML parsing, and modernc.org/sqlite
for local storage. See [server/go.mod](server/go.mod) and [server/go.sum](server/go.sum)
for the complete module versions and checksums. The preview image and Windows archive
include the corresponding Go and module notices under `licenses/`. The Python delivery
worker retains OnePush 1.10.0. The locally written ALAS companion implements the
existing Runtime protocol independently and does not include the Gyre desktop client.

## Optional WebRTC helpers

The optional Go programs under rtc use [Pion WebRTC v4.2.30](https://github.com/pion/webrtc/tree/v4.2.30), [Pion RTP v1.10.6](https://github.com/pion/rtp/tree/v1.10.6) and [Pion RTCP v1.2.21](https://github.com/pion/rtcp/tree/v1.2.21) under the MIT license. See rtc/go.mod and rtc/go.sum for the complete dependency set. The application image includes both helpers and their Go and module licenses under /app/licenses/rtc/. Redistributors of built helpers should include the applicable Go and dependency copyright notices and license texts.
