---
summary: "Long polling and webhook mode compared, with Gateway routes and upgrade steps"
read_when:
  - Choosing between long polling and webhook mode
  - Putting a reverse proxy in front of the Telegram Gateway webhook route
title: "Telegram transports"
sidebarTitle: "Transports"
---

Long polling is the default and needs no public URL. Use webhook mode when you have a public HTTPS address.

<a id="long-polling-and-webhooks" />
<a id="long-polling-vs-webhook" />

## Long polling timeouts

If a proxy takes longer than 45 seconds to return updates, increase the request timeout in the [operation timeout map](/gateway/configuration-reference#operation-timeouts). You don't need to change the watchdog too.

| Key under `timeouts`                  | Type         | Default | Description                                                                                               |
| ------------------------------------- | ------------ | ------- | --------------------------------------------------------------------------------------------------------- |
| `plugin.telegram.get-updates-request` | Milliseconds | 45000   | HTTP deadline for one `getUpdates` request, including the response body.                                  |
| `plugin.telegram.long-poll`           | Milliseconds | 30000   | How long to ask Telegram to wait for updates after polling starts, rounded up to whole seconds.           |
| `plugin.telegram.polling-stall`       | Milliseconds | 120000  | Restart a silent poller after this much inactivity. An explicit value is limited to 30000 through 600000. |

For example, setting `plugin.telegram.get-updates-request` to `180000` allows three minutes for the HTTP response. It does not change the default 30-second server wait. OpenClaw reserves five seconds for the response, so even a longer `plugin.telegram.long-poll` setting requests at most 175 seconds in this example. With an HTTP deadline of five seconds or less, Telegram is asked to respond immediately.

By default, the watchdog and Gateway health checks allow an active request to finish within its deadline. This includes a poll that starts before the [Gateway reconnect grace period](/gateway/health#readiness-responses) ends (two minutes by default). Failed retries do not restart that period. Once the response arrives or the request fails, the usual inactivity limit applies again. An explicit watchdog setting takes precedence and can stop a longer request early.

When you link your account during setup, each check allows 20 seconds for response headers and another 20 seconds for the body (at most 10 seconds between chunks). Set `plugin.telegram.owner-link-request` to share one budget across headers and body. `plugin.telegram.owner-link-long-poll` controls how long Telegram waits (default 5000 ms), with the same five-second reserve.

## API requests and uploads

| Key under `timeouts`          | Type         | Default          | Description                                                                            |
| ----------------------------- | ------------ | ---------------- | -------------------------------------------------------------------------------------- |
| `plugin.telegram.api-request` | Milliseconds | Varies by method | Sets the base timeout for sending messages and media. It does not change `getUpdates`. |

Telegram confirms an upload only after it receives the file. OpenClaw uses the longer of the request timeout and an upload allowance of one second per 2 MiB (rounded up) plus 15 seconds. The allowance uses the total size of an album and tops out at 30 minutes.

For example, sending a 40 MiB document allows 35 seconds even if you set `plugin.telegram.api-request` to `32000`. Setting it to `60000` allows 60 seconds.

## Webhook mode

Point your public HTTPS address at the Gateway HTTP port (default `18789`) and `webhookPath`.

| Key under `channels.telegram` | Default             | Description                                                                  |
| ----------------------------- | ------------------- | ---------------------------------------------------------------------------- |
| `webhookUrl`                  | unset               | Public callback URL. Setting it turns on webhook mode                        |
| `webhookSecret`               | unset               | Required with `webhookUrl`. Telegram sends it with every request             |
| `webhookPath`                 | `/telegram-webhook` | Gateway route                                                                |
| `webhookCertPath`             | unset               | Self-signed certificate (PEM) for direct-IP or no-domain setups              |
| `legacyWebhook`               | unset               | `false` or `{ port, host }`. Extra listening port kept from an older install |

- OpenClaw registers `webhookUrl` with Telegram unchanged. `gateway.publicOrigin` does not replace it.
- The Telegram secret protects this route, so it needs no Gateway token.
- Do not use `/health`, `/healthz`, `/ready`, `/readyz`, `/startup`, `/startupz`, or anything under `/api/channels` as `webhookPath`.
- Accounts can share a path only when their secrets differ. A request that matches more than one account is rejected.
- A `200` response with `x-openclaw-delivery-accepted: durable` means OpenClaw stored the update. Errors and health checks omit the header.

Check a change with `openclaw channels status --probe`.

## Move an older webhook port to the Gateway

Older installs listened on `127.0.0.1:8787`. When you upgrade, run `openclaw doctor --fix`. Doctor keeps that port working with a `legacyWebhook` pin and migrates `webhookPort` and `webhookHost` into it. New installs open no extra port.

To retire the old port, do one of these:

- **Change the callback.** Set `webhookUrl` to the public URL of the Gateway route and remove `legacyWebhook`.
- **Keep the callback.** Point the reverse proxy at the Gateway port, verify incoming messages, then set `legacyWebhook: false`.

Keep `meta.migrations.webhookListeners` so Doctor does not add the pin again. See [webhook migrations](/gateway/doctor/config-migrations#channel-webhook-listeners) for included and read-only config sources.

Named accounts inherit `legacyWebhook`; set `false` on an account to disable it there. The old port also answers `/healthz` with `200 ok`, so move proxy health checks to the Gateway's own.

A separately installed Telegram plugin needs OpenClaw 2026.9.8 or newer. Upgrade OpenClaw before the plugin.

<a id="ingress-acknowledgment-boundary" />
<a id="replay-limits" />
<a id="shutdown" />
<a id="plugin-hooks" />

## Restarts and duplicate messages

OpenClaw saves each update in `state/openclaw.sqlite` before it acknowledges Telegram, in both modes, so queued messages survive a restart. Use a persistent state directory: deleting it loses queued updates and the polling position.

- A crash after an action but before the update is marked complete can repeat that action. See [at-least-once side effects](/plugins/sdk-channel-plugins/durable-ingress#at-least-once-side-effects).
- Switching the account to a different bot clears updates queued for the old bot. Rotating the same bot's token keeps them.
- When you upgrade from an older queue format, updates older than 24 hours are skipped with one warning, so stale instructions do not run.
- List updates that failed for good with [inbound dead letters](/cli/channels#inbound-dead-letters).

Plugin hooks cannot delay the acknowledgment to Telegram. See [message and delivery hooks](/plugins/hooks/messages).
