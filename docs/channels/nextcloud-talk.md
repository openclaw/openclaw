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

1. Publish the Gateway webhook route `/nextcloud-talk-webhook` through your HTTPS reverse proxy, forwarding to the Gateway port (default `18789`). Nextcloud must be able to reach it. On your Nextcloud server, create a bot using that public URL:

   ```bash
   ./occ talk:bot:install "OpenClaw" "<shared-secret>" "<webhook-url>" --feature webhook --feature response --feature reaction
   ```

   Keep `--feature response`: without it, outbound replies fail with 401. Repair an existing bot with `./occ talk:bot:state --feature webhook --feature response --feature reaction <botId> 1`.

2. For each room where you want the bot, enable it in the room settings.
3. Configure OpenClaw (`nc-talk` and `nc` work as channel aliases):

   ```bash
   openclaw channels add --channel nextcloud-talk \
     --base-url https://cloud.example.com \
     --secret "<shared-secret>"
   ```

   `--url` and `--token` are aliases for `--base-url` and `--secret`. Use `--secret-file /path/to/nextcloud-talk-secret` for a file-backed secret, or set `NEXTCLOUD_TALK_BOT_SECRET` (default account only).

4. To use direct messages, create a separate Nextcloud user with an app password and set it as OpenClaw's API account. If you skip this step, OpenClaw treats a DM as a room message, so by default you get no pairing code and no reply. Text messages in rooms do not need this account.

   With a text editor, save the app password in a file that only the Gateway's user can read. Then add these two keys to the existing `nextcloud-talk` entry in your [config file](/gateway/configuration), and keep the settings from step 3. On Windows, write the path with forward slashes, such as `C:/path/to/file`.

   ```json5
   {
     channels: {
       "nextcloud-talk": {
         apiUser: "<api-user>",
         apiPasswordFile: "/path/to/nextcloud-talk-api-password",
       },
     },
   }
   ```

   Then, in Talk:

   - Start a one-to-one conversation with that API user and enable the bot in its settings. OpenClaw cannot recognize a one-to-one conversation that the API user is not in.
   - If the bot is also in private rooms, consider adding the API user to them. OpenClaw now looks up those rooms too, and Nextcloud can throttle repeated failed lookups, which delays messages. As a member, the API user can read those rooms.

5. Check `openclaw channels status --probe`; start the Gateway if it is offline. If you changed the service environment, restart the Gateway.
6. For DMs, send a message in the one-to-one conversation from step 4. By default, the first message returns a pairing code to [approve](#access-control-dms). The status can say `works` even when the API account is missing or wrong, so wait for the code.

Minimal config (for DMs, also set the API account from step 4):

```json5
{
  channels: {
    "nextcloud-talk": {
      enabled: true,
      baseUrl: "https://cloud.example.com",
      botSecret: "shared-secret",
      dmPolicy: "pairing",
    },
  },
}
```

## Notes

- Receiving attachments and sending native files also need the API account from step 4, including in rooms.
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

`channels.nextcloud-talk.groupPolicy` defaults to `"allowlist"` (mention-gated). Allow rooms by room token; `"*"` sets a wildcard default:

```json5
{
  channels: {
    "nextcloud-talk": {
      rooms: {
        "room-token": { requireMention: true },
      },
    },
  },
}
```

- Per-room keys: `requireMention` (default true), `enabled` (false disables the room), `allowFrom` (sender allowlist), `tools` (allow/deny overrides), `skills` (limit loaded skills), `systemPrompt`.
- A room with its own non-empty `allowFrom` admits only those senders, even under `groupPolicy: "open"`. Otherwise `"open"` admits every sender.
- To allow no rooms, keep the allowlist empty or set `groupPolicy: "disabled"`.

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
| `dmPolicy`                               | `pairing \| allowlist \| open \| disabled` (default: pairing). `open` requires `allowFrom: ["*"]`                                                        |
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
