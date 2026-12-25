<div align="center">

<img src="docs/assets/logo.svg" width="88" height="88" alt="ScrcpyGate logo">

# ScrcpyGate

**在浏览器里共享 Android 设备。多人同时观看，一人操作。**

[![Builds](https://github.com/Ange-Katrina/ScrcpyGate/actions/workflows/Builds.yml/badge.svg?branch=dev)](https://github.com/Ange-Katrina/ScrcpyGate/actions/workflows/Builds.yml?query=branch%3Adev)
[![Container](https://img.shields.io/badge/GHCR-amd64%20%7C%20arm64-2496ED.svg)](https://github.com/Ange-Katrina/ScrcpyGate/pkgs/container/scrcpygate)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

[English](README.md) · 简体中文

[快速开始](#快速开始) · [界面预览](#界面预览) · [连接 ALAS](#连接-alas) · [使用文档](#使用文档) · [问题反馈](https://github.com/Ange-Katrina/ScrcpyGate/issues)

</div>

ScrcpyGate 是基于 [scrcpy](https://github.com/Genymobile/scrcpy) 的自托管投屏平台。把手机或模拟器接入服务器后，团队成员登录网页就能查看获授权的设备，无需在自己的电脑上安装 ADB。

![投屏工作台，左侧切换设备，顶部查看连接和控制状态，底部操作当前设备](docs/assets/screenshots/zh-CN-mirror.webp)

*本页截图来自实际运行的 ScrcpyGate。设备和视频流均为模拟数据，画面中的性能数值仅供演示。*

[Go 隔离预览及回退说明](server/PREVIEW.md) · 默认部署入口保持不变。

## 快速开始

准备好 Git、Docker Engine 和 Docker Compose 插件 2.24.0 或更高版本。在能连接 Android 设备的 Linux 主机上运行以下命令。

```sh
git clone --branch dev --single-branch https://github.com/Ange-Katrina/ScrcpyGate.git
cd ScrcpyGate
docker compose version
./deploy.sh --install
```

1. **登录工作台**。保存终端显示的初始密码，在部署主机打开 [127.0.0.1:5000](http://127.0.0.1:5000)，使用 `admin` 登录并修改密码。远程部署可通过 [SSH 隧道](docs/deployment/guide.zh.md#快速开始)访问。
2. **接入设备**。在「后台管理 → 设备管理 → 新建设备」中填写已启用调试的设备地址，例如 `192.0.2.10:5555`。请换成实际连接端口，并在设备上确认授权。使用 USB 时请先配置 [Host 网络](docs/deployment/guide.zh.md#host-网络与-usb)。
3. **开始投屏**。回到工作台，选择设备并开始观看。需要发送触控或键盘操作时，点击「获取控制」。

> [!NOTE]
> 默认安装使用已发布的 `dev` 镜像。要运行刚克隆的源码，请将最后一条命令换成 `./deploy.sh --build-from-source`。对外开放前请配置 [HTTPS 和 WebSocket 代理](docs/deployment/guide.zh.md#安全与反向代理)，并将 ADB 限制在可信网络内。

## 界面预览

| 宫格投屏 | 设备管理 |
| :---: | :---: |
| ![宫格中同时查看四路测试视频](docs/assets/screenshots/zh-CN-grid.webp) | ![查看设备连接状态和当前投屏参数](docs/assets/screenshots/zh-CN-devices.webp) |
| **画质与传输** | **投屏管理** |
| ![调整分辨率、帧率上限和目标码率](docs/assets/screenshots/zh-CN-quality.webp) | ![按角色配置工具栏和顶部状态栏](docs/assets/screenshots/zh-CN-mirror-admin.webp) |

- **一起看，轮流操作。** 在「用户与权限」中按设备分配观看和控制权限，设置账号有效期。其他人可以在操作期间继续观看。
- **从多台设备中找到需要关注的一台。** 在宫格中浏览画面，展开设备卡片查看可用的 CPU、内存和温度数据，再切回单画面操作。
- **按网络和用途选择画质。** 调整画质预设和全屏偏好。静止画面下实际帧率可能远低于设定上限。
- **跟进自动化任务。** 接入可选的 [ALAS](https://github.com/LmeSzinc/AzurLaneAutoScript) 后，可在工作台查看任务状态并打开管理界面。

## 连接 ALAS

管理员可从「ALAS 管理 → 下载配套包」取得离线 ZIP。把它解压到已有 [ALAS](https://github.com/LmeSzinc/AzurLaneAutoScript) 目录旁，用 ALAS 的 Python 环境初始化并启动。无需安装 Gyre 客户端。使用现有 Runtime 的站点可继续沿用原地址、令牌和绑定。

进入「连接设置 → 初始化向导 → 手动填写」，提交配套模块的地址和令牌，验证后为普通用户关联设备和配置。详见[远端安装、升级和回退](docs/deployment/guide.zh.md)。

工作台的「打开 ALAS 面板」会在浮窗内打开 ALAS 原生界面。普通用户按设备和配置绑定访问，启停与编辑权限分别授权。原生界面不依赖 Runtime 的参数接口。

[查看地址示例、配置关联和故障排查 →](docs/deployment/guide.zh.md#连接-alas)

## 工作原理

```mermaid
flowchart LR
    B["浏览器"] <-->|HTTPS / WSS| S["ScrcpyGate"]
    S <-->|ADB| D["Android · scrcpy"]
    S -.-> A["ALAS 配套模块（可选）"]
```

服务器通过 ADB 启动设备上的 scrcpy 服务，将 H.264 视频流转发给浏览器。多人观看时共享同一路视频。服务器校验设备权限和当前控制权后，才会转发操作指令。

### 自动网络档的码率反馈

默认 `shared`：一个观看端持续高 RTT 或报告 WebRTC 丢包，可能让同一设备的所有人一起降码率。
多人共用、以操作者体验为主时，可选 `controller_first`（控制者优先）。旁观者反馈不好本身不会拖低健康控制者；
实际上行预算和服务端队列丢帧仍然会降码率。它不生成第二路独立画质。[设置、生效时间与回退](docs/deployment/configuration.zh.md#encoder)。

## 使用文档

| 我想…… | 查看 |
| --- | --- |
| 安装和连接设备 | [部署与使用指南](docs/deployment/guide.zh.md) · [Docker Compose](docs/deployment/guide.zh.md#docker-compose) · [独立 Docker 部署](docs/deployment/docker-run.zh.md) |
| 了解投屏操作 | [键盘、鼠标和画面方向](docs/deployment/guide.zh.md#工作台操作) · [界面布局](docs/contributing/ui-layout.zh.md) |
| 配置服务 | [环境变量与 YAML](docs/deployment/configuration.zh.md) · [反向代理](docs/deployment/guide.zh.md#安全与反向代理) |
| 维护已有实例 | [备份与恢复](docs/deployment/guide.zh.md#备份与恢复) · [版本更新](docs/deployment/guide.zh.md#更新版本) · [常见问题](docs/deployment/guide.zh.md#常见问题) |
| 参与开发 | [本地运行](docs/deployment/guide.zh.md#本地开发) · [贡献指南](CONTRIBUTING.md) · [持续集成与发布](docs/deployment/ci-cd.zh.md) |

> [!IMPORTANT]
> 恢复会替换数据目录。请另存 `.env` 和外部密钥。使用旧归档前请核对清单中是否包含 `config.yaml`、ADB 身份和投屏历史。

## 反馈与致谢

遇到问题可在 [Issues](https://github.com/Ange-Katrina/ScrcpyGate/issues) 搜索或提交复现步骤。请先隐去设备地址、账号和密钥。安全漏洞请按[安全政策](SECURITY.md)私下报告。

感谢 [scrcpy](https://github.com/Genymobile/scrcpy)、[FastAPI](https://github.com/fastapi/fastapi) 和 [Lucide](https://lucide.dev/) 等开源项目。ScrcpyGate 采用 [Apache 2.0 许可证](LICENSE)，随附组件详见[第三方声明](THIRD_PARTY.md)。
