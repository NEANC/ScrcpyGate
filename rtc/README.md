# ScrcpyGate WebRTC 视频通道

单设备投屏默认优先使用 WebRTC，支持 Android ARM64 和 x86_64 的 raw 模式。普通投屏和 WebRTC 均使用内置的 scrcpy 5.1。直连时，设备和浏览器均需通过 UDP 到达网关。

## 实现

设备程序读取当前 SCID 的本机 scrcpy H.264 视频，经一个 WebRTC UDP 连接发给网关。每个浏览器拥有独立的连接和一个待发送帧位。控制仍走原鉴权逻辑及 ADB。设备程序部署和少量信令需要 ADB。桥接程序将兼容流交给本机网关，供 MSE、宫格及重连使用。回环套接字仅供内部使用。

网关本地创建 offer 与 ADB 推送设备 helper 并行，二者均完成才启动协商。如果前置准备失败，走原有 ADB；如果 ICE 已成功、但设备 helper 未接到 scrcpy 视频 socket，先停掉本次 helper、进程并移除转发，再试一次标准 ADB。不重试已经运行的共享编码器。

工作台首次选中在线、有观看权限且启用 WebRTC 的设备时，可在可见页面的空闲时段预建直连空连接，15 秒未使用就关闭。Chrome 首次初始化仍可能同步阻塞页面。服务端接受请求后才协商媒体。WebRTC 播放元素先挂上页面但不覆盖画面或触控；收到已解码画面才交接，优先使用视频帧回调。若探针因透明而没有回调，80 ms 后有当前画面数据才交接，不能仅凭 metadata 停掉 MSE。首帧超时、连接失败或收包却不解码时回退到 MSE。回退优先恢复对应观看端，不等 Go 连接清理。只补发从 IDR 到最新帧的连续缓存，且须在帧数、字节、队列和 2 秒画面跨度限制内；不把只剩旧 IDR 的预览当成恢复。静止期间没有新画面时，连续缓存不会仅因静置时间变长而失效。缓存不可用时等下一个带配置的 IDR。旧服务端仅在单人且没有待接入观看端、短暂等待后仍无进展时才限频重置编码器。多人观看时不会因回退重置共享编码器，仍可能要等待自然关键帧。换画质使用新的会话代数；退出、撤权或断开视频 WebSocket 时回收对应连接。

带同步帧标记的 5.1 扩展服务端支持在 WebRTC 连通、兼容流恢复缺少完整参考帧，或接收端停滞且网关仍有新画面时请求同步帧。请求按采集会话合并，间隔至少 500 毫秒。换代后撤销，视频不等待。编码器可能忽略请求，静止时仍需要下一次编码输出。低延迟提示开启时，WebRTC 使用配置的帧率上限作为低于 60 FPS 的编码标称值，并尝试只对当前采集线程设置 Android 显示优先级。系统拒绝时保留原优先级。

设备和网关都校验参数集和帧依赖。单路积压或解码端请求关键帧时只让该路等待下一个可独立解码的 IDR，保留正常观看端。网关收到 PLI、FIR、队列溢出或上行参考帧损坏时，将同步帧请求发给所属采集会话，沿用 500 ms 限频。设备到网关的上行最多暂存同一帧内提前到达的 4 个 RTP 分片，支持帧首 FU-A 乱序。只有同一时间戳的缺失包在 8 ms 内补齐才按原序校验并立即分发；正常顺序不查时钟、不等待，不建定时器或跨帧播放队列。更大缺口、超时和确实丢包仍需等新的完整 IDR。不会用旧关键帧拼接不连续的 P 帧。极静态画面可能保持原播放器。

直连按到达间隔与源时间戳差值连续修正 RTP 时间，限制补偿量并保留正常回绕。大于 24 包的画面每 12 包按发送进度分批，设备端和网关分别以 2 ms、4 ms 为帧内调度预算。系统调度可能导致实际耗时超出预算。每个观看端仍只有一个待发帧位，不增加直连播放缓冲。

