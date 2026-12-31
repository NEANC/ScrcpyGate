# 版本号规范

项目根目录的 [`VERSION`](../../VERSION) 是产品版本号的统一来源，初始值为
`1.0.0`。文件内不带 `v` 前缀，Git 标签带前缀，例如 `v1.0.0`。

| 变化 | 示例 |
| --- | --- |
| 兼容性修复、安全修复 | `1.0.0` → `1.0.1` |
| 向后兼容的新功能 | `1.0.0` → `1.1.0` |
| 不兼容的接口、配置或部署变化 | `1.0.0` → `2.0.0` |
| 候选版本 | `1.1.0-rc.1` → `1.1.0` |

每轮交付更新都必须按上表递增 `VERSION`。同一轮可以包含多个提交；中间修改、CI 重试、同一源码重新打包
不重复递增。后续交付不得降低或复用之前的版本号。

交付前同步版本号、英文更新说明和必要的升级步骤，并验证配套的 Compose 文件。源码中的版本号不代表该版本已经发布到 GitHub
Release 或 GHCR。

## 显示与构建

- 源码运行和本地 Docker 构建读取 `VERSION`。
- 管理后台侧栏、登录页底部和 OpenAPI 版本保持一致。
- CI 分支构建附带开发标识，例如 `1.0.0-dev.master.g0123456789ab`；PR 使用
  `dev.pr`。这些标识包含提交缩写，方便追踪具体镜像。
- 标签构建必须与 `VERSION` 完全匹配；`VERSION=1.0.0` 时仅接受 `v1.0.0`。
  CI 同时写入 OCI 镜像版本标签。
- `master` 验证通过后发布 `edge` 和 `sha-<完整提交哈希>`。标签构建只发布带
  `v` 前缀的对应版本，已有版本的摘要不同时拒绝覆盖。
- `latest` 跟随 GitHub 标记为 Latest 的正式版。草稿和预发布版不会更新它。
- 旧 `.env` 中的 `SCRCPYGATE_VERSION` 仅作为旧部署兼容回退，不能覆盖当前
  镜像内的版本。
- 直接使用 `docker build --build-arg SCRCPYGATE_VERSION=...` 时可以指定构建
  版本，必须使用不带 `v` 的有效版本号。分支名、`latest`、digest 和带 `+`
  的构建元数据不能作为该构建参数。

本地查看：`python -m app.version`。
容器查看：`docker compose exec scrcpygate python -m app.version`。

## 发布顺序

1. 确认本轮交付已递增 `VERSION`，完成验证和英文更新说明；正式发布 PR 沿用该版本。
2. 合并后，为已验证提交创建并推送匹配的带注释 Git 标签。
3. 等待 **Builds** 的双架构验证与 GHCR 发布成功。
4. 使用已有标签创建 GitHub Release，记录验证过的镜像 digest；候选版本标为预发布。
5. 将新正式版标记为 Latest 后，确认 **Stable image** 发布的 `latest` 与版本镜像摘要相同。

具体操作见 [CI/CD](../deployment/ci-cd.zh.md) 和
[PR 与更新说明规范](pull-requests-and-releases.md)。修改 `VERSION` 本身不会创建
标签或 GitHub Release，也不会自动发布正式版镜像。
