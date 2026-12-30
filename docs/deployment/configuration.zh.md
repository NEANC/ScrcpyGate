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

## OIDC 单点登录

默认关闭。独立版和整套版都无需增加容器。先完成本地管理员初始化，配置 [HTTPS 反向代理](guide.zh.md#安全与反向代理)，再选择一个签发方。

- **只有 Pocket ID** 时，直接在 [Pocket ID](https://pocket-id.org/docs/setup/connect-an-app) 创建机密客户端。通行密钥由 Pocket ID 验证。
- **已有 Tinyauth** 时，可以让 [Tinyauth 使用 Pocket ID 登录](https://tinyauth.app/docs/guides/pocket-id/)，再启用其 [OIDC 服务端](https://tinyauth.app/docs/guides/oidc/)，为 ScrcpyGate 单独创建客户端。网关填写 Tinyauth 的签发地址和客户端凭据。若需要本地登录入口，请让浏览器能直接访问网关的登录页和回调，避免在整个站点前强制二次认证。

在签发方登记回调地址 `https://gate.example.com/auth/oidc/callback`，替换为自己的域名和非标准端口。允许目标用户访问客户端。服务需支持 OIDC Discovery、授权码流程及 `openid` 范围，网关使用 PKCE S256。浏览器与网关都应能访问签发方并信任其 HTTPS 证书。

在网关的 `.env` 中设置以下变量，使用签发方公布的准确 issuer。密钥也可通过 `OIDC_CLIENT_SECRET_FILE` 指定容器内挂载的文件路径，二者只填一个。

```dotenv
PUBLIC_BASE_URL=https://gate.example.com
OIDC_ISSUER=https://id.example.com
OIDC_CLIENT_ID=替换为客户端标识
OIDC_CLIENT_SECRET=替换为客户端密钥
OIDC_AUTO_LOGIN=false
```

1. 按[从零配置开始](#从零配置开始)重建网关。使用 `docker run` 时把同样的环境变量传给网关并保留数据卷。
2. 首次用原密码登录，点击头像 → **账户设置 → 绑定单点登录**。输入当前密码，在身份服务完成授权。每个账户只能绑定一个外部身份，依据签发方和用户标识（`iss`、`sub`）匹配。网关不按邮箱或用户名自动开户、合并或授予管理权限。
3. 退出后点击 **单点登录** 进行验证。管理员进入管理后台，普通用户进入投屏工作台。原有设备、ALAS 授权、禁用和到期规则继续生效。要求改密时请先用本地密码登录。
4. 验证通过后可设 `OIDC_AUTO_LOGIN=true` 并重建网关。访问 `/login?local=1` 可跳过自动跳转。退出 ScrcpyGate 仅结束当前网关会话，公用设备还需退出身份服务。

**恢复和迁移**　解除绑定会撤销该账户所有单点登录会话。管理员重置密码和 `reset-admin` 也会解除绑定，用户自行改密则保留绑定。删除 OIDC 环境变量并重建网关可停用单点登录，保留本地密码和绑定。更换签发方、客户端或导致 `sub` 改变的用户名时，先解除旧绑定再重新绑定。需要立即停用用户时，请在 ScrcpyGate 中禁用该账号，身份服务的会话变化不会自动注销网关会话。

## 在后台调整

- **设备管理** 只需 ADB 地址。修改网络设置后可以再次检查连接。
- **ALAS 管理** 负责可选接入、WebUI 密码、工作台入口和用户关联。独立版默认关闭。整套版首次配置见 [部署指南](guide.zh.md#整套版的首次启动)。
- **安全机制** 管理登录保护、会话、IP 封禁和可选访问明细。默认保留登录、权限、设备、控制权及管理操作审计。访问明细采集默认关闭，需要时可开启并按条件查询。
- **画质与传输** 管理全局或单台设备的编码、连接与运行设置。设备覆盖优先于全局设置，其次是环境变量、兼容 YAML 和内置默认值。设置项会显示来源及是否覆盖上一级，选择「继承」即可清除覆盖。
- **[通知推送](notifications.zh.md)** 支持 OnePush 的 18 个渠道。按所选渠道填写参数，用指定收件人测试。

## 投屏播放器

WebRTC 出图后优先接管。等待连接或回退到 WebSocket 时，支持 WebCodecs 的安全页面会自动尝试用它播放单设备 H.264 原始流（raw-v2）。浏览器先自行选择解码器，失败后按软件解码偏好重试一次，仍失败则按需加载 JMuxer 和 MSE。切换播放器不会改变共享画质。

公网入口使用 HTTPS。本机浏览器访问 `http://localhost` 或 `http://127.0.0.1` 也可使用 WebCodecs。普通局域网 HTTP、宫格和旧协议自动使用兼容播放器。浏览器缺少解码能力或禁止读取会话存储时也会使用兼容播放器。

如需排查兼容性，可在当前标签页的控制台执行 `sessionStorage.setItem('sg.webcodecs', '0')`，再停止并重新打开投屏。执行 `sessionStorage.removeItem('sg.webcodecs')` 并重新打开投屏即可恢复自动选择。两种方式都保留 WebRTC。

## 自动码率反馈

自动网络档默认开启。在**后台管理 → 画质与传输 → 调整上行预算**选择全局或单台设备，设置 `SG_AUTO_UPLINK_MBPS`（0.5～1000 Mbps）。设备覆盖优先，其次是后台全局、环境变量、YAML 和默认值 10。恢复默认可移除对应覆盖。保存后在该设备下次起流时生效，加入正在观看的设备沿用原值。

每台设备预留 20%，所有观看端共享剩余视频预算。例如 10 Mbps 下三人观看，每路目标最高约 2.6 Mbps。多台设备各自计算，关键帧和重传可能造成短时超出。固定档“高速 · 10 Mbps”限制单路目标为 6.5 Mbps。`SG_AUTO_RATE_POLICY` 默认 `controller_first`，优先采用唯一匹配的控制者在最近 2.5 秒内的有效反馈，否则按 `shared` 处理。两种策略都考虑网关排队和实际输出。

### 如何看投屏诊断

点击单台设备状态栏的投屏统计打开诊断。网关每约 3 秒统计一次 H.264 编码量和所有观众的总出口。出口包括成功写出的 WebSocket 视频负载和各观众 WebRTC ICE 连接写出的字节，包含 WebRTC 重传。设备到网关的流量、内部镜像、其他业务流量和底层网络开销均不计入。本端接收速率只统计当前浏览器，采样窗口较短。升级时请一并更新网关和 WebRTC 桥，缺少桥接统计时出口显示横线。

自动网络档在 raw 模式下对声明支持恒定码率的编码器和在 ReDroid 上验证过的 Android AVC 软件编码器尝试 CBR。探测已识别出 ReDroid 系统但未能拿到详细参数时，网关会对设备默认编码器尝试同一提示。如果收不到带解码参数的关键帧，网关会去掉该提示重试。显式 VBR 和固定网络档沿用原有规则。连续两个窗口的实际编码速率超过画质上限 20% 时可下调目标，单个大关键帧可能短时推高读数。

上游积压增量比较最近最多 3 秒的到帧间隔与源时间戳推进量。WebCodecs 显示最新提交帧与最后绘制帧的时间差，原生 WebRTC 使用平均抖动缓冲时间，MSE 使用剩余缓冲时长。连续两个有新帧的采样窗口达到 350 毫秒会提示画面积压，自动档据此调整码率，MSE 还会尝试跳到接近实时的位置。

对按下触点和按键的操作，诊断分别显示收到网关写入回执的往返时间，以及从操作到回执后首次绘制或呈现的时间。两项读数都不能证明应用已响应。样本 5 秒后过期，静止画面可能没有新帧，系统不会重发操作。

升级时保留已设档位、预算和策略。旧版默认空档和手选“自定义”都存为空，升级时统一开启自动档一次。需要关闭时在画质档位选择“自定义”或固定档并保存，重启后仍保留。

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
