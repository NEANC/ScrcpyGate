# SG 远程客户端与可选组网

[English](README.en.md)

## 只分发数据

先使用本地客户端验证管理员登录、设备和 ALAS。在“后台 → 站点”关闭网页分发之后，新开的网页、静态文件和网页型 ALAS 入口不可用。现有页面可能保留缓存和会话。管理员仍可从本地客户端恢复网页。保留正常的 API、WebSocket、登录验证和授权配置。地址、域名和代理的 Host 规则继续生效。关闭网页不会让 HTTP 自动变成 HTTPS。

## 选择组网方式

默认关闭。普通网址、局域网、NPS 和网页不依赖 RDS。客户端只需在“连接”粘贴 RDS 连接码，审批时核对指纹。每台设备使用自己的设备密钥。多台 Gate 可手动选定，离线时不会替换已选设备。RDS 的直连或中转承载控制、数据和 WS 视频。

- **内置客户端**　将匹配架构的 `sg-rds`、`easytier-core` 和 `easytier-cli` 与 Gate 可执行文件放在同一目录。组件来自 [SGRC](https://github.com/ReDawn2020/SGRC)，基于 RDS 0.6.1 和 EasyTier 2.7.2。选择内置并填写共享加入码或独立设备码。无需虚拟网卡或修改系统 DNS。不要复用系统 RDC 的设备码。确保数据目录和密钥已一起备份。
- **外部 RDC**　仅在 Linux 上复用已有的 RDC。管理员需在该设备的目标小组中单独允许 TCP 15788。这个入口只提供 Gate 登录、授权后的数据和视频，网页端口和其他服务保持原状。不要发布或在公网转发 15788。只绑定选定的 RDC 虚拟网卡，且仅接受该网段来访者。连接使用专用数据通道，普通 `.rds` 域名仍可能被网页端的 Host 白名单拒绝。
- **关闭与恢复**　先保留一个可用的普通入口。切换模式、清除凭据或重启会断开当前组网会话。关闭仅停用 Gate 入口，不会改动系统 RDC 或撤销网关中的注册。使用已保存的内置密钥可重新启用。

## Linux Docker 使用外部 RDC

以下示例要求 Docker 使用默认用户命名空间，Gate 容器无须 host 网络或特权模式。使用与服务器架构匹配的独立适配器。在服务器源码目录执行 `go build -o sg-rdc-adapter ./cmd/sg-rdc-adapter`，也可使用发行包中的二进制文件。将适配器和本目录中的服务文件放在同一目录，然后在宿主机以管理员身份执行以下命令。

```sh
getent group sg-rdc-gate >/dev/null || groupadd --system sg-rdc-gate
install -d -o root -g sg-rdc-gate -m 2770 /var/lib/sg-rdc-adapter
install -m 0755 sg-rdc-adapter /usr/local/bin/
install -m 0644 sg-rdc-adapter.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now sg-rdc-adapter.service
export SG_RDC_GID="$(getent group sg-rdc-gate | cut -d: -f3)"
```

把 `compose.override.yaml` 中的设置合入现有服务，使用上面的数字组 ID，保留原来的网络和挂载。服务名不同请相应修改。重建 Gate 容器后，在后台选择“外部 RDC”。未启用时适配器仅更新检测标记。启用后通过私有 Unix 套接字转发，不读取 RDC 密钥、Docker 套接字或宿主机用户目录。

有多个组时，在 `/etc/sg-rdc-adapter.conf` 中设置 `SG_RDC_INTERFACE=rds-127`（替换为实际虚拟网卡名）。仅当系统 RDC 明确以无 TUN 模式运行时，才设置 `SG_RDC_NO_TUN=1`。改动后只重启适配器。原生 Linux 部署无需适配器，直接在 Gate 进程配置相同的网卡变量，并让它能检测到 RDC 进程。内核若拒绝网卡绑定，请检查系统日志，勿改用全网卡监听。

回退前先用管理员账号恢复网页并关闭 RDS。保留升级前的程序、完整数据和密钥，按原映射恢复。Docker 还可停用适配器并移除专用挂载和组。
