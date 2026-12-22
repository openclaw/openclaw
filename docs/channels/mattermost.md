---
summary: "Mattermost bot setup and OpenClaw config"
read_when:
  - Setting up Mattermost
  - Debugging Mattermost routing
title: "Mattermost"
sidebarTitle: "Mattermost"
---

Downloadable plugin for self-hosted [Mattermost](https://mattermost.com), using a bot token and WebSocket events. Supports channels, private channels, group DMs, and DMs.

<a id="install" />

## Quick setup

<a id="ensure-plugin-is-available" />

1. Install the plugin and check the [application result](/plugins/manage-plugins#apply-changes-and-inspect):

   ```bash
   openclaw plugins install @openclaw/mattermost
   ```

2. Create a Mattermost bot account, copy the **bot token**, and add the bot to the teams and channels it should read.
3. Copy the Mattermost **base URL** (e.g., `https://chat.example.com`).
4. Configure OpenClaw:

   ```json5
   {
     channels: {
       mattermost: {
         enabled: true,
         botToken: "mm-token",
         baseUrl: "https://chat.example.com",
         dmPolicy: "pairing",
       },
     },
   }
   ```

   Or run `openclaw channels add --channel mattermost --bot-token <token> --http-url https://chat.example.com`.

<Note>
OpenClaw blocks private and internal IPs by default. For Mattermost on a private/LAN/tailnet address, set `channels.mattermost.network.dangerouslyAllowPrivateNetwork: true` (per account: `channels.mattermost.accounts.<id>.network.dangerouslyAllowPrivateNetwork`).
</Note>

### Environment variables (default account)

The **default** account can also read `MATTERMOST_BOT_TOKEN` and `MATTERMOST_URL`. Other accounts must use config values. `MATTERMOST_URL` cannot be set from a workspace `.env`; see [Workspace .env files](/gateway/security).

## Inbound batching

Set `messages.inbound.byChannel.mattermost` (milliseconds) to combine rapid text posts from the same sender in the same channel and thread. Default: the global `messages.inbound.debounceMs`, or `0`. Attachments and control commands are not batched.

<a id="corrections-in-group-history" />

### Editing a waiting DM

With the built-in runtime, the agent sees an edit to a DM or recent group post if it arrives before your question is processed. An edit never starts a reply or runs as a command.

## Native slash commands

Native slash commands are opt-in. OpenClaw registers them on every team the bot belongs to and receives callbacks on the gateway HTTP server.

```json5
{
  channels: {
    mattermost: {
      commands: {
        native: true,
        nativeSkills: true,
        callbackPath: "/api/channels/mattermost/command",
        // Use when Mattermost cannot reach the gateway directly (reverse proxy/public URL).
        callbackUrl: "https://gateway.example.com/api/channels/mattermost/command",
      },
    },
  },
}
```

Registered commands: `/oc_status`, `/oc_model`, `/oc_models`, `/oc_new`, `/oc_help`, `/oc_think`, `/oc_reasoning`, `/oc_verbose`, `/oc_queue`. With `nativeSkills: true`, skill commands are also registered as `/oc_<skill>`.

- `native` and `nativeSkills` default to `"auto"`, which is disabled for Mattermost.
- If `callbackUrl` is omitted, OpenClaw derives `http://<gateway.customBindHost or localhost>:<gateway.port, default 18789><callbackPath>`.
- Per-account settings under `channels.mattermost.accounts.<id>.commands` override top-level fields.
- Triggers already used by other integrations are skipped.

<AccordionGroup>
  <Accordion title="Reachability requirement">
    The Mattermost server must be able to reach the callback endpoint. Do not use `localhost` unless both run on the same host, and do not use your Mattermost base URL unless it reverse-proxies `/api/channels/mattermost/command` to OpenClaw.

    To check, run `curl https://<gateway-host>/api/channels/mattermost/command`. It should return `405 Method Not Allowed` from OpenClaw, not `404`.

  </Accordion>
  <Accordion title="Mattermost egress allowlist">
    If the callback targets a private/tailnet/internal address, add its host to Mattermost `ServiceSettings.AllowedUntrustedInternalConnections`. Use a host such as `gateway.tailnet-name.ts.net`, not a full URL.
  </Accordion>
</AccordionGroup>

## Chat modes

Mattermost responds to DMs automatically. `chatmode` controls channels:

| Mode               | Responds to                                                                                                                  |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `oncall` (default) | Posts that @mention the bot                                                                                                  |
| `onmessage`        | Every channel message                                                                                                        |
| `onchar`           | Posts that start with a prefix from `oncharPrefixes` (default `[">", "!"]`), and explicit @mentions. `! hello` sends `hello` |

With `commands.text` and [`commands.bash`](/tools/slash-commands) enabled, authorized senders can use `@<bot-username> /bash <command>` in `onchar` mode.

- `groups.<channelId>.requireMention` overrides `chatmode`. The channel-wide `channels.mattermost.requireMention` is honored, but prefer `chatmode`.
- After the bot replies in a channel thread, later messages there need no mention or prefix for 7 days after its last reply. Set `channels.mattermost.implicitMentions.threadParticipation: false` to turn this off (per account: `channels.mattermost.accounts.<id>.implicitMentions`). `replyToBot` and `quotedBot` have no effect on Mattermost.
- `channels.mattermost.requireMentionInBotThreads` applies to threads whose root post the bot sent: `false` accepts follow-ups without a mention or prefix; `true` requires explicit activation. Precedence: `groups.<channelId>`, `groups["*"]`, the account, then the channel-wide value.

## Threading and sessions

`channels.mattermost.replyToMode` controls channel and group replies:

- `off` (default): reply in a thread only when the inbound post is already in one.
- `first`, `all`, or `batched`: start a thread under a top-level post, with its own session.

Direct messages stay in one rolling session unless you set `direct` in `channels.mattermost.replyToModeByChatType`, which overrides the mode for `direct`, `group`, or `channel` chats. With `first`, `all`, or `batched`, each top-level DM starts a thread with an independent session.

```json5
{
  channels: {
    mattermost: {
      replyToMode: "all",
      replyToModeByChatType: {
        direct: "first",
      },
    },
  },
}
```

After a restart or session reset, threads reload recent posts from Mattermost, up to `historyLimit` or 200 posts.

## Access control (DMs)

- `channels.mattermost.dmPolicy`: `pairing` (default), `allowlist`, `open`, or `disabled`.
- Approve pairing with `openclaw pairing list mattermost` and `openclaw pairing approve mattermost <CODE>`. If slash commands return a capacity message, clear requests in **Settings → Channels → DM access requests**.
- Public DMs need `dmPolicy: "open"` plus `channels.mattermost.allowFrom: ["*"]`.
- `allowFrom` accepts user ids (recommended) and `accessGroup:<name>` entries. See [Access groups](/channels/access-groups).

## Channels (groups)

- `channels.mattermost.groupPolicy` defaults to `channels.defaults.groupPolicy`, then `"allowlist"`. If `channels.mattermost` is missing entirely, it is `"allowlist"`. `"open"` admits any sender but is still mention-gated.
- Allowlist senders with `channels.mattermost.groupAllowFrom` (user IDs recommended; `accessGroup:<name>` also works).
- `@username` entries match only with `channels.mattermost.dangerouslyAllowNameMatching: true`. Usernames can change, so prefer IDs.
- Text commands can follow the mention: `@<bot-username> /new`. Mattermost handles a bare `/new` as its own slash command.

```json5
{
  channels: {
    mattermost: {
      groupPolicy: "open",
      groups: {
        "*": { requireMention: true },
        "team-channel-id": { requireMention: false },
      },
    },
  },
}
```

## Posts from other bots

`channels.mattermost.allowBots` controls whether posts from other bot accounts can start a turn:

- `true` (default): bot posts follow the same access and mention rules as human posts.
- `"mentions"`: in channels, a bot post must @mention this bot, match a mention pattern, or use an `onchar` prefix. Thread participation does not count. Bot DMs are unaffected.
- `false`: bot posts are ignored.

Precedence: `groups.<channelId>.allowBots`, `groups["*"].allowBots`, the account, then the channel-wide value. Integrations that post with a regular user's token look like people.

Accepted bot posts pass through [bot loop protection](/channels/bot-loop-protection). Set `botLoopProtection` at `channels.mattermost`, on an account, or in `groups.<channelId>`; values merge over `groups["*"]`, the account, and `channels.defaults.botLoopProtection`. Suppressed posts log `mattermost: drop bot post (bot-loop-protection channel=<id> sender=<id>)`.

The default budget (20 posts in 60 seconds) does not stop slow agent-to-agent chatter. For two agents sharing a channel, use a longer window:

```json5
{
  channels: {
    mattermost: {
      allowBots: "mentions",
      botLoopProtection: {
        maxEventsPerWindow: 6,
        windowSeconds: 600,
        cooldownSeconds: 1800,
      },
    },
  },
}
```

## Targets for outbound delivery

| Target                              | Delivers to                                                   |
| ----------------------------------- | ------------------------------------------------------------- |
| `channel:<id>`                      | Channel by id                                                 |
| `channel:<name>` or `#channel-name` | Channel by name, searched across the teams the bot belongs to |
| `user:<id>` or `mattermost:<id>`    | DM with that user                                             |
| `@username`                         | DM (username resolved via the Mattermost API)                 |

<a id="directory-adapter" />

<Warning>
Bare IDs (like `64ifufp...`) are ambiguous: OpenClaw tries a user first, then a channel. Use `user:<id>` or `channel:<id>` to be explicit.
</Warning>

Outbound sends accept several attachments (`mediaUrls` or `attachments[]`) and group up to 10 files per post; extra files continue in follow-up posts in the same thread (or threaded under the first post when top-level). If a later post fails, the error retains receipts for posts that already landed. Text follows `textChunkLimit` and `streaming.chunkMode`.

`channels.mattermost.mediaMaxMb` caps each inbound download and outbound attachment in MiB. Precedence: `accounts.<id>.mediaMaxMb`, the channel value, then `agents.defaults.mediaMaxMb`. With no cap, inbound downloads default to 8 MiB and a failed upload falls back to posting the URL. With a cap, a failed download or upload fails the send.

## DM channel retry

Creating a direct channel is retried on transient failures (429, 5xx, network errors, timeouts). Tune with `channels.mattermost.dmChannelRetry` or `channels.mattermost.accounts.<id>.dmChannelRetry`. Defaults:

```json5
{
  channels: {
    mattermost: {
      dmChannelRetry: {
        maxRetries: 3,
        initialDelayMs: 1000,
        maxDelayMs: 10000,
        timeoutMs: 30000,
      },
    },
  },
}
```

## Preview streaming

Mattermost streams activity and partial text into a **draft preview post** that becomes the final answer. Set `channels.mattermost.streaming.mode` (`openclaw doctor --fix` migrates legacy scalar/boolean `streaming` values):

| Mode                | Behavior                                                                                      |
| ------------------- | --------------------------------------------------------------------------------------------- |
| `partial` (default) | One post, edited as the reply grows                                                           |
| `block`             | Completed text and tool-activity blocks each stay as their own post                           |
| `progress`          | Shows status (thinking and tool activity, no partial answer text), then the answer            |
| `off`               | No preview. With `streaming.block.enabled: true`, completed blocks are sent as separate posts |

If another post arrives after the preview, the answer is sent as a new post. Thinking text is never in the final post. See [Streaming](/concepts/streaming#preview-streaming-modes).

## Message actions (message tool)

All gates live under `channels.mattermost.actions` (and per-account under `channels.mattermost.accounts.<id>.actions`, which merges over channel defaults):

| Gate            | Default | Actions                         |
| --------------- | ------- | ------------------------------- |
| `reactions`     | `true`  | `react`, `emoji-list`           |
| `messages`      | `false` | `read`                          |
| `messageWrites` | `false` | `edit`, `delete`, `upload-file` |
| `fileDownloads` | `false` | `download-file`                 |
| `pins`          | `false` | `pin`, `unpin`, `list-pins`     |
| `search`        | `false` | `search`                        |
| `memberInfo`    | `false` | `member-info`, `channel-info`   |

### Read channel history

```bash
openclaw message read --channel mattermost --target channel:<channelId> --limit 5 --json
```

- Disabled by default (`channels.mattermost.actions.messages: true`). Agents use `message action=read`.
- `limit` defaults to 60, max 200. Paginate with `before=<postId>` or `after=<postId>`, not both. Results include `timestampMs`, `timestampUtc`, `content`, `user`, and `timestamp`.
- The bot needs channel membership and `read_channel` permission.
- Agents can read the current conversation. Reading another channel also requires its ID or `"*"` under `channels.mattermost.groups`, or `groupPolicy: "open"`. Cross-account and cross-channel DM reads are denied.

### Reactions and custom emoji

```text
message action=react channel=mattermost target=channel:<channelId> messageId=<postId> emoji=thumbsup
message action=react channel=mattermost target=channel:<channelId> messageId=<postId> emoji=thumbsup remove=true
message action=emoji-list channel=mattermost
```

`emoji` accepts names like `thumbsup` or `:+1:`. Inbound reactions reach the agent as system events under the normal DM/group policy. `emoji-list` lists custom workspace emoji. Toggle with `channels.mattermost.actions.reactions` (default `true`).

### Edit, delete, pins, search, info, and files

- **Post writes** (`edit`, `delete`, `pin`, `unpin`): delegated calls stay within the authorized conversation; `upload-file` targets the current conversation or a configured channel.
- **Pins and channel info** (`list-pins`, `channel-info`): follow the same channel-read policy as `read`.
- **Search** (`search`): delegated calls require a channel target, reject `in:` operators in `query`, and filter results to that channel.
- **Member info** (`member-info`): delegated lookups are limited to members of the current conversation.
- **File downloads** (`download-file`): delegated downloads are limited to attachments in the current conversation and respect `mediaMaxMb`.

## Interactive buttons (message tool)

Buttons come from the `presentation` payload. Value buttons become Mattermost buttons; URL buttons, select menus, and `command`, `callback`, and `approval` actions are shown as text.

```text
message action=send channel=mattermost target=channel:<channelId> presentation={"blocks":[{"type":"buttons","buttons":[{"label":"Yes","value":"yes"},{"label":"No","value":"no"}]}]}
```

| Field              | Meaning                                                                                                                            |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `label` (required) | Display label (alias: `text`)                                                                                                      |
| `value`            | Value sent back on click (aliases: `callback_data`, `callbackData`). Any text. Required for a clickable button unless `url` is set |
| `url`              | Link, shown as `label: url` text                                                                                                   |
| `style`            | `"primary" \| "secondary" \| "success" \| "danger"`. Unsupported values use default styling                                        |

The clicker must pass the same DM/group policy as a message sender. All buttons are then replaced with a confirmation line, and the agent receives the selection as a message.

Mattermost does not expose the built-in [`ask_user`](/tools/ask-user) tool; the agent asks in ordinary messages. A runtime question with a single select and two to four distinct options gets buttons. Answer anything else by typing.

| Key                                                 | Default                                                                      | Meaning                                                                                                                                      |
| --------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `channels.mattermost.capabilities`                  | unset                                                                        | `["inlineButtons"]` tells the agent it can use buttons.                                                                                      |
| `channels.mattermost.interactions.callbackBaseUrl`  | `http://<gateway.customBindHost or localhost>:<gateway.port, default 18789>` | External base URL for clicks. The path is `/mattermost/interactions/<accountId>`. Per account: `accounts.<id>.interactions.callbackBaseUrl`. |
| `channels.mattermost.interactions.allowedSourceIps` | loopback only (`127.0.0.1`, `::1`)                                           | Source IPs allowed to send clicks; others get `403`. Behind a reverse proxy, also set `gateway.trustedProxies`.                              |

The callback URL must be reachable from the Mattermost server. For private targets, add the host to `ServiceSettings.AllowedUntrustedInternalConnections`.

### Direct API integration (external scripts)

Prefer the `message` tool. Scripts that post buttons through the Mattermost REST API should import `buildButtonAttachments` from `@openclaw/mattermost/api.js`. Raw JSON payloads look like this:

```json5
{
  channel_id: "<channelId>",
  message: "Choose an option:",
  props: {
    attachments: [
      {
        actions: [
          {
            id: "mybutton01", // alphanumeric only - see below
            type: "button", // required, or clicks are silently ignored
            name: "Approve", // display label
            style: "primary", // optional: "default", "primary", "danger"
            integration: {
              url: "https://gateway.example.com/mattermost/interactions/default",
              context: {
                action_id: "mybutton01", // must match button id
                action: "approve",
                // ... any custom fields ...
                _token: "<hmac>", // see HMAC section below
              },
            },
          },
        ],
      },
    ],
  },
}
```

<Warning>
**Critical rules**

1. Put attachments in `props.attachments`; top-level `attachments` are silently ignored.
2. Every action needs `type: "button"` and an `id`.
3. The action `id` must be **alphanumeric only** (`[a-zA-Z0-9]`). Any other character makes Mattermost return 404 on click.
4. `context.action_id` is required (400 without it) and must match the button's `id`.
5. The callback source IP must be in `interactions.allowedSourceIps`.

</Warning>

**HMAC token:** sign **all** context fields except `_token` with HMAC-SHA256, serialized as compact JSON with **recursively sorted keys**. The key is derived from the bot token:

```python
import hmac, hashlib, json

secret = hmac.new(
    b"openclaw-mattermost-interactions",
    bot_token.encode(), hashlib.sha256
).hexdigest()

ctx = {"action_id": "mybutton01", "action": "approve"}
payload = json.dumps(ctx, sort_keys=True, separators=(",", ":"))
token = hmac.new(secret.encode(), payload.encode(), hashlib.sha256).hexdigest()

context = {**ctx, "_token": token}
```

## Multi-account

```json5
{
  channels: {
    mattermost: {
      accounts: {
        default: { name: "Primary", botToken: "mm-token", baseUrl: "https://chat.example.com" },
        alerts: { name: "Alerts", botToken: "mm-token-2", baseUrl: "https://alerts.example.com" },
      },
    },
  },
}
```

Account values override top-level fields. See the [shared account schema](/gateway/config-channels/shared-policies#multi-account-all-channels).

## Troubleshooting

<AccordionGroup>
  <Accordion title="No replies in channels">
    Add the bot to the channel and mention it (oncall), use a trigger prefix (onchar), or set `chatmode: "onmessage"`.
  </Accordion>
  <Accordion title="Auth or multi-account errors">
    Check the bot token, base URL, and whether the account is enabled. Private/LAN hosts need `network.dangerouslyAllowPrivateNetwork: true`.
  </Accordion>
  <Accordion title="Native slash commands fail">
    - `Unauthorized: invalid command token.`: registration failed or was partial at startup, the callback hits the wrong gateway/account, or Mattermost still has commands for an old callback. Check logs for `mattermost: failed to register slash commands` or `mattermost: native slash commands enabled but no commands could be registered`.
    - HTTP 429 under load: preserve Mattermost's `Authorization: Token` header through proxies. Callbacks without it share a limited anonymous pool.
    - Logs warn about a loopback callback URL like `http://localhost:18789/...`: set an externally reachable `commands.callbackUrl`.

  </Accordion>
  <Accordion title="Buttons issues">
    | Symptom | Fix |
    | --- | --- |
    | White boxes or no buttons | Give each button a `label` and a `value`. |
    | Clicks do nothing | Check that Mattermost can reach the gateway, its IP is in `channels.mattermost.interactions.allowedSourceIps`, and `ServiceSettings.AllowedUntrustedInternalConnections` includes a private callback host. |
    | 404 ("Page not found") on click | Use only `[a-zA-Z0-9]` in the action `id`. |
    | Log `rejected callback source` | Allowlist the Mattermost server or your ingress, and set `gateway.trustedProxies` behind a reverse proxy. |
    | Log `invalid _token` | Sign all context fields, with sorted keys and compact JSON. |
    | Log `missing _token in context` | Include `_token` in the payload. |
    | `Unknown action` (403) | Make `context.action_id` match an action `id` on the post. |
    | Agent does not offer buttons | Add `capabilities: ["inlineButtons"]`. |

  </Accordion>
</AccordionGroup>

## Related

- [Channel routing](/channels/channel-routing) - session routing for messages
- [Channels Overview](/channels) - all supported channels
- [Groups](/channels/groups) - group chat behavior and mention gating
- [Pairing](/channels/pairing) - DM authentication and pairing flow
- [Security](/gateway/security) - access model and hardening