直连浏览器收到可用的 IPv4 或 mDNS 主机候选后最多再收集 100 ms，收集总上限 900 ms。播放中断连 450 ms 后，同一观看端仅尝试一次 ICE 重协商，保留原视频轨。4.5 秒内未恢复则回退到 WebSocket。

自动网络档优先读取观看端最近的 WebRTC 收包、丢包、候选对往返时间、抖动和 NACK 增量。重复、过期或空采样不提供新的调速依据。共享模式下，只有一端持续异常且另有至少两端媒体健康时暂停升码，其他观看端的画质仍受总预算和服务端队列限制。控制者优先策略与旧客户端的探针兼容逻辑保留。

## Docker 部署

独立版和整套版都已映射 UDP 5001，无需附加 Compose 文件。添加支持 WebSocket 的 HTTPS 反代即可访问。WebRTC 直连成功后切换画面，UDP 不可达时继续用 WebSocket。宫格和控制通道保留原有传输方式。

```sh
docker compose port --protocol udp scrcpygate 5001
docker compose -f compose.full.yaml port --protocol udp scrcpygate 5001
```

按所选部署方式执行上面对应的一条命令。若 `SG_RTC_UDP_PORT` 已更改，将 5001 换成实际端口。

在「画质与传输 → 运行设置」可对单台设备关闭 WebRTC 或恢复继承。全局开关位于「传输与连接」。保存后重新打开投屏验证。

如需强制 WebSocket，在 `.env` 中设置 `SCRCPYGATE_WS_ONLY=true` 并重建网关。此选项不会自动删除 Docker 的 UDP 映射。

`SG_RTC_TARGET` 可将 WebRTC 限定到一个完整的 ADB 地址，留空时所有兼容设备均可使用。

## WAF 与共享 UDP 端口

| 用途 | 默认路径 |
| --- | --- |
| 网页、登录、控制、信令、WebSocket 视频 | 现有 HTTPS/WSS 入口 → WAF → 应用 TCP 5000 |
| 设备 WebRTC 上行 | Android → Docker 宿主机内网 IPv4 的 UDP 5001 → 容器 UDP 5001 |
| 公网 WebRTC 观看 | 浏览器 ↔ 公网 UDP 5001 ↔ Docker 宿主机内网 IPv4 的 UDP 5001 ↔ 容器 UDP 5001 |

1. 以上示例将宿主 UDP 5001 转发至网关容器的同一端口。自定义 `SG_RTC_UDP_PORT` 时需同步修改映射。
2. 在「画质与传输 → 全局设置 → 传输与连接」核对「网关内网 IPv4」。Compose 依次从 `WEB_SCRCPY_BIND` 和 `PUBLIC_BASE_URL` 取第一个私网 IPv4。若使用回环绑定和域名，或网页代理位于另一台机器，请按需填写设备可达的 Docker 宿主地址，例如运行 Docker 的虚拟机地址。内外网地址框均可粘贴网页链接，页面只提取主机名，UDP 端口单独设置。原生网卡地址已经可达时可留空。允许设备到网关的 UDP 及返回流量。
3. Compose 默认从 `PUBLIC_BASE_URL` 提取 IPv4 或域名作为候选地址，显式设置优先。公网观看时，在路由器上将一个外部 UDP 端口转发到宿主机的 UDP 5001，检查各层防火墙。网页填对应的公网 IPv4 或直达该入口的域名及外部端口。域名可使用 DDNS 的 A 记录，不带协议、端口或路径。仅指向 HTTP 代理的域名不能代替 UDP 转发。未指定公网端口时，默认跟随网关监听端口。只有外部端口不同才需要另填，例如公网 UDP 55001 映射到宿主 UDP 5001 时网页填 55001。CGNAT 下需先具备可入站的 UDP 路径。
4. 保存后新观看端使用最新的候选地址，设备上行在下次起流时读取内网地址。网页不会修改路由器、容器或防火墙。内网和公网应分别用单画面验证。原生 ICE 候选保留，域名解析失败时仍可走可达的内网路径。

