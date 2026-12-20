---
summary: "WhatsApp channel support, access controls, delivery behavior, and operations"
read_when:
  - Working on WhatsApp/web channel behavior or inbox routing
title: "WhatsApp"
---

Status: production-ready via WhatsApp Web (Baileys). The gateway owns the linked session(s); there is no separate Twilio WhatsApp channel.

## Setup

### Install

`openclaw onboard`, `openclaw channels add --channel whatsapp`, and `openclaw channels login --channel whatsapp` offer to install the plugin when it is missing. The WhatsApp plugin ships outside the core OpenClaw package. Manual install:

```bash
openclaw plugins install @openclaw/whatsapp
```

This uses ClawHub by default. Use `npm:@openclaw/whatsapp` to install from npm.

<CardGroup cols={3}>
  <Card title="Pairing" icon="link" href="/channels/pairing">
    Default DM policy is pairing for unknown senders.
  </Card>
  <Card title="Channel troubleshooting" icon="wrench" href="/channels/troubleshooting">
    Cross-channel diagnostics and repair playbooks.
  </Card>
  <Card title="Gateway configuration" icon="settings" href="/gateway/configuration">
    Full channel config patterns and examples.
  </Card>
</CardGroup>

### Quick setup

<Steps>
  <Step title="Configure access policy">

```json5
{
  channels: {
    whatsapp: {
      dmPolicy: "pairing",
      allowFrom: ["+15551234567"],
      groupPolicy: "allowlist",
      groupAllowFrom: ["+15551234567"],
    },
  },
}
```

  </Step>

  <Step title="Link WhatsApp (QR)">

```bash
openclaw channels login --channel whatsapp
```

    Login is QR-only. On remote or headless hosts, plan how to get the live QR to the phone first; relayed QRs can expire in transit.

    For a specific account:

```bash
openclaw channels login --channel whatsapp --account work
```

    To attach an existing/custom auth directory before login:

```bash
openclaw channels add --channel whatsapp --account work --auth-dir /path/to/wa-auth
openclaw channels login --channel whatsapp --account work
```

  </Step>

  <Step title="Start the gateway">

```bash
openclaw gateway
```

  </Step>

  <Step title="Approve the first DM access request (pairing mode)">

    Open **Settings → Channels → DM access requests**, find the WhatsApp account,
    and approve the sender. If you prefer the CLI:

```bash
openclaw pairing list whatsapp
openclaw pairing approve whatsapp <CODE>
```

    DM access requests expire after 1 hour; pending requests are capped at 3 per
    account.

  </Step>
</Steps>

<Note>
A separate WhatsApp number is recommended, but personal-number/self-chat setups are fully supported.
</Note>

### Deployment patterns

