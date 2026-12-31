# 持续集成与发布

[部署指南](guide.zh.md) · [English](ci-cd.md) · [工作流](../../.github/workflows/Builds.yml)

## 触发与验证

[Builds](https://github.com/NEANC/ScrcpyGate/actions/workflows/Builds.yml) 只从 `NEANC/ScrcpyGate` 发布到 `ghcr.io/neanc/scrcpygate`。部署服务器无需向 CI 提供凭据。

| 事件 | 结果 |
| --- | --- |
| 向 `master` 提交 PR | 仅验证 |
| 推送到 `master` | 发布 `edge` 和 `sha-<完整提交哈希>` |
| 推送与 `VERSION` 匹配的 Git 标签 | 只发布固定版本，例如 `v1.2.0` 或 `v1.3.0-rc.1` |
| 手动运行 **Builds** | 对 `master` 和匹配的版本标签执行上述规则 |
| 发布 GitHub 正式版 | [Stable image](../../.github/workflows/Stable.yml) 将 `latest` 指向 GitHub 当前标记为 Latest 的正式版镜像 |
| 草稿或预发布版 | 保持 `latest` 不变 |

工作流检查 Go、OnePush Python 文件、前端、两套 Compose 配置、依赖和敏感信息。在原生 amd64 和 arm64 环境构建网关，验证首次登录、改密、持久化和 ALAS 默认绑定。两种架构均通过扫描后，发布作业校验镜像文件，组合多架构镜像，生成来源证明和软件物料清单（SBOM），最后更新标签。

ScrcpyGate 的发布流程只构建网关。[ALAS 运行时](https://github.com/NEANC/Linux-X86-Conda-or-Pixi-ALAS/tree/master/Docker)、ALAS 源码和 ReDroid 各自由对应项目维护和发布。

特权 ReDroid 与真机投屏单独验收。手动运行 `Upstream Canary` 可以试验新版 [scrcpy](https://github.com/Genymobile/scrcpy)。

## 发布版本

1. 在本仓库启用 Actions。发布作业使用 `GITHUB_TOKEN`，需要 Packages、OIDC 和 Attestations 写权限。
2. 如遇 `permission_denied: write_package`，在[容器包](https://github.com/users/NEANC/packages/container/package/scrcpygate)设置的 **Manage Actions access** 中检查 `NEANC/ScrcpyGate` 是否有 **Write** 权限。要允许匿名拉取，包须公开。参见 [GitHub 权限说明](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility)。
3. 按[版本约定](../contributing/versioning.zh.md)更新 `VERSION`，在已验证的提交上创建匹配的 `vMAJOR.MINOR.PATCH` 或预发布标签。检查工作流摘要中的平台、镜像摘要和标签。发布中断时先核对候选镜像与证明，再重跑同一引用的失败作业。
4. 版本镜像发布后再发布 GitHub Release。新正式版标记为 Latest 后，确认 **Stable image** 输出的摘要与版本镜像一致。它会核验标签对应的源码提交和构建证明，复用已验证的多架构镜像。

如需重试，或已手动更改 Latest 标记，请在 `master` 上运行 **Stable image** 重新同步。请避免重跑采用旧发布规则的历史标签构建。

## 手动部署

首次安装见[快速开始](../../README.zh.md#快速开始)。日常更新先[备份](guide.zh.md#备份与恢复)并保留旧镜像引用。使用配套的 Compose 文件。默认跟随 `latest`，要锁定镜像可在 `.env` 中设置 `SCRCPYGATE_IMAGE=ghcr.io/neanc/scrcpygate@sha256:<已验证的摘要>`。

独立版更新网关。

```sh
docker compose pull scrcpygate
docker compose up -d --wait
```

整套版每次只更新选中的服务。将 `service` 设为 `scrcpygate`、`alas` 或 `redroid`。切换 Android 版本前核对数据兼容性。

```sh
service=scrcpygate
docker compose -f compose.full.yaml pull "$service"
docker compose -f compose.full.yaml up -d --no-deps --wait "$service"
```

更新 `alas` 镜像只替换运行环境。源码按 ALAS 自身的更新策略维护。若需手动更新，先停 ALAS，在独立目录中执行 `git pull --ff-only`，再启动 ALAS。首次从旧卷切换时先[迁移配置](guide.zh.md#从旧版升级)。

### 从 Actions 导入镜像

在发布工作流的 Artifacts 中下载 `ScrcpyGate-linux-amd64` 或 `ScrcpyGate-linux-arm64`（保留 7 天），解压后在目标主机执行以下命令。

```sh
sha256sum -c SHA256SUMS
docker load -i image.tar
```

在 Compose 目录的 `.env` 中设置 `SCRCPYGATE_IMAGE=scrcpygate-ci:amd64` 或 `SCRCPYGATE_IMAGE=scrcpygate-ci:arm64`，直接运行对应的启动命令，跳过 `pull`。整套版仍需下载 ALAS 和 ReDroid。自行构建时，在源码根目录运行 `docker build -t scrcpygate:local .`，改用 `SCRCPYGATE_IMAGE=scrcpygate:local`。
