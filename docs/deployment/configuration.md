# Optional settings

[Deployment guide](guide.md) · [简体中文](configuration.zh.md) · [Example](../../.env.example)

## Start without configuration files

Local deployments need no `.env` file. For a public HTTPS proxy, create `.env` beside the selected Compose file and set your own URL.

```dotenv
PUBLIC_BASE_URL=https://gate.example.com
```

Apply changes with `docker compose up -d --wait scrcpygate` or `docker compose -f compose.full.yaml up -d --wait scrcpygate`. A process restart alone retains the old environment. The [Nginx example](guide.md#security-model) uses a proxy on the Docker host.

## Overrides

| Variable | Default | When to change it |
| --- | --- | --- |
| `WEB_SCRCPY_PORT` | Host TCP 5000 | Change a conflicting port and update the proxy upstream |
| `WEB_SCRCPY_BIND` | `127.0.0.1` | Bind a protected LAN address for a remote proxy and restrict sources |
| `TRUSTED_PROXY_IPS` | With a public URL, trust only the host end of the Docker bridge | For another proxy, enter the actual source IP seen by the gateway. Separate multiple IPs with commas |
| `WEB_SCRCPY_DATA_HOST` | Project-specific `data` volume | Use an absolute writable directory when migrating |
| `SCRCPYGATE_IMAGE` | `ghcr.io/neanc/scrcpygate:latest` | Select a [versioned or local image](ci-cd.md#deploy-manually) matching the project files |
| `ALAS_IMAGE` | `ghcr.io/neanc/alas-alpine-runtime:latest` | Select the ALAS runtime version independently (Linux amd64) |
| `ALAS_REPO_PATH` | `./AzurLaneAutoScript` | Writable ALAS checkout containing `gui.py`. Relative paths resolve beside the full Compose file |
| `REDROID_IMAGE` | `redroid/redroid:12.0.0-latest` | Select a ReDroid image compatible with the existing Android data |
| `SCRCPYGATE_WS_ONLY` | `false` | Force WebSocket video with `true`. Remove the UDP mapping too if unused |
| `SG_RTC_UDP_PORT` | `5001` | Change the shared host and container [WebRTC](../../rtc/README.md) UDP port |
| `SG_RTC_LAN_IP` | First private IPv4 from `WEB_SCRCPY_BIND`, then `PUBLIC_BASE_URL` | Set the Docker host IPv4 reachable by devices and LAN viewers if missing or if the URL points to a separate proxy |
| `SG_RTC_PUBLIC_HOST` | Host from `PUBLIC_BASE_URL` if suitable | Use a separate IPv4 address or DNS name for UDP |
| `SG_RTC_PUBLIC_PORT` | Follows `SG_RTC_UDP_PORT` | Change only for an external UDP port mapping. Web ports are ignored |
| `ADB_SERVER_SOCKET` | The gateway's own ADB service | Reuse a reachable, protected ADB server |
| `ALAS_ALLOWED_HOSTS` / `ALAS_ALLOWED_CIDRS` | Local and selected private networks | Restrict or authorize specific ALAS destinations |

A proxy on the same Docker network can target `http://scrcpygate:5000` directly. Trust only the actual proxy source. An HTTPS URL enables Secure cookies, so use that domain to sign in. The gateway reads `.env`. Keep unrelated credentials out of it and avoid sharing rendered Compose output containing secrets.

On upgrade, GeoIP region restrictions are removed. If `geo_mode=enforce` was enabled in the existing database, configure the equivalent country access rule in the reverse proxy before upgrading. ScrcpyGate no longer applies the saved setting.

## OIDC single sign-on

Both Compose variants use local accounts by default. You can enable sign-in with an existing identity provider later. Set up the local administrator and [HTTPS proxy](guide.md#security-model) first, then choose one issuer.

- **Pocket ID** can verify passkeys directly. Create a confidential client in [Pocket ID](https://pocket-id.org/docs/setup/connect-an-app).
- **Tinyauth** can [delegate sign-in to Pocket ID](https://tinyauth.app/docs/guides/pocket-id/) and act as an [OIDC server](https://tinyauth.app/docs/guides/oidc/). Create a separate client for ScrcpyGate in Tinyauth and use its issuer and credentials below. To keep local login available, allow the browser to reach the gateway sign-in and callback pages without an additional site-wide authentication challenge.

Register `https://gate.example.com/auth/oidc/callback` with your hostname and any nonstandard port. Grant the intended users access to the client. The provider needs OIDC discovery, the authorization code flow and the `openid` scope. The gateway uses PKCE S256. Both the browser and the gateway need to reach the provider and trust its HTTPS certificate.

Set the following in the gateway's `.env` using the provider's exact issuer. To read a mounted secret, replace `OIDC_CLIENT_SECRET` with `OIDC_CLIENT_SECRET_FILE` pointing to the file inside the container.

```dotenv
PUBLIC_BASE_URL=https://gate.example.com
OIDC_ISSUER=https://id.example.com
OIDC_CLIENT_ID=<client-id>
OIDC_CLIENT_SECRET=<client-secret>
OIDC_AUTO_LOGIN=false
```

1. [Recreate the gateway](#start-without-configuration-files). With `docker run`, supply the same environment variables and reuse the data volume.
2. Sign in with your local password. Select your avatar → **Account settings → Link single sign-on**. Confirm your password and authorize the app. Each local account can link one identity. The gateway matches the issuer and subject (`iss`, `sub`). It never creates, merges or promotes accounts based on a name or email.
3. Sign out and choose **Single sign-on**. Admins land in Administration and other users in the casting workspace. Local device and ALAS permissions, account status and expiry still apply. Complete any mandatory password change locally first.
4. To redirect automatically, set `OIDC_AUTO_LOGIN=true` and recreate the gateway. Use `/login?local=1` to skip the redirect. Signing out ends the current gateway session. On shared devices, sign out of the provider too.

**Recovery and migration**

Unlinking ends all OIDC sessions for the account. An administrator password reset or `reset-admin` also unlinks the identity. Changing your own password preserves the link. Remove the OIDC variables and recreate the gateway to disable SSO while retaining local credentials and links. Unlink and relink when changing providers, clients or a username that changes the subject. To revoke access immediately, disable the local account in ScrcpyGate. Changes to provider sessions do not end existing gateway sessions.

## Admin settings

- **Devices** accepts an ADB address. Check the connection again after network changes.
- **ALAS management** controls the optional service, WebUI password, workbench entry and user bindings. Standalone installations start with ALAS disabled. See [full project setup](guide.md#first-boot-of-the-full-project) for automatic initialization.
- **Security** manages sign-in, sessions, IP bans and optional access details. Audit events cover authentication, permissions, devices, control ownership and admin actions. Access detail collection defaults to off and can be enabled for direct record lookup.
- **Quality & transfer** manages device and global settings. Device overrides take precedence over global settings, then environment variables, legacy YAML and built-in defaults. Choose **Inherit** to clear an override. The editor shows where each value comes from and whether it overrides its parent.
- **[Notifications](notifications.md)** offers all 18 OnePush providers. Use the channel-specific fields and test with a designated recipient.

In **Video & transport**, custom presets accept a long edge of 640–1920 pixels in either orientation, including 640 × 360 and 360 × 640. Fullscreen-only presets require at least 1280 pixels. If the new preset is disabled, select it and save the settings to enable it. The editor shows the stored dimensions even when the resolution cap reduces the preview.

## Mirror playback

WebRTC takes over once it displays a frame. While connecting or falling back to WebSocket, a secure page automatically tries WebCodecs for a single H.264 raw-v2 stream. The browser chooses a decoder first. On failure, the player retries once with a software preference, then loads JMuxer and MSE on demand. Switching players leaves the shared video quality unchanged.

Use HTTPS for public access. Local browsers can also use WebCodecs on `http://localhost` or `http://127.0.0.1`. Plain HTTP over a LAN, grid views and legacy streams use the compatibility player. The same applies if the browser lacks decoder support or blocks access to session storage.

To troubleshoot playback, run `sessionStorage.setItem('sg.webcodecs', '0')` in the current tab's console, then stop and reopen the mirror. Run `sessionStorage.removeItem('sg.webcodecs')` and reopen the mirror to restore automatic selection. WebRTC remains available in both cases.

## Automatic bitrate feedback

Auto is enabled by default. In **Video & transport → Adjust uplink budget**, set `SG_AUTO_UPLINK_MBPS` (0.5–1000 Mbps) globally or per device. Device overrides take precedence over global settings, environment, YAML and the 10 Mbps default, in that order. Reset removes the override. Changes apply on the next capture. Joining a running stream keeps its current settings.

Each device reserves 20% and shares the remaining budget across viewers. Three viewers on 10 Mbps can target up to 2.6 Mbps each. Keyframes and retransmissions may exceed that target briefly. The fixed 10 Mbps preset caps each stream at 6.5 Mbps. The default `SG_AUTO_RATE_POLICY=controller_first` uses a uniquely matched controller's feedback from the last 2.5 seconds, otherwise it uses `shared` feedback. Both policies respect gateway queue congestion and measured output.

Upgrades keep explicit presets, budgets and policies. Older releases stored both the default and Custom as blank. The first upgrade enables Auto once for blank settings. To turn it off, save Custom or a fixed preset. This choice persists across restarts.

### Reading stream diagnostics

Open the statistics in a single viewer's status bar. The gateway samples encoded H.264 and combined viewer egress over roughly three seconds. Egress counts successful WebSocket video payload writes and bytes written by each viewer's WebRTC ICE transport, including retransmissions. It excludes the device uplink, internal mirror, unrelated traffic and lower-layer overhead. The browser shows its own receive rate over a shorter interval. Upgrade the gateway and bridge together. A missing bridge sample appears as a dash.

Auto tries constant bitrate on framed raw streams when the encoder advertises support or matches the Android AVC software encoders tested on ReDroid. When the probe cannot return details for a recognized ReDroid build, Auto tries the device's default encoder with the same hint. If no IDR with decoder configuration arrives, it retries without the hint. Explicit VBR and fixed network settings keep their existing behavior. Two consecutive samples more than 20% over the quality ceiling can lower the target. A single large keyframe can temporarily raise the measured rate.

Upstream delay increase compares elapsed arrival time with the advance of the source timestamps over up to three seconds. WebCodecs reports the gap between the newest submitted and last drawn timestamps. Native WebRTC uses mean jitter buffer delay and MSE uses remaining buffered time. Two active intervals at or above 350 ms flag delayed playback. Auto uses this feedback when adjusting bitrate. MSE can also seek closer to live playback.

Sampled taps and key presses show the time to receive confirmation of the gateway's control write and the time from input to the first presentation after that receipt. Neither confirms an app response. Samples expire after five seconds. A still screen can legitimately show a dash. Inputs are never replayed.

## Legacy runtime YAML and secrets

Set deployment and automated runtime values with environment variables in `.env`. Use the admin editor for interactive runtime tuning, which is stored in SQLite. Existing runtime YAML remains readable for compatibility by mounting it read-only and setting `SCRCPYGATE_CONFIG_FILE` to its container path. The limit is 64 KiB. Supported groups are `encoder`, `adb`, `transport`, `logs`, `sessions` and `login`. See the [runtime catalog](../../server/internal/config/runtime.json) for keys. Runtime YAML is being phased out and is not recommended for new deployments. Keep secrets and deployment ports outside runtime settings.

Before upgrading, remove `ADB_ROTATION_RESTART_FALLBACK` and `ADB_ROTATION_POLL_INTERVAL` from `adb` and `VIEWER_WATCH_RETENTION_DAYS` from `logs` in the old YAML file. These obsolete keys prevent startup. The database migration removes the corresponding stored settings automatically.

Set the `admin` password on the login page before publishing the gateway. For unattended deployments, an explicitly supplied `INITIAL_ADMIN_PASSWORD_FILE` still works on an empty database. The gateway never writes a plaintext password file.

The ALAS and OnePush encryption key lives in `.alas-token-encryption-key` in the data volume by default. Use `ALAS_TOKEN_ENCRYPTION_KEY_FILE` for an external key file. [Back up](guide.md#backups-and-recovery) before rotating keys.

## Automatic stream cleanup

Common controls cover idle control release, stopping playback after leaving the page and advance warnings. The last-viewer shortcut opens the disconnect grace period.

Open **Admin → Quality & transport → Auto-stop**. Settings are stored in SQLite. No Compose changes are needed.

New installations release control after 5 minutes without a successful device command. Viewing continues. With focus mode turned off, the workbench stops watching after 30 minutes without interaction or 5 minutes in a hidden tab, whichever occurs first. Focus loss is optional. Switching tabs does not restart a running focus timer. Only the inactivity timeout can be disabled separately for [Console](multiview.md) previews.

The 60-second warning is included in the timeout. Clicks, drags, scrolling and keyboard input count as activity. Heartbeats, pointer movement without dragging, automatic reconnects and incoming frames do not. Keep watching resets inactivity only. Restart stopped views manually. The server checks deadlines using the latest browser reports. Frozen tabs may miss warnings.

When all viewers have left or disconnected and no reservations remain, the encoder stops after the transport grace period (`MIRROR_VIEWER_DISCONNECT_GRACE`, 5 seconds by default). Focus mode is enabled by default and uses a 30-second grace period and a 300-second timeout in place of the separate visibility, blur and inactivity timers. With focus mode off, a session limit can be set per viewer. It is disabled by default.

## ALAS instance guard

The gateway enables recovery when it observes an instance running. The proxied native WebUI reports scheduler changes directly. For a task started outside the gateway, refresh the directory to detect it. The background check polls enabled instances every 30 seconds. Stopping a task in the gateway clears its active guard. An explicit opt-out in the config directory survives restarts. The dashboard, Console and ALAS management page query ALAS on first load and manual refresh. Automatic updates reuse cached results. Refresh the directory to see new configurations. Saving menu visibility does not contact ALAS. A result older than 90 seconds appears as unknown.

Recovery requires a confirmed failure and valid run permissions. Idle, authentication errors, disconnections and unknown status never trigger recovery. After the first attempt the next two attempts must wait at least 30 seconds and 2 minutes respectively. After three attempts the administrator must re-enable recovery. Failed requests are audited and an administrator is notified.

Account expiry revokes access and leaves ALAS running.

## Downloading logs

The admin log page downloads ZIP files directly. Clients calling `POST /api/admin/logs/export-full` must save the successful `application/zip` response as binary data. Remove the old JSON and Base64 decoding step. Add `?runtime_only=true` for runtime logs alone. Errors still return JSON.
