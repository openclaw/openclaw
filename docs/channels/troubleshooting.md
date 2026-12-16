---
summary: "Shared channel checks, common failures, and per-channel fixes for Discord, Feishu, iMessage, Microsoft Teams, Slack, and Telegram"
read_when:
  - Channel transport says connected but replies fail
  - A channel bot is silent in a group or DM
  - You need channel-specific fixes for Discord, Feishu, iMessage, Microsoft Teams, Slack, or Telegram
title: "Channel troubleshooting"
---

Use this page when a channel connects but behaves wrong. Run the shared checks first, then go to the channel section. Channels without a section here keep their fixes in the **Troubleshooting** section of their own page, for example [WhatsApp](/channels/whatsapp#troubleshooting), [Signal](/channels/signal#troubleshooting), [QQ Bot](/channels/qqbot#troubleshooting), and [Matrix encryption](/channels/matrix/encryption).

## Command ladder

Run these in order:

```bash
openclaw status
openclaw gateway status
openclaw logs --follow
openclaw doctor
openclaw channels status --probe
```

Healthy baseline:

- `Runtime: running`
- A successful connectivity check
- `Capability: read-only`, `write-capable`, or `admin-capable`
- Channel check shows transport connected and, where supported, `works` or `audit ok`

## Common failures

These apply to every channel. Use the channel's id in place of `<channel>`.

| Symptom                                         | Check                                                                           | Fix                                                                                                                                                                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DMs ignored                                     | `openclaw pairing list <channel>`                                               | Approve the sender, or change `dmPolicy` / `allowFrom`. See [Pairing](/channels/pairing).                                                                                                                             |
| Group messages ignored                          | `groupPolicy`, the group allowlist, `requireMention`, mention patterns          | Mention the bot, add the group or sender to the allowlist, or set `requireMention: false` for that group. See [Groups](/channels/groups).                                                                             |
| Typing or token usage, but no message in a room | `messages.groupChat.visibleReplies` and `messages.groupChat.unmentionedInbound` | In `message_tool` rooms the model must call `message(action=send)`; final text stays private. Keep `visibleReplies: "automatic"` for normal group requests. See [Ambient room events](/channels/ambient-room-events). |
| Agent watches an ambient room but never posts   | The agent's tool profile                                                        | Room events need `message(action=send)`, which the `minimal` and `coding` profiles omit. Grant `tools.alsoAllow: ["message"]` for that agent.                                                                         |
| Config change has no effect                     | `openclaw channels status --probe`                                              | Check [hot reload](/gateway/configuration/hot-reload) status. Restart the Gateway after service environment changes.                                                                                                  |
| Config validation errors after edits            | `openclaw doctor`                                                               | Run `openclaw doctor --fix`.                                                                                                                                                                                          |
| Replies arrive seconds or minutes late          | `openclaw doctor`                                                               | Run `openclaw doctor --fix`. Doctor stops verified stale local TUI clients that slow the Gateway event loop.                                                                                                          |

## After an update

Use this when a channel plugin disappears after updating:

```bash
openclaw status --all
openclaw doctor --fix
openclaw gateway restart
openclaw status --all
```

`plugin load failed: dependency tree corrupted; run openclaw doctor --fix` in `openclaw status --all` means the channel is configured but its plugin could not load. `openclaw doctor --fix` clears stale plugin-runtime dependency symlinks and stale auth shadows, and `openclaw gateway restart` reloads clean state.

## Gateway up but channel never connects

If the Gateway is healthy but a channel stays stopped after repeated unclean boots, the [crash-loop breaker](/gateway/restart-recovery#safety-valves-and-observability) may be suppressing channel auto-start. Run `openclaw gateway call channels.start --params '{"channel":"<id>"}'` to start it now, or leave the Gateway running: auto-start resumes after the unclean-boot window drains.

While auto-start is suppressed and a channel account is stopped, unclaimed Gateway HTTP paths, including that channel's webhook path, return `503 Service Unavailable` with `Retry-After` instead of `404`. Providers with a `5xx` retry policy, such as Twilio's `#rp=5xx` connection override, can redeliver instead of dropping the request.

## Discord

### Plugin fails during register with ERR_MODULE_NOT_FOUND

The Discord channel fails on every Gateway restart with:

```text
plugin failed during register: runtime dependencies are missing for externally distributed plugin discord; ... (Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'mdast-util-to-string' ...)
```

Reinstalling the plugin does not fix it. The Gateway's Node process runs with `--preserve-symlinks` or `NODE_PRESERVE_SYMLINKS=1`. Remove the flag from the Gateway service and restart. See [Nested dependency missing under preserve-symlinks](/plugins/dependency-resolution#nested-dependency-missing-under-preserve-symlinks).

### Used disallowed intents or bot sees no guild messages

- Enable Message Content Intent.
- Enable Server Members Intent when you depend on user or member resolution.
- Restart the Gateway after changing intents.

### Guild messages blocked unexpectedly

- Verify the guild allowlist under `channels.discord.guilds`. An explicit `channels.discord.accounts.default.guilds` map overrides the top-level map, even when empty.
- A guild `channels` map is an allowlist: unlisted channels are denied. Add a `"*"` entry to allow the rest. See [Guild channel maps are allowlists](/channels/discord/access-control#guild-channel-maps-are-allowlists).
- `requireMention` must be under `channels.discord.guilds` or a channel entry.
- A guild or channel `users` allowlist can block the sender.

`openclaw channels status` and the Control UI warn when the effective policy is `allowlist` but no guilds are configured. If status reports a deferred configuration reload, wait for active work to finish and refresh; a channel stop/start does not apply unpublished configuration.

### Agent cannot see room history or attachments from other bots

`requireMention: true` drops unmentioned messages before they become room events, so there is no backlog. Bot-authored messages and their attachments need `allowBots` (`"mentions"` is the safer setting). See [Ambient room events](/channels/ambient-room-events).

### Long-running Discord turns or duplicate replies

Typical logs:

- `Slow listener detected ...`
- `stuck session: sessionKey=agent:...:discord:... state=processing ...`

Discord does not time out queued agent turns; each session keeps its order until the turn completes or aborts. A message that stalls for five minutes before its turn starts is retried. After eight failed attempts OpenClaw drops it and tries to send a short failure reply asking you to try again, if access checks and the reply visibility policy allow it.

### Gateway metadata lookup timeout warnings

OpenClaw fetches Discord `/gateway/bot` metadata before connecting. Transient failures fall back to Discord's default gateway URL. The timeout defaults to 30 seconds; `OPENCLAW_DISCORD_GATEWAY_INFO_TIMEOUT_MS` overrides it.

### Gateway READY timeout restarts

OpenClaw waits 15 seconds for Discord's `READY` event at startup and 30 seconds after runtime reconnects. Multi-account setups with startup staggering can need more: set `OPENCLAW_DISCORD_READY_TIMEOUT_MS` or `OPENCLAW_DISCORD_RUNTIME_READY_TIMEOUT_MS`.

Each account start logs `[account] starting account (reason: ...)`. A socket reconnect or resume does not log this line.

### Permissions audit mismatches

`channels status --probe` permission checks only work for numeric channel IDs. With slug keys, runtime matching can still work, but the check cannot verify permissions.

### DM and pairing issues

- DMs disabled: `channels.discord.dm.enabled=false`
- DM policy disabled: `channels.discord.dmPolicy="disabled"` (legacy: `channels.discord.dm.policy`)
- Sender awaiting pairing approval in `pairing` mode

### Bot to bot loops

Bot-authored messages are accepted by default under normal mention and access rules. Set `channels.discord.allowBots=false` to disable bot-triggered turns, or `"mentions"` to accept only bot messages that mention the bot. In `"mentions"` mode a reply ping alone does not count; the message needs an active native mention or a configured text mention outside Markdown code. With inbound debouncing, each standalone bot post must qualify on its own.

Shared [bot loop protection](/channels/bot-loop-protection) suppresses a bot pair after 20 events in 60 seconds, for 60 seconds. Override it with `channels.discord.botLoopProtection` or `channels.discord.accounts.<account>.botLoopProtection` (`maxEventsPerWindow`, `windowSeconds`, `cooldownSeconds`).

### Attachment downloads fail behind a fake-IP proxy

Discord attachment and sticker downloads do not inherit `browser.ssrfPolicy.allowPrivateNetwork` or `dangerouslyAllowPrivateNetwork`. CDN names that resolve to private addresses need an explicit trusted hostname in `browser.ssrfPolicy.allowedHostnames`. RFC 2544 proxy addresses are supported; IPv6 fake-IP proxies can use `browser.ssrfPolicy.allowIpv6UniqueLocalRange`.

### Voice STT drops with DecryptionFailed(...)

- Confirm `channels.discord.voice.daveEncryption=true` (default).
- Start from `channels.discord.voice.decryptionFailureTolerance=24` (upstream default) and tune only if needed.
- Watch logs for `discord voice: DAVE decrypt failures detected` and `discord voice: repeated decrypt failures; attempting rejoin`.
- If failures continue after automatic rejoin, collect logs and compare against [discord.js #11419](https://github.com/discordjs/discord.js/issues/11419) and [discord.js #11449](https://github.com/discordjs/discord.js/pull/11449).

## Feishu

### Bot does not respond in group chats

1. Check that the bot is added to the group.
2. @mention the bot (required by default).
3. Verify `groupPolicy` is not `"disabled"`.

### Bot does not receive messages

1. Check that the bot is published and approved in Feishu Open Platform / Lark Developer.
2. Check that the event subscription includes `im.message.receive_v1`. For meeting invite auto-join, also subscribe to `vc.bot.meeting_invited_v1`.
3. Select **persistent connection** (WebSocket).
4. Grant all required permission scopes.

### Meeting invites do not auto-join

Subscribing to `vc.bot.meeting_invited_v1` only delivers the event. Automatic joins are off by default. Set `channels.feishu.vcAutoJoin: true`, or `channels.feishu.accounts.<id>.vcAutoJoin: true` for one account.

Inviters still pass the normal Feishu DM policy, allowlist or pairing, and routing. Joining needs a Feishu VC join tool configured for app identity with the `vc:meeting.bot.join:write` scope, such as `vc +meeting-join` from the official [`lark-cli` VC agent skill](https://github.com/larksuite/cli/tree/main/skills/lark-vc-agent).

<Warning>
The `lark-cli` VC agent skill marks meeting-bot actions as a limited beta. `ErrNotInGray` or error code `20017` means the app or tenant is not enabled for that beta; follow the early-access guidance in the skill.
</Warning>

### Webhook callbacks rejected with 401 Invalid signature

1. Check the Gateway host clock. Webhook mode rejects signed callbacks more than one hour from the server clock. Verify NTP sync.
2. Confirm `encryptKey` matches the app's Encrypt Key in Feishu Open Platform / Lark Developer.
3. Verify the webhook URL path and port match the `channels.feishu.webhook*` configuration.
4. Check `openclaw logs --follow` for repeated signature failures from unexpected senders.

### QR setup does not react in the Feishu mobile app

1. Rerun `openclaw channels login --channel feishu`.
2. Choose manual setup.
3. In Feishu Open Platform, create a self-built app and copy its App ID and App Secret.
4. Paste those credentials into the setup wizard.

### App Secret leaked

1. Reset the App Secret in Feishu Open Platform / Lark Developer.
2. Update the value in your config.
3. Verify that [hot reload](/gateway/configuration/hot-reload) applied it with `openclaw channels status --probe`.

## iMessage

### imsg not found or RPC unsupported

```bash
imsg rpc --help
imsg status --json
openclaw channels status --probe
```

If the check reports RPC unsupported, update `imsg`. If private API actions are unavailable, run `imsg launch` in the logged-in macOS user session and check again.

### Gateway is not running on macOS

The default `cliPath: "imsg"` must run on the Mac signed into Messages. On Linux or Windows, set `channels.imessage.cliPath` to a wrapper that SSHes to that Mac, then run `openclaw channels status --probe --channel imessage`. See [Remote Mac over SSH](/channels/imessage/setup#remote-mac-over-ssh).

```bash
#!/usr/bin/env bash
exec ssh -T messages-mac imsg "$@"
```

### Replies fail after an app update with AppleScript -1712 or -1743

`channels status --probe` checks RPC and read access, not whether Messages can send, so a healthy probe and working inbound do not prove Messages Automation is allowed. `openclaw channels status` shows observed send failures as an account warning; it clears after a successful send.

- `-1743`: Messages Automation was denied.
- `-1712`: Apple event timeout. Also check for a hidden permission prompt or an unresponsive Messages.app.

On the Messages Mac, open **System Settings → Privacy & Security → Automation** and allow Messages for the process that runs `imsg`:

- Local app-managed Gateway: the Gateway or launcher process macOS identifies. The send error includes the current runtime path. A switch from Node to Bun, or the first move to `~/.openclaw/runtime/service/bun`, needs the grant once. Use `openclaw gateway status --deep` to inspect the service command.
- SSH or custom wrapper: that Mac's actual SSH or wrapper launch context.
- A grant to Terminal or OpenClaw.app does not cover a background service.

Then send an explicitly requested test message through the same Gateway. A Terminal-only test does not validate the service. Check queued replies before resending them manually. See [iMessage permissions](/channels/imessage/setup#requirements-and-permissions-macos) and [macOS permissions](/platforms/mac/permissions).

### macOS permission prompts were missed

Review Full Disk Access and Messages Automation in the logged-in Messages user's session for the process that runs OpenClaw or `imsg`. See [Requirements and permissions](/channels/imessage/setup#requirements-and-permissions-macos).

### Messages send but inbound iMessages do not arrive

First check whether the message reached the Mac. If `chat.db` does not change, OpenClaw cannot receive it, even when `imsg status --json` is healthy.

```bash
imsg chats --limit 10 --json
imsg watch --chat-id <chat-id> --json
sqlite3 ~/Library/Messages/chat.db \
  "select datetime(max(date)/1000000000 + 978307200, 'unixepoch', 'localtime'), max(ROWID) from message;"
```

If phone-sent messages create no new rows, repair the macOS Messages and Apple Push layer first:

```bash
launchctl kickstart -k system/com.apple.apsd
launchctl kickstart -k gui/$(id -u)/com.apple.CommCenter
launchctl kickstart -k gui/$(id -u)/com.apple.identityservicesd
launchctl kickstart -k gui/$(id -u)/com.apple.imagent
imsg launch
openclaw gateway restart
```

Send a fresh iMessage and confirm a new `chat.db` row or `imsg watch` event. Do not run this as a periodic loop; repeated relaunches can interrupt deliveries.

### Group messages are ignored

Check `channels.imessage.groupPolicy`, `channels.imessage.groupAllowFrom`, and the `channels.imessage.groups` allowlist. Mention gating uses explicit patterns or the routed agent's identity name or emoji; set `requireMention: false` for the chat in the effective root or account `groups` map.

### Remote attachments fail

- `channels.imessage.remoteHost`
- `channels.imessage.remoteAttachmentRoots`
- SSH/SCP key auth from the Gateway host
- Host key in `~/.ssh/known_hosts` on the Gateway host
- Remote path readability on the Mac running Messages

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
- `messages.groupChat.visibleReplies` and `messages.groupChat.unmentionedInbound` (see [Common failures](#common-failures))

Each inbound event logs `Slack inbound admitted: …` or `Slack inbound dropped: reason=<reason> …` at info level. A dropped `message` event can be followed by an admitted `app_mention` event for the same post.

### DM messages ignored

- `channels.slack.dm.enabled`
- `channels.slack.dmPolicy` (or legacy `channels.slack.dm.policy`)
- `dmPolicy: "open"` still requires `channels.slack.allowFrom: ["*"]`
- Group DMs: enable `channels.slack.dm.groupEnabled` and, if configured, list the MPIM in `channels.slack.dm.groupChannels`
- Verbose logs with `drop message_changed` on Assistant DMs: Slack sent an edited Assistant-thread event without a recoverable human sender

### Agent View DMs share one session

Every top-level message in the app's **Messages** tab lands on one session instead of its own `:thread:<rootTs>` session. Check, in order:

- The manifest uses `features.agent_view` with `assistant:write` and subscribes to `app_context_changed`. Apps on `features.assistant_view` get Assistant View threads, and Slack cannot move an app back after it switches to Agent View.
- OpenClaw has seen an Agent View signal since install: open the app's **Messages** tab once, or send a DM from the Agent View composer. `slack suggested prompts update failed for channel D...: internal_error` in verbose logs is expected and counts as a signal.
- In HTTP mode, the Gateway has received at least one signed event since it started (`slack app id <id> learned from signed event`). Socket Mode reads the app ID from the app token.
- `Slack Agent View state failed to open`, `persist`, or `load` warnings mean the stored marker could not be written or read; after a restart Agent View resumes when a marker loads or a new signal arrives.

See [Agent View DMs](/channels/slack/threads-and-sessions#agent-view-dms).

### Session status could not return to active

Slack accepted `processing` but rejected the final `active` update. Enable [verbose logging](/logging) to inspect the Slack API failure. An accepted `active` write does not guarantee Slack Desktop refreshed its working indicator.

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

- With `requireMention=false`, disable privacy mode: BotFather `/setprivacy` → Disable, then remove and re-add the bot to the group.
- `openclaw channels status` warns when config expects unmentioned group messages.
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
