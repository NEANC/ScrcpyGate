# ScrcpyGate Go 本地预览

此版本用于隔离验证。请解压到新的可写目录，不要连接生产数据目录、生产设备或正在运行的 ALAS 任务。

1. 双击 `start-preview.bat`，打开 [本机登录页](http://127.0.0.1:15000/login)。
2. 用户名为 `admin`。首次密码由程序随机生成，保存在解压目录的 `preview-data\initial_admin_password.txt`，改密后文件会自动删除。
3. 管理后台可查看工作台、画质、用户与设备。在 ALAS 管理页下载离线配套包，解压后按包内说明接入已有的测试 ALAS。无需安装 Gyre 客户端。
4. 结束试用时按 Ctrl+C。保留 `preview-data` 可继续使用试用账号。该目录含私密数据，请勿分享。

Windows 启动器默认关闭地域库联网更新。需要时，可先设置环境变量 `GEO_UPDATE_ENABLED=true` 再运行启动器，或从后台上传本地 MMDB。浏览器和 Go 登录验证可以独立运行。连接测试手机需要本机 PATH 中可用的 Android Platform Tools 或指定 `ADB_PATH`。实际发送通知需要 Python 3.12 和 `python -m pip install -r workers/onepush/requirements.txt`。解压包包含 Pion 网关及两种设备助手。启动器使用本机 TCP 15000 和 UDP 15001，端口冲突时应先停止旧预览。

## 从源码构建

Windows 使用 Go 1.27 和 Git，在仓库根目录运行 `powershell -NoProfile -File tools/build-preview.ps1`。只打包程序、受版本控制的前端与推送文件、投屏资源和许可证。重新构建会替换 `build/ScrcpyGate-Go-Windows-amd64.zip`。

Linux 预览使用 `docker build --target go-preview -t scrcpygate-go-preview .`，随后运行 `docker run --rm --name sg-preview -p 127.0.0.1:15000:5000 -p 15001:5001/udp -e SG_RTC_PUBLIC_PORT=15001 -v sg-go-preview:/app/data scrcpygate-go-preview`。初始密码位于容器内 `/app/data/initial_admin_password.txt`。仅使用 WebSocket 可加 `-e SCRCPYGATE_WS_ONLY=true` 并去掉 UDP 映射。Linux 主机网络模式可将端口映射替换为 `--network host -e WEB_SCRCPY_INTERNAL_BIND=127.0.0.1 -e WEB_SCRCPY_INTERNAL_PORT=15000 -e SG_RTC_UDP_PORT=15001`。

默认镜像仍运行现有服务。基线清单中的路由方法已全部注册。原生 ALAS 面板仅转发选定配置及界面选项，任务操作使用工作台和受限的面板连接。字段兼容性、Android 真机、真实 ALAS、TURN 和性能仍需单独验收。预览目录与原部署相互独立，回退只需停用预览。

## English

Extract the Windows archive into a new writable directory. Run `start-preview.bat`, open [the local login page](http://127.0.0.1:15000/login) and sign in as `admin` using `preview-data\initial_admin_password.txt`. Change the password on first use. Stop with Ctrl+C. Keep the data directory private and separate from production.

Windows preview keeps GeoIP downloads off by default. Set `GEO_UPDATE_ENABLED=true` before launching to enable them, or upload a local database. For Linux, build the explicit `go-preview` Docker target using the commands above. The default target stays on the existing service. Install Android Platform Tools to connect a test device on Windows. Python with `workers/onepush/requirements.txt` is needed for notification delivery. Download the offline companion from ALAS administration and use an existing test ALAS installation. All baseline HTTP methods are registered. Native form forwarding is limited to the selected configuration and display preferences. Use the workbench or the authorized panel session for task controls. Hardware, live ALAS, TURN and performance acceptance are outstanding.
