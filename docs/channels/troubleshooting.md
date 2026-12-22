---
summary: "Shared channel checks, common failures, and per-channel fixes for Discord, Feishu, and iMessage"
read_when:
  - Channel transport says connected but replies fail
  - A channel bot is silent in a group or DM
  - You need channel-specific fixes for Discord, Feishu, or iMessage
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

With `requireMention: true`, unmentioned messages don't trigger [ambient room events](/channels/ambient-room-events). When someone later mentions the bot, OpenClaw can still fetch those messages from Discord.

If [recent messages](/channels/discord/sessions-and-events#session-and-thread-behavior) are missing, check that the bot has **Read Message History** in that channel. `channels.discord.historyLimit` caps how many messages OpenClaw includes as context. A value of `0` turns off automatic history reads.

`allowBots` controls whether other bots can trigger a response. Their messages can still appear in history. OpenClaw includes earlier attachments only if it already has a matching local copy.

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

For Microsoft Teams, Slack, and Telegram, see [Microsoft Teams, Slack, and Telegram troubleshooting](/channels/troubleshooting-teams-slack-telegram).

## Related

- [Pairing](/channels/pairing)
- [Groups](/channels/groups)
- [Channel routing](/channels/channel-routing)
- [Gateway troubleshooting](/gateway/troubleshooting)
