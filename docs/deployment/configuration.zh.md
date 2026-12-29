# 可选配置

[部署指南](guide.zh.md) · [English](configuration.md) · [示例](../../.env.example)

## 从零配置开始

本机部署无需创建 `.env`。需要 HTTPS 反代时，在所选 Compose 文件的目录中新建 `.env`，填入自己的地址。

```dotenv
PUBLIC_BASE_URL=https://gate.example.com
```

保存后按所选项目运行 `docker compose up -d --wait scrcpygate` 或 `docker compose -f compose.full.yaml up -d --wait scrcpygate`。仅重启进程不会重新读取容器环境。[Nginx 示例](guide.zh.md#安全与反向代理) 使用宿主机反代。

## 只有偏离默认值时才需要填写

| 变量 | 默认行为 | 何时修改 |
| --- | --- | --- |
| `WEB_SCRCPY_PORT` | 宿主 TCP 5000 | 端口冲突时换端口，同时更新代理上游 |
| `WEB_SCRCPY_BIND` | `127.0.0.1` | 代理在其他主机时绑定受保护的内网 IP，限制来源 |
| `TRUSTED_PROXY_IPS` | 配置公网地址后只信任 Docker 网桥的宿主机地址 | 代理在别处时填网关实际看到的代理 IP，多个用逗号分隔 |
| `WEB_SCRCPY_DATA_HOST` | 项目自己的 `data` 卷 | 迁移时填可写的数据目录绝对路径 |
| `SCRCPYGATE_IMAGE` | `ghcr.io/neanc/scrcpygate:latest` | [固定版本或使用本地镜像](ci-cd.zh.md#手动部署) |
| `ALAS_IMAGE` | `ghcr.io/neanc/alas-alpine-runtime:latest` | 单独选择 ALAS 运行环境版本（Linux amd64） |
| `ALAS_REPO_PATH` | `./AzurLaneAutoScript` | 指向含 `gui.py` 的可写 ALAS 目录。相对路径以整套版 Compose 文件所在目录为准 |
| `REDROID_IMAGE` | `redroid/redroid:12.0.0-latest` | 单独选择与现有 Android 数据兼容的 ReDroid 镜像 |
| `SCRCPYGATE_WS_ONLY` | `false` | 设为 `true` 强制使用 WebSocket 投屏。无需 UDP 时也可删除端口映射 |
| `SG_RTC_UDP_PORT` | `5001` | 同时更改宿主机和容器的 [WebRTC](../../rtc/README.md) UDP 端口 |
| `SG_RTC_LAN_IP` | 优先取 `WEB_SCRCPY_BIND`，其次取 `PUBLIC_BASE_URL` 中的私网 IPv4 | 自动值为空或指向另一台代理时，填设备和内网浏览器可达的 Docker 宿主机 IPv4 |
| `SG_RTC_PUBLIC_HOST` | `PUBLIC_BASE_URL` 中可用的主机名 | 媒体入口与网页分开时，填写可接收 UDP 的 IPv4 或域名 |
| `SG_RTC_PUBLIC_PORT` | 跟随 `SG_RTC_UDP_PORT` | 仅在公网 UDP 端口映射不同时修改，网页端口不会用于投屏 |
| `ADB_SERVER_SOCKET` | 网关自己的 ADB 服务 | 复用已受保护且可达的 ADB 服务 |
| `ALAS_ALLOWED_HOSTS` / `ALAS_ALLOWED_CIDRS` | 允许本地和指定的私网范围 | 按实际 ALAS 地址收窄或指定可信目标 |

反代与网关在同一个 Docker 网络时，可直接转发到 `http://scrcpygate:5000`，配置可信代理来源。勿将所有客户端地址列为可信代理。HTTPS 地址会启用安全 Cookie，需从对应域名访问。网关会读取 `.env`，不要在其中混放其他服务的凭据。请勿公开包含变量值的 Compose 展开结果。

升级时将移除 GeoIP 地区访问限制。如果现有数据库中的 `geo_mode=enforce` 已启用，请在升级前先于反向代理配置等效的国家访问规则。升级后 ScrcpyGate 不再读取或执行这项设置。

## 在后台调整

- **设备管理** 只需 ADB 地址。修改网络设置后可以再次检查连接。
- **ALAS 管理** 负责可选接入、WebUI 密码、工作台入口和用户关联。独立版默认关闭。整套版首次配置见 [部署指南](guide.zh.md#整套版的首次启动)。
- **安全机制** 管理登录保护、会话、IP 封禁和可选访问明细。默认保留登录、权限、设备、控制权及管理操作审计。访问明细采集默认关闭，需要时可开启并按条件查询。
- **画质与传输** 管理全局或单台设备的编码、连接与运行设置。设备覆盖优先于全局设置，其次是环境变量、兼容 YAML 和内置默认值。设置项会显示来源及是否覆盖上一级，选择「继承」即可清除覆盖。
- **[通知推送](notifications.zh.md)** 支持 OnePush 的 18 个渠道。按所选渠道填写参数，用指定收件人测试。

## 自动码率反馈

自动网络档按设备共享编码器。`SG_AUTO_UPLINK_MBPS` 默认 10 Mbps，预留 20% 后由所有观看者共享。`SG_AUTO_RATE_POLICY` 默认 `shared`，持续高延迟或丢包会降低共享目标。`controller_first` 优先采用唯一匹配的控制者反馈，无可用反馈时按共享策略处理。两者均受网关队列和实际输出限制。修改后在该设备下次起流时生效，切回 `shared` 可恢复默认策略。

## 兼容旧版运行 YAML 和密钥

部署参数和自动化运行参数通过 `.env` 中的环境变量配置，交互式运行设置建议在后台调整并保存在 SQLite。升级旧站点时仍可只读挂载原运行参数 YAML，并用 `SCRCPYGATE_CONFIG_FILE` 指向容器内路径作为兼容读取来源。文件上限为 64 KiB，支持 `encoder`、`adb`、`transport`、`logs`、`sessions` 和 `login`，键名见 [运行参数表](../../server/internal/config/runtime.json)。运行 YAML 将逐步废弃，新部署无需 YAML。请将密钥和部署端口保留在运行参数之外。

升级前检查旧 YAML。删除 `adb` 组中的 `ADB_ROTATION_RESTART_FALLBACK`、`ADB_ROTATION_POLL_INTERVAL` 和 `logs` 组中的 `VIEWER_WATCH_RETENTION_DAYS`。保留已废弃的键会导致网关无法启动。数据库中的对应旧设置会自动清除。

先在登录页为 `admin` 设置密码，再对外开放。自动化部署可显式指定 `INITIAL_ADMIN_PASSWORD_FILE` 读取预置密码，仅对空库生效。网关不会生成密码或写入明文密码文件。

ALAS 和 OnePush 的加密密钥默认保存在数据卷内的 `.alas-token-encryption-key`，外部密钥可用 `ALAS_TOKEN_ENCRYPTION_KEY_FILE` 指定。切换密钥前请先 [备份](guide.zh.md#备份与恢复)。

## 投屏自动停止策略

在 **后台管理 → 画质与传输 → 自动停止策略** 设置。常用项包括空闲释放控制权、离开页面后停止观看和提前提醒。点击最后一名观看者离开后的设置，可直接调整断线宽限时间。策略存入 SQLite，无需修改 Compose。新安装默认采用焦点模式，窗口离开焦点后有 30 秒宽限和 300 秒超时。关闭焦点模式后，空闲、隐藏、失焦和连续投屏时限才会分别生效。

| 触发条件 | 默认等待 | 到期行为 |
| --- | --- | --- |
| 没有成功发送设备控制指令 | 5 分钟 | 释放该连接的控制权，保留画面 |
| 工作台没有有效操作 | 30 分钟 | 停止当前页面的观看，包括[总控台](multiview.zh.md)预览。总控台可以单独豁免这一项 |
| 切换标签页或最小化 | 5 分钟 | 停止当前页面的观看 |
| 窗口失去焦点 | 默认关闭，预填 10 分钟 | 启用后切换标签页不会重置失焦时间 |
| 最后一名观看者离开或断线 | 5 秒 | 宽限期后仍无观看端或待连接的预约时，停止设备编码 |
| 连续投屏时限 | 默认不限 | 关闭焦点模式后按观看端独立计时，允许控制续期时可由控制操作延长 |

点击、拖动、滚动和键盘输入会重置观看空闲时间。心跳和自动重连不会延时。默认提前 60 秒提醒，提醒包含在等待时间内。启用焦点模式时，失焦按宽限期和超时值处理，取代单独的隐藏、失焦和空闲计时。冻结的页面可能延迟显示提醒。

正常离开和网络异常共用传输设置中的断线宽限（`MIRROR_VIEWER_DISCONNECT_GRACE`）。

## ALAS 实例守护

网关确认实例运行后自动开启异常恢复。通过网关打开原生 WebUI 时，调度器启停会自动同步。绕过网关直接操作 ALAS 时，刷新配置目录即可识别运行状态。后台每 30 秒检查已开启守护的实例。从网关手动停止任务会解除守护。在配置目录显式关闭异常恢复后，再次启动任务也会保留关闭选择。

只有明确异常且仍有运行权限时才尝试恢复。空闲、断网、认证失败或状态不明时不会重启。首次尝试后至少等待 30 秒才能第二次尝试，第三次至少再等 2 分钟。尝试三次后需管理员重新开启。请求失败会记录审计并通知管理员。

账户到期只撤销访问权限，ALAS 继续运行。仪表盘、总控台和 ALAS 管理页首次打开、手动刷新时会实时查询 ALAS。定时刷新只读取最近的检查结果。新增配置后请手动同步目录。保存菜单可见性不会连接 ALAS。超过 90 秒没有新结果的实例显示为未知。

## 下载日志

后台日志页直接下载 ZIP 文件。自行调用 `POST /api/admin/logs/export-full` 的脚本需要将成功响应 `application/zip` 直接保存为二进制文件，移除原来的 JSON 和 Base64 解码步骤。仅导出运行日志时加上 `?runtime_only=true`。错误响应仍为 JSON。
