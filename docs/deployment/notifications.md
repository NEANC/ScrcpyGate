# Notification delivery

Administrators can select an OnePush provider under **Administration → Notifications**. The supported channels are Bark, custom webhook, NapCat / go-cqhttp, DingTalk, Discord, PushPlus, PushDeer, Qmsg, ServerChan, ServerChan Turbo, SMTP, Telegram, WeCom app, WeCom bot, Lark, Gotify, ntfy, and WPush.

Each provider has its own address, credential, and recipient fields. Leaving a saved credential blank keeps its current value. Use its clear option to remove it. Custom webhooks support GET or POST with a JSON template. Variables include `{event}`, `{username}`, `{qq}`, `{device}`, `{title}`, `{message}`, `{expires_at}`, and `{days}`.

**Send test** delivers a synthetic message without enabling automatic alerts. An optional test recipient overrides the configured recipient field. go-cqhttp requires a valid QQ number. Other providers can use their saved recipient.

Notification settings are encrypted at rest. The API returns configuration status without credentials or complete service URLs. Public HTTP requests require HTTPS. Private targets must be explicitly allowed by hostname in `NOTIFICATION_ALLOWED_HOSTS`. SMTP requires SSL or STARTTLS to protect authentication.

## ALAS instance notifications

Open **ALAS management → Connection settings**, enable **Forward instance notifications**, and save the forwarding settings. Full Compose defaults to `http://scrcpygate:5000`. For independent deployments, enter a gateway address reachable from ALAS. Use HTTPS across public networks and allow POST requests to `/api/alas/notifications` through the reverse proxy. Each instance sends its token in the JSON body.

The gateway configures the native OnePush `custom` provider through the ALAS WebUI for existing and new bindings. Shared instances are configured once. Running instances wait until they stop. Existing settings require explicit confirmation before replacement. QQ template sync pauses while forwarding is enabled.

Administrators and bound users with device viewing permission receive inbox messages. To alert administrators externally, enable the channel and select **ALAS failure** in Notifications. Explicit crash reports and failed automatic recovery trigger external alerts. Normal completion and other messages stay in the inbox. Identical messages from one instance are deduplicated within each minute.

Disabling forwarding revokes tokens immediately. The gateway restores the encrypted original settings once the instance stops and preserves subsequent manual edits. Before changing the callback address or ALAS service, disable forwarding and refresh the status until restoration finishes.

Run `python -m tools.check_onepush_providers` when updating the provider catalog. It compares the catalog with `onepush.all_providers()` in the active Python environment and exercises the real worker through an explicitly allowed local loopback endpoint.
