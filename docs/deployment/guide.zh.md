# ScrcpyGate 部署与使用

[返回首页](../../README.zh.md) · [English](guide.md)

## 快速开始

安装 Docker Engine 和 Compose 插件 2.24+，在所选 Compose 文件的目录操作。HTTP 默认监听宿主机 `127.0.0.1:5000`，两套部署都映射 UDP 5001 用于 WebRTC。远程初始化时，在自己的电脑上保持下列 SSH 连接，再打开 [本机登录页](http://127.0.0.1:5000)。已配置 HTTPS 的站点直接使用域名。

```sh
ssh -N -L 5000:127.0.0.1:5000 user@server
```

### Docker Compose

按[快速开始](../../README.zh.md#快速开始)选择一份 Compose 文件。网关镜像支持 Linux amd64 和 arm64。整套版还需准备独立的 ALAS 目录，已有旧卷请先[迁移配置](#从旧版升级)。

| 目标 | 启动命令 | 首次配置 |
| --- | --- | --- |
| 已有手机或模拟器 | `docker compose up -d --wait` | 添加设备，需要时启用 ALAS |
| 同时创建模拟器和 ALAS | `docker compose -f compose.full.yaml up -d --wait` | 自动建立 `admin → ReDroid 01 → alas` 关联 |

只执行一行。独立版使用项目 `scrcpygate`，整套版使用 `scrcpygate-full`，文件不能叠加。下文命令和后台解封提示以独立版为例，整套版在 `docker compose` 后始终加 `-f compose.full.yaml`，包括重置密码、查看日志和备份前停服。

```sh
docker compose ps
```

**首次设密前保持端口仅本机可用。** 在本机或通过 SSH 隧道打开 [登录页](http://127.0.0.1:5000/login)。空站点上第一个成功提交的人会成为管理员。为 `admin` 设置并确认新密码（默认至少 12 个字符）后直接进入工作台，再启用公开反向代理。网关仅在数据库中保存密码哈希。

已有账户沿用原密码。升级启动时网关会清除旧版遗留的初始密码文件。如果忘记密码、从未登录过旧版，或旧数据库只有普通用户，请在服务器的 Bash 终端输入新密码。命令从标准输入读取密码，会注销 `admin` 的所有会话。

```bash
read -rs -p "New admin password: " password
printf '\n'
printf '%s\n' "$password" | docker compose exec -T scrcpygate /app/bin/scrcpygate reset-admin
unset password
```

### 整套版的首次启动

- 使用支持 BinderFS 和 PSI 的 Linux x86_64 主机。只有 ReDroid 使用 `privileged`。先确认主机允许特权 Android 容器，避免让多个实例争用同一组旧式 Binder 设备。若 Android 报错无法打开 Binder 驱动，检查 ReDroid 容器内的 Binder 设备权限，或使用支持 BinderFS 的主机。
- 首次创建管理员时，网关将 `ReDroid 01` 和默认配置 `alas` 绑定到 `admin`，通过内部网络访问 `http://alas:22267`。已有管理员时保留设置与绑定。ALAS 默认不设密码，也不向宿主机发布端口。仅允许可信服务加入该网络。
- Compose 将 `./AzurLaneAutoScript` 挂载到 [ALAS 运行时](https://github.com/NEANC/Linux-X86-Conda-or-Pixi-ALAS/tree/master/Docker)的 `/AzurLaneAutoScript`，目录中必须有 `gui.py`。可在 `.env` 用 `ALAS_REPO_PATH` 指向其他可写目录。同一目录只运行一个 ALAS。运行时维护 `config/deploy.yaml`，ALAS 自行管理更新，网关不挂载这个目录。
- 网关绑定只决定访问权限。新建配置后，在 `alas` 的「模拟器设置 → 模拟器 Serial」填 `redroid:5555` 并保存。已有配置请确认实例名、地址和 WebUI 密码。ALAS 默认空闲，投屏无需先运行游戏。

### Docker run

不用 Compose 时，可以只启动网关。以下命令在 Linux 上创建独立网络，只有网关发布端口。

```sh
docker network create gate
docker run -d --name scrcpygate --network gate --restart unless-stopped \
  --cap-drop ALL --security-opt no-new-privileges:true \
  -p 127.0.0.1:5000:5000 -p 5001:5001/udp -v gate-data:/app/data \
  -e SCRCPYGATE_COMPOSE_DEFAULTS=true ghcr.io/neanc/scrcpygate:latest
```

需要 ReDroid 或 ALAS 时按需执行对应命令。主机要求同整套版。先按[快速开始](../../README.zh.md#快速开始)准备 ALAS 目录，或将挂载源替换成已有目录的绝对路径。

```sh
docker run -d --name redroid --network gate --restart unless-stopped \
  --privileged -v redroid-data:/data redroid/redroid:12.0.0-latest \
  androidboot.use_memfd=1 androidboot.redroid_width=1280 androidboot.redroid_height=720 \
  androidboot.redroid_dpi=240 androidboot.redroid_fps=15 androidboot.redroid_gpu_mode=guest

docker run -d --name alas --network gate --restart unless-stopped --init \
  --mount "type=bind,src=$PWD/AzurLaneAutoScript,dst=/AzurLaneAutoScript" \
  -e TZ=Asia/Shanghai ghcr.io/neanc/alas-alpine-runtime:latest
```

登录后添加设备 `redroid:5555`，按[连接已有 ALAS](#连接已有-alas)填写 `http://alas:22267`。若希望首次创建管理员时自动绑定这两个地址，在网关镜像名前加 `-e SCRCPYGATE_FULL=true`。改用其他服务名时请手动配置。在 ALAS 中也要将模拟器 Serial 设为 `redroid:5555`。

## 连接设备

在「设备管理 → 新建设备」填写 ADB 地址，显示名称可留空。保存时网关会尝试连接。选中在线设备打开投屏，获取控制权后再操作。普通用户需要管理员分配设备及相应权限。

| 已有设备 | 填法 |
| --- | --- |
| 网络 ADB，端口为 5555 | 只填 IP，如 `192.168.1.30` |
| 非默认端口或同一 Docker 网络的服务 | `192.168.1.30:37121` 或 `emulator:5555` |
| Android 无线调试 | 先在网关容器内配对，再填手机显示的连接端口 |

```sh
docker compose exec scrcpygate adb pair 192.168.1.30:37001
docker compose exec scrcpygate adb devices -l
```

示例中的配对端口和连接端口不同，请按手机显示值替换。提示「等待设备授权」时在设备上确认。提示「网络不可达」时检查容器到设备的路由、防火墙和调试端口。使用 USB 时让网关连接可访问该手机的 ADB 服务，再填其列出的设备序列号。默认容器不挂载宿主机 USB。

### 工作台操作

点侧栏中的设备打开单设备投屏。管理员也可以在「总控台」同时预览和操作多台设备。画面排列、同步控制和手机操作见[总控台与联动模式](multiview.zh.md)。

| 操作 | 使用方法 |
| --- | --- |
| 返回与主页 | 在画面上单击鼠标右键可返回或唤醒设备，中键可回到主页。触屏设备可使用工具栏。 |
| 多指触控 | 获取控制后，可在画面上双指缩放，也可用两指按住不同位置，同时用第三指拖动。抬起任意一指，其余触点仍可操作。最多支持 10 个同时触点，实际数量取决于触屏和浏览器。切换标签页或旋转画面会结束当前手势。 |
| 输入文字 | 在「更多 → 文本输入」中选择输入方式。本地输入法通过剪贴板粘贴中文和表情，需要当前输入框支持粘贴。设备输入法会将实体键盘按键发送给 Android。 |
| 调整方向 | 旋转本地画面，或选择「更多 → 恢复自动方向」。这不会改变 Android 的旋转设置。 |
| 切换画质 | 在「画面设置」中选择预设。多人共享视频流时，新设置可能延至下次启动投屏时生效。 |

画质预设中的帧率上限和目标码率是编码参数。实际帧率和码率会随画面变化及设备能力波动，静止画面下帧率可能很低。选择 720p 等画质档位时，画面仍保持设备原有的宽高比。

## 连接 ALAS

整套版已配置。独立版默认关闭，停用后保留连接和用户绑定。

### 连接已有 ALAS

1. 启动 ALAS 自带的 WebUI。打开「ALAS 管理 → 连接设置」，勾选「启用 ALAS 服务」。
2. 填写网关能访问的 WebUI 根地址。同一个 Docker 网络用 `http://alas:22267`，局域网用 `http://192.168.1.20:22267`。容器里的 `127.0.0.1` 指向容器自身。跨主机建议用可信 HTTPS。保持 ALAS 在内网。
3. WebUI 有密码时输入原生密码，点击「检查连接」并保存。留空保留原地址已存密码。换地址需重新输入密码，或勾选清除旧密码。网关只在认证时向指定地址提供密码。
4. 在「配置目录」确认配置。管理员可以按 ADB 地址匹配，只有地址与端口唯一对应时才会自动绑定。回环地址、USB 序列号或匹配冲突需手动选择。
5. 在「用户与归属 → 新增关联」选择用户、设备和配置，确认观看权限并按需赋予运行、编辑权限。管理员也可以直接在配置目录查看未分配的配置。

![ALAS 连接设置，示例为整套版的内部 WebUI 地址](../assets/screenshots/zh-CN-alas.png)

### 配置编辑与原生 WebUI

点侧栏中已授权的实例，在工作台内编辑配置。要保留投屏画面，请先开启[联动模式](multiview.zh.md#边看投屏边改-alas-配置)。任务运行时配置只读，停止后可逐项修改有权编辑的字段。网关保存后会重新读取配置。遇到版本冲突或断线时先刷新核对，再决定是否重试。实例级设置仅管理员可用。

管理员从「ALAS 管理 → 原生 WebUI」打开完整 ALAS，可访问全部实例和原生日志。该页面在隔离的浏览器环境内加载，退出登录后连接会被撤销。请让 ALAS 使用本地静态资源（`CDN: false`）。网关已移除单独的实时日志订阅。

在「ALAS 管理 → 隐藏菜单」选择一个配置读取菜单，按名称或标识搜索，勾选要隐藏的项目并保存。规则按菜单标识对所有配置生效。「普通用户」列同时限制工作台的任务读取和编辑。「—」表示该项本就不向普通用户开放。「原生 WebUI」列只隐藏管理员通过网关打开的页面入口，刷新页面后生效，管理员权限保持不变。要撤销自定义隐藏规则，点击「恢复默认」再保存。

网关通过 `/?app=index&session=NEW` 连接原生 PyWebIO。浏览器只连接 ScrcpyGate。连接失败时检查 WebUI 监听地址、网络、`ALAS_ALLOWED_HOSTS` 和 `ALAS_ALLOWED_CIDRS`。网页可达但目录加载失败时，检查 WebSocket 升级、密码和 ALAS 版本。上游界面协议变更可能需要更新网关。

### 从旧版升级

**新版不会自动读取旧 `alas` 卷。** 保留项目名和原卷，先[备份](#备份与恢复)。使用旧版整套部署且仍有 ALAS 容器时，在替换 Compose 文件前执行以下命令。示例需要全新的备份目录和 ALAS 目录，仅复制用户配置并保留上游模板。

```sh
docker compose -f compose.full.yaml stop alas
old=$(docker compose -f compose.full.yaml ps -aq alas)
mkdir -p backups
backup=$(mktemp -d ./backups/alas.XXXXXXXX)
docker cp "$old:/data/config/." "$backup/"
git clone --depth 1 https://github.com/LmeSzinc/AzurLaneAutoScript.git AzurLaneAutoScript
cp -n "$backup/deploy.yaml" "$backup"/*.json AzurLaneAutoScript/config/
```

上例使用默认目录 `./AzurLaneAutoScript`。若在 `.env` 或终端设置了 `ALAS_REPO_PATH`，请确认它指向迁入配置的那个目录。已有独立目录时跳过克隆，手动核对并合并同名配置，`cp -n` 会跳过已有文件。

如果只剩卷，用 `docker volume ls` 核对卷名，将旧卷以只读方式挂到临时容器，从其中的 `config/` 取回配置。日志和截图仍在旧卷的 `log/`、`screenshot/`。

换用新版 `compose.full.yaml`，清除旧 `ALAS_IMAGE` 覆盖，移除旧启动器挂载。检查 `config/deploy.yaml` 的自动更新和 `Run` 设置。原生 ALAS 可能把纯数字密码解析为整数，尤其会丢失前导零。请改用含字母的密码，并在网关连接设置中同步。保留旧卷直至验证通过，勿执行 `docker compose down -v`。

## 安全与反向代理

在根目录 `.env` 写入唯一必需的公网设置，替换为浏览器实际使用的 HTTPS 地址，带上非标准端口。

```dotenv
PUBLIC_BASE_URL=https://gate.example.com
```

将下列片段放入同一宿主机上已配置 TLS 的 Nginx 站点。代理覆盖外部传入的转发头，并将整个域名根路径交给 ScrcpyGate。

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

执行 `docker compose up -d --wait scrcpygate` 使配置生效，检查 Nginx 配置并重载。通过域名重新登录，验证投屏和控制。HTTPS 会启用 Secure Cookie。本机反代默认只信任 Docker 网桥的宿主端。其他机器或容器反代见 [可选配置](configuration.zh.md)。

保持 ADB 和 ALAS 私有。只有 HTTPS 反代也能通过 WebSocket 投屏。要启用 [WebRTC 直连](../../rtc/README.md)，请允许设备和浏览器访问 UDP 5001。若反代域名只接收 HTTP，可单独填写 `SG_RTC_PUBLIC_HOST` 指向媒体入口，也可使用自动回退。

## 日常维护

### 备份与恢复

先执行 `docker compose stop`，再用存储系统做一致性快照或归档。用 `docker compose config --volumes` 核对卷名，默认物理卷名前缀为项目名加下划线。

| 存储位置 | 内容 |
| --- | --- |
| `data` | 主库 `webscrcpy.db`、加密密钥、ADB 身份和日志 |
| `ALAS_REPO_PATH` 指向的宿主机目录 | ALAS 的 `config/`、`log/`、`screenshot/` 和当前源码版本，需单独备份 |
| `redroid` | 整套版的 Android 用户数据 |

另存 `.env`、外部密钥和自定义挂载目录。备份含敏感数据，限制访问。恢复时使用同一快照的所有卷并保留文件权限，再启动同一项目。

旧版绑定目录不会自动导入。迁移时停服并复制完整数据，在 `.env` 设置 `WEB_SCRCPY_DATA_HOST=/srv/scrcpygate/data-copy`，确保容器里的 `app` 用户可读写目录。用 [迁移演练](../../server/PREVIEW.md#迁移演练与回退) 检查密钥和数据。两套服务禁止同时写入同一目录。

### 升级网关数据

升级前先停服，备份整个 `data` 卷和外部密钥。如果原来使用 GeoIP 限制访问，请先在反向代理上设置并验证等效规则。网关仍支持 IP 封禁。

首次启动会将 `webscrcpy.db` 从版本 3 升至版本 4。账号、设备授权、ALAS 绑定、通知配置、基础审计和访问明细保留。升级会移除个人观看历史、旧登录挑战、访问汇总、地区字段及高级告警。登录保护继续使用现有的工作量证明。回退时请恢复升级前的快照和匹配的镜像。

编码器能力在下一次投屏时重新探测并缓存到主库。旧的 `codec-cache.db` 和 `mirror-history.sqlite3` 不再读写，升级过程保留原文件，确认无需回退后可自行归档。SQLite 的 `-wal` 和 `-shm` 文件属于主库。

### 更新版本

备份后按[手动部署](ci-cd.zh.md#手动部署)单独更新所需服务。检查登录、设备、配置和投屏。回退时恢复该服务原来的镜像、配置及相应数据快照。

## 常见问题

| 现象 | 处理 |
| --- | --- |
| 外部电脑无法打开 5000 | 默认是回环绑定，使用 SSH 隧道或 HTTPS 反代 |
| 登录后又回到登录页 | 检查浏览器地址是否与 `PUBLIC_BASE_URL` 一致，检查代理的 Host、协议和可信来源 |
| 网页正常，投屏断开 | 检查 WebSocket 升级头、代理空闲超时及设备授权 |
| 整套启动失败或长时间等待 | 先检查 `ALAS_REPO_PATH` 和 `gui.py`，再用 `docker compose -f compose.full.yaml logs --tail 80 alas redroid` 检查 WebUI、内存、Binder 和 PSI |
| 切换入口后像新安装 | 核对项目名称、卷和 `WEB_SCRCPY_DATA_HOST`，不要删除旧卷 |

## 本地开发

使用 Node.js 24 构建 Vue 前端，并安装 Go 1.27 和 Android Platform Tools。在源码根目录执行以下命令，本地数据放入独立目录。Go 网关内嵌前端资源，部署时无需安装 Node.js。Windows 打包见 [本地运行](../../server/PREVIEW.md)。

```sh
npm --prefix frontend ci
npm --prefix frontend run check
npm --prefix frontend test
npm --prefix frontend run build
mkdir -p build
go -C server build -o ../build/scrcpygate ./cmd/scrcpygate
WEB_SCRCPY_INTERNAL_BIND=127.0.0.1 WEB_SCRCPY_DATA_DIR=./build/dev-data ./build/scrcpygate serve
```

[贡献指南](../../CONTRIBUTING.md) · [界面布局](../contributing/ui-layout.zh.md) · [持续集成与发布](ci-cd.zh.md) · [报告安全问题](../../SECURITY.md)
