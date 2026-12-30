# 在 Linux 上按需接入 FrameBus

[返回首页](../../README.zh.md) · [English](framebus.md)

适用于已经提供 FrameBus **FB02** 和 **INP1** 接口、并与 ScrcpyGate 共用同一个 Linux 内核的 Android 实例。[宿主机工具](../../tools/framebus/)为可选组件，不会改动网关镜像、默认 Compose 服务或 Android 安装。未映射的设备沿用原有 scrcpy 和 WebRTC 设置。

| 配置 | 投屏 | 截图和输入 |
| --- | --- | --- |
| 未映射 | 原有 scrcpy 通道 | 原有控制方式和浏览器截图 |
| 已映射，选择 scrcpy | 原有 scrcpy 通道 | 优先用原生 PNG 截图和 INP1 触控、按键。其他指令继续使用 scrcpy。 |
| 已映射，选择 FrameBus | 本机编码 H.264，经 WebSocket 的 raw-v2 通道播放，无需启动 scrcpy | 支持 INP1 触控、按键、右键返回和纵向滚轮手势。暂不支持直接输入文字、剪贴板、系统面板和 WebRTC。 |

只有在 scrcpy 已运行时，输入握手失败才会回退到 scrcpy。已发出但未收到应答的输入不会重放。直连视频失败时不会自动启动 scrcpy。截图接口不可用时，仍可截取正在播放的视频画面。

## 准备一个实例

下文使用虚构的登记**设备地址** `screen-a`。请换成 ScrcpyGate 中的完整地址，包含登记时使用的端口。每台设备分别使用独立的目录和服务名。请在可信的 Linux 宿主机上进入 `tools/framebus/` 目录执行命令。

- Android 服务使用 root 所有、权限为 `0700` 的 `/srv/framebus/screen-a/native/` 目录。先确认其中的 `capture.sock` 和 `input.sock` 可用。桥接服务通过 Unix 套接字转发截图文件描述符和输入。
- 示例使用 Python 3.11 或更高版本、systemd，以及**宿主 UID 为 100** 的非 root 网关进程。安装前核实进程在宿主机上的真实 UID，考虑用户命名空间映射，并修改两份服务文件中的 UID。请使用专用 UID，共用该身份的其他进程也能操作设备。
- 服务代码、两个目录及其上级目录都应由可信的 root 用户管理。只把单独的 `gate/` 目录挂载给网关。只读挂载仍允许发送输入。TCP 端口转发无法传递截图文件描述符。

### 安装桥接服务

先用 `systemctl cat screen-a-bridge.service screen-a-video.service` 检查同名服务。若已有服务，请为示例改名。下列首次安装命令遇到同名目录或链接会停止。以 root 身份启动服务前，请先检查服务文件。

```sh
python3 -EsB test_bridge.py
(
  set -eu
  sudo test -S /srv/framebus/screen-a/native/capture.sock
  sudo test -S /srv/framebus/screen-a/native/input.sock
  sudo mkdir -m 0711 /srv/framebus/screen-a/gate
  sudo mkdir -m 0755 /opt/scrcpygate-framebus
  sudo install -m 0644 bridge.py screen-a-bridge.service /opt/scrcpygate-framebus/
  sudo ln -s /opt/scrcpygate-framebus/screen-a-bridge.service /etc/systemd/system/
  sudo systemctl daemon-reload
  sudo systemctl start screen-a-bridge.service
)
```

转发测试使用成对的本地套接字。只有以 root 运行测试时才检查端点所有权。桥接和视频服务仅接受配置的 UID，网关也会检查对端服务的 UID 是否为 0。套接字权限为 `0600`，可用 `sudo ls -ln /srv/framebus/screen-a/gate` 核对所有权。

### 在兼容的板卡上添加直连视频

使用 scrcpy 投屏时可跳过本节。[视频服务示例](../../tools/framebus/video.py)使用 **1280×720 横屏** RGB888 画面和 [Rockchip MPP 编码器](../../tools/framebus/framebus-mpp.c)。需要 C 编译器、MPP 头文件和库、缩放用的 `libswscale.so.6`，以及 MPP 和 DMA 设备访问权限。按板卡实际情况检查编译参数中的头文件和库路径，以及服务文件中的设备允许列表。验证还需 FFmpeg 和 ffprobe。

```sh
(
  set -eu
  test ! -e framebus-mpp
  cc -O3 -Wall -I/usr/local/include/rockchip framebus-mpp.c -L/usr/local/lib -lrockchip_mpp -o framebus-mpp
  python3 -EsB check_encoder.py
  sudo install -m 0755 framebus-mpp /opt/scrcpygate-framebus/
  sudo install -m 0644 video.py check_video.py screen-a-video.service /opt/scrcpygate-framebus/
  sudo ln -s /opt/scrcpygate-framebus/screen-a-video.service /etc/systemd/system/
  sudo systemctl daemon-reload
  sudo systemctl start screen-a-video.service
)
```

在空闲测试设备上，使用网关对应的非 root 宿主 UID 执行以下命令。测试会依次打开三路不同尺寸的视频，检查关键帧、尺寸和解码结果，不会向设备发送输入或保存画面。

```sh
python3 -EsB /opt/scrcpygate-framebus/check_video.py /srv/framebus/screen-a/gate/video.sock
```

## 配置 ScrcpyGate

把以下片段合并进已有的 Compose 服务，保留其他设置和数据卷，再沿用原有 Compose 文件仅重建网关。省略 `FRAMEBUS_VIDEO_DEVICES` 时，投屏来源默认仍为 scrcpy。

```yaml
services:
  scrcpygate:
    environment:
      FRAMEBUS_DEVICES: '{"screen-a":"/run/framebus/screen-a"}'
      FRAMEBUS_VIDEO_DEVICES: '["screen-a"]'
    volumes:
      - /srv/framebus/screen-a/gate:/run/framebus/screen-a:ro
```

在「运行设置」的「应用范围」中选择目标设备，再进入「视频编码 → 投屏来源」。只有已映射的 Linux 设备会显示这个选项。保存后，让该设备的所有观看端退出，再重新开始投屏。恢复默认值会重新采用环境变量中的设置。打开「投屏诊断」核对 FrameBus 和 raw-v2。管理员可以在未启动投屏时按需查看单帧预览。获取完整 PNG 需要有设备查看权限和有效的观看连接。

同一网关采集会话的观看端共享一个编码器。建立连接时确定画面尺寸、帧率和码率，最大输出为 1280×720、30 fps，暂不支持自动调整码率。服务接收 `FBV1 <宽度上限> <帧率> <每秒比特数>\n`，先返回三个大端 32 位整数 `0x80000000、宽、高`。后续每个数据包依次包含带标志位的大端 64 位微秒时间戳、大端 32 位数据长度和 Annex B 数据。第 62 位表示配置，第 61 位表示 IDR。网关发送单字节 `K` 请求关键帧。

## 排错和停用

- 查看 `sudo journalctl -u screen-a-bridge -u screen-a-video -n 50`，检查宿主 UID 映射、目录访问权限和挂载。若启动时提示套接字已被占用，先确认原服务已经停止，再清理残留端点。请勿删除使用中的套接字。验证完成后可按需用 `systemctl enable` 为已安装的服务开启自启动。
- 如需退回 scrcpy，请先为设备选择 scrcpy 并重新开始观看。删除该设备新增的环境变量配置和挂载，再重建网关。确认没有客户端使用示例服务后，仅停止并禁用已安装的示例服务。保留 Android 原有套接字和设备数据。
