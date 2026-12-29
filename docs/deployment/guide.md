# Deployment and user guide

[Back to README](../../README.md) · [简体中文](guide.zh.md)

## Quick start

Use Docker Engine with Compose 2.24+ in the directory holding the selected file. HTTP listens on `127.0.0.1:5000`. Both files also publish UDP 5001 for WebRTC. For remote setup, keep this tunnel open and visit [the login page](http://127.0.0.1:5000). Use the HTTPS domain after configuring the proxy.

```sh
ssh -N -L 5000:127.0.0.1:5000 user@server
```

### Docker Compose

Choose one Compose file in [Quick start](../../README.md#quick-start). The gateway runs on Linux amd64 and arm64. For the full stack, prepare an independent ALAS checkout. [Migrate old profiles](#upgrade-from-earlier-versions) before switching.

| Goal | Start | First setup |
| --- | --- | --- |
| Use a phone or emulator you already have | `docker compose up -d --wait` | Add the device and optionally enable ALAS |
| Include an emulator and ALAS | `docker compose -f compose.full.yaml up -d --wait` | Automatically bind `admin → ReDroid 01 → alas` |

Choose one command. The projects are `scrcpygate` and `scrcpygate-full`. Each runs independently. The commands below and the admin recovery prompts assume the standalone gateway. For the full project, add `-f compose.full.yaml` after `docker compose` in every command, including password reset, logging and shutdown.

```sh
docker compose ps
```

**Keep the gateway private during setup.** Open [the login page](http://127.0.0.1:5000/login) locally or via SSH. On an empty site the first person to complete setup becomes the administrator. Enter and confirm a password for `admin` (at least 12 characters by default). You go straight to the workbench. The database stores only a password hash. Enable the public reverse proxy after signing in.

Existing accounts keep their passwords. On startup the gateway removes any old initial password file. If you forgot your password, never signed in to an older installation or imported users without an administrator, use Bash on the server to enter a new password. The command reads it from standard input and revokes all sessions for `admin`.

```bash
read -rs -p "New admin password: " password
printf '\n'
printf '%s\n' "$password" | docker compose exec -T scrcpygate /app/bin/scrcpygate reset-admin
unset password
```

### First boot of the full project

- Use an x86_64 Linux host with BinderFS and PSI. Only ReDroid runs with `privileged` access. Check that the host permits privileged Android containers. Multiple instances cannot share one legacy set of Binder devices. If Android reports that it cannot open the Binder driver, check access to the Binder devices inside ReDroid or switch to a BinderFS host.
- When creating the first admin, the gateway binds `ReDroid 01` and the default `alas` profile to `admin`. It connects to `http://alas:22267` on the private network. Existing accounts keep their settings and bindings. The default ALAS service has no password or published port. Only attach trusted services to its network.
- Compose mounts `./AzurLaneAutoScript` at `/AzurLaneAutoScript` for the [ALAS runtime](https://github.com/NEANC/Linux-X86-Conda-or-Pixi-ALAS/tree/master/Docker). Set `ALAS_REPO_PATH` in `.env` to use another writable checkout containing `gui.py`. Run only one ALAS per directory. The runtime manages `config/deploy.yaml`, ALAS manages its updates and the gateway has no access to the checkout.
- Gateway assignments control access. In a new `alas` profile, set the emulator serial to `redroid:5555` and save. For an existing installation check the profile name, device address and WebUI password. ALAS starts idle. Streaming works without a running game.

### Docker run

To run the gateway alone without Compose, create a private Docker network and publish only the gateway ports.

```sh
docker network create gate
docker run -d --name scrcpygate --network gate --restart unless-stopped \
  --cap-drop ALL --security-opt no-new-privileges:true \
  -p 127.0.0.1:5000:5000 -p 5001:5001/udp -v gate-data:/app/data \
  -e SCRCPYGATE_COMPOSE_DEFAULTS=true ghcr.io/neanc/scrcpygate:latest
```

Run either of the following commands to add ReDroid or ALAS. The host requirements above still apply. Prepare ALAS as in [Quick start](../../README.md#quick-start) or substitute the absolute path of your checkout.

```sh
docker run -d --name redroid --network gate --restart unless-stopped \
  --privileged -v redroid-data:/data redroid/redroid:12.0.0-latest \
  androidboot.use_memfd=1 androidboot.redroid_width=1280 androidboot.redroid_height=720 \
  androidboot.redroid_dpi=240 androidboot.redroid_fps=15 androidboot.redroid_gpu_mode=guest

docker run -d --name alas --network gate --restart unless-stopped --init \
  --mount "type=bind,src=$PWD/AzurLaneAutoScript,dst=/AzurLaneAutoScript" \
  -e TZ=Asia/Shanghai ghcr.io/neanc/alas-alpine-runtime:latest
```

After signing in, add `redroid:5555` and [connect ALAS](#connect-an-existing-installation) at `http://alas:22267`. To preset those addresses when creating the first admin, add `-e SCRCPYGATE_FULL=true` before the gateway image name. Configure other service names manually. Set the emulator serial in ALAS to `redroid:5555` as well.

## Connect a device

In **Devices → Add device**, enter an ADB address. The display name is optional. Saving attempts a connection. Select the online device and acquire control to interact. Grant each regular user the required device permissions separately.

| Device | What to enter |
| --- | --- |
| Network ADB on port 5555 | An IP such as `192.168.1.30` |
| Custom port or service on a shared Docker network | `192.168.1.30:37121` or `emulator:5555` |
| Android wireless debugging | Pair inside the gateway first, then enter the connection port shown on Android |

```sh
docker compose exec scrcpygate adb pair 192.168.1.30:37001
docker compose exec scrcpygate adb devices -l
```

Replace the example pairing and connection ports with the two ports shown on the phone. If authorization is pending, approve it on the device. For an unreachable device, check the route, firewall and debugging port from the container. For USB, give the gateway access to the ADB server that sees the phone and enter the listed serial. The default project has no USB mount.

### Workbench controls

Select a device in the sidebar for a single stream. Administrators can also use **Console** to preview and control several devices. See [Console and linked view](multiview.md) for layout, synchronized input and phone controls.

| Action | How it works |
| --- | --- |
| Navigate | Right-click for Back or wake, middle-click for Home. Use the toolbar on touch screens. |
| Multi-touch | After acquiring control, pinch to zoom or hold two spots while dragging with a third finger. Lifting one finger leaves the others active. Up to 10 simultaneous touches are supported, depending on your touch screen and browser. Switching tabs or rotating the view ends the current gesture. |
| Enter text | Under **More → Text input**, choose the local input method for clipboard paste or the device input method for physical keystrokes. The active Android field must support paste for clipboard input. |
| Change orientation | Rotate the local picture or restore automatic orientation under **More**. The Android rotation setting stays unchanged. |
| Adjust quality | Select a preset in the display settings. A change may be deferred while other viewers share the stream. |

The configured FPS cap and target bitrate describe encoder settings. Actual frame
rate and bitrate vary with screen activity and device capabilities. A still screen
can produce very few frames. A resolution tier such as 720p preserves the device's
aspect ratio.

## Connect ALAS

The full stack already connects to ALAS. The standalone gateway starts with ALAS disabled. Disabling it preserves settings and assignments.

### Connect an existing installation

1. Start the built-in ALAS WebUI. Enable ALAS under **ALAS management → Connection settings**.
2. Enter the WebUI root URL as seen by the gateway, for example `http://alas:22267` on a shared Docker network or `http://192.168.1.20:22267` on a LAN. Inside a container, loopback points to the container itself. Prefer trusted HTTPS between machines. Keep ALAS private.
3. If the WebUI has a password, enter it. Check the connection and save. A blank field keeps the saved password for the same address. When changing the address, supply the password again or clear the saved one.
4. Check the config directory. Admins can match devices by ADB address. Automatic binding requires a unique host and port. Assign loopback, USB or ambiguous devices manually.
5. In **Users & ownership → Add binding**, select a user, device and config. Confirm view access and grant run or edit access as needed. Admins can inspect unassigned configs in the directory.

![Connection settings showing the internal WebUI address](../assets/screenshots/en-US-alas.png)

### Profile settings and native WebUI

Select an authorized instance in the sidebar to edit its profile in the workbench. To keep the stream visible, turn on [Linked view](multiview.md#use-alas-alongside-the-streams) first. Stop the task before editing a permitted field. The gateway reads it back in a fresh session. After a conflict or a disconnect, refresh before retrying. Instance-wide settings require an administrator.

Administrators can open **ALAS management → Native WebUI** to access every instance and its logs. This page carries full ALAS privileges. The gateway serves it in an isolated browser context and revokes access on logout. Use local WebUI assets (`CDN: false`). The gateway has no separate live log feed.

Under **ALAS management → Hide menus**, select a profile to load its menu. Search by name or ID, check the items to hide and save. Rules apply across profiles by menu ID. The **Standard user** column blocks reading and editing the selected tasks in the workbench. A dash marks entries already unavailable to standard users. The **Native WebUI** column hides links on the administrator’s proxied page after a reload. It leaves admin privileges unchanged. To clear the rules, choose **Restore defaults** and save.

The gateway opens native PyWebIO at `/?app=index&session=NEW`. The browser only connects to ScrcpyGate. Check the WebUI listener, network, `ALAS_ALLOWED_HOSTS` and `ALAS_ALLOWED_CIDRS` if it fails. If the page loads but discovery fails, check WebSocket upgrades, password and ALAS version. Upstream protocol changes may require a gateway update.

### Upgrade from earlier versions

**The new deployment does not read the old `alas` volume automatically.** Keep the project name and old volumes. [Back up](#backups-and-recovery) first. If the old ALAS container still exists, run these commands before replacing the old Compose file. Use a fresh checkout. The copy preserves upstream templates.

```sh
docker compose -f compose.full.yaml stop alas
old=$(docker compose -f compose.full.yaml ps -aq alas)
mkdir -p backups
backup=$(mktemp -d ./backups/alas.XXXXXXXX)
docker cp "$old:/data/config/." "$backup/"
git clone --depth 1 https://github.com/LmeSzinc/AzurLaneAutoScript.git AzurLaneAutoScript
cp -n "$backup/deploy.yaml" "$backup"/*.json AzurLaneAutoScript/config/
```

This example uses the default `./AzurLaneAutoScript` directory. If you set `ALAS_REPO_PATH` in `.env` or your shell, make sure it points to the checkout that received the profiles. For an existing checkout skip the clone and reconcile matching files manually. `cp -n` skips existing files.

If you have only the volume, check its name with `docker volume ls`, mount it read-only in a temporary container and recover the files from `config/`. Logs and screenshots remain in `log/` and `screenshot/` on the old volume.

Switch to the new `compose.full.yaml`, remove any old `ALAS_IMAGE` override and retire custom launcher mounts. Review update settings and `Run` in `config/deploy.yaml`. Native ALAS may parse all-digit passwords as integers, dropping leading zeros. Choose a password containing letters and update the gateway connection settings too. Keep old volumes for rollback and avoid `docker compose down -v`.

## Security model

For a public HTTPS endpoint set the actual browser URL in the root `.env`. Include a nonstandard port if applicable.

```dotenv
PUBLIC_BASE_URL=https://gate.example.com
```

Add this location to a TLS-enabled Nginx server on the Docker host. It replaces incoming forwarding headers and serves the gateway at the root of the domain.

```nginx
location / {
    proxy_pass http://127.0.0.1:5000;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
}
```

Run `docker compose up -d --wait scrcpygate`, check and reload Nginx, then sign in via the domain and verify streaming and control. HTTPS enables Secure cookies. The default host proxy setup trusts only the host end of the Docker bridge. See [optional settings](configuration.md) for other proxy locations.

Keep ADB and ALAS private. The HTTPS proxy supports streaming over WebSocket. For direct [WebRTC](../../rtc/README.md), allow UDP 5001 from the device and viewers. If the HTTP proxy host does not accept UDP, use a separate `SG_RTC_PUBLIC_HOST` for media or rely on fallback.

## Operations

### Backups and recovery

Run `docker compose stop` before taking a consistent snapshot or archive. Use `docker compose config --volumes` to list volume keys. Physical names normally start with the project name followed by an underscore.

| Storage | Contents |
| --- | --- |
| `data` | Main database `webscrcpy.db`, encryption key, ADB identity and logs |
| Host checkout at `ALAS_REPO_PATH` | Back up `config/`, `log/`, `screenshot/` and the ALAS source revision separately |
| `redroid` | Android user data |

Save `.env`, external keys and custom bind mounts separately. Restrict access to backups. Restore all volumes from the same snapshot with their permissions intact, then start the same project.

Older bind mounts require explicit migration. Stop the old service and copy the complete directory. Set `WEB_SCRCPY_DATA_HOST=/srv/scrcpygate/data-copy` in `.env` and grant the container's `app` user read and write access. Verify encryption keys, ADB identity and the database on the copy. Never have two instances write the same data.

### Gateway data upgrade

Stop the service and back up the entire `data` volume and any external keys. If you used GeoIP restrictions, configure and verify equivalent rules at your reverse proxy before upgrading. IP bans remain available in the gateway.

First startup upgrades `webscrcpy.db` from schema 3 to 4. Accounts, device grants, ALAS bindings, notification settings, basic audit events and access details are preserved. The migration removes personal viewing history, obsolete login challenges, access summaries, region fields and advanced alerts. Login protection continues using proof of work. Restore the pre-upgrade snapshot and matching image to roll back.

The next stream probes encoder capabilities again and caches them in the main database. The gateway leaves existing `codec-cache.db` and `mirror-history.sqlite3` files untouched. Archive them after the rollback window. The SQLite `-wal` and `-shm` files belong to the main database.

### Updates

Back up and [update the selected service](ci-cd.md#deploy-manually) independently. Check login, device access, profiles and streaming. To roll back, restore that service’s previous image, configuration and matching data snapshot.

## Troubleshooting

| Symptom | Action |
| --- | --- |
| Cannot open port 5000 remotely | Use SSH or the HTTPS proxy for the loopback listener |
| Redirected back to login | Check the URL against `PUBLIC_BASE_URL`, forwarded Host and scheme, and trusted proxy IP |
| Page works but streaming disconnects | Check WebSocket upgrade headers, idle timeout and device authorization |
| Full stack fails or starts slowly | Check `ALAS_REPO_PATH` and `gui.py`, then `docker compose -f compose.full.yaml logs --tail 80 alas redroid`, WebUI availability, memory, Binder and PSI |
| Switching projects looks like a fresh install | Check project name, volumes and `WEB_SCRCPY_DATA_HOST` before removing anything |

## Development

Build the Vue frontend with Node.js 24, then run the gateway with Go 1.27, Android Platform Tools and a separate local data directory. The gateway embeds the built frontend. See the [Windows guide](../../server/PREVIEW.md) for packaging.

```sh
npm --prefix frontend ci
npm --prefix frontend run check
npm --prefix frontend test
npm --prefix frontend run build
mkdir -p build
go -C server build -o ../build/scrcpygate ./cmd/scrcpygate
WEB_SCRCPY_INTERNAL_BIND=127.0.0.1 WEB_SCRCPY_DATA_DIR=./build/dev-data ./build/scrcpygate serve
```

[Contributing](../../CONTRIBUTING.md) · [UI layout](../contributing/ui-layout.md) · [CI and releases](ci-cd.md) · [Report a vulnerability](../../SECURITY.md)
