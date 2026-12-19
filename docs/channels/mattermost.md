---
summary: "Mattermost bot setup and OpenClaw config"
read_when:
  - Setting up Mattermost
  - Debugging Mattermost routing
title: "Mattermost"
sidebarTitle: "Mattermost"
---

Status: downloadable plugin (bot token + WebSocket events). Supports channels, private channels, group DMs, and DMs on self-hosted [Mattermost](https://mattermost.com).

## Install

<Tabs>
  <Tab title="npm registry">
    ```bash
    openclaw plugins install @openclaw/mattermost
    ```
  </Tab>
  <Tab title="Local checkout">
    ```bash
    openclaw plugins install ./path/to/local/mattermost-plugin
    ```
  </Tab>
</Tabs>

Details: [Plugins](/tools/plugin)

## Quick setup

<Steps>
  <Step title="Check plugin availability">
    <a id="ensure-plugin-is-available" />
    Install `@openclaw/mattermost` with the command above. Check the [application result](/plugins/manage-plugins#apply-changes-and-inspect) before continuing.
  </Step>
  <Step title="Create a Mattermost bot">
    Create a Mattermost bot account, copy the **bot token**, and add the bot to the teams and channels it should read.
  </Step>
  <Step title="Copy the base URL">
    Copy the Mattermost **base URL** (e.g., `https://chat.example.com`). A trailing `/api/v4` is stripped automatically.
  </Step>
  <Step title="Configure OpenClaw and start the gateway">
    Minimal config:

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

    Non-interactive alternative:

    ```bash
    openclaw channels add --channel mattermost --bot-token <token> --http-url https://chat.example.com
    ```

  </Step>
</Steps>

<Note>
Mattermost on a private/LAN/tailnet address: the SSRF guard blocks private and internal IPs by default. Opt in with `channels.mattermost.network.dangerouslyAllowPrivateNetwork: true` (per account: `channels.mattermost.accounts.<id>.network.dangerouslyAllowPrivateNetwork`).
</Note>

## Inbound batching

Set `messages.inbound.byChannel.mattermost` (milliseconds) to combine rapid text posts from the same sender in the same channel and thread. Default: the global `messages.inbound.debounceMs`, or `0`. A different sender or thread ends the batch; attachments and control commands flush buffered text first.

Posts with attachment cards (such as `slack_attachment` link previews) follow normal sender and bot checks and are not batched. `system_*` posts are ignored.

## Corrections in group history

If someone edits a text post while a question is waiting, OpenClaw can use the
correction in the history selected for that question. The edit must reach the
running bot before it submits the question. An edit alone never starts a reply.
This covers individual posts already in live history, excluding combined posts,
attachments and history fetched after a restart.

## Editing a waiting DM

In the built-in runtime, OpenClaw re-reads a waiting single-post DM before it starts a queued follow-up or steers an active reply. Edits made before that check reach the model and the saved conversation. The re-read waits up to three seconds; on failure or timeout OpenClaw uses the text it has.

Edits do not restart a reply, change text the model already consumed, run the edited text as a command, or refresh a combined batch.

## Native slash commands

Native slash commands are opt-in. OpenClaw registers `oc_*` slash commands on every team the bot belongs to and receives callback POSTs on the gateway HTTP server.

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

<AccordionGroup>
  <Accordion title="Behavior notes">
    - `native` and `nativeSkills` default to `"auto"`, which resolves to disabled for Mattermost. Set them to `true` explicitly.
    - `callbackPath` defaults to `/api/channels/mattermost/command`.
    - If `callbackUrl` is omitted, OpenClaw derives `http://<gateway.customBindHost or localhost>:<gateway.port, default 18789><callbackPath>`. Wildcard bind hosts (`0.0.0.0`, `::`) fall back to `localhost`.
    - `commands` can also be set under `channels.mattermost.accounts.<id>.commands`; account values override top-level fields.
    - Slash commands with the same trigger from other integrations are skipped. Commands the bot created are updated when the callback URL changes.
    - Each callback must carry the token Mattermost issued for that command, and the Mattermost API must confirm the command is still registered. Tokens from deleted or regenerated commands are rejected without a gateway restart.
    - Callbacks are rejected when registration failed or was partial.
    - Accepted callbacks get an ephemeral "Processing..." reply; the answer arrives as a normal message.

  </Accordion>
  <Accordion title="Reachability requirement">
    The callback endpoint must be reachable from the Mattermost server.

    - Do not set `callbackUrl` to `localhost` unless Mattermost runs on the same host/network namespace as OpenClaw.
    - Do not set `callbackUrl` to your Mattermost base URL unless that URL reverse-proxies `/api/channels/mattermost/command` to OpenClaw.
    - A quick check is `curl https://<gateway-host>/api/channels/mattermost/command`; a GET should return `405 Method Not Allowed` from OpenClaw, not `404`.

  </Accordion>
  <Accordion title="Mattermost egress allowlist">
    If your callback targets private/tailnet/internal addresses, set Mattermost `ServiceSettings.AllowedUntrustedInternalConnections` to include the callback host/domain.

    Use host/domain entries, not full URLs.

    - Good: `gateway.tailnet-name.ts.net`
    - Bad: `https://gateway.tailnet-name.ts.net`

  </Accordion>
</AccordionGroup>

## Environment variables (default account)

Set these on the gateway host if you prefer env vars:

- `MATTERMOST_BOT_TOKEN=...`
- `MATTERMOST_URL=https://chat.example.com`

<Note>
Env vars apply only to the **default** account (`default`). Other accounts must use config values.

`MATTERMOST_URL` cannot be set from a workspace `.env`; see [Workspace .env files](/gateway/security).
</Note>

## Chat modes

Mattermost responds to DMs automatically. Channel behavior is controlled by `chatmode`:

<Tabs>
  <Tab title="oncall (default)">
    Respond only when @mentioned in channels.
  </Tab>
  <Tab title="onmessage">
    Respond to every channel message.
  </Tab>
  <Tab title="onchar">
    A prefix starts chat. `! hello` sends `hello` to the agent. With `commands.text`
    and [`commands.bash`](/tools/slash-commands) enabled, authorized senders can use
    `@<bot-username> /bash <command>`.
  </Tab>
</Tabs>

Config example:

```json5
{
  channels: {
    mattermost: {
      chatmode: "onchar",
      oncharPrefixes: [">", "!"], // default
    },
  },
}
```

Notes:

- `onchar` still responds to explicit @mentions.
- `channels.mattermost.requireMention` is honored, but `chatmode` is preferred. Per-channel `groups.<channelId>.requireMention` wins over both.
- After the bot replies in a channel thread, later messages in that thread are answered without a mention or prefix. Participation lasts 7 days after the bot's last reply there and survives restarts. Threads the bot only observed are unaffected.
- `channels.mattermost.implicitMentions.threadParticipation: false` turns off that thread follow-up (per account: `channels.mattermost.accounts.<id>.implicitMentions`). The `replyToBot` and `quotedBot` flags have no effect on Mattermost.
- `channels.mattermost.requireMentionInBotThreads`: `false` accepts follow-ups without a mention or prefix in threads whose root post the bot sent; `true` requires explicit activation there even after the bot participated. Unset keeps the behavior above. Precedence: `groups.<channelId>`, then `groups["*"]`, then the account, then the channel-wide value. Deleted or unavailable roots keep normal mention rules; sender and channel restrictions still apply.

## Threading and sessions

Use `channels.mattermost.replyToMode` to control whether channel and group replies stay in the main channel or start a thread under the triggering post.

- `off` (default): only reply in a thread when the inbound post is already in one.
- `first`: for top-level channel/group posts, start a thread under that post and route the conversation to a thread-scoped session.
- `all` and `batched`: same as `first` on Mattermost; follow-up chunks and media stay in the thread.
- Direct messages default to `off` even when `replyToMode` is set.

Use `channels.mattermost.replyToModeByChatType` to override the mode for `direct`, `group`, or `channel` chats. Set `direct` to opt direct messages into threading:

- `off` (default): direct messages stay non-threaded in one rolling session.
- `first`, `all`, or `batched`: each top-level direct message starts a Mattermost thread backed by a fresh, independent session.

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

Notes:

- Thread-scoped sessions use the triggering post id as the thread root.
- Per-chat-type overrides take precedence over `replyToMode`.
- After a restart or session reset, thread-scoped conversations (including threaded DMs) reload recent posts from Mattermost, bounded by `historyLimit`, 200 posts, and five seconds, so a slow server does not hold up the new message. Recovery respects sender access and context visibility.

## Access control (DMs)

- Default: `channels.mattermost.dmPolicy = "pairing"` (unknown senders get a pairing code). Other values: `allowlist`, `open`, `disabled`.
- Approve via:
  - `openclaw pairing list mattermost`
  - `openclaw pairing approve mattermost <CODE>`
- If the pairing queue is full, slash commands return a capacity message. Approve or dismiss requests in **Settings → Channels → DM access requests**, then retry.
- Public DMs: `channels.mattermost.dmPolicy="open"` plus `channels.mattermost.allowFrom=["*"]` (required by the schema).
- `channels.mattermost.allowFrom` accepts user ids (recommended) and `accessGroup:<name>` entries. See [Access groups](/channels/access-groups).

## Channels (groups)

- Default: `channels.mattermost.groupPolicy = "allowlist"` (mention-gated).
- Allowlist senders with `channels.mattermost.groupAllowFrom` (user IDs recommended; `accessGroup:<name>` entries also work).
- Per-channel mention overrides live under `channels.mattermost.groups.<channelId>.requireMention` or `channels.mattermost.groups["*"].requireMention` for a default.
- Text commands can follow the mention: `@<bot-username> /new` runs `/new` while `commands.text` is enabled (default). A bare `/new` is handled by Mattermost as its own slash command.
- `@username` matching is mutable and only enabled when `channels.mattermost.dangerouslyAllowNameMatching: true`.
- Open channels: `channels.mattermost.groupPolicy="open"` (mention-gated).
- Resolution order: `channels.mattermost.groupPolicy`, then `channels.defaults.groupPolicy`, then `"allowlist"`.
- If `channels.mattermost` is missing entirely, group checks use `groupPolicy="allowlist"` (even if `channels.defaults.groupPolicy` is set) and log a warning.

Example:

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

OpenClaw identifies bot posts by Mattermost's `from_bot` marker. The receiving bot's own posts are always ignored. Integrations that post with a regular user's token look like people.

`channels.mattermost.allowBots` controls whether posts from other bot accounts can start a turn:

- `true` (default): bot posts follow the same access and mention rules as human posts.
- `"mentions"`: in channels, a bot post must @mention this bot, match a mention pattern, or use an `onchar` prefix. Thread participation does not count. Unmentioned bot posts are kept as context. Bot DMs are unaffected.
- `false`: bot posts are ignored.

Account values override the channel-wide value. For an individual channel, `groups.<channelId>.allowBots` overrides `groups["*"].allowBots`, then the account value.

Accepted bot posts pass through [bot loop protection](/channels/bot-loop-protection). Set it at `channels.mattermost.botLoopProtection`, `channels.mattermost.accounts.<id>.botLoopProtection`, or `channels.mattermost.groups.<channelId>.botLoopProtection`; values merge key by key over `groups["*"]`, the account, and `channels.defaults.botLoopProtection`. Suppressed posts log `mattermost: drop bot post (bot-loop-protection channel=<id> sender=<id>)`.

The default budget (20 posts in 60 seconds) stops fast loops but not slow agent-to-agent chatter. For two agents sharing a channel, combine `allowBots: "mentions"` with a longer window:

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

Use these target formats with `openclaw message send` or cron/webhooks:

| Target                              | Delivers to                                                   |
| ----------------------------------- | ------------------------------------------------------------- |
| `channel:<id>`                      | Channel by id                                                 |
| `channel:<name>` or `#channel-name` | Channel by name, searched across the teams the bot belongs to |
| `user:<id>` or `mattermost:<id>`    | DM with that user                                             |
| `@username`                         | DM (username resolved via the Mattermost API)                 |

Outbound sends carry at most one attachment per message; split multiple files into separate sends. Unsupported binary attachment objects are rejected before anything is posted. Text with an attachment follows `textChunkLimit` and `streaming.chunkMode`: the first chunk goes with the file, the rest follow in the same thread.

`channels.mattermost.mediaMaxMb` caps each inbound download and outbound attachment in MiB. Precedence: `accounts.<id>.mediaMaxMb`, the channel value, then `agents.defaults.mediaMaxMb`. With no cap, inbound downloads default to 8 MiB and a failed upload falls back to posting the URL. With a cap, a failed download or upload fails the send.

<Warning>
Bare IDs (like `64ifufp...`) are ambiguous. OpenClaw resolves them **user-first**: if `GET /api/v4/users/<id>` succeeds it sends a DM, otherwise it treats the ID as a channel. Use `user:<id>` or `channel:<id>` to be explicit.
</Warning>

## DM channel retry

Sending to a DM target first creates the direct channel (`/api/v4/channels/direct`). Transient failures (429, 5xx, network errors, timeouts) are retried with exponential backoff; other 4xx errors are not. Tune with `channels.mattermost.dmChannelRetry` or `channels.mattermost.accounts.<id>.dmChannelRetry`. Defaults:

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

Mattermost streams thinking, tool activity, and partial reply text into a **draft preview post** that is finalized in place with the answer. Media and error replies use normal delivery instead.

Preview streaming is **on by default** in `partial` mode. Configure via `channels.mattermost.streaming.mode` (`openclaw doctor --fix` migrates legacy scalar/boolean `streaming` values):

```json5
{
  channels: {
    mattermost: {
      streaming: { mode: "partial" }, // off | partial | block | progress
    },
  },
}
```

<AccordionGroup>
  <Accordion title="Streaming modes">
    - `partial` (default): one preview post that is edited as the reply grows, then finalized with the complete answer.
    - `block` rotates the preview between completed text and tool-activity blocks, so each block stays visible as its own post instead of being overwritten in place. Parallel and consecutive tool updates share the current tool-activity post.
    - `progress` shows a status preview (thinking and tool activity, no partial answer text) while generating, then finalizes that preview with the answer.
    - `off` disables preview streaming. With `streaming.block.enabled: true`, completed assistant blocks are still delivered as normal block replies (separate posts) rather than a single coalesced final post.

  </Accordion>
  <Accordion title="Streaming behavior notes">
    - If the preview cannot be finalized in place (for example it was deleted), OpenClaw sends a fresh final post.
    - The preview is finalized in place only while it is still the newest post in its thread (or channel). If anything else was posted after it, such as a `message` tool send or another reply, OpenClaw sends the answer as a new post and deletes the preview, because edits neither move a post nor notify. System posts such as channel joins do not count.
    - If an old preview cannot be deleted, it may remain; verbose logs show the failure.
    - Thinking-only text, including `> Thinking` blockquotes, is never posted. The final post contains only the answer; use `/reasoning on` to see thinking on other surfaces.
    - See [Streaming](/concepts/streaming#preview-streaming-modes) for the channel-mapping matrix.

  </Accordion>
</AccordionGroup>

## Read channel history (message tool)

Use `message action=read` or the CLI to read posts from a channel that the configured Mattermost bot can access:

```bash
openclaw message read --channel mattermost --target channel:<channelId> --limit 5 --json
```

- History reads are disabled by default. Enable with `channels.mattermost.actions.messages: true` (per account: `channels.mattermost.accounts.<id>.actions.messages`).
- Results include `timestampMs` and `timestampUtc`.
- `limit` defaults to 60, max 200. Paginate with `before=<postId>` or `after=<postId>`, not both.
- Direct operator calls need the bot's channel membership and `read_channel` permission; a 403 surfaces as a tool error.
- Agent reads of the current conversation are allowed. Reads of another channel also require its ID under `channels.mattermost.groups`, a `"*"` groups entry, or `groupPolicy: "open"`. Cross-account and cross-channel DM reads are denied.

## Reactions (message tool)

- Use `message action=react` with `channel=mattermost`.
- `messageId` is the Mattermost post id.
- `emoji` accepts names like `thumbsup` or `:+1:` (colons are optional).
- Set `remove=true` (boolean) to remove a reaction.
- Inbound reaction add/remove events reach the agent as system events, subject to the same DM/group policy as messages.

Examples:

```text
message action=react channel=mattermost target=channel:<channelId> messageId=<postId> emoji=thumbsup
message action=react channel=mattermost target=channel:<channelId> messageId=<postId> emoji=thumbsup remove=true
```

Enable or disable with `channels.mattermost.actions.reactions` (default `true`; per account: `channels.mattermost.accounts.<id>.actions.reactions`).

## Interactive buttons (message tool)

Buttons come from the `presentation` payload (in agent replies and `message action=send`). Value buttons become Mattermost interactive buttons; URL buttons and select menus are shown as text. A click reaches the agent as the selection.

Mattermost does not expose the built-in [`ask_user`](/tools/ask-user) tool; the agent asks in ordinary messages. Options in a runtime-authored question become buttons that answer it directly, when the prompt is one single-select, non-secret question with two to four distinct options. Anything else, including "Other…", stays as text and can be answered by typing. `command`, `callback`, and `approval` actions stay as text.

```text
message action=send channel=mattermost target=channel:<channelId> presentation={"blocks":[{"type":"buttons","buttons":[{"label":"Yes","value":"yes"},{"label":"No","value":"no"}]}]}
```

Presentation button fields:

<ParamField path="label" type="string" required>
  Display label (alias: `text`).
</ParamField>
<ParamField path="value" type="string">
  Value sent back on click (aliases: `callback_data`, `callbackData`). Any text works, including spaces, punctuation and non-ASCII characters. Required for a clickable button unless `url` is set.
</ParamField>
<ParamField path="url" type="string">
  Link button; rendered as `label: url` text in the message body instead of an interactive button.
</ParamField>
<ParamField path="style" type='"primary" | "secondary" | "success" | "danger"'>
  Button style. Mattermost applies default styling to values it does not support.
</ParamField>

To advertise button support in the agent system prompt, add `inlineButtons` to the channel capabilities:

```json5
{
  channels: {
    mattermost: {
      capabilities: ["inlineButtons"],
    },
  },
}
```

When a user clicks a button:

<Steps>
  <Step title="Access check">
    The clicker must pass the same DM/group policy checks as a message sender; unauthorized clicks get an ephemeral notice and are ignored.
  </Step>
  <Step title="Buttons replaced with confirmation">
    All buttons are replaced with a confirmation line (e.g., "✓ **Yes** selected by @user").
  </Step>
  <Step title="Agent receives the selection">
    The agent receives the selection as an inbound message (plus a system event) and responds.
  </Step>
</Steps>

<AccordionGroup>
  <Accordion title="Implementation notes">
    - Button callbacks are verified with HMAC-SHA256 automatically.
    - A click replaces the whole attachment block, so all buttons are removed together.
    - Non-alphanumeric values get a derived alphanumeric action ID; the agent still receives the original value.
    - Clicks whose `action_id` does not match an action on the post are rejected with `403` ("Unknown action").

  </Accordion>
  <Accordion title="Config and reachability">
    | Key | Default | Meaning |
    | --- | --- | --- |
    | `channels.mattermost.capabilities` | unset | Add `"inlineButtons"` to describe buttons in the agent system prompt. |
    | `channels.mattermost.interactions.callbackBaseUrl` | `http://<gateway.customBindHost or localhost>:<gateway.port, default 18789>` | External base URL for button callbacks when Mattermost cannot reach the bind host. Per account: `accounts.<id>.interactions.callbackBaseUrl`. Path: `/mattermost/interactions/<accountId>`. |
    | `channels.mattermost.interactions.allowedSourceIps` | loopback only (`127.0.0.1`, `::1`) | Source IPs allowed to send clicks; others get `403`. Behind a reverse proxy, also set `gateway.trustedProxies`. |

    The callback URL must be reachable from the Mattermost server. For private/tailnet targets, add the host to Mattermost `ServiceSettings.AllowedUntrustedInternalConnections`.

  </Accordion>
</AccordionGroup>

### Direct API integration (external scripts)

Prefer the `message` tool. Scripts that post buttons through the Mattermost REST API should import `buildButtonAttachments` from `@openclaw/mattermost/api.js`. For raw JSON, follow these rules:

**Payload structure:**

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

1. Attachments go in `props.attachments`, not top-level `attachments` (silently ignored).
2. Every action needs `type: "button"` - without it, clicks are swallowed silently.
3. Every action needs an `id` field - Mattermost ignores actions without IDs.
4. Action `id` must be **alphanumeric only** (`[a-zA-Z0-9]`). Any other character, including hyphens, underscores and non-ASCII text, breaks Mattermost's server-side action routing (returns 404). Keep the full value in `context` instead.
5. `context.action_id` must match the button's `id`; the gateway rejects clicks whose `action_id` does not exist on the post.
6. `context.action_id` is required - the interaction handler returns 400 without it.
7. The callback source IP must be allowed (see `interactions.allowedSourceIps` above).

</Warning>

**HMAC token generation**

External scripts must generate tokens that match the gateway's HMAC-SHA256 check:

<Steps>
  <Step title="Derive the secret from the bot token">
    `HMAC-SHA256(key="openclaw-mattermost-interactions", data=botToken)`, hex-encoded.
  </Step>
  <Step title="Build the context object">
    Build the context object with all fields **except** `_token`.
  </Step>
  <Step title="Serialize with sorted keys">
    Serialize with **recursively sorted keys** and **no spaces** (the gateway sorts keys in nested objects too and produces compact JSON).
  </Step>
  <Step title="Sign the payload">
    `HMAC-SHA256(key=secret, data=serializedContext)`
  </Step>
  <Step title="Add the token">
    Add the resulting hex digest as `_token` in the context.
  </Step>
</Steps>

Python example:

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

<AccordionGroup>
  <Accordion title="Common HMAC pitfalls">
    - Python's `json.dumps` adds spaces by default (`{"key": "val"}`). Use `separators=(",", ":")` to match JavaScript's compact output (`{"key":"val"}`).
    - Always sign **all** context fields (minus `_token`). The gateway strips `_token` then signs everything remaining. Signing a subset causes silent verification failure.
    - Use `sort_keys=True` - the gateway sorts keys before signing, and Mattermost may reorder context fields when storing the payload.
    - Derive the secret from the bot token, not random bytes. The secret must be the same across the process that creates buttons and the gateway that verifies.

  </Accordion>
</AccordionGroup>

## Directory adapter

The plugin resolves `#channel-name` and `@username` targets through the Mattermost API using the account's bot token. No configuration needed.

## Multi-account

Mattermost supports multiple accounts under `channels.mattermost.accounts`:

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

Account values override top-level fields. `defaultAccount` and the other shared account keys follow the [shared account schema](/gateway/config-channels/shared-policies#multi-account-all-channels).

## Troubleshooting

<AccordionGroup>
  <Accordion title="No replies in channels">
    Add the bot to the channel and mention it (oncall), use a trigger prefix (onchar), or set `chatmode: "onmessage"`.
  </Accordion>
  <Accordion title="Auth or multi-account errors">
    - Check the bot token, base URL, and whether the account is enabled.
    - Private/LAN Mattermost hosts need `network.dangerouslyAllowPrivateNetwork: true` (the SSRF guard blocks private IPs by default).

  </Accordion>
  <Accordion title="Native slash commands fail">
    - `Unauthorized: invalid command token.`: OpenClaw did not accept the callback token. Typical causes:
      - slash command registration failed or only partially completed at startup
      - the callback is hitting the wrong gateway/account
      - Mattermost still has old commands pointing at a previous callback target
      - the gateway restarted without reactivating slash commands
    - HTTP 429 under load: callbacks without the `Authorization` header (outgoing OAuth connections, or proxies that strip it) share a limited anonymous pool. Preserve Mattermost's `Authorization: Token` header through proxies.
    - Check logs for `mattermost: failed to register slash commands` or `mattermost: native slash commands enabled but no commands could be registered`.
    - If logs warn that the callback resolved to a loopback URL like `http://localhost:18789/...`, set an externally reachable `commands.callbackUrl`.

  </Accordion>
  <Accordion title="Buttons issues">
    - Buttons appear as white boxes or not at all: the button data is malformed. Each presentation button needs a `label` and a `value` (buttons missing either are dropped).
    - Buttons render but clicks do nothing: verify the gateway is reachable from the Mattermost server, the Mattermost server IP is included in `channels.mattermost.interactions.allowedSourceIps` (only loopback is accepted without it), and `ServiceSettings.AllowedUntrustedInternalConnections` includes the callback host for private targets.
    - Buttons return 404 ("Page not found") on click: the action `id` contains a character outside `[a-zA-Z0-9]`, so Mattermost's action router never reaches OpenClaw. Buttons sent through OpenClaw and `buildButtonAttachments` get valid IDs; raw JSON integrations must use `[a-zA-Z0-9]` only.
    - Gateway logs `rejected callback source`: the click came from an IP outside `interactions.allowedSourceIps`. Allowlist the Mattermost server or your ingress, and set `gateway.trustedProxies` behind a reverse proxy.
    - Gateway logs `invalid _token`: HMAC mismatch. Check that you sign all context fields (not a subset), use sorted keys, and use compact JSON (no spaces). See the HMAC section above.
    - Gateway logs `missing _token in context`: the `_token` field is not in the button's context. Include it when building the integration payload.
    - Gateway rejects the click with `Unknown action`: `context.action_id` does not match any action `id` on the post. Set both to the same sanitized value.
    - Agent does not offer buttons: add `capabilities: ["inlineButtons"]` to the Mattermost channel config.

  </Accordion>
</AccordionGroup>

## Related

- [Channel routing](/channels/channel-routing) - session routing for messages
- [Channels Overview](/channels) - all supported channels
- [Groups](/channels/groups) - group chat behavior and mention gating
- [Pairing](/channels/pairing) - DM authentication and pairing flow
- [Security](/gateway/security) - access model and hardening