<AccordionGroup>
  <Accordion title="Dedicated number (recommended)">
    - separate WhatsApp identity for OpenClaw
    - clearer DM allowlists and routing boundaries
    - lower chance of self-chat confusion

    ```json5
    {
      channels: {
        whatsapp: {
          dmPolicy: "allowlist",
          allowFrom: ["+15551234567"],
        },
      },
    }
    ```

  </Accordion>

  <Accordion title="Personal-number fallback">
    Onboarding writes a self-chat baseline: `dmPolicy: "allowlist"`, `allowFrom` including your own number, `selfChatMode: true`. Control UI setup adds the linked number to `allowFrom` when the QR link completes. See [Personal-number and self-chat behavior](/channels/whatsapp#personal-number-and-self-chat-behavior).
  </Accordion>
</AccordionGroup>

## Runtime model

- The gateway owns the WhatsApp socket and reconnect loop. A quiet but connected session is not restarted; the watchdog reconnects only when transport activity stops or application messages stay silent for an extended window.
- Queued messages keep their remaining retries while the account has no active listener. After a recovery scan finds no listener, the queue waits 30 seconds before trying again. A reconnect can trigger an earlier retry. If the account stays offline, these messages can remain pending indefinitely. Gateway restart and update notices count offline attempts toward their 45-attempt limit.
- After startup or reconnect, established sessions can auto-reply to offline messages up to 20 minutes old. Completed message IDs are deduplicated across restarts. Newly linked sessions keep a short stale-message guard until their next connection.
- During a reconnect, outbound sends wait up to 10 seconds for the connection. If the Gateway keeps the message for recovery, `message send` reports pending delivery. Do not resend that message. An account that never started skips this wait.
- Group sends add native mentions for `@+<digits>` and `@<digits>` tokens (in text and captions) that match current participants, including LID-backed groups.
- Status and broadcast chats (`@status`, `@broadcast`) are ignored.
- Direct chats use DM session rules (`session.dmScope`; default `main` collapses DMs into the agent main session). With the default `session.groupScope: "per-group"`, each group JID gets its own session (`agent:<agentId>:whatsapp:group:<jid>`).
- WhatsApp Channels/Newsletters can be outbound targets via their `@newsletter` JID, with channel session keys (`agent:<agentId>:whatsapp:channel:<jid>`).
- Transport and media uploads honor the standard proxy environment variables on the gateway host (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, lowercase variants). `NO_PROXY` is checked per upload and redirect host. Media proxy URLs must use HTTP or HTTPS; an invalid media proxy fails uploads without blocking login or text.

## Call the current requester with MeowCaller (experimental)

The `whatsapp_call` tool uses [MeowCaller](https://github.com/purpshell/meowcaller) to call the current verified WhatsApp requester and play an OpenClaw TTS message after they answer. It has no destination-number parameter and refuses in turns without a verified requester, such as background completions. Disabled by default.

<Warning>
MeowCaller is experimental, has no tagged release, and uses a separately paired whatsmeow linked-device session — it cannot reuse the plugin's Baileys credentials. Pairing adds another linked device to the same WhatsApp account; scan with the identity used by OpenClaw. Personal-number/self-chat mode cannot call itself; use a dedicated OpenClaw number to call your personal number.
</Warning>

<Steps>
  <Step title="Enable experimental calls">

    Add `actions.calls: true` to the WhatsApp channel config. Changes follow [hot reload](/gateway/configuration/hot-reload):

```json
{
  "channels": {
    "whatsapp": {
      "actions": {
        "calls": true
      }
    }
  }
}
```

    When absent or `false`, OpenClaw does not expose the `whatsapp_call` tool.

  </Step>

  <Step title="Install the reviewed MeowCaller CLI">

    The adapter expects a `meowcaller` executable on the gateway host's `PATH`. Until [MeowCaller PR #7](https://github.com/purpshell/meowcaller/pull/7) merges, build the reviewed branch:

```bash
git clone --branch feat/send-only-notify https://github.com/steipete/meowcaller.git
cd meowcaller
git checkout 752050471fc2bf7a8cdfbf7dbd3cd4e865d85d3f
mkdir -p "$HOME/.local/bin"
go build -o "$HOME/.local/bin/meowcaller" ./cmd/meowcaller
```

    Add `$HOME/.local/bin` to the gateway service's `PATH` and restart the Gateway if you changed its environment. This revision provides `pair` and a send-only `notify` command that opens no microphone, speaker, or camera. Do not use the upstream `play` command.

  </Step>

  <Step title="Pair the MeowCaller linked device">

    The `whatsapp_call` status action reports the account's state directory and pairing command. For the default account:

```bash
state_dir="$HOME/.openclaw/credentials/whatsapp-calls/default"
mkdir -p "$state_dir"
chmod 700 "$state_dir"
meowcaller pair --store "$state_dir/wa-voip.db"
```

    Run this interactively, scan the QR from **WhatsApp > Linked devices**, and wait for `MeowCaller linked device ready`. Keep `wa-voip.db` private — it is the MeowCaller session. Non-default accounts get their own store path from the status action; on Windows, run its PowerShell command.

  </Step>

  <Step title="Configure TTS and call from WhatsApp">

    Configure a telephony-capable [TTS provider](/tools/tts), then send a request such as `Call me and say the build finished.` A timeout or nonzero MeowCaller exit fails the tool call.

  </Step>
</Steps>

Limits: one-to-one outbound audio only, no self-calls, audio capped at 60 seconds, and each call ends within 115-175 seconds.

## Approval prompts

WhatsApp can render exec and plugin approval prompts as `👍`/`👎` reactions, controlled by the top-level approval forwarding config:

```json5
{
  approvals: {
    exec: {
      enabled: true,
      mode: "session",
    },
    plugin: {
      enabled: true,
      mode: "targets",
      targets: [{ channel: "whatsapp", to: "+15551234567" }],
    },
  },
}
```

`approvals.exec` and `approvals.plugin` are independent; nothing is sent unless the matching family is enabled and routed to WhatsApp. Session mode covers approvals that originate from WhatsApp. Target mode sends to explicit targets only.

Approvers must be listed in `allowFrom` (or `"*"`). In groups, they must also pass the group's `groupPolicy` and `groupAllowFrom`. `defaultTo` sets default message targets, not approvers. Manual `/approve` commands use normal sender authorization.

<a id="question-reactions" />

## Agent questions

WhatsApp does not expose the [`ask_user`](/tools/ask-user) tool. The agent asks in an ordinary message and you reply in plain text.

## Plugin hooks and privacy

WhatsApp sends inbound `message_received` hook payloads, which include message content and phone numbers, to plugins only when you opt in:

```json5
{
  channels: {
    whatsapp: {
      pluginHooks: {
        messageReceived: true,
      },
    },
  },
}
```

For one account, use `channels.whatsapp.accounts.<id>.pluginHooks.messageReceived`. Enable it only for trusted plugins.

## Access control

### Access control and activation

<Tabs>
  <Tab title="DM policy">
    `channels.whatsapp.dmPolicy` (default `pairing`) and `channels.whatsapp.allowFrom` follow the shared [DM policies](/channels/pairing#dm-policies).

    `allowFrom` accepts E.164-style numbers. It controls DM senders only; it does not gate outbound sends to group or `@newsletter` JIDs. `channels.whatsapp.accounts.<id>.dmPolicy` and `.allowFrom` override channel defaults for that account.

    - approved pairings merge with configured `allowFrom`, but cron and heartbeat fallback recipients come only from explicit targets or configured `allowFrom`
    - same-number self-DMs are allowed unless `selfChatMode: false` or `dmPolicy: "disabled"`; see [Self-chat behavior](/channels/whatsapp#personal-number-and-self-chat-behavior)
    - outbound `fromMe` DMs are never auto-paired

  </Tab>

  <Tab title="Group policy and allowlists">
    Group access has two layers:

    1. **Group membership allowlist** (`channels.whatsapp.groups`): if `groups` is omitted, all groups are eligible; if present, it acts as a group allowlist (`"*"` admits all).
    2. **Group sender policy** (`channels.whatsapp.groupPolicy` + `groupAllowFrom`): `open` bypasses the sender allowlist, `allowlist` requires a `groupAllowFrom` (or `*`) match, `disabled` blocks all group inbound.

    If `groupAllowFrom` is unset, sender checks fall back to `allowFrom` when it has entries. Sender allowlists run before mention/reply activation. With no `channels.whatsapp` block at all, groups use `groupPolicy: "allowlist"`, even if `channels.defaults.groupPolicy` differs.

    <Note>
    Named accounts use `channels.whatsapp.accounts.<id>.groups`, else `accounts.default.groups`, else `channels.whatsapp.groups`. Maps replace each other whole, without merging entries; an empty map (`{}`) also replaces.
    </Note>

  </Tab>

  <Tab title="Mentions and /activation">
    Group replies require a mention by default. Mention detection includes:

    - explicit WhatsApp mentions of the bot identity
    - mention regex patterns (`agents.entries.*.groupChat.mentionPatterns`, fallback `messages.groupChat.mentionPatterns`); when neither is set, patterns are derived from the routed agent's `identity.name` and `identity.emoji`
    - inbound voice-note transcripts for authorized group messages
    - implicit reply-to-bot detection (reply sender matches bot identity)

    An explicit `mentionPatterns: []` at the selected agent or global level suppresses identity-derived text patterns. Native mentions and reply-to-bot detection remain separate.

    To process all allowed messages in a group, set `groups["<group-id>"].requireMention: false` in the map that already applies to the account. If you create a new account map, copy the inherited map first so other groups stay admitted; with no prior map, add `"*": {}`.

    Quoting or replying satisfies mention gating only. It does **not** authorize the sender: with `groupPolicy: "allowlist"`, non-allowlisted senders stay blocked even when replying to an allowlisted user's message.

    [`/activation mention` or `/activation always`](/channels/groups#activation-owner-only) sets session state, which takes precedence over config. Named accounts use only their own activation.

  </Tab>
</Tabs>

### Configured ACP bindings

WhatsApp supports persistent ACP bindings via top-level `bindings[]`:

```json5
{
  bindings: [
    {
      type: "acp",
      agentId: "codex",
      match: {
        channel: "whatsapp",
        accountId: "work",
        peer: { kind: "direct", id: "+15555550123" },
      },
    },
    {
      type: "acp",
      agentId: "codex",
      match: {
        channel: "whatsapp",
        accountId: "work",
        peer: { kind: "group", id: "120363424282127706@g.us" },
      },
    },
  ],
}
```

Direct chats match E.164 numbers; groups match group JIDs. Group allowlists, sender policy, and mention gating apply first. A matched binding owns the route; broadcast groups do not fan it out.

### Personal-number and self-chat behavior

`channels.whatsapp.selfChatMode` controls same-number DM admission and self-chat safeguards. Set it at the channel level or override it per account with `channels.whatsapp.accounts.<id>.selfChatMode`.

- **`true` or unset:** DMs from the linked number to itself are admitted as agent input, even when that number is absent from `allowFrom`. `dmPolicy: "disabled"` still blocks all DMs.
- **`false`:** self-originated DMs are ignored, even when your number is in `allowFrom`. Other inbound DMs and group messages still follow their access policies; this setting does not make the account outbound-only.

The self-number allowance applies only to DMs, not group allowlists.

Self-chat safeguards skip read receipts, suppress native self-mention triggers, and add an identity reply prefix when none is configured. `true` enables them, `false` disables them, and unset enables them when the linked number is in `allowFrom`.

## Messaging and delivery

### Message normalization and context

<AccordionGroup>
  <Accordion title="Inbound envelope and reply context">
    Incoming messages are wrapped in the shared inbound envelope. A quoted reply appends context in this form:

    ```text
    [Replying to <sender> id:<stanzaId>]
    <quoted body or media placeholder>
    [/Replying]
    ```

    Reply metadata (`ReplyToId`, `ReplyToBody`, `ReplyToSender`, sender JID/E.164) is populated when available. Quoted downloadable media is saved and exposed as `MediaPath`/`MediaType`.

  </Accordion>

  <Accordion title="Media placeholders and location/contact extraction">
    Media-only messages normalize to placeholders: `<media:image>`, `<media:video>`, `<media:audio>`, `<media:document>`, `<media:sticker>`.

    Authorized group voice notes are transcribed before mention gating, so speaking the bot mention can trigger a reply.

    Locations render as coordinate text. Location labels, contact-card names and numbers, and ad details appear in fenced untrusted-metadata blocks.

  </Accordion>

  <Accordion title="Pending group history injection">
    Unprocessed group messages are included as context when the bot is mentioned. Each mention receives only unread context, not history already assigned to another reply. Sender edits update pending context and native quotes until each queued question starts; withdrawals remove pending quoted text. Unread history stays available when a mention is refused or dropped. To get a reply to an edit, @mention the bot while the original is pending; otherwise send a new mentioned message. Edits do not rewrite completed turns.

    With `followup` queueing, pending questions keep their group context and quote corrections across a graceful Gateway restart. Finish pending questions before downgrading: older builds can discard saved quote corrections. Broadcast history is not repeated in later rounds or replayed per agent after restart.

    Shared contact cards appear in pending history as untrusted JSON (name and phone numbers) beside the contact placeholder. To ask about one, mention the assistant or quote the card.

    - default limit: `50`
    - config: `channels.whatsapp.historyLimit`, fallback `messages.groupChat.historyLimit`
    - `0` excludes earlier unquoted messages

    Injection markers: `[Chat messages since your last reply - for context]` and `[Current message - respond to this]`.

  </Accordion>

  <Accordion title="Read receipts">
    Enabled by default for accepted inbound messages. Disable globally:

    ```json5
    { channels: { whatsapp: { sendReadReceipts: false } } }
    ```

    Per-account override: `channels.whatsapp.accounts.<id>.sendReadReceipts`. Self-chat safeguards skip read receipts.

  </Accordion>
</AccordionGroup>

### Delivery, chunking, and media

<AccordionGroup>
  <Accordion title="Text chunking">
    - default chunk limit: `channels.whatsapp.textChunkLimit = 4000`
    - Markdown is converted to WhatsApp formatting; formatting markers count toward the limit.
    - `channels.whatsapp.markdown.tables = "off" | "bullets" | "code"` (default `bullets`); `"block"` falls back to `"code"`. Per-account override: `channels.whatsapp.accounts.<id>.markdown.tables`
    - `channels.whatsapp.streaming.chunkMode = "length" | "newline"`; `newline` prefers paragraph boundaries, then falls back to length

  </Accordion>

  <Accordion title="Outbound media behavior">
    - supports image, video, audio (PTT voice-note), and document payloads
    - a message-tool send to the current chat counts as the reply, so the agent can finish with `NO_REPLY`
    - audio sends as a push-to-talk voice note (`ptt: true`); `audioAsVoice` keeps TTS output on this path
    - Ogg/Opus audio sends as `audio/ogg; codecs=opus`; other formats are transcoded with `ffmpeg` to 48 kHz mono Ogg/Opus
    - `/tts latest` sends the latest assistant reply as one voice note and suppresses repeat sends for the same reply; `/tts chat on|off|default` controls auto-TTS for the current chat
    - `gifPlayback: true` on video sends enables animated GIF playback
    - `forceDocument`/`asDocument` sends images, GIFs, and videos as documents to avoid WhatsApp compression
    - captions apply to the first media item; voice notes send without a caption, followed by the caption as text
    - media source can be HTTP(S), `file://`, or a local path

  </Accordion>

  <Accordion title="Media size limits and fallback behavior">
    - inbound save cap and outbound send cap: `channels.whatsapp.mediaMaxMb` (default `50`)
    - per-account override: `channels.whatsapp.accounts.<id>.mediaMaxMb`
    - inbound downloads stop after 4 minutes; the message is delivered with `[whatsapp attachment unavailable]` (or the quoted variant)
    - images are resized to fit limits unless sent as documents
    - if a media send fails, a text warning is sent instead

  </Accordion>
</AccordionGroup>

### Reply quoting

`channels.whatsapp.replyToMode` controls native reply quoting (outbound replies visibly quote the inbound message):

| Value       | Behavior                                                       |
| ----------- | -------------------------------------------------------------- |
| `"off"`     | Never quote, even when the sender used Reply                   |
| `"first"`   | Quote only the first outbound reply chunk                      |
| `"all"`     | Quote every outbound reply chunk                               |
| `"batched"` | Quote queued batched replies; leave immediate replies unquoted |

When omitted, ordinary replies are plain, but a reply to a message the sender sent with WhatsApp's Reply action can quote it; set `"off"` to disable that. If the original message is no longer cached, the reply sends unquoted.

Per-account override: `channels.whatsapp.accounts.<id>.replyToMode`.

```json5
{ channels: { whatsapp: { replyToMode: "first" } } }
```

## Reactions and typing

### Incoming reactions

Set `channels.whatsapp.reactionNotifications` to `"own"` to tell the agent when an allowed sender in a DM or group adds, changes, or removes a reaction on a message the gateway sent. The default is `"off"`. You can override it per account.

The agent gets the emoji and target message ID on its next turn in that chat. In groups, a member label distinguishes reactions to the same message without including phone numbers. Feedback does not start a turn or grant approval. Approval prompts use their separate handler. Self-reactions and history sync are excluded.

While enabled, WhatsApp tracks up to 5,000 delivery identifiers across accounts. It stores a hash of each identifier and the latest reaction and timestamp per sender (up to 128 recent senders per group message), not the message text or a history of changes. Removing a reaction clears the emoji. Records survive restarts without a time cutoff. The oldest entries drop out when the store fills up. Messages sent before tracking started or no longer in the store do not qualify.

### Reaction level

`channels.whatsapp.reactionLevel` controls how broadly the agent uses emoji reactions:

| Level                 | Ack reactions | Agent-initiated reactions  |
| --------------------- | ------------- | -------------------------- |
| `"off"`               | No            | No                         |
| `"ack"`               | Yes           | No                         |
| `"minimal"` (default) | Yes           | Yes, conservative guidance |
| `"extensive"`         | Yes           | Yes, encouraged guidance   |

Per-account override: `channels.whatsapp.accounts.<id>.reactionLevel`.

```json5
{ channels: { whatsapp: { reactionLevel: "ack" } } }
```

### Acknowledgment reactions

`messages.ackReaction` sends an immediate reaction on inbound receipt, gated by the active WhatsApp account's `reactionLevel` (suppressed when `"off"`). `messages.ackReactionScope` selects direct messages, groups, or both:

```json5
{
  messages: {
    ackReaction: "👀",
    ackReactionScope: "group-mentions", // all | direct | group-all | group-mentions | off
  },
}
```

Omit `messages.ackReaction` or set it to `""` to disable. Failures do not block the reply. The default scope is `"group-mentions"`; in a group with `always` activation it acks every message.

### Lifecycle status reactions

Set `messages.statusReactions.enabled: true` to replace the ack reaction with turn states such as queued, thinking, tool activity, compaction, done, and error:

```json5
{
  messages: {
    statusReactions: {
      enabled: true,
    },
  },
}
```

`messages.ackReactionScope` still controls eligibility. Each update replaces the previous reaction. Done requires a visible reply; a turn with no visible reply (including `NO_REPLY`), a failure, a Stop, or a queue-cap drop shows the error state. Unconfirmed delivery clears the reaction.

### Active-turn typing

WhatsApp sends a `composing` presence update while an automatic turn runs, unless typing is suppressed for that turn. It is best-effort; clients may not show it continuously.

## Multi-account and credentials

<AccordionGroup>
  <Accordion title="Account selection and defaults">
    Account ids come from `channels.whatsapp.accounts`. The default account is `default` if present, otherwise the first account id alphabetically.

    Named accounts resolve settings from the account, then `accounts.default`, then the channel root, including `dmPolicy` and `groupPolicy`. With no policy configured, DMs use `pairing` and groups use `allowlist`. The default account's `authDir`, `enabled`, `name`, and `selfChatMode` are not inherited.

  </Accordion>

  <Accordion title="Credential paths and legacy compatibility">
    - auth path: `~/.openclaw/credentials/whatsapp/<accountId>/creds.json` (backup: `creds.json.bak`)
    - `openclaw doctor --fix` moves legacy default auth from `~/.openclaw/credentials/` into the account directory, keeping `.migrated` backups. If current and legacy credentials differ, Doctor warns and changes neither.
    - explicit `authDir` settings are left in place
    - if Doctor asks you to upgrade the host, update OpenClaw core before retrying

  </Accordion>

  <Accordion title="Logout behavior">
    `openclaw channels logout --channel whatsapp [--account <id>]` stops the account's live listener and clears its auth state. `openclaw channels remove --channel whatsapp` also stops the listener before disabling or deleting config. Credential directories outside the managed account tree are left in place.

  </Accordion>
</AccordionGroup>

## Tools, actions, and config writes

- Agent tool support includes the WhatsApp reaction action (`react`).
- Action gates: `channels.whatsapp.actions.reactions`, `channels.whatsapp.actions.polls` (existing actions default to `true`), `channels.whatsapp.actions.calls` (default `false`, see MeowCaller above).
- Channel-initiated config writes are enabled by default; disable via `channels.whatsapp.configWrites: false`.

## Troubleshooting

Policy and allowlist denials appear in Gateway logs as `Inbound message blocked (reason=...)`, at most once per reason per minute.

<AccordionGroup>
  <Accordion title="Not linked (QR required)">
    Symptom: channel status reports not linked.

```bash
openclaw channels login --channel whatsapp
openclaw channels status
```

  </Accordion>

  <Accordion title="Linked but disconnected / reconnect loop">
    Symptom: linked account with repeated disconnects or reconnect attempts.

    Fix:

    ```bash
    openclaw channels status --probe
    openclaw doctor
    openclaw logs --follow
    openclaw gateway status
    ```

    If the loop persists after host connectivity and timing are fixed, back up the account auth directory and re-link:

    ```bash
    cp -a ~/.openclaw/credentials/whatsapp/<accountId> \
      ~/.openclaw/credentials/whatsapp/<accountId>.bak
    openclaw channels logout --channel whatsapp --account <accountId>
    openclaw channels login --channel whatsapp --account <accountId>
    ```

    If `~/.openclaw/logs/whatsapp-health.log` says `Gateway inactive` while status shows healthy, run `openclaw doctor`. On Linux, remove any crontab entries for the retired `~/.openclaw/bin/ensure-whatsapp.sh` script with `crontab -e`.

  </Accordion>

  <Accordion title="Connection remains locked after a crash">
    WhatsApp reports `whatsapp_connection_owner_busy` when a stale `<authDir>.lock` remains. `openclaw doctor` identifies it but never removes it, even with `--fix`.

    1. Stop every process using that auth directory, on every host, and disable automatic restarts.
    2. Move only the `.lock` file Doctor reported out of the auth directory. Leave credentials unchanged. If you cannot confirm everything stopped, leave the lock.
    3. Start one Gateway and run `openclaw channels status --probe`. Re-linking is not needed.

  </Accordion>

  <Accordion title="QR login times out behind a proxy">
    Symptom: `openclaw channels login --channel whatsapp` fails before showing a usable QR with `status=408 Request Time-out` or a TLS socket disconnect.

    Verify the gateway process inherits the proxy environment and that `NO_PROXY` does not match `mmg.whatsapp.net`.

  </Accordion>

  <Accordion title="No active listener when sending">
    Confirm the Gateway is running and the account is linked. If `message send` reports pending delivery, do not resend it: the Gateway has kept the message for recovery.
  </Accordion>

  <Accordion title="Reply appears in transcript but not in WhatsApp">
    The transcript records what the agent generated, not what WhatsApp accepted; an ack reaction does not prove delivery either. Check gateway logs for `auto-reply delivery failed` or `auto-reply was not accepted by WhatsApp provider`.

  </Accordion>

  <Accordion title="Group messages unexpectedly ignored">
    Check in this order: `groupPolicy`, `groupAllowFrom`/`allowFrom`, `groups` entries (when present, unlisted groups are dropped; add the JID or `groups["*"]`), mention gating (`requireMention` + mention patterns), and duplicate keys in `openclaw.json` (later JSON5 entries win).

  </Accordion>

  <Accordion title="Bun runtime warning">
    Node is the recommended Gateway runtime. Bun 1.4.4+ with WAL-reset-safe `node:sqlite` is a supported opt-in; doctor migrates unsupported Bun services to Node.
  </Accordion>
</AccordionGroup>

## System prompts

WhatsApp supports per-chat system prompts through the `groups` and `direct` maps. If an account defines its own `groups` or `direct` key, even `{}`, it replaces the root map entirely. Lookup in the resulting map:

1. **Specific prompt** (`groups["<groupId>"].systemPrompt` or `direct["<id>"].systemPrompt`): used when the key is defined. An empty string (`""`) applies no prompt.
2. **Wildcard prompt** (`groups["*"].systemPrompt` or `direct["*"].systemPrompt`): used otherwise.

- `groups` is also the group allowlist, so `groups["*"]` admits all groups in that scope. To keep a fixed set of groups, repeat the prompt on each listed group instead. Sender authorization still follows `groupPolicy`/`groupAllowFrom`.
- `direct["*"]` only applies to DMs already admitted by `dmPolicy`, `allowFrom`, or pairing.
- `dms.<id>.historyLimit` is the per-DM history override; prompts live under `direct`.

Example:

```json5
{
  channels: {
    whatsapp: {
      groups: {
        // Use only if all groups should be admitted at the root scope.
        // Applies to all accounts that do not define their own groups map.
        "*": { systemPrompt: "Default prompt for all groups." },
      },
      direct: {
        // Applies to all accounts that do not define their own direct map.
        "*": { systemPrompt: "Default prompt for all direct chats." },
      },
      accounts: {
        work: {
          groups: {
            // This account defines its own groups, so root groups are fully
            // replaced. To keep a wildcard, define "*" explicitly here too.
            "120363406415684625@g.us": {
              requireMention: false,
              systemPrompt: "Focus on project management.",
            },
            // Use only if all groups should be admitted in this account.
            "*": { systemPrompt: "Default prompt for work groups." },
          },
          direct: {
            // This account defines its own direct map, so root direct entries are
            // fully replaced. To keep a wildcard, define "*" explicitly here too.
            "+15551234567": { systemPrompt: "Prompt for a specific work direct chat." },
            "*": { systemPrompt: "Default prompt for work direct chats." },
          },
        },
      },
    },
  },
}
```

## Configuration reference pointers

Primary reference: [Configuration reference - WhatsApp](/gateway/config-channels#whatsapp)

| Area             | Fields                                                                                                         |
| ---------------- | -------------------------------------------------------------------------------------------------------------- |
| Access           | `dmPolicy`, `allowFrom`, `groupPolicy`, `groupAllowFrom`, `groups`                                             |
| Delivery         | `textChunkLimit`, `streaming.chunkMode`, `markdown.tables`, `mediaMaxMb`, `sendReadReceipts`, `reactionLevel`  |
| Multi-account    | `accounts.<id>.enabled`, `accounts.<id>.authDir`, and other per-account overrides                              |
| Operations       | `configWrites`, `enabled`                                                                                      |
| Inbound batching | `messages.inbound.debounceMs`, `messages.inbound.byChannel.whatsapp`                                           |
| Acknowledgments  | `messages.ackReaction`, `messages.ackReactionScope`                                                            |
| Session behavior | `session.dmScope`, `historyLimit`, `dmHistoryLimit`, `dms.<id>.historyLimit`                                   |
| Prompts          | `groups.<id>.systemPrompt`, `groups["*"].systemPrompt`, `direct.<id>.systemPrompt`, `direct["*"].systemPrompt` |

## Related

- [Pairing](/channels/pairing)
- [Groups](/channels/groups)
- [Security](/gateway/security)
- [Channel routing](/channels/channel-routing)
- [Reactions](/tools/reactions)
- [Multi-agent routing](/concepts/multi-agent)
- [Troubleshooting](/channels/troubleshooting)
