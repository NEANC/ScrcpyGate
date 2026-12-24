# ScrcpyGate ALAS 配套模块

需要已有 ALAS、WebUI 和原有 Python 环境。解压到 ALAS 目录旁的独立目录。保持原始 ALAS 源码不变。首次初始化仅生成本机配置，不启动任何服务或任务。

## Windows

在配套目录打开命令提示符，按实际位置调整解释器和 ALAS 目录。

```bat
set "ALAS_PYTHON=D:\ALAS\toolkit\python.exe"
start.cmd init D:\ALAS --host 127.0.0.1 --port 22267
```

停止原 WebUI，确认端口已释放，再执行 `start.cmd start`。后续启动使用同一个解释器。

## Linux

```sh
export ALAS_PYTHON=/srv/ALAS/.venv/bin/python
sh start.sh init /srv/ALAS --host 127.0.0.1 --port 22267
# 停止原 WebUI 后执行
sh start.sh start
```

## 现有 Compose 部署

在原 Compose 文件旁解压到 `scrcpygate-alas`。先运行一次初始化。在 `compose.override.yaml` 中对齐原服务名、目录和容器内 Python 搜索路径。原服务需使用启用 site 的 Python，并从 ALAS 工作目录启动 WebUI。容器内用户需有读取配置的权限。使用 `docker compose -f docker-compose.yml -f scrcpygate-alas/compose.override.yaml config` 核对后，停止旧实例，再用相同的两份文件执行 `up -d`。地址与端口沿用原服务。不要同时启动本机启动器。

## 接入和回退

- 默认仅监听回环地址。跨主机使用受控内网地址，限制访问来源，通过 HTTPS 反向代理或安全隧道接入。原生面板仍需自己的访问保护。
- 在远端私下查看 `config.json` 的 `api_token`。仅把地址和令牌填入 ScrcpyGate 的「ALAS 管理」，验证后绑定账号、设备和配置。不要把配置文件放入下载包或日志。
- 校验 `manifest.json` 中的 SHA-256。升级时保留旧目录，解压新目录并安全复制已有的 `config.json`，停止旧实例再启动新版本。若失败，停止新实例并恢复旧启动入口。Compose 可移除覆盖文件后恢复原服务。
- 模块的配置备份位于 ALAS 的 `config/.scrcpygate-backups`，只在停机后按需恢复，备份可能含隐私信息。
