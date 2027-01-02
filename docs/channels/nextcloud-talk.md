---
summary: "Nextcloud Talk support status, capabilities, and configuration"
read_when:
  - Working on Nextcloud Talk channel features
title: "Nextcloud Talk"
---

Nextcloud Talk is a downloadable channel plugin (`@openclaw/nextcloud-talk`) that connects OpenClaw to a self-hosted Nextcloud instance through a Talk webhook bot.

<a id="capabilities" />

It supports direct messages, rooms, reactions, markdown, and inbound and outbound file shares. Threads and native commands are not supported. Bots cannot initiate DMs; the user must message the bot first.

## Install

```bash
openclaw plugins install @openclaw/nextcloud-talk
```

Check the [application result](/plugins/manage-plugins#apply-changes-and-inspect) after installing.

<a id="release-qualification-for-attachment-support" />

Inbound attachments need an OpenClaw host that provides `runtime.channel.media.deleteMediaBuffer`. Keep the host and plugin on matching releases.

<a id="how-messages-reach-the-agent" />

## Quick setup (beginner)

1. Proxy `/nextcloud-talk-webhook` over HTTPS to the Gateway (default port `18789`). On Nextcloud, register the public URL:

   ```bash
   ./occ talk:bot:install "OpenClaw" "<shared-secret>" "<webhook-url>" --feature webhook --feature response --feature reaction
   ```

   Replies require `--feature response`. Fix 401s with `./occ talk:bot:state --feature webhook --feature response --feature reaction <botId> 1`.

2. Enable the bot in each target room's settings, then [set up room access and mentions](#rooms-groups).
3. Configure OpenClaw (aliases: `nc-talk`, `nc`):

   ```bash
   openclaw channels add --channel nextcloud-talk \
     --base-url https://cloud.example.com \
     --secret "<shared-secret>"
   ```

   `--url` and `--token` alias `--base-url` and `--secret`. Use `--secret-file <path>` or `NEXTCLOUD_TALK_BOT_SECRET` (default account only).

4. **DMs and files:** Store a dedicated Nextcloud user's app password in a file only the Gateway can read. Add these [config](/gateway/configuration) fields under `channels.nextcloud-talk` (Windows: `C:/path/to/file`):

   ```json5 validate=false
   { apiUser: "123456", apiPasswordFile: "/path/to/file" }
   ```

   Enable the bot in a one-to-one chat with that user. Without access, OpenClaw applies room rules and drops DMs by default.

5. Start the Gateway (restart after environment changes). Check `openclaw channels status --probe`. `works` doesn't verify DMs. Send one and [approve the pairing code](#access-control-dms).

## Notes

- Room text needs no API user. Adding one to private rooms avoids failed lookups and possible throttling but grants read access.
- With `webhookPublicUrl` also set, `openclaw channels status` checks the bot and warns when the `response` feature is missing.
- For a Nextcloud host on a trusted private network, set `channels.nextcloud-talk.network.dangerouslyAllowPrivateNetwork: true`.
- Webhook requests are signed with the bot secret; invalid signatures are rejected and rate limited. A `200` response means the message was stored, not that the sender is allowed.
- More than 64 concurrent webhook requests get `429`, and those deliveries may be lost. If you reach this limit, cap concurrency at your reverse proxy.

Pre-July-2026 JSON replay caches under `<state-dir>/nextcloud-talk/replay-dedupe/`
stop Doctor with recovery guidance. [Upgrade through `2026.9.5`](/install/updating#upgrading-very-old-versions)
and run its Doctor before installing the latest version.

## Moving existing webhook endpoints to the Gateway

New installations use only the Gateway port. Older installations listened on port
`8788`; Doctor keeps that working with a `legacyWebhook: { port: 8788, host: "0.0.0.0" }`
pin. `openclaw doctor --fix` also migrates `webhookPort` and `webhookHost` to
`legacyWebhook`.

Nextcloud stores the callback URL, so OpenClaw cannot change it for you. To move
to the Gateway port:

1. Keep the public HTTPS address and change the reverse proxy's upstream to the
   Gateway HTTP port (`18789` by default), preserving `webhookPath`. If Nextcloud
   connects directly, update the bot callback instead.
2. If the public address changed, update `webhookPublicUrl`. This field is used
   for status checks only.
3. Change proxy health checks to the Gateway's own; the plain `200 ok` `/healthz`
   response exists only on the legacy port.
4. Verify delivery with `openclaw channels status --probe` and a test message.
5. Remove the `legacyWebhook` pin and restart the account. Keep
   `meta.migrations.webhookListeners` so Doctor does not recreate the pin.

See [webhook migrations](/gateway/doctor/config-migrations#channel-webhook-listeners)
for included and read-only config sources.

Path rules:

- Paths match exactly, including query strings, case, and trailing slashes.
- Do not use `/health`, `/healthz`, `/ready`, `/readyz`, `/startup`, `/startupz`,
  or anything under `/api/channels`. Doctor warns about these, and an account
  without a legacy listener cannot start with one. Use `/nextcloud-talk-webhook`.
- Accounts can share a Gateway path, but accounts on the same Nextcloud backend
  then need distinct bot secrets.

## Access control (DMs)

- `channels.nextcloud-talk.dmPolicy` defaults to `"pairing"`. Approve senders with `openclaw pairing list nextcloud-talk` and `openclaw pairing approve nextcloud-talk <CODE>`.
- Public DMs: `dmPolicy: "open"` plus `allowFrom: ["*"]`.
- All sender allowlists accept bare Nextcloud user IDs (`alice`) or Talk actor IDs (`users/alice`), case-insensitively. Display names are ignored. Other actor types such as `guests/alice` do not match `alice`.

## Rooms (groups)

`channels.nextcloud-talk.groupPolicy` defaults to `"allowlist"` (mention-gated). Allow each room by room token (`"*"` sets a wildcard default) and its senders by [user ID](#access-control-dms). Once `rooms` has entries, rooms that match none are dropped:

```json5
{
  channels: {
    "nextcloud-talk": {
      rooms: {
        "room-token": { requireMention: true, allowFrom: ["alice"] },
      },
    },
  },
}
```

- For typed mentions such as `@openclaw`, set `messages.groupChat.mentionPatterns: ["@openclaw"]` ([mention gating](/channels/groups#mention-gating-default)). This setting is global and replaces the patterns derived from each agent's name and emoji, so keep your existing entries and add regular expressions that preserve the name and emoji matches you rely on. Restart the Gateway after changing only this setting.
- Per-room keys: `requireMention` (default true), `enabled` (false disables the room), `allowFrom` (sender allowlist), `tools` (allow/deny overrides), `skills` (limit loaded skills), `systemPrompt`.
- A room with its own non-empty `allowFrom` admits only those senders, even under `groupPolicy: "open"`. Otherwise `"open"` admits every sender.
- Under `"allowlist"`, a non-empty `groupAllowFrom` (or `allowFrom` when it is unset or empty) applies to every room; senders must also match a room's non-empty `allowFrom`.
- To block all room messages, set `groupPolicy: "disabled"`.

## Approve with reactions

OpenClaw adds a reaction to each approval prompt for every decision the request allows. Select ✅ to allow the request once, ♾️ to always allow it, or ❌ to deny it. ♾️ is missing when the request cannot be allowed permanently. The bot's own reactions never count as a decision. The `/approve` command in the prompt keeps working.

Reactions need all of the following. Otherwise prompts stay text-only:

- `approvals.exec.enabled` or `approvals.plugin.enabled` is true, with `mode` set to `session` (default) or `both`. See [exec approvals](/tools/exec-approvals).
- `channels.nextcloud-talk.allowFrom` lists the approvers by user ID. `"*"` does not make everyone an approver.
- The bot has the `reaction` feature (Talk 21 or later). Talk shows bot features only to administrators, so OpenClaw can keep prompts text-only for a bot without it only when `apiUser` is an administrator. Otherwise the prompt offers reactions that never arrive; use `/approve`.
- `apiUser` and its app password are set, and that user is in the room. Talk does not return an ID for bot messages, so OpenClaw reads the room history to find its prompt.

Only a listed approver who is also allowed to message the bot in that room can decide. If OpenClaw cannot find its prompt within 10 seconds, it asks you to use `/approve`. For a slow server, set `timeouts["nextcloud-talk.approval-prompt-lookup"]` to a longer wait in milliseconds. Turning off `approvals.exec` or `approvals.plugin` also stops reactions on prompts that are already waiting. If OpenClaw processes ✅ or ♾️ more than a minute after it receives the reaction, it ignores it; remove the reaction and add it again. Removing a reaction does not undo a decision.

## Quoted replies

On Talk 21 and later, the agent sees the quoted message's text and author, subject to the context-visibility policy. Quoted files contribute only their caption or filename.

For new incoming replies, the Control UI shows the visible parent’s Talk message ID above the reply. The label contains only the ID and channel name.

## Inbound file shares

Share the file into the Talk conversation. Uploading it only to Nextcloud Files does not notify the bot.

- `channels.nextcloud-talk.mediaAllowFrom` lists the user IDs whose attachments may be downloaded. When omitted or empty, no attachments are accepted. Use `["*"]` only when every authorized sender may send media.
- Normal DM, room, sender, and mention rules must admit the message first. If only the media rule denies a file, its caption still reaches the agent.
- `channels.nextcloud-talk.mediaMaxMb` limits inbound and outbound media, falling back to `agents.defaults.mediaMaxMb` (default: 20 MB).
- The API account must be able to access the room share, and the file link must use the exact `baseUrl` origin. Talk's `hide-download` restriction is honored.
- If a file cannot be used, the agent gets an attachment-unavailable marker with the caption, and the reason is logged.

## Outbound attachments

Bot-only accounts post HTTP(S) attachment links as text. Native file sends, local files, and voice notes require `apiUser` and `apiPassword` (or `apiPasswordFile`).

Use a dedicated Nextcloud user with an app password, writable Files storage, and enough quota, and add it to every target room with permission to chat. Files appear as messages from this **API user**, not the bot. Incomplete or failing API credentials produce an error, not a fallback link.

- Voice replies (`message` with `asVoice: true`, or TTS) use voice notes for MP3 and WAV. Other formats are sent as ordinary files.
- Files are uploaded to `OpenClaw/` in the API user's Files and stay there so recipients can download them. Remove them manually when no longer needed.
- If OpenClaw reports uncertain delivery, check the room before retrying. A retry can post a duplicate.

## Silent sends

Use the message tool's `silent: true` option to post without Talk notifications, including mentions. Silent attachments require the server's `media-caption` capability (Talk 18+); without it the send fails.

## Starting an agent turn in another room

Use the message tool with `action: "send"`, `run: true`, and an explicit Talk room
token to post a request and start a turn in that room's existing OpenClaw session.
The destination must be a group or public room with its own session for the
sending agent. The sending account needs `apiUser` and `apiPassword` (or
`apiPasswordFile`) with access to that room. Direct chats and rooms that share a
session across accounts are refused.

## Configuration reference (Nextcloud Talk)

Keys live under `channels.nextcloud-talk`. Full configuration: [Configuration](/gateway/configuration)

| Key                                      | Meaning                                                                                                                                                  |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                                | Enable/disable channel startup                                                                                                                           |
| `baseUrl`                                | Nextcloud instance URL                                                                                                                                   |
| `botSecret`                              | Bot shared secret (string or secret reference)                                                                                                           |
| `botSecretFile`                          | Secret file path. Symlinks are rejected                                                                                                                  |
| `apiUser`                                | API login for room lookups, the status check, and attachments                                                                                            |
| `apiPassword`, `apiPasswordFile`         | API/app password, or its file path                                                                                                                       |
| `legacyWebhook`                          | `false \| { port, host? }`. Opens a forwarding listener; `host` defaults to `0.0.0.0`. Named accounts inherit the root value; set `false` to override it |
| `webhookPath`                            | Webhook path (default: `/nextcloud-talk-webhook`)                                                                                                        |
| `webhookPublicUrl`                       | Externally reachable webhook URL                                                                                                                         |
| `dmPolicy`                               | `pairing \| allowlist \| open \| disabled` (default: pairing). `open` admits everyone only with `allowFrom: ["*"]`                                       |
| `allowFrom`                              | DM allowlist (user IDs or `accessGroup:<name>`)                                                                                                          |
| `mediaAllowFrom`                         | Inbound attachment allowlist. Named accounts inherit the root list; an explicit empty list denies media                                                  |
| `groupPolicy`                            | `allowlist \| open \| disabled` (default: allowlist)                                                                                                     |
| `groupAllowFrom`                         | Room sender allowlist (user IDs or `accessGroup:<name>`); falls back to `allowFrom` when unset                                                           |
| `rooms`                                  | Per-room settings and allowlist ([Rooms](#rooms-groups))                                                                                                 |
| `historyLimit`, `dmHistoryLimit`         | Group and DM history limits (0 disables)                                                                                                                 |
| `dms`                                    | Per-DM overrides keyed by user ID (`historyLimit`)                                                                                                       |
| `textChunkLimit`                         | Outbound text chunk size in chars (default: 4000)                                                                                                        |
| `mediaMaxMb`                             | Media size limit in MB; falls back to `agents.defaults.mediaMaxMb` (default: 20)                                                                         |
| `streaming.chunkMode`                    | `length` (default) or `newline` to split on blank lines first                                                                                            |
| `streaming.block.enabled`                | Enable or disable block streaming                                                                                                                        |
| `streaming.block.coalesce`               | Block streaming coalesce tuning                                                                                                                          |
| `replyToMode`                            | `off \| first \| all \| batched` (default: `all`)                                                                                                        |
| `responsePrefix`                         | Outbound reply prefix                                                                                                                                    |
| `markdown.tables`                        | Table rendering mode (`off \| bullets \| code \| block`)                                                                                                 |
| `network.dangerouslyAllowPrivateNetwork` | Allow private/internal Nextcloud hosts                                                                                                                   |
| `accounts.<id>`, `defaultAccount`        | Per-account overrides (same keys), and the default account                                                                                               |

Env vars `NEXTCLOUD_TALK_BOT_SECRET` and `NEXTCLOUD_TALK_API_PASSWORD` apply to the default account only.

## Related

- [Channels Overview](/channels) — all supported channels
- [Pairing](/channels/pairing) — DM authentication and pairing flow
- [Groups](/channels/groups) — group chat behavior and mention gating
- [Channel routing](/channels/channel-routing) — session routing for messages
- [Reactions](/tools/reactions) — emoji reaction semantics for the `message` tool
- [Security](/gateway/security) — access model and hardening
