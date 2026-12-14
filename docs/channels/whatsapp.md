---
summary: "WhatsApp channel support, access controls, delivery behavior, and operations"
read_when:
  - Working on WhatsApp/web channel behavior or inbox routing
title: "WhatsApp"
---

Status: production-ready via WhatsApp Web (Baileys). The gateway owns the linked session(s); there is no separate Twilio WhatsApp channel.

## Setup

### Install

`openclaw onboard` and `openclaw channels add --channel whatsapp` prompt to install the plugin the first time you select it; `openclaw channels login --channel whatsapp` offers the same install flow if the plugin is missing. Dev checkouts use the local plugin path; stable/beta installs `@openclaw/whatsapp` from npm first, then falls back to its declared ClawHub package only when the npm target is unavailable. The WhatsApp runtime ships outside the core OpenClaw npm package, so its runtime dependencies stay with the external plugin. Manual install:

```bash
openclaw plugins install @openclaw/whatsapp
```

The manual package install uses ClawHub by default. Use `npm:@openclaw/whatsapp` to install directly from npm; pin an exact version only for a reproducible install.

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

    Login is QR-only. On remote or headless hosts, have a reliable path to deliver the live QR to the phone before starting login; terminal-rendered QRs, screenshots, or chat attachments can expire in transit.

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
    account. This approval is separate from the WhatsApp login QR used to link the
    account itself.

  </Step>
</Steps>

<Note>
A separate WhatsApp number is recommended (setup and metadata are optimized for it), but personal-number/self-chat setups are fully supported.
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
    Onboarding supports personal-number mode and writes a self-chat-friendly baseline: `dmPolicy: "allowlist"`, `allowFrom` including your own number, `selfChatMode: true`. Setup in the Control UI does not ask for your number; it adds the linked number to `allowFrom` when the QR link completes. See [Personal-number and self-chat behavior](/channels/whatsapp#personal-number-and-self-chat-behavior) for admission and safeguard rules.
  </Accordion>
</AccordionGroup>

## Runtime model

- The gateway owns the WhatsApp socket and reconnect loop.
- During reconnect or shutdown, pending last-route writes have up to 15 seconds to finish before connection teardown continues with a warning. The deadline does not cancel the writes.
- A watchdog tracks two signals independently: raw WhatsApp Web transport activity and application-message activity. A quiet-but-connected session is not restarted just because no message arrived recently; it forces reconnect only when transport frames stop arriving for a fixed internal window (not user-configurable) or application messages stay silent past 4x the normal message timeout. Right after a reconnect for a recently active session, that first window uses the shorter normal message timeout instead of the 4x window. Established linked sessions can auto-reply to offline messages after startup or reconnect when they are at most 20 minutes old. The age cap also applies to later offline deliveries; completed message IDs are deduplicated across restarts, and normal DM/group access and mention rules still apply. Newly linked sessions keep the short stale-history guard until their next connection after the initial sync.
- Outbound sends require an active WhatsApp listener for the target account. While the account's connection is reconnecting, a send waits up to 10 seconds for the replacement listener and goes out once it is ready; if the wait expires, the send fails with the same retryable not-dispatched error and a message that says the connection is reconnecting. An account that was never started fails immediately.
- Group sends attach native mention metadata for `@+<digits>` and `@<digits>` tokens (in text and media captions) when the token matches current participant metadata, including LID-backed groups.
- Status and broadcast chats (`@status`, `@broadcast`) are ignored.
- Direct chats use DM session rules (`session.dmScope`; default `main` collapses DMs into the agent main session). With the default `session.groupScope: "per-group"`, group sessions are isolated per JID (`agent:<agentId>:whatsapp:group:<jid>`).
- WhatsApp Channels/Newsletters can be explicit outbound targets via their native `@newsletter` JID, using channel session metadata (`agent:<agentId>:whatsapp:channel:<jid>`) rather than DM semantics.
- WhatsApp Web transport honors standard proxy environment variables on the gateway host (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, lowercase variants). Prefer host-level proxy config over per-channel settings.
- On Node and Bun, media uploads use the same proxy environment and managed HTTPS-proxy trust, with `NO_PROXY` evaluated for each actual upload and redirect host independently of the WebSocket destination.
- Media proxy URLs must use HTTP or HTTPS. Invalid media proxy settings fail uploads without blocking login or text messaging.

## Call the current requester with MeowCaller (experimental)

When enabled, the plugin lists `whatsapp_call` on every agent turn, so the session's tool catalog stays stable. It places calls only in turns with a verified WhatsApp requester; in other turns, such as background completions or subagent reports, it refuses before any setup check or call. It uses [MeowCaller](https://github.com/purpshell/meowcaller) to place a WhatsApp voice call to the current authorized requester and play an OpenClaw TTS message after they answer. The tool has no destination-number parameter, so a prompt cannot redirect the call. Disabled by default.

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

    Add `$HOME/.local/bin` to the gateway service's `PATH`; restart the Gateway if you changed its service environment. This revision has explicit `pair` and send-only `notify` commands; `notify` opens no microphone, speaker, video device, or diagnostic capture. Do not substitute the upstream example CLI's `play` command.

  </Step>

  <Step title="Pair the MeowCaller linked device">

    Ask the WhatsApp agent to check call setup (`whatsapp_call` status action reports the account-specific state directory and pairing command). For the default account:

```bash
state_dir="$HOME/.openclaw/credentials/whatsapp-calls/default"
mkdir -p "$state_dir"
chmod 700 "$state_dir"
meowcaller pair --store "$state_dir/wa-voip.db"
```

    Run this interactively, scan the QR from **WhatsApp > Linked devices**, and wait for `MeowCaller linked device ready`. Keep `wa-voip.db` private — it is the MeowCaller session. Non-default accounts get their own store path from the status action; on Windows, run its PowerShell command.

  </Step>

  <Step title="Configure TTS and call from WhatsApp">

    Configure a telephony-capable [TTS provider](/tools/tts), then send a request such as `Call me and say the build finished.` The tool resolves the sender from trusted inbound context, synthesizes a temporary private WAV file, runs MeowCaller for a bounded call window, and deletes the audio file afterward. OpenClaw passes the account's store explicitly, waits for a zero exit status after answer/playback/hangup, and treats a timeout or nonzero exit as a failed tool call.

  </Step>
</Steps>

Limits: one-to-one outbound audio calls only, no arbitrary destination numbers, no shared auth with the chat connection, no self-calls from personal-number/self-chat mode, synthesized audio capped at 60 seconds, no handset-side audibility receipt beyond MeowCaller's answer/playback/hangup completion, and OpenClaw stops the companion process after a bounded 115-175 second window (covering MeowCaller's connection, answer, playback, and shutdown phases).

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