对应的环境变量为 `SG_RTC_LAN_IP`、`SG_RTC_PUBLIC_HOST`、`SG_RTC_PUBLIC_PORT`。默认部署使用一个应用进程。该进程中的所有设备和观看端共用一个网关 UDP 端口，最后一路采集停止后释放监听。多实例请为各实例安排独立的绑定地址或端口。客户端源端口由系统分配。保持 ADB 和后端 TCP 5000 在受信任网络内。

## Docker 下已开启却显示 WebSocket

单画面先用 WebSocket 出图，浏览器解码到 WebRTC 首帧后才切换。如果运行日志先出现 `RTC_ICE_RETRY`，接着出现 `RTC_UPSTREAM_FALLBACK stage=upstream_ice reason=TimeoutError`，设备到网关的连接没有建立。此时继续走 ADB 和 WebSocket。新版在状态栏标出「WebSocket · 已回退」，悬停画质可看原因。正常未启用、宫格以及浏览器端回退是不同情况。

检查网关容器的 UDP 映射以及设备到宿主机的路由。内网正常但外网浏览器回退时，核对公网地址、外部端口和转发路径。HTTP 代理只负责网页和 WebSocket。

## 构建和测试

使用 Go 1.25 或更高版本。从项目根目录运行：

~~~sh
sh rtc/build.sh         # 按本机架构构建 Linux 网关 + 两种 Android helper
sh rtc/build.sh arm64   # 从其他电脑给 Linux ARM64（如 AM60）交叉编译
(cd rtc && go test -mod=readonly ./... && go vet -mod=readonly ./...)
python -m unittest tools.check_rtc_lab
npm --prefix frontend ci
npm --prefix frontend run check
npm --prefix frontend test
npm --prefix frontend run build
mkdir -p build
go -C server build -o ../build/scrcpygate ./cmd/scrcpygate
python -m tools.check_watch_lifecycle --binary build/scrcpygate
~~~

网关 `build/rtc/sg-bridge` 按服务器架构构建。每种镜像都包含 ARM64 的 `sg-android` 和 x86_64 的 `sg-android-amd64`。网关在建立设备上行时通过 ADB 读取 `ro.product.cpu.abi`，根据 `arm64-v8a` 或 `x86_64` 选择程序。同一上行的多个观看端共用一次检测。未识别的 ABI 或缺少对应文件时回退到普通投屏。

自定义部署可指定网关 `SG_RTC_BRIDGE`、ARM64 程序 `SG_RTC_AGENT` 和 x86_64 程序 `SG_RTC_AGENT_AMD64`。最后一项默认在 ARM64 文件路径后追加 `-amd64`。使用挂载目录时请重新构建并一并挂载两个设备程序。

### 独立局域网试跑（Linux Docker）

在 AM60 等实际 Linux Docker 宿主机上，从此分支源码构建。需要 Docker Compose 2.24+、Python 3 和 iproute2；不要从另一个 Docker context 或远程客户端代跑。准备一台未被生产服务使用、已开启调试的 ARM64 或 x86_64 Android 设备。用网关的内网 IPv4 和测试设备的实际 ADB 连接地址填写 `.env.rtc-lab`：

~~~sh
cp rtc/env.lan.example .env.rtc-lab
# 编辑 .env.rtc-lab：SG_RTC_LAB_TARGET=设备IP:端口，SG_RTC_LAB_LAN_IP=网关LAN地址
sh rtc/build.sh                # AM60 会得到 arm64 网关及两种设备 helper
python3 rtc/check_lab.py        # 只读；不启动 Docker 容器、不连设备
rtc_lab() {
    docker compose --project-name scrcpygate-rtc-lab --env-file .env.rtc-lab \
        -f rtc/lab.yaml "$@"
}
rtc_lab up -d --build --wait
~~~

