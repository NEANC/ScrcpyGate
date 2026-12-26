# Deployment and user guide

[Back to ScrcpyGate](../../README.md) · [简体中文](guide.zh.md)

## Quick start

Use a Linux host with Git, Docker Engine and the **Docker Compose plugin 2.24.0 or newer**.
The host needs access to the container registry and a network path to your Android
device or ADB server.

> [!NOTE]
> This guide tracks the `dev` branch. The installer pulls the published
> `ghcr.io/ange-katrina/scrcpygate:dev` image by default. The tag can move independently
> of your checkout. To run the exact source you cloned, use `./deploy.sh --build-from-source`
> in place of `./deploy.sh --install`.

```sh
git clone --branch dev --single-branch https://github.com/Ange-Katrina/ScrcpyGate.git
cd ScrcpyGate
docker compose version
./deploy.sh --install
```

The installer prepares the data directory, initializes the administrator account,
starts the service and waits for `/healthz`.

1. Save the generated password shown in the terminal on first install.
2. Open [http://127.0.0.1:5000](http://127.0.0.1:5000) on the Docker host.
3. Sign in as `admin`, change the initial password and [add your first device](#connect-a-device).

**Installing on a remote server?** The default bridge deployment listens on the
server's loopback interface. Run this on your computer, replacing `user@server`
with your SSH destination, then open the same local URL.

```sh
ssh -N -L 5000:127.0.0.1:5000 user@server
```

For shared access, configure an [HTTPS reverse proxy](#security-model).

## Connect a device

1. Enable debugging on an Android device you manage. For network ADB, make sure
   the device accepts ADB connections from the deployment network. Complete pairing
   first if your device requires it.
2. Open **Devices** (`/devices`) as an administrator. Choose **Add device** and enter
   the ADB address, for example `192.0.2.10:5555`. Use the actual connection port shown
   by Android. Accept the authorization prompt on the device if it appears.
3. Open **Users and permissions** (`/users`) to grant access to additional accounts. Give view-only
   access to people who only need to watch.
4. Open the workbench (`/mirror`), select the device and start viewing. Choose
   **Acquire control** before sending touch, keyboard or navigation commands.

**Using USB?** If the host already lists your phone in `adb devices`, follow the
[host network instructions](#host-network-and-usb) and use the device serial.

### Workbench controls

| Action | How it works |
| --- | --- |
| Navigate | Right-click for Back or wake, middle-click for Home. Use the toolbar on touch screens. |
| Multi-touch | After acquiring control, pinch to zoom or hold one spot while dragging with another finger. Up to 10 simultaneous touches are supported, depending on your touch screen and browser. Switching tabs or rotating the view ends the current gesture. |
| Enter text | Under **More → Text input**, choose the local input method for clipboard paste or the device input method for physical keystrokes. The active Android field must support paste for clipboard input. |
| Change orientation | Rotate the local picture or restore automatic orientation under **More**. The Android rotation setting stays unchanged. |
| Adjust quality | Select a preset in the display settings. A change may be deferred while other viewers share the stream. |

The configured FPS cap and target bitrate describe encoder settings. Actual frame
rate and bitrate vary with screen activity and device capabilities. A still screen
can produce very few frames. A resolution tier such as 720p preserves the device's
aspect ratio.

## Connect ALAS

### First visit to ALAS management

An unconfigured site shows the setup wizard on the first administrator visit. Installing ScrcpyGate, opening the page and refreshing it do not scan, install or start anything. **Skip for now** dismisses the wizard site-wide. Reopen it under **Connection settings → Setup wizard**. For an existing Runtime, choose **Enter manually**. The URL and token are saved only after verification.

On Linux with ALAS and its dependencies already installed, use the helper as an alternative to the manual steps below. Run it as the ALAS user with a trusted directory. Stop the original instance first and check which tasks may resume on startup.

```sh
# Optional directory search
./deploy.sh --runtime scan
# Replace the sample path and leave this terminal open
./deploy.sh --runtime assist --root /opt/ALAS
```

The helper waits for requests for ten minutes. Click **Check this host → Install Runtime → Start ALAS → Confirm connection** separately. Installation verifies the bundled companion in a private sibling directory and leaves ALAS stopped. Starting ALAS leaves the connection settings unchanged. Exiting preserves completed steps. Without a helper, detection only checks `127.0.0.1:22267` from the ScrcpyGate network namespace.

- The default container is `scrcpygate`. For a native server use `--gate local` with the same Python environment, account and data directory. Use `--python /opt/ALAS/.venv/bin/python` for a custom ALAS interpreter.
- For bridge networking, supply a reachable private host interface such as `--host 192.168.1.20`. Restrict inbound access and check outbound allowlists. Keep ALAS WebUI off the public internet.
- For upstream host-network Compose use `--service ALAS` with a prebuilt image and no unmanaged container for that service. The helper does not install ALAS or its dependencies.
- Replace `assist` with `status`, `stop` or `rollback` using the same options to inspect, stop or archive the managed instance. Protect archives containing plaintext tokens. Disable the connection separately in the admin panel.

### 1. Prepare the Runtime on the ALAS host

Existing Runtime addresses, tokens and bindings remain valid. The offline package contains no credentials or ALAS installation. Its module runs under the existing ALAS interpreter and shares the native WebUI process and port. It supports the authenticated `/api/gyre` endpoints without the desktop client.

1. Download the package from **ALAS management** and extract it beside ALAS. The image contains the prebuilt ZIP. For a Python source installation, create `build` at the repository root, then use Go 1.27 and a POSIX shell or PowerShell 7.4+ to run `go -C server run ./cmd/alas-package > build/alas-runtime.zip`.
2. Set `ALAS_PYTHON` to the existing ALAS interpreter. Run `start.cmd init D:/ALAS` on Windows or `sh start.sh init /srv/ALAS` on Linux. Initialization writes private `config.json` only. The default is `127.0.0.1:22267`. Use `--host` for a protected LAN interface. For Compose, adapt the bundled override to the existing service.
3. Stop the original WebUI before running `start.cmd start` or `sh start.sh start`. Verify the address and `api_token` in the setup wizard. Restrict direct panel access and use HTTPS or a secure tunnel across untrusted networks.
4. For upgrades, back up the old entrypoint and settings, verify `manifest.json` in a fresh directory, then securely copy `config.json`. Stop the old process before starting the replacement. If verification fails, stop the replacement and restore the previous entrypoint.

### 2. Choose an address reachable from ScrcpyGate

Replace the example host and port below with your own. Enter only the scheme, host and port. ScrcpyGate appends the API path.

| Deployment | Example Runtime URL |
| --- | --- |
| ALAS runs on another LAN machine or on the host of a bridge container | `http://192.168.1.20:22267` with the Runtime listening on a reachable private interface |
| Both containers share a Docker network and the Runtime service is named `alas` | `http://alas:22267` using the internal service port |
| ScrcpyGate uses host networking and the Runtime runs on that host | `http://127.0.0.1:22267` |

In bridge mode, `127.0.0.1` refers to the ScrcpyGate container itself. Restrict access to the Runtime port and use trusted HTTPS across untrusted networks. Keep the token out of the URL.

### 3. Save and verify the connection

As an administrator, open **ALAS management → Connection settings** (`/alas`). Enable the ALAS service and turn on **Show ALAS in the workbench** if you want the shortcut.

![ALAS connection settings with an example address and the token omitted](../assets/screenshots/en-US-alas.png)

Enter the **Runtime URL** and **API Token**, then click **Save settings**. Reopen the panel and click **Test connection**. After a successful check, refresh the configuration catalog and confirm that the expected names appear.

> [!IMPORTANT]
> The test uses the address in the form and the **previously saved token**. Save a new or rotated token before testing. Leaving the field blank preserves the stored token. The remote API token and the local ScrcpyGate encryption key serve different purposes.

### 4. Grant access to a regular user

In **Users & ownership**, select a user and click **Add binding**. Choose a device and Runtime configuration. Verify device viewing permission, review **Run and edit** and the default selection, then click **Create binding**. Multiple users can share a configuration on the same device. Permissions and defaults are per user. Changes to the shared configuration affect everyone using it. Administrators can access ALAS without creating a user binding for themselves.

Sharing preserves the existing OnePush recipient. Review personal notification targets on older configurations. Back up data before upgrading. If you roll back to a single-owner version, restore the pre-upgrade backup because the older startup migration removes shared grants.

Sign in as the user, select the linked device and open ALAS in the workbench. Check the configuration name and task status. If only administrators see the configuration, verify ownership, device viewing permission and workbench visibility.

### Connection troubleshooting

| Symptom | What to check |
| --- | --- |
| Timeout or unreachable Runtime | Check the listener, port and firewall from the ScrcpyGate network. For a denied destination, review `ALAS_ALLOWED_HOSTS` and `ALAS_ALLOWED_CIDRS`. For a fixed LAN address, restrict the network list with a value such as `ALAS_ALLOWED_CIDRS=192.168.1.20/32`. Recreate the container after editing `.env`. |
| Missing or invalid token | Save the API token used by the running Runtime and test again. For a decryption error, restore the `.alas-token-encryption-key` that belongs with the database. |
| Web page loads but the catalog is empty | Check that the companion launcher started the correct ALAS instance and that any reverse proxy forwards `/api/gyre/status` and `/api/gyre/configs`. |

## Other installation options

Choose one deployment method per instance. The examples below assume a fresh
checkout and the default `./data` directory.

### Docker Compose

For a manually managed bridge deployment, prepare a writable data directory for
the container user and start the published image.

```sh
sudo install -d -m 700 -o 100 -g 101 ./data
docker compose up -d --pull always --wait
sudo cat ./data/initial_admin_password.txt
```

On a fresh database, the default configuration saves the generated password in
this private file. Changing or resetting the password removes the file. Startup
or periodic maintenance also removes it after 24 hours. An existing administrator
keeps their password.

Compose accepts a missing `.env` file. See the [configuration guide](configuration.md)
for overrides or the [standalone Docker guide](docker-run.md) for
deployments without Compose.

### WebRTC behind a reverse proxy

The default Compose file publishes TCP 5000 for the web application and UDP 5001 for WebRTC. Update the port mapping when upgrading an older installation. Keep HTTPS and WebSocket traffic on the existing reverse proxy. For external viewers, forward one UDP port to the gateway and set its LAN address, public IPv4 or DNS name, and external UDP port in the global transport settings. See the [WebRTC deployment guide](../../rtc/README.md).

### Host network and USB

On Linux, use [compose.host.yaml](../../compose.host.yaml) to reach an ADB server on the
host's loopback interface. First confirm that `adb devices` on the host lists the
phone as `device`. Prepare the data directory as above and set these values in `.env`
**before starting the service**.

```dotenv
WEB_SCRCPY_BIND=127.0.0.1
WEB_SCRCPY_PORT=5000
ADB_SERVER_SOCKET=tcp:127.0.0.1:5037
```

```sh
docker compose -f compose.host.yaml up -d --pull always --wait
```

> [!WARNING]
> Host networking uses the host's interfaces directly. Without an explicit bind
> address, the host variant defaults to `127.0.0.1`. Keep ADB private and use
> `-f compose.host.yaml` for subsequent Compose commands on this instance.

### Port overrides and WebSocket-only deployments

Keep persistent values in the project `.env`. To layer a temporary port file, run
`sh ./deploy.sh --compose --env-file ports.env config --quiet`. The equivalent
bridge command is `docker compose --env-file .env --env-file ports.env -f compose.yaml config --quiet`.
Passing only the second file can reset the image, mounts, ports and runtime options.
Keep full configuration output private. Temporary files apply to that invocation only.

For prebuilt images, set `SCRCPYGATE_NETWORK_MODE=ws` in `.env` to publish only
the HTTP TCP port and disable WebRTC while retaining saved preferences. This requires
the updated image, deployment script, `compose.yaml`, `compose.unpublished.yaml`
and `compose.ws.yaml`. Use `-f compose.ws.yaml` for manual management.
Change back to `bridge` to restore UDP. Switching requires a maintenance window for
`sh ./deploy.sh --restart`, which disconnects viewers. The dashboard WebRTC
switch alone keeps the UDP publication available for later use.

## Configuration

| Location | What belongs here |
| --- | --- |
| [`.env.example`](../../.env.example) → `.env` | Host binding, port, data path, image reference, public URL and environment overrides. |
| [`config.example.yaml`](../../config.example.yaml) → `data/config.yaml` | Optional grouped application settings. Enable with `SCRCPYGATE_CONFIG_FILE=/app/data/config.yaml` in `.env`. |
| Admin console (`/admin`) | Accounts, device grants, login protection, quality profiles, notifications and role-specific workbench settings. |

For settings supported by all layers, saved admin overrides take precedence over
nonempty environment values, then YAML, then built-in defaults. Recreate the
container after changing `.env` so Compose passes the new values to the application.

### Security model

The browser connects to ScrcpyGate over HTTP and WebSocket. The gateway checks
device permissions and control ownership. Toolbar visibility only changes what
users see. Keep ADB endpoints on a private network.

- Terminate TLS at a reverse proxy that supports WebSocket upgrades. Set
  `PUBLIC_BASE_URL`, `ALLOWED_HOSTS` and `ALLOWED_ORIGINS` to match the public site.
- Set `SESSION_COOKIE_SECURE=true` for HTTPS. When enabling `TRUST_PROXY`, restrict
  `TRUSTED_PROXY_IPS` to the proxy addresses seen by the application.
- Follow the [proxy configuration example](configuration.md#minimal-reverse-proxy-setup)
  and run `./deploy.sh --check-production` against your deployment's `.env`.
- Test geographic access rules in observation mode before enforcing them. An
  unavailable or stale database can block access in enforcement mode.

## Operations

Run `./deploy.sh` in an interactive terminal for the menu, or use
`./deploy.sh --help` for the full command list. These examples apply to the
installer-managed bridge deployment.

| Task | Command |
| --- | --- |
| Check the environment and service | `./deploy.sh --check` |
| Inspect status or recent logs | `./deploy.sh --status` · `./deploy.sh --logs 100` |
| Start, stop or restart | `./deploy.sh --start` · `./deploy.sh --stop` · `./deploy.sh --restart` |
| Create or list backups | `./deploy.sh --backup` · `./deploy.sh --list-backups` |
| Reset the administrator password | `./deploy.sh --reset-admin` |
| Remove the service and keep its data | `./deploy.sh --uninstall` |

### Backups and recovery

> [!IMPORTANT]
> Save **`.env`, external secrets and any custom configuration files separately**.
> Restoring an archive replaces the data directory. Check `MANIFEST` before restoring
> an older archive. It may lack the YAML file, pairing keys or history.

The archive includes `webscrcpy.db` and, when present, `mirror-history.sqlite3`,
`config.yaml`, `.alas-token-encryption-key`, GeoIP settings and the container's
`.android/adbkey` and `.android/adbkey.pub`. Keep a private off-host copy of the
archive. A host ADB server keeps its own identity outside this directory.

Online backups snapshot each database separately. If a snapshot or transfer fails,
the command leaves earlier backups intact. For a single point in time across both
databases, stop all writers before running the backup.

To restore, verify the archive and its checksum, preserve the current data and
configuration, then run `./deploy.sh --restore /path/to/backup.tar.gz`. Use
`--no-restart` if you need to put the YAML file back before starting the service.
Use `--data-only` only after the service is stopped. It checks Docker for an active
writer and does not stop or start the service itself, even on a copy failure.
Check the restored configuration and device access before discarding the old copy.

### Updates

For an existing, running installation, review the [published images](https://github.com/Ange-Katrina/ScrcpyGate/pkgs/container/scrcpygate)
and [backup notes](#backups-and-recovery) first. To follow the saved update source, run

```sh
./deploy.sh --update
```

To select an image explicitly, use `./deploy.sh --update --image IMAGE_REFERENCE`.
Use a published digest for a reproducible deployment. The updater checks service
health and attempts to restore the previous image if the replacement fails.

**Image rollback leaves database changes in place.** An incompatible migration may
require the matching data backup. Updating the image also leaves the host's
deployment script and Compose files unchanged. Review those files separately
when upgrading across releases.

## Troubleshooting

| Symptom | First check |
| --- | --- |
| The login page only opens on the server | Use the SSH tunnel in [Quick start](#quick-start) or configure the public proxy. |
| The administrator sees a device but a user cannot | Check that account's device grants and expiry date in **Users and permissions**. |
| A phone stays offline | Check the ADB address, authorization prompt and reachability from the selected Docker network. For USB, check the host ADB server and serial. |
| The page loads but video fails behind a proxy | Verify WebSocket upgrades and the exact public origin, including scheme and port. |
| The container reports a permission error on `.init-db.lock` | Check that the mounted data directory is writable by UID 100 and GID 101. |
| Geographic rules block administrator access | Run `./deploy.sh --geo-off` on the host, then review the policy and database status. |

## Development (uvicorn)

For local development, use Python 3.12, install ADB on the host and run from the
repository root. Use a separate data directory for development.

```sh
python3.12 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements-dev.txt
export WEB_SCRCPY_DATA_DIR="$HOME/.local/share/scrcpygate-dev"
export PUBLIC_BASE_URL=http://127.0.0.1:5000
export ALLOWED_HOSTS=127.0.0.1,localhost
export SESSION_COOKIE_SECURE=false
python -m uvicorn app.main:app --host 127.0.0.1 --port 5000
```

Direct Uvicorn runs read the process environment. Export any overrides you need
from the [configuration reference](configuration.md). The static
frontend requires no build step.

[Contributing](../../CONTRIBUTING.md) · [UI layout](../contributing/ui-layout.md) ·
[CI and releases](ci-cd.md) · [Report a vulnerability](../../SECURITY.md)

Licensed under [Apache 2.0](../../LICENSE). See [third-party notices](../../THIRD_PARTY.md)
for bundled software and licenses.
