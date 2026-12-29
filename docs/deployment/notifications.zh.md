# 通知推送

管理员可在「管理后台 → 通知推送」选择 OnePush 渠道。当前支持 Bark、Webhook、NapCat / go-cqhttp、钉钉、Discord、PushPlus、PushDeer、Qmsg、Server酱、Server酱 Turbo、SMTP、Telegram、企业微信应用、企业微信群机器人、飞书 / Lark、Gotify、ntfy 和 WPush。

每个渠道显示自己的地址、密钥和接收目标字段。保存空白密钥会保留已有值，清除选项会删除该字段。自定义 Webhook 可设置 GET 或 POST 与 JSON 模板，模板变量包括 `{event}`、`{username}`、`{qq}`、`{device}`、`{title}`、`{message}`、`{expires_at}` 和 `{days}`。

点击「发送测试」只投递模拟消息，不需要启用自动事件。可选的测试接收人会覆盖当前渠道的接收字段。go-cqhttp 要求填写有效 QQ 号。其他渠道可使用已保存的收件目标。

外部通知配置保存在加密设置中，接口只返回已配置状态，不返回密钥或完整服务地址。公网 HTTP 请求要求 HTTPS。内网目标需在 `NOTIFICATION_ALLOWED_HOSTS` 中按主机名明确允许。SMTP 必须启用 SSL 或 STARTTLS，避免明文发送认证信息。

## ALAS 实例通知

在「ALAS 管理 → 连接设置」勾选「自动转发实例通知」，点击「保存转发设置」。整套 Compose 默认使用 `http://scrcpygate:5000`。独立部署时填写 ALAS 所在网络能访问的网关地址，跨公网使用 HTTPS。反向代理需允许 POST 到 `/api/alas/notifications`。实例令牌随 JSON 正文发送。

网关通过原生 WebUI 给已绑定和新绑定的实例配置 OnePush 的 `custom` 渠道。共享实例只配置一次。正在运行的实例会等到停机后写入。已有推送配置会保留，管理员可逐个确认切换。转发期间暂停 QQ 模板同步。

管理员和有设备查看权限的实例绑定用户可在站内查看通知。要向管理员外推，在「通知推送」启用渠道并勾选「ALAS 实例异常」。网关只外推 ALAS 明确报告的崩溃和守护自动重启失败。正常结束和其他消息留在站内。同一实例在同一分钟内的相同消息只记录一次。

关闭转发后令牌立即失效。网关在实例停机时恢复加密备份中的原配置，保留后来手动修改的值。更换网关接收地址或 ALAS 服务前，先关闭转发并在连接设置中刷新状态，确认恢复完成。

维护渠道字段时运行 `python -m tools.check_onepush_providers`。该检查会将页面目录与当前 Python 环境里的 `onepush.all_providers()` 对比，并通过获准的本地回环地址验证 worker 的真实发送路径。