`approvals.exec` and `approvals.plugin` are independent; enabling WhatsApp as a channel only links the transport and sends nothing unless the matching approval family is enabled and routed there. Session mode delivers native emoji approvals only for approvals that originate from WhatsApp. Target mode uses the shared forwarding pipeline for explicit targets and does not create separate approver-DM fanout.

WhatsApp approval reactions require explicit approvers in `allowFrom` (or `"*"`). In groups, the approver must also satisfy the effective `groupPolicy` and `groupAllowFrom` sender policy. Opening DMs does not override a restricted group's sender list; deliberately open groups remain open. `defaultTo` sets ordinary default message targets, not an approver list. Manual `/approve` commands still pass the normal WhatsApp sender-authorization path before approval resolution.

<a id="question-reactions" />

## Agent questions

WhatsApp does not expose the [`ask_user`](/tools/ask-user) tool. When the agent
needs your input, it asks in an ordinary message and you reply in plain text.
Numbered reactions do not answer questions. Approval reactions described above
are unchanged.

## Plugin hooks and privacy

Inbound WhatsApp messages can carry personal content, phone numbers, group identifiers, sender names, and session correlation fields. WhatsApp does not broadcast inbound `message_received` hook payloads to plugins unless you opt in:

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

Scope the opt-in to one account under `channels.whatsapp.accounts.<id>.pluginHooks.messageReceived`. Only enable this for plugins you trust with inbound WhatsApp content and identifiers.

## Access control

