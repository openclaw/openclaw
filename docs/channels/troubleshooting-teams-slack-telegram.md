---
summary: "Channel-specific fixes for Microsoft Teams, Slack, and Telegram"
read_when:
  - A Microsoft Teams, Slack, or Telegram bot is silent or fails to reply
  - You need channel-specific fixes for Microsoft Teams, Slack, or Telegram
title: "Microsoft Teams, Slack, and Telegram troubleshooting"
sidebarTitle: "Teams, Slack, Telegram"
---

Channel-specific fixes for Microsoft Teams, Slack, and Telegram. Start with the shared checks in [Channel troubleshooting](/channels/troubleshooting).

## Microsoft Teams

### Common issues

- **Images not showing in channels:** Graph permissions or admin consent missing. Reinstall the Teams app and fully quit and reopen Teams.
- **No responses in channel:** mentions are required by default; set `channels.msteams.requireMention=false` or configure it per team or channel.
- **Teams still shows an old manifest:** remove and re-add the app, and fully quit Teams.
- **401 Unauthorized from webhook:** expected when testing manually without an Azure JWT; the endpoint is reachable. Use Azure Web Chat to test.
- **Teams went silent after removing the `legacyWebhook` pin:** Azure Bot or your reverse proxy still points to port `3978`. Follow [Migrating an existing webhook endpoint](/channels/msteams/configuration#migrating-an-existing-webhook-endpoint).
- **Attachment reaches the agent as unavailable:** the download missed its 120-second budget. Authenticated Teams image views can take tens of seconds.
- **Proactive sends rejected after a cloud change:** receive a fresh message from the conversation. See [Teams clouds](/channels/msteams/configuration#teams-clouds).

### Webhook limits

- Request bodies are limited to 1 MiB of decoded JSON, including gzip, deflate, and Brotli callbacks.
- The `legacyWebhook` compatibility listener keeps the previous Teams limits: 30s inactivity, 30s total request, and 15s to receive headers.
- During channel stop, new callbacks get a retryable HTTP 503 for up to 30 seconds.
- Optional context enrichment (team identity, quoted messages, thread history) gets 10 seconds.
- If handling misses the transport window, Teams may retry the activity; a repeated event ID is rejected.

### Manifest upload errors

- **"Icon file cannot be empty":** the manifest references 0-byte icons. Create valid PNG icons (32x32 for `outline.png`, 192x192 for `color.png`).
- **"webApplicationInfo.Id already in use":** the app is still installed in another team or chat. Uninstall it first, or wait 5-10 minutes for propagation.
- **"Something went wrong" on upload:** upload through [https://admin.teams.microsoft.com](https://admin.teams.microsoft.com), open browser DevTools (F12) → Network, and read the response body.
- **Sideload failing:** use "Upload an app to your org's app catalog" instead of "Upload a custom app".

### RSC permissions not working

1. Verify `webApplicationInfo.id` matches your bot's App ID exactly.
2. Re-upload the app and reinstall it in the team or chat.
3. Check whether your org admin blocked RSC permissions.
4. Use the right scope: `ChannelMessage.Read.Group` for teams, `ChatMessage.Read.Chat` for group chats.

## Slack

### No replies in channels

Check, in order:

- `groupPolicy`
- Channel allowlist (`channels.slack.channels`): keys must be channel IDs (`C12345678`) or workspace-qualified targets (`team:<team-id>:channel:<channel-id>`), not names (`#channel-name`). Name keys fail silently under `groupPolicy: "allowlist"`. To find an ID, right-click the channel → **Copy link**; the `C...` value at the end is the ID.
- `requireMention`
- Per-channel `users` allowlist
- `messages.groupChat.visibleReplies` and `messages.groupChat.unmentionedInbound` (see [Common failures](/channels/troubleshooting#common-failures))

Each inbound event logs `Slack inbound admitted: …` or `Slack inbound dropped: reason=<reason> …` at info level. A dropped `message` event can be followed by an admitted `app_mention` event for the same post.

### DM messages ignored

- `channels.slack.dm.enabled`
- `channels.slack.dmPolicy` (or legacy `channels.slack.dm.policy`)
- `dmPolicy: "open"` admits everyone only with `channels.slack.allowFrom: ["*"]`
- Group DMs: enable `channels.slack.dm.groupEnabled` and, if configured, list the MPIM in `channels.slack.dm.groupChannels`
- Verbose logs with `drop message_changed` on Assistant DMs: Slack sent an edited Assistant-thread event without a recoverable human sender

### Agent View DMs share one session

Every top-level message in the app's **Messages** tab lands on one session instead of its own `:thread:<rootTs>` session. Check, in order:

- The manifest uses `features.agent_view` with `assistant:write` and subscribes to `app_context_changed`. Apps on `features.assistant_view` get Assistant View threads, and Slack cannot move an app back after it switches to Agent View.
- OpenClaw has seen an Agent View signal since install: open the app's **Messages** tab once, or send a DM from the Agent View composer. `slack suggested prompts update failed for channel D...: internal_error` in verbose logs is expected and counts as a signal.
- In HTTP mode, the Gateway has received at least one signed event since it started (`slack app id <id> learned from signed event`). Socket Mode reads the app ID from the app token.
- `Slack Agent View state failed to open`, `persist`, or `load` warnings mean the stored marker could not be written or read; after a restart Agent View resumes when a marker loads or a new signal arrives.

See [Agent View DMs](/channels/slack/messaging#agent-view-dms).

### Session status could not return to active

Slack accepted `processing` but rejected the final `active` update. Enable [verbose logging](/gateway/logging) to inspect the Slack API failure. An accepted `active` write does not guarantee Slack Desktop refreshed its working indicator.

### Socket mode not connecting

- Validate the bot and app tokens and Socket Mode in Slack app settings. The App-Level Token needs `connections:write`, and both tokens must belong to the same Slack app and workspace.
- `botTokenStatus` or `appTokenStatus: "configured_unavailable"` in `openclaw channels status --probe --json`: the runtime could not resolve the SecretRef-backed value.
- `slack socket mode failed to start; retry ...` is recoverable. Missing scopes, revoked tokens, and invalid auth fail immediately.
- `slack token mismatch ...`: the bot and app tokens belong to different Slack apps.

### HTTP mode not receiving events

- Signing secret; `signingSecretStatus: "configured_unavailable"` means the SecretRef could not be resolved.
- Slack Request URLs (Events, Interactivity, Slash Commands) exactly match `channels.slack.webhookPath` (default `/slack/events`).
- Each HTTP account has a unique `webhookPath`. `plugin: route conflict at ...` means another account or plugin owns the path.
- The public URL terminates TLS and forwards to the Gateway path.

<a id="native-slash-commands-not-firing" />

### Native/slash commands not firing

- Native command mode (`channels.slack.commands.native: true`) needs matching slash commands created in Slack. `commands.native: "auto"` does not enable them.
- Single slash command mode uses `channels.slack.slashCommand.enabled: true`.
- In HTTP mode every slash command must include the Gateway URL. In Socket Mode, Slack ignores `slash_commands[].url`.
- Check `commands.allowFrom` (when configured), DM authorization, channel allowlists, and per-channel `users` allowlists. Blocked senders see `This channel is not allowed.` or `You are not authorized to use this command here.`

## Telegram

### Bot does not respond to non mention group messages

- With `requireMention=false`, disable privacy mode (BotFather `/setprivacy` → Disable) or make the bot a group admin. If messages still do not arrive, remove and re-add the bot.
- If `/status@<bot_username>` works but `@<bot_username> ping` does not, check [privacy mode](/channels/telegram/setup#privacy-mode-and-group-visibility).
- `openclaw channels status --probe` checks privacy mode and warns when it can hide messages your config expects in groups where the bot is not an admin.
- `openclaw channels status --probe` checks explicit numeric group IDs; it cannot check membership for the wildcard `"*"`.
- Quick session test: `/activation always`.

### Bot not seeing group messages at all

- When `channels.telegram.groups` exists, the group must be listed (or include `"*"`).
- Verify bot membership in the group.
- Check `openclaw logs --follow` for skip reasons.

### Allowlist blocks you

Run `openclaw security audit` and check the config allowlists. Run `openclaw doctor --fix`, or replace `@username` entries with numeric sender IDs.

### Commands work partially or not at all

- Authorize your sender identity (pairing or numeric `allowFrom`). Command authorization applies even when group policy is `open`.
- `setMyCommands failed` with `BOT_COMMANDS_TOO_MUCH`: the native menu has too many entries. Reduce plugin, skill, or custom commands, or disable native menus.
- An archived session must be restored before native commands such as `/status` work in it.
- Persistent network or fetch errors on `deleteMyCommands`, `setMyCommands`, or `sendChatAction` usually mean DNS or HTTPS to `api.telegram.org` is unreachable.

### Startup reports unauthorized token

`getMe returned 401` or `deleteWebhook 401 Unauthorized` means Telegram rejected the bot token. Re-copy or regenerate it in BotFather, then update `channels.telegram.botToken`, `tokenFile`, `accounts.<id>.botToken`, or `TELEGRAM_BOT_TOKEN` (default account).

### Messages fail with runtime owner was not published

The agent's model runtime failed to start. OpenClaw retries it when the next message arrives; after two failed recoveries the message stays in the failed ingress queue with reason `runtime-recovery-failed`. Check `openclaw logs --follow` for the publication error, fix the model or plugin problem, and resend.

### A final reply fails during a network interruption or restart

OpenClaw resends an ordinary text final reply once after an ambiguous network failure or a Gateway stop mid-send. Telegram has no idempotency key, so if the original arrived, you can see a duplicate. Media, interactive payloads, and tool-initiated message actions are not resent. A generic `Network request ... failed` log alone does not show whether Telegram received the request.

### Group replies arrive slowly or logs show flood control

Telegram allows about 20 sends or edits per minute in each group, shared by all forum topics. OpenClaw paces each group to that limit, and stream previews in groups update at most every 4 seconds. Direct-chat previews update every second.

- `Telegram flood control on <method>: all calls for this bot wait Ns`: Telegram returned 429. All calls for that bot wait, then final replies retry.
- With `/verbose on`, each tool summary is a separate message and can use the whole group limit. Use `/verbose off`.

### Polling or network instability

`Node 22+` below refers to Node networking behavior, not supported runtime versions. See [Node.js](/install/node).

- Node 22+ with a custom fetch or proxy can abort immediately if `AbortSignal` types mismatch.
- Some hosts resolve `api.telegram.org` to IPv6 first; broken IPv6 egress causes intermittent failures.
- `TypeError: fetch failed` or `Network request for 'getUpdates' failed!` are retried as recoverable network errors.
- `Polling stall detected`: OpenClaw restarts polling after 120 seconds without long-poll liveness.
- Bun logs `failed to persist update offset ... Telegram runtime not initialized`: update OpenClaw. Clearing the checkpoint can replay received updates.
- `openclaw channels status --probe` and `openclaw doctor` warn when a polling account has not completed `getUpdates`, a webhook account has not completed `setWebhook`, or polling activity is stale.
- Bot API calls honor `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and lowercase variants. `NO_PROXY` / `no_proxy` can bypass `api.telegram.org`. Without those, `OPENCLAW_PROXY_URL` is used.
- Text works but attachments fail with `getaddrinfo EAI_AGAIN` or `ENOTFOUND`: set `channels.telegram.proxy` to a trusted HTTP(S) or SOCKS5 proxy so it resolves media hostnames, or configure a [managed network proxy](/security/network-proxy). The proxy endpoint must resolve locally. `dangerouslyAllowPrivateNetwork` does not fix missing DNS.
- On VPS hosts with unstable direct egress or TLS, route Telegram through a proxy:

```yaml
channels:
  telegram:
    proxy: socks5://<user>:<password>@proxy-host:1080
```

- DNS result order: `OPENCLAW_TELEGRAM_DNS_RESULT_ORDER`, then `channels.telegram.network.dnsResultOrder`, then the process default, falling back to `ipv4first`. With `ipv4first`, address-family racing is off. `verbatim` keeps it on with a 300 ms attempt timeout, except on WSL2. Explicit `network.autoSelectFamily` or its environment overrides take precedence.
- On dual-stack hosts with broken IPv6, set `channels.telegram.network.dnsResultOrder: "ipv4first"`.
- On WSL2, or when IPv4-only works better:

```yaml
channels:
  telegram:
    network:
      autoSelectFamily: false
```

- RFC 2544 answers (`198.18.0.0/15`) are allowed for media downloads by default. If a trusted fake-IP or transparent proxy rewrites `api.telegram.org` to another private or special-use address, opt in per channel or per account (`channels.telegram.accounts.<accountId>.network.dangerouslyAllowPrivateNetwork`):

```yaml
channels:
  telegram:
    network:
      dangerouslyAllowPrivateNetwork: true
```

<Warning>
  `channels.telegram.network.dangerouslyAllowPrivateNetwork` weakens Telegram media SSRF protections. Use it only for trusted operator-controlled proxies (Clash, Mihomo, Surge fake-IP routing) that answer outside the RFC 2544 range.
</Warning>

- Temporary environment overrides: `OPENCLAW_TELEGRAM_DISABLE_AUTO_SELECT_FAMILY=1`, `OPENCLAW_TELEGRAM_ENABLE_AUTO_SELECT_FAMILY=1`, `OPENCLAW_TELEGRAM_DNS_RESULT_ORDER=ipv4first`.
- Validate DNS answers:

```bash
dig +short api.telegram.org A
dig +short api.telegram.org AAAA
```

## Related

- [Pairing](/channels/pairing)
- [Groups](/channels/groups)
- [Channel routing](/channels/channel-routing)
- [Gateway troubleshooting](/gateway/troubleshooting)
