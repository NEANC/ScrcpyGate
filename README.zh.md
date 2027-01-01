<div align="center">

<img src="docs/assets/logo.svg" width="88" height="88" alt="ScrcpyGate logo">

# ScrcpyGate

**在浏览器里共享 Android 设备。多人同时观看，一人操作。**

[![Builds](https://github.com/NEANC/ScrcpyGate/actions/workflows/Builds.yml/badge.svg?branch=master)](https://github.com/NEANC/ScrcpyGate/actions/workflows/Builds.yml?query=branch%3Amaster)
[![Container](https://img.shields.io/badge/GHCR-amd64%20%7C%20arm64-2496ED.svg)](https://github.com/users/NEANC/packages/container/package/scrcpygate)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

[English](README.md) · 简体中文

[快速开始](#快速开始) · [界面预览](#界面预览) · [连接 ALAS](#连接-alas) · [使用文档](#使用文档) · [问题反馈](#反馈与致谢)

</div>

[本地客户端、网页分发开关与可选 RDS 组网](deploy/sg-rdc/README.md)

本版本由 [NEANC](https://github.com/NEANC/ScrcpyGate) 独立维护，基于 [Ange-Katrina/ScrcpyGate](https://github.com/Ange-Katrina/ScrcpyGate) 开发。

ScrcpyGate 是基于 [scrcpy](https://github.com/Genymobile/scrcpy) 的自托管投屏平台。把手机或模拟器接入服务器后，团队成员登录网页就能查看获授权的设备，无需在自己的电脑上安装 ADB。

![投屏工作台，左侧切换设备，顶部查看连接和控制状态，底部操作当前设备](docs/assets/screenshots/zh-CN-mirror.webp)

*本页截图来自实际运行的 ScrcpyGate。设备和视频流均为模拟数据，画面中的性能数值仅供演示。*

## 快速开始

安装 Docker Engine 和 Compose 2.24+，在空目录中**任选一套**。网关默认使用最新正式版 `ghcr.io/neanc/scrcpygate:latest`，无需下载 ScrcpyGate 源码。要跟随通过验证的 `master` 构建，在 `.env` 设置 `SCRCPYGATE_IMAGE=ghcr.io/neanc/scrcpygate:edge`。也可以[逐个运行容器](docs/deployment/guide.zh.md#docker-run)。

### 独立网关

已有模拟器或手机时使用 [compose.yaml](compose.yaml)。只启动 ScrcpyGate，ALAS 默认关闭。

```sh
curl -fLO https://raw.githubusercontent.com/NEANC/ScrcpyGate/master/compose.yaml
docker compose up -d --wait
```

在「设备管理 → 新建设备」填写 ADB 地址。只填 IP 会补上 `:5555`，名称可留空。无线调试请使用设备显示的连接端口并按提示授权。需要时再 [连接 ALAS](#连接-alas)。

### 网关、ALAS 与 ReDroid

在支持 BinderFS 和 PSI 的 Linux x86_64 主机上使用 [compose.full.yaml](compose.full.yaml)。仅 ReDroid 需要特权容器。三个项目各自更新，Compose 负责连接它们。

[`ghcr.io/neanc/alas-alpine-runtime:latest`](https://github.com/NEANC/Linux-X86-Conda-or-Pixi-ALAS/tree/master/Docker) 只提供运行环境。首次安装需单独克隆 ALAS。已有目录时，在 `.env` 设置 `ALAS_REPO_PATH=/实际路径/AzurLaneAutoScript`，跳过克隆。**使用过旧版 `alas` 卷的用户请先[迁移配置](docs/deployment/guide.zh.md#从旧版升级)。**

```sh
curl -fLO https://raw.githubusercontent.com/NEANC/ScrcpyGate/master/compose.full.yaml
git clone --depth 1 https://github.com/LmeSzinc/AzurLaneAutoScript.git AzurLaneAutoScript
docker compose -f compose.full.yaml up -d --wait
```

创建首个管理员时，网关在自己的数据库中把 `ReDroid 01` 和配置 `alas` 绑定到 `admin`。首次使用新配置时，在 ALAS 的模拟器设置中把设备序列号从 `auto` 改为 `redroid:5555`。网关不会安装游戏或启动任务。

### 登录和对外访问

**先设密，再开放反向代理。** 在本机或通过 [SSH 隧道](docs/deployment/guide.zh.md#快速开始) 打开 [登录页](http://127.0.0.1:5000/login)，为 `admin` 输入两次新密码（默认至少 12 个字符）。点击「设置密码并登录」即可进入工作台。已有账户继续使用原密码。

把支持 WebSocket 的 HTTPS 反向代理指向 `127.0.0.1:5000`。在 `.env` 写入 `PUBLIC_BASE_URL=https://gate.example.com`，换成自己的域名并重建网关。ADB 和 ALAS 只留在内网。两套部署默认映射 UDP 5001，优先使用 WebRTC。只有 HTTPS 反代时，投屏可自动回退到 WebSocket。[查看 Nginx 示例](docs/deployment/guide.zh.md#安全与反向代理)

本地密码登录默认可用。已有用户可在部署后[接入 OIDC 单点登录](docs/deployment/configuration.zh.md#oidc-单点登录)，直接使用 Pocket ID 的通行密钥，也可以通过 Tinyauth 登录。绑定后保留原有权限。

## 界面预览

| 多设备预览 | 设备管理 |
| :---: | :---: |
| ![宫格中同时查看四路测试视频](docs/assets/screenshots/zh-CN-grid.webp) | ![查看设备连接状态和当前投屏参数](docs/assets/screenshots/zh-CN-devices.webp) |
| **画质与传输** | **投屏管理** |
| ![调整分辨率、帧率上限和目标码率](docs/assets/screenshots/zh-CN-quality.webp) | ![按角色配置工具栏和顶部状态栏](docs/assets/screenshots/zh-CN-mirror-admin.webp) |

- **一起看，轮流操作。** 在「用户与权限」中按设备分配观看和控制权限，设置账号有效期。其他人可以在操作期间继续观看。
- **同时操作多台设备。** 管理员可在「总控台」逐窗操作，也可在已获取控制权的设备之间同步操作。
- **按网络和用途选择画质。** 调整画质预设和全屏偏好。静止画面下实际帧率可能远低于设定上限。
- **管理自动化任务。** 工作台可查看已授权 [ALAS](https://github.com/LmeSzinc/AzurLaneAutoScript) 实例的状态、启停任务和修改配置。管理员可在原生 WebUI 查看日志。

## 连接 ALAS

整套版已连接。独立版在「ALAS 管理 → 连接设置」启用服务，输入网关可访问的 WebUI 地址（如 `http://192.168.1.20:22267`）。WebUI 已设密码时填写该密码，检查连接并保存。

在「配置目录」按 ADB 地址匹配管理员设备，或在「用户与归属」指定用户、设备及配置。网关通过原生 WebSocket 连接 ALAS。普通用户只能访问获授权的配置，管理员可从「原生 WebUI」进入完整页面。

旧接口令牌不能用作 WebUI 密码。升级时请先[迁移旧配置](docs/deployment/guide.zh.md#从旧版升级)。

[查看地址示例、配置关联和故障排查 →](docs/deployment/guide.zh.md#连接-alas)

## 工作原理

```mermaid
flowchart LR
    B["浏览器"] <-->|HTTPS / WSS| P["反向代理"]
    P <-->|HTTP / WS| S["ScrcpyGate · 5000"]
    B <-.->|WebRTC · UDP 5001| S
    S <-->|ADB| D["ReDroid 或自有设备"]
    S -.->|原生 WebSocket| A["ALAS · 可选"]
    A -.->|按需运行| D
```

服务器通过 ADB 启动设备上的 scrcpy 5.1 服务，将 H.264 视频流转发给浏览器。多人观看时共享同一路视频。服务器校验设备权限和当前控制权后，才会转发操作指令。

### 自动网络档的码率反馈

默认开启自动网络档，每台设备的上行预算为 10 Mbps。预留 20% 后所有观看端共享约 8 Mbps 的视频预算。
默认优先使用控制者的网络反馈，包括 WebRTC 丢包、网络抖动和重传请求。旁观者的弱网反馈不会单独拖低健康控制者的画质，实际出口拥塞或排队丢帧仍会降码率。
点击单台设备状态栏的投屏统计可打开“投屏诊断”，对照编码目标、实际编码、设备总出口和本端接收速率。操作后可分别查看控制写入往返、回执后首帧和播放积压。
在后台“画质与传输”中点击“调整上行预算”，可修改全局或单台设备的值。[升级影响、生效时间与回退](docs/deployment/configuration.zh.md#自动码率反馈)。

## 使用文档

| 我想…… | 查看 |
| --- | --- |
| 安装和连接设备 | [部署与使用指南](docs/deployment/guide.zh.md) · [Docker Compose](docs/deployment/guide.zh.md#docker-compose) · [独立 Docker 部署](docs/deployment/docker-run.zh.md) · [Linux 可选 FrameBus 接入](docs/deployment/framebus.zh.md) |
| 了解投屏操作 | [总控台与联动模式](docs/deployment/multiview.zh.md) · [键盘、鼠标和画面方向](docs/deployment/guide.zh.md#工作台操作) · [界面布局](docs/contributing/ui-layout.zh.md) |
| 配置服务 | [可选配置](docs/deployment/configuration.zh.md) · [反向代理](docs/deployment/guide.zh.md#安全与反向代理) |
| 维护已有实例 | [备份与恢复](docs/deployment/guide.zh.md#备份与恢复) · [版本更新](docs/deployment/guide.zh.md#更新版本) · [常见问题](docs/deployment/guide.zh.md#常见问题) |
| 参与开发 | [本地运行](docs/deployment/guide.zh.md#本地开发) · [贡献指南](CONTRIBUTING.md) · [持续集成与发布](docs/deployment/ci-cd.zh.md) |

前端使用 Node.js 24、Vue 3、TypeScript 和 Tailwind CSS 构建。Docker 会将构建产物打包进 Go 网关，运行时无需额外的 Node.js 服务。前端检查命令见[贡献指南](CONTRIBUTING.md)。

> [!IMPORTANT]
> **升级到 1.2.0**　保持项目名不变，更换 Compose 文件前先停服并备份全部数据卷、`.env` 和外部密钥。旧版绑定目录请先用副本按[迁移说明](server/PREVIEW.md#迁移演练与回退)演练。
>
> **整套部署**改用独立的 ALAS 源码目录。请先[迁移 ALAS 配置](docs/deployment/guide.zh.md#从旧版升级)，再替换 `compose.full.yaml`。新版不会自动导入旧 `alas` 卷。仅部署网关的用户可跳过这一步。

## 反馈与致谢

向[维护者](https://github.com/NEANC)反馈时，请附上镜像版本和复现步骤，隐去设备地址、账号和密钥。安全漏洞请按[安全政策](SECURITY.md)私下报告。

感谢 [scrcpy](https://github.com/Genymobile/scrcpy) 和 [Lucide](https://lucide.dev/) 等开源项目。ScrcpyGate 采用 [Apache 2.0 许可证](LICENSE)，随附组件详见[第三方声明](THIRD_PARTY.md)。