### Access control and activation

<Tabs>
  <Tab title="DM policy">
    `channels.whatsapp.dmPolicy`:

    | Value | Behavior |
    | --- | --- |
    | `pairing` (default) | Unknown senders request pairing; owner approves |
    | `allowlist` | Only `allowFrom` senders admitted |
    | `open` | Requires `allowFrom` to include `"*"` |
    | `disabled` | Block all DMs |

    `allowFrom` accepts E.164-style numbers (normalized internally). It is a DM sender access-control list only — it does not gate explicit outbound sends to group JIDs or `@newsletter` channel JIDs.

    Multi-account override: `channels.whatsapp.accounts.<id>.dmPolicy` (and `.allowFrom`) take precedence over channel-level defaults for that account.

    Runtime notes:

    - pairings persist in the channel allow-store and merge with configured `allowFrom`
    - scheduled automation and heartbeat recipient fallback use explicit delivery targets or configured `allowFrom`; DM pairing approvals are not implicit cron/heartbeat recipients
    - same-number self-DMs are allowed unless `selfChatMode: false` or `dmPolicy: "disabled"`; see [Self-chat behavior](/channels/whatsapp#personal-number-and-self-chat-behavior)
    - OpenClaw never auto-pairs outbound `fromMe` DMs (messages you send yourself from the linked device)

  </Tab>

  <Tab title="Group policy and allowlists">
    Group access has two layers:

    1. **Group membership allowlist** (`channels.whatsapp.groups`): if `groups` is omitted, all groups are eligible; if present, it acts as a group allowlist (`"*"` admits all).
    2. **Group sender policy** (`channels.whatsapp.groupPolicy` + `groupAllowFrom`): `open` bypasses the sender allowlist, `allowlist` requires a `groupAllowFrom` (or `*`) match, `disabled` blocks all group inbound.

    If `groupAllowFrom` is unset, sender checks fall back to `allowFrom` when it has entries. Sender allowlists are evaluated before mention/reply activation.

    If no `channels.whatsapp` block exists at all, runtime falls back to `groupPolicy: "allowlist"` (with a warning log), even if `channels.defaults.groupPolicy` is set to something else.

    <Note>
    Inbound group handling uses `channels.whatsapp.accounts.<id>.groups` when set. Named accounts otherwise inherit `channels.whatsapp.accounts.default.groups`, then `channels.whatsapp.groups`; the default account uses its own map or the root map. Group maps replace one another as a whole, rather than merging individual group entries. An explicitly empty map (`{}`) replaces the inherited map too.
    </Note>

  </Tab>

  <Tab title="Mentions and /activation">
    Group replies require a mention by default. Mention detection includes:

    - explicit WhatsApp mentions of the bot identity
    - mention regex patterns (`agents.entries.*.groupChat.mentionPatterns`, fallback `messages.groupChat.mentionPatterns`); when neither is set, patterns are derived from the routed agent's `identity.name` and `identity.emoji`
    - inbound voice-note transcripts for authorized group messages
    - implicit reply-to-bot detection (reply sender matches bot identity)

    An explicit `mentionPatterns: []` at the selected agent or global level suppresses identity-derived text patterns. Native mentions and reply-to-bot detection remain separate.

    To process all allowed messages in a group, set `groups["<group-id>"].requireMention: false` in the map already supplying the account's group policy: `channels.whatsapp.groups` or the effective `channels.whatsapp.accounts.<id>.groups` map, including inherited `accounts.default.groups`. Preserve every existing wildcard and per-group setting. If you intentionally create an account-specific map instead of editing an inherited map, copy the complete inherited map first, then change only the target group's `requireMention`. When no map previously applied, include `"*": {}` to keep other chats admitted; retain existing restrictions otherwise. A saved session activation mode takes precedence over this config default; use `/activation always` for that session.

    Security: quote/reply only satisfies mention gating — it does **not** grant sender authorization. With `groupPolicy: "allowlist"`, non-allowlisted senders stay blocked even replying to an allowlisted user's message.

    Session-level activation command: `/activation mention` or `/activation always`. This updates session state (not global config) and is owner-gated.

    Named accounts use only their own account-scoped activation. They no longer
    inherit an older unscoped group's preference. If that was your only saved
    preference, the configured mention policy applies until you run `/activation`
    again in the intended account's group. Existing scoped and default-account
    preferences, session history, and stored rows remain unchanged; no automatic
    migration copies the older setting.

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

Direct chats match E.164 numbers; groups match WhatsApp group JIDs. Group allowlists, sender policy, and mention/activation gating run before OpenClaw creates the bound ACP session if needed. A matched binding owns the route — broadcast groups do not fan that turn out to ordinary WhatsApp sessions.

### Personal-number and self-chat behavior

`channels.whatsapp.selfChatMode` controls same-number DM admission and self-chat safeguards. Set it at the channel level or override it per account with `channels.whatsapp.accounts.<id>.selfChatMode`.

- **`true` or unset:** DMs from the linked number to itself are admitted as agent input, even when that number is absent from `allowFrom`. `dmPolicy: "disabled"` still blocks all DMs.
- **`false`:** self-originated DMs are ignored, even when your number is in `allowFrom`. Other inbound DMs and group messages still follow their access policies; this setting does not make the account outbound-only.

The implicit self-number allowance applies only to DMs, not group allowlists.

Self-chat safeguards are enabled by `true` and disabled by `false`. When the setting is unset, OpenClaw enables them if the linked self number appears in the configured `allowFrom`. These safeguards skip read receipts, suppress native self-mention triggers, and supply an identity reply prefix when no response prefix is configured.

A liveness check sent to your own number can therefore become agent input with `selfChatMode` unset or `true`. Set `selfChatMode: false` if you want to exclude those self-originated DMs.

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

    Reply metadata (`ReplyToId`, `ReplyToBody`, `ReplyToSender`, sender JID/E.164) is populated when available. If the quoted target is downloadable media, OpenClaw saves it through the normal inbound media store and exposes `MediaPath`/`MediaType` so the agent can inspect it directly instead of seeing only `<media:image>`.

  </Accordion>

  <Accordion title="Media placeholders and location/contact extraction">
    Media-only messages normalize to placeholders: `<media:image>`, `<media:video>`, `<media:audio>`, `<media:document>`, `<media:sticker>`.

    Authorized group voice notes are transcribed before mention gating when the body is only `<media:audio>`, so saying the bot mention in the voice note can trigger the reply. If the transcript still does not mention the bot, it stays in pending group history instead of the raw placeholder.

    Location bodies render as terse coordinate text. Location labels and comments, and the names and numbers on directly shared or quoted contact cards, appear in fenced blocks of untrusted metadata. Ad titles, descriptions, and source URLs also stay in this metadata when a quick follow-up text is combined with the ad reply.

  </Accordion>

  <Accordion title="Pending group history injection">
    If the original sender edits a group message without mentioning the bot, the next mention uses the corrected text. A queued follow-up uses the corrected text when it starts. To get a reply to the edit itself, @mention the bot while the original message is still pending. Once the bot has used the original, send a new message mentioning the bot. Later edits leave previously submitted history intact.

    If someone shares a contact card, mention the assistant and ask for the name and phone numbers, or quote the card in your question. In pending history, the name and numbers appear as untrusted JSON beside the contact placeholder on the same line. The same sender visibility rules apply as for other messages.

    Unprocessed group messages are included as context when the bot is mentioned. A mention queued during a reply gets newly arrived messages, not a second copy of the history already included in that reply.
    While a question waits in the follow-up queue, WhatsApp saves a limited copy of its visible history with the pending message. It keeps text, sender labels and identifiers, message IDs, times, and media kinds. This copy omits structured contact cards, attachment paths, and media URLs. Text itself may contain personal details.

    The copy holds up to 64 KiB of the newest complete history entries, subject to your history limit. A batch counts as one entry. If the newest entry alone exceeds the budget, the question can replay without history. Each entry expires at most seven days after the pending message that first held it arrived. Editing, regrouping, or moving it to another message cannot extend that deadline. WhatsApp drops expired entries when it saves or reclaims the message and checks restored history again before using it for a later mention. Offline databases can keep them longer.

    Adoption or permanent failure clears the copy. SQLite logs and backups may retain data. During a release trial identified by the resident launcher, WhatsApp queues group messages until the launcher confirms the release. Recognized private chats keep moving. Messages with saved history or an unknown chat type also wait for confirmation.

    Before downgrading, stop intake and let all pending and claimed messages finish. Older versions ignore saved history and can leave it on failed messages. This also applies to history saved before a trial and to automatic rollbacks by older updaters that reuse the same database.
    If `drop: old` evicts a queued mention, its unread group history can move to the next queued mention in the same group and agent session, even if a different member sent it. The surviving mention’s visibility rules and history limit still apply; the evicted mention and its quote are not carried over.

    If a mention is refused because another member’s turn is still running, or is blocked by a `before_agent_run` hook, unread group messages remain available for the next mention.

    - default limit: `50`
    - config: `channels.whatsapp.historyLimit`, fallback `messages.groupChat.historyLimit`
    - `0` disables

    Injection markers: `[Chat messages since your last reply - for context]` and `[Current message - respond to this]`.

  </Accordion>

  <Accordion title="Read receipts">
    Enabled by default for accepted inbound messages. Disable globally:

    ```json5
    { channels: { whatsapp: { sendReadReceipts: false } } }
    ```

    Per-account override: `channels.whatsapp.accounts.<id>.sendReadReceipts`. Self-chat safeguards skip read receipts even when globally enabled (see [Self-chat behavior](/channels/whatsapp#personal-number-and-self-chat-behavior)).

  </Accordion>
</AccordionGroup>

### Delivery, chunking, and media

<AccordionGroup>
  <Accordion title="Text chunking">
    - default chunk limit: `channels.whatsapp.textChunkLimit = 4000`
    - OpenClaw converts Markdown before sending, preserves styles and code whitespace across message boundaries, and counts WhatsApp formatting markers toward the limit.
    - Markdown table rendering mode: `channels.whatsapp.markdown.tables = "off" | "bullets" | "code"` (default `bullets`); `"block"` falls back to `"code"` because WhatsApp has no native block tables. Per-account override: `channels.whatsapp.accounts.<id>.markdown.tables`
    - `channels.whatsapp.streaming.chunkMode = "length" | "newline"`; `newline` prefers paragraph boundaries (blank lines), then falls back to length-safe chunking

  </Accordion>

  <Accordion title="Outbound media behavior">
    - supports image, video, audio (PTT voice-note), and document payloads
    - a successful message-tool send to the current chat counts as the reply for both text and attachments, including contacts with a known LID-to-phone mapping; the agent can finish with `NO_REPLY` without a false failure notice
    - audio is sent as the Baileys `audio` payload with `ptt: true`, rendering as a push-to-talk voice note; `audioAsVoice` is preserved on reply payloads so TTS voice-note output stays on this path regardless of the provider's source format
    - native Ogg/Opus audio sends as `audio/ogg; codecs=opus`; anything else (including Microsoft Edge TTS MP3/WebM output) is transcoded with `ffmpeg` to 48 kHz mono Ogg/Opus before PTT delivery
    - `/tts latest` sends the latest assistant reply as one voice note and suppresses repeat sends for the same reply; `/tts chat on|off|default` controls auto-TTS for the current chat
    - `gifPlayback: true` on video sends enables animated GIF playback
    - `forceDocument`/`asDocument` routes outbound images, GIFs, and videos through the Baileys document payload to avoid WhatsApp's media compression, preserving the resolved filename and MIME type
    - captions apply to the first media item in a multi-media reply, except PTT voice notes: the audio sends first with no caption, then the caption sends as a separate text message (WhatsApp clients do not render voice-note captions consistently)
    - when a later captioned reply repeats pending attachments, only attachments accepted by WhatsApp replace their pending copies; unmatched attachments remain queued for delivery
    - media source can be HTTP(S), `file://`, or a local path

  </Accordion>

  <Accordion title="Media size limits and fallback behavior">
    - inbound save cap and outbound send cap: `channels.whatsapp.mediaMaxMb` (default `50`)
    - per-account override: `channels.whatsapp.accounts.<id>.mediaMaxMb`
    - images auto-optimize (resize/quality sweep) to fit limits unless `forceDocument`/`asDocument` requests document delivery
    - on media send failure, the first-item fallback sends a text warning instead of dropping the response silently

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

When the setting is omitted, ordinary replies are plain. If the sender uses WhatsApp’s Reply action on an earlier message, a final text answer can quote the sender’s new message, not the older one. Set `"off"` explicitly to disable that quote too.

If the original message text and media details are no longer cached, OpenClaw sends the reply as a plain message. The reply body is preserved, but its visual link to the original message is lost.

Per-account override: `channels.whatsapp.accounts.<id>.replyToMode`.

```json5
{ channels: { whatsapp: { replyToMode: "first" } } }
```

## Reactions and typing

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

Notes: the reaction is sent immediately after inbound is accepted (pre-reply); omit `messages.ackReaction` or set it to `""` for no acknowledgment. Failures are logged but do not block reply delivery. The default scope is `"group-mentions"`; use `"all"` for direct messages and all eligible groups. In a group whose activation is `always`, `"group-mentions"` acks every message rather than only mention-triggered turns, because activation stands in for the mention check.

### Lifecycle status reactions

Set `messages.statusReactions.enabled: true` to let WhatsApp replace the ack reaction during a turn instead of leaving a static receipt emoji, cycling through states such as queued, thinking, tool activity, compaction, done, and error:

```json5
{
  messages: {
    statusReactions: {
      enabled: true,
    },
  },
}
```

Notes: `messages.ackReactionScope` still controls eligibility for direct messages and groups; the queued state uses the same effective emoji as plain acknowledgment reactions. WhatsApp has one bot reaction slot per message, so lifecycle updates replace the current reaction in place and restore the acknowledgment after the final done/error state.

A message queued behind an active run keeps its acknowledgment until its follow-up delivers a visible reply. Successful execution alone does not produce a success reaction. If transport retains an unconfirmed delivery, the reaction is cleared without claiming success or failure; later durable retries do not update that cleared reaction. A settled turn without a visible reply, including a silent or `NO_REPLY` turn, shows an error reaction just like direct dispatch. Execution failures, terminal admission skips, Stop cancellations, and messages rejected or removed by the queue-cap policy show an error reaction immediately. Collected and summarized follow-ups retain each message's delivery correlation.

### Active-turn typing

For admitted automatic turns where typing is allowed, WhatsApp sends a
`composing` presence update when agent execution begins and refreshes it while
the turn remains active. Refreshing stops when the run completes, including
terminal failure or cancellation. The controller seals and cleans up when the
reply dispatcher reports idle, or after a short safety timeout if that signal
does not arrive. Turns for which the existing typing and suppression policy
disables typing do not start this activity.

Typing presence is ephemeral, best-effort activity feedback. It is not a
persisted message, delivery receipt, or guarantee that every WhatsApp client
will display continuous activity; reconnects and client behavior can make the
indicator disappear. Lifecycle status reactions remain the persistent-looking
opt-in status surface described above.

## Multi-account and credentials

<AccordionGroup>
  <Accordion title="Account selection and defaults">
    Account ids come from `channels.whatsapp.accounts`. Default account selection is `default` if present, otherwise the first configured account id (alphabetically sorted). Account ids are normalized internally for lookup.

    Named accounts resolve shared settings in this order: the account, `accounts.default`, then the channel root. This includes `dmPolicy` and `groupPolicy`: omission inherits, while an explicit value wins. With no policy configured, DMs use `pairing` and groups use `allowlist`. The default account's `authDir`, `enabled`, `name`, and `selfChatMode` are not shared with named accounts.

  </Accordion>

  <Accordion title="Credential paths and legacy compatibility">
    - current auth path: `~/.openclaw/credentials/whatsapp/<accountId>/creds.json` (backup: `creds.json.bak`)
    - Doctor moves implicit legacy default auth from `~/.openclaw/credentials/` into the account directory after preserving exact private `.migrated` backups. Runtime account selection uses the account directory; run `openclaw doctor --fix` after replacing an older installation directly.
    - Explicit `authDir` settings remain authoritative, including an account that deliberately uses the shared credentials root. Doctor leaves those directories in place. Differing current and legacy credentials stay intact with an actionable conflict warning; Doctor never mixes two credential sets.
    - Doctor records a credential migration receipt before writing the account directory. If an interrupted import's complete destination is later missing or changed, Doctor preserves the remaining sources and backups and asks for explicit recovery. It does not recreate a logged-out account.
    - Account-directory credentials still work on OpenClaw 2026.9.7. Shared-root repair needs a host with offline Doctor migration authority and source backups. If Doctor asks you to upgrade the host, update OpenClaw core before retrying; the plugin leaves the original credentials untouched.

  </Accordion>

  <Accordion title="Logout behavior">
    `openclaw channels logout --channel whatsapp [--account <id>]` clears WhatsApp auth state for that account. When a gateway is reachable, logout stops the live listener for that account first, so the linked session stops receiving messages before the next restart. `openclaw channels remove --channel whatsapp` also stops the live listener before disabling or deleting account config.

    Logout leaves explicitly configured credential directories outside the managed account tree in place. It never deletes unrelated OAuth credentials from the shared root.

  </Accordion>
</AccordionGroup>

## Tools, actions, and config writes

- Agent tool support includes the WhatsApp reaction action (`react`).
- Action gates: `channels.whatsapp.actions.reactions`, `channels.whatsapp.actions.polls` (existing actions default to `true`), `channels.whatsapp.actions.calls` (default `false`, see MeowCaller above).
- Channel-initiated config writes are enabled by default; disable via `channels.whatsapp.configWrites: false`.

## Troubleshooting

Policy and allowlist denials appear in normal Gateway logs as `Inbound message blocked (reason=...)`. Each account listener logs a given reason at most once per minute, without sender identifiers or message content.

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

    Quiet accounts can stay connected past the normal message timeout; the watchdog restarts only when WhatsApp Web transport activity stops, the socket closes, or application-level activity stays silent beyond the longer safety window (see Runtime model above).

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

    If `~/.openclaw/logs/whatsapp-health.log` says `Gateway inactive` but `openclaw gateway status` and `openclaw channels status --probe` both show healthy, run `openclaw doctor`. On Linux, doctor warns about legacy crontab entries invoking the retired `~/.openclaw/bin/ensure-whatsapp.sh` script; remove those entries with `crontab -e` — cron can lack the systemd user-bus environment and make that old script misreport gateway health.

  </Accordion>

  <Accordion title="Connection remains locked after a crash">
    An interrupted lock acquisition can leave an empty or malformed `<authDir>.lock` next to the account's auth directory. WhatsApp reports `whatsapp_connection_owner_busy`; `openclaw doctor` identifies locks without a valid owner PID and prints recovery guidance.

    Doctor leaves ambiguous locks in place, including with `--fix`: an empty file can still belong to a suspended live process. Its age and the absence of an open file handle do not prove that it is abandoned.

    For offline recovery:

    1. Stop every process using that auth directory, including Gateways, login commands, standalone lookups, and processes on other hosts sharing the directory. Disable automatic restarts while repairing it, and verify that no owner remains running or suspended.
    2. Move only the exact `.lock` sidecar reported by Doctor to a backup location outside the auth directory. Keep the account directory and its credentials unchanged. If you cannot establish that all owners have stopped, leave the lock in place.
    3. Start one Gateway and run `openclaw channels status --probe` to check reconnection. Re-linking is not required solely to clear an orphaned ownership lock.

    This is an explicit offline repair; OpenClaw does not reclaim empty locks automatically or by age.

  </Accordion>

  <Accordion title="QR login times out behind a proxy">
    Symptom: `openclaw channels login --channel whatsapp` fails before showing a usable QR with `status=408 Request Time-out` or a TLS socket disconnect.

    WhatsApp Web login uses the gateway host's standard proxy environment (`HTTPS_PROXY`, `HTTP_PROXY`, lowercase variants, `NO_PROXY`). Verify the gateway process inherits the proxy env and that `NO_PROXY` does not match `mmg.whatsapp.net`.

  </Accordion>

  <Accordion title="No active listener when sending">
    Outbound sends fail immediately when no gateway listener is registered for the target account; confirm the gateway is running and the account is linked. During a reconnect, sends wait up to 10 seconds for the replacement listener, and a send that still fails after that wait reports a reconnecting connection, not a missing link: retry it.
  </Accordion>

  <Accordion title="Reply appears in transcript but not in WhatsApp">
    Transcript rows record what the agent generated; WhatsApp delivery is checked separately. OpenClaw only treats an auto-reply as sent after Baileys returns an outbound message id for at least one visible text or media send.

    Ack reactions are independent pre-reply receipts — a successful reaction does not prove the later text/media reply was accepted. Check gateway logs for `auto-reply delivery failed` or `auto-reply was not accepted by WhatsApp provider`.

  </Accordion>

  <Accordion title="Group messages unexpectedly ignored">
    Check in this order: `groupPolicy`, `groupAllowFrom`/`allowFrom`, `groups` allowlist entries, mention gating (`requireMention` + mention patterns), and duplicate keys in `openclaw.json` (JSON5 later entries override earlier ones — keep a single `groupPolicy` per scope).

    If `channels.whatsapp.groups` is present, WhatsApp can still observe messages from other groups, but OpenClaw drops them before session routing. Add the group JID to `channels.whatsapp.groups`, or add `groups["*"]` to admit all groups while keeping sender authorization under `groupPolicy`/`groupAllowFrom`.

  </Accordion>

  <Accordion title="Bun runtime warning">
    Node remains the primary and recommended Gateway runtime. Bun 1.4.4+ builds with WAL-reset-safe `node:sqlite` are supported as an explicit opt-in; doctor migrates only unsupported Bun services to Node.
  </Accordion>
</AccordionGroup>

## System prompts

WhatsApp supports Telegram-style system prompts for groups and direct chats via the `groups` and `direct` maps.

Resolution for group messages: the effective `groups` map is determined first — if the account defines its own `groups` key at all, it fully replaces the root `groups` map (no deep merge). Prompt lookup then runs on that single resulting map:

1. **Group-specific prompt** (`groups["<groupId>"].systemPrompt`): used when the group entry exists **and** its `systemPrompt` key is defined. An empty string (`""`) suppresses the wildcard and applies no prompt.
2. **Group wildcard prompt** (`groups["*"].systemPrompt`): used when the specific group entry is absent, or exists without a `systemPrompt` key.

Resolution for direct messages follows the identical pattern against the `direct` map and `direct["*"]`.

<Note>
`dms` remains the lightweight per-DM history override bucket (`dms.<id>.historyLimit`). Prompt overrides live under `direct`.
</Note>

<Note>
This account-replaces-root behavior for prompt resolution is a plain shallow override: any account `groups`/`direct` key, including an explicit empty object, replaces the root map. It differs from the group-membership allowlist check described above, which has a single-account safety net for an accidentally empty `groups: {}`.
</Note>

**Difference from Telegram:** Telegram uses the same whole-map account override for `groups` in multi-account configs, but a single account's empty `groups: {}` falls back to root groups as a migration safety net. Telegram's `direct` map also has separate DM-topic semantics. In WhatsApp—or for one account among several Telegram accounts—use an explicit empty `groups: {}` when that account should not inherit root group defaults.

Important behavior:

- `channels.whatsapp.groups` is both a per-group config map and the chat-level group allowlist. At either root or account scope, `groups["*"]` means "all groups are admitted" for that scope.
- Only add a wildcard `systemPrompt` when you already want that scope to admit all groups. To keep only a fixed set of group IDs eligible, repeat the prompt on each explicitly allowlisted entry instead of using `groups["*"]`.
- Group admission and sender authorization are separate checks. `groups["*"]` widens which groups reach group handling; it does not authorize every sender in those groups — that stays controlled by `groupPolicy`/`groupAllowFrom`.
- `channels.whatsapp.direct` has no equivalent side effect for DMs: `direct["*"]` only supplies a default config after a DM is already admitted by `dmPolicy` plus `allowFrom` or pairing-store rules.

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