在可信内网打开试跑站点的登录页，为 `admin` 设置并确认密码。
预检读取 Compose 的实际配置，检查宿主网卡、HTTP 和 UDP 端口占用及两个 helper 的 ELF 架构。ADB 授权和 UDP 连通性需另外实测。用 `ip -br -4 addr show up` 找宿主内网地址。试跑环境的 HTTP 与 UDP 可同为 5001，协议相互独立。若有冲突，分别调整 `SG_RTC_LAB_HTTP_PORT` 和 `SG_RTC_UDP_PORT` 后重新预检。

试跑容器使用自身文件系统内的 ADB socket，不占用或复用宿主机的 TCP 5037。已有的宿主机 ADB 授权不会自动复用。若手机使用「无线调试」配对，在容器启动后运行 `rtc_lab exec scrcpygate adb pair <设备IPv4:配对端口>` 并在提示时输入手机显示的配对码；添加设备仍使用手机显示的**连接端口**，不是配对端口。普通已开启 TCP 调试的测试机按设备提示授权。查看容器内状态用 `rtc_lab exec -T scrcpygate adb devices -l`；不要重启宿主机的 ADB 来修复试跑实例。

访问 `http://127.0.0.1:5001`，在设备管理添加同一 ADB 地址，再打开**单设备投屏**。从其他电脑访问，先在同一局域网使用 SSH 把网页端口转到本机，例如 `ssh -NT -L 5001:127.0.0.1:5001 user@网关`；网页与信令走 SSH，WebRTC 视频 UDP 仍走局域网。默认只监听环回网页端口、使用独立容器和数据卷、无公网映射；宿主网络供 ICE 收集真实的 LAN 地址。端口如已更改，网页和 SSH 转发命令也要用新端口。Android 与浏览器都要能通过 UDP 到网关。这个配置不用于公网，不要开放 ADB，不要复制生产的 `.env`，也不要在两套服务上同时投同一设备。

退出试跑用 `rtc_lab down`（保留独立数据卷）。这次浏览器会话要走 MSE，可执行 `sessionStorage.setItem('sg.webrtc', '0')` 后重新打开投屏。执行 `sessionStorage.removeItem('sg.webrtc')` 恢复。要停用某台设备的 WebRTC，在后台选择该设备并将 WebRTC 设为关闭，保存后在下次起流时生效。

## 配置

在隔离的开发服务设置 SCRCPY_STREAM_MODE=raw、SG_RTC_TARGET 为设备完整地址。SG_RTC_BRIDGE 和 SG_RTC_AGENT 分别指向网关和设备二进制。只有目标精确匹配且程序存在才启用。排查启动可看 `RTC_UPSTREAM_FALLBACK stage=…` 和 `MIRROR_TIMING`（阶段与耗时，不记录 SDP）。`agent_push`/`agent_permissions` 指向 ADB 安装；`upstream_ice` 指向设备到网关的 UDP 候选与路由；`video_handshake` 表示 ICE 成功但没有接到 scrcpy 首个 socket。浏览器投屏记录中的 WebRTC 首帧时间和回退原因用于区分下行握手与解码。

Rockchip 可按需将 SCRCPY_RK_SHORT_GOP_TARGET 设为同一目标。需探测到 OMX.rk.video_encoder.avc、30 FPS、关键帧间隔 1 秒、raw 模式才请求短关键帧。更频繁的关键帧可能增加带宽或降低相同码率下的细节。启用此项且使用设备端 RTC 时，30 fps 档对采集端使用 31 fps 截止值，给源时间戳波动留出余量。名义编码帧率保持 30，实际输出可能略超 30。严格要求 30 fps 时请不要启用该可选项。

固定档关键帧间隔校正（实验，默认关闭）。可将 `SCRCPY_RK_FIXED_GOP_TARGET` 设为一台设备的完整 ADB 地址，留空关闭。仅在 WebRTC、raw、低延迟提示开启、固定网络档、30 FPS、关键帧间隔 1 秒且探测选中 `OMX.rk.video_encoder.avc` 时，向编码器请求 1.04 秒的间隔。上述短 GOP 选项优先。此设置保留标称帧率、采集上限、目标码率、原有发包节奏与播放缓冲。实测周期性紧邻关键帧减少，仍可能因同步帧请求提前输出。设备固件和负载会影响出帧及恢复时间，未证实能减少长卡顿，建议只在测试设备验证。

自动网络档在启动时就套用单人可用上行预算。升档前检查最近两个测量窗口的输出是否低于有效预算的 85%，首个窗口用量低于一半时可提前恢复。只记录字节计数，不缓存视频。预算是目标，设备硬编码器可能超出请求值。

未配置 ICE 服务器时，设备上行允许通过已验证的对端反射地址立即提名。若直连握手超时，释放原连接并复用已经上传的设备助手重新协商一次。两次 ICE 等待分别为 1.5 秒和 2.5 秒，进程启动及信令处理另计。配置 ICE 服务器时保留原来的单次协商策略。需要重新构建网关和设备端两个程序。

独立试跑的 `rtc/lab.yaml` 以只读方式挂载 `build/rtc`。需保证容器用户能执行网关程序、读取设备程序。默认 Docker 网络的 ICE 地址可能无法从设备或观看端到达，需在部署网络另行验收。SG_RTC_IPS 和 SG_RTC_INTERFACES 用逗号分隔，筛选网关本地候选，SG_RTC_ICE_JSON 是网关 Pion 使用的 ICE 服务器数组。浏览器当前只收集本地候选。不要将 ADB 端口发布到公网。中途上行断开由原会话重连流程处理。

SG_RTC_TRACE_GAPS=1 可临时记录本地完整帧间隔至少 90 ms、写入至少 30 ms 或 RTP 序号缺口。source 在设备读出完整帧后计时，hub 在网关重组完后计时。按同一会话的 prev 和 rtp 匹配，分别比较本地时间间隔。write_us 表示本次写入或分发耗时，prev_write_us 表示上一次，holes 表示检测到的缺口次数。诊断默认关闭，记录不含视频或 SDP。该数据无法独立分解 Android 采集、编码和调度时间。

参考 [Pion 广播示例](https://github.com/pion/webrtc/tree/v4.2.30/examples/broadcast)、[Pion H.264 封包实现](https://github.com/pion/rtp/blob/v1.10.6/codecs/h264_packet.go) 和 [scrcpy 5.1 Streamer](https://github.com/Genymobile/scrcpy/blob/v5.1/server/src/main/java/com/genymobile/scrcpy/device/Streamer.java)。协议栈使用 Pion，设备接入、帧依赖校验、分发、信令和播放器生命周期由本项目实现。

### 复现帧内分片乱序与设备 A/B

运行 `cd rtc && go test -mod=readonly -v -run 'TestAdjacentReorder|TestLeadingReorderCannotSplicePictures|TestMissingFragmentStillWaitsForFreshIDR|TestReorderWindowFailClosed|TestMultipleReorderedFragments'`。回归输入固定为 90 帧，每 30 帧一个 IDR，每组颠倒一个 P 帧的相邻 RTP 分片；还单独覆盖有序输入、确实丢包以及过期乱序。只处理上行同一帧内的有限乱序，不会修复编码器空档、跨帧乱序或浏览器下行丢包。

实机对照：用独立测试服务，先用原版，再同步替换对应版本的设备助手、Go 网关和浏览器代码。在同一设备、同一画质/网络和相同观看人数下重复播放同一段持续运动画面；不要用静止桌面的低帧率判卡顿。确认浏览器实际显示 WebRTC，记录卡住的次数和持续时间。临时打开 `SG_RTC_TRACE_GAPS=1`，按匹配的 RTP 时间戳对照 source 和 hub 的 gap/holes：若空档在 source 已经出现，应另查采集或编码；若只有浏览器卡，检查下行和解码。完成后关闭诊断。不要对公网开放 ADB。


网关有序 24 KiB P 帧分片组装的本地分配基准：`cd rtc && go test -run '^$' -bench BenchmarkGatewayOrderedDelta24KiB -benchmem -cpu=1`。该指标只覆盖组装，不是整机 FPS 或端到端延迟。
