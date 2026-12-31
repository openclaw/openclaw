---
summary: "WhatsApp channel support, access controls, delivery behavior, and operations"
read_when:
  - Working on WhatsApp/web channel behavior or inbox routing
title: "WhatsApp"
---

OpenClaw connects to WhatsApp as a linked device through WhatsApp Web (Baileys).

## Setup

### Install

`openclaw onboard`, `openclaw channels add --channel whatsapp`, and `openclaw channels login --channel whatsapp` offer to install the plugin when it is missing. To install it yourself from ClawHub (use `npm:@openclaw/whatsapp` for npm):

```bash
openclaw plugins install @openclaw/whatsapp
```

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

    Add `--account work` to link a specific account. To use an existing auth directory, run this before login:

```bash
openclaw channels add --channel whatsapp --account work --auth-dir /path/to/wa-auth
```

  </Step>

  <Step title="Start the gateway">

```bash
openclaw gateway
```

  </Step>

  <Step title="Approve the first DM access request (pairing mode)">

    Open **Settings → Channels → DM access requests**, find the WhatsApp account,
    and approve the sender, or use the CLI:

```bash
openclaw pairing list whatsapp
openclaw pairing approve whatsapp <CODE>
```

    Requests expire after 1 hour; at most 3 can be pending per account.

  </Step>
</Steps>

### Deployment patterns

- **Dedicated number (recommended):** gives clearer allowlists and routing. Set `dmPolicy: "allowlist"` and list the people who may message it in `allowFrom`.
- **Personal number:** onboarding writes `dmPolicy: "allowlist"`, `allowFrom` with your own number, and `selfChatMode: true`. Control UI setup adds the linked number to `allowFrom` when the QR link completes. See [Personal-number and self-chat behavior](/channels/whatsapp#personal-number-and-self-chat-behavior).

## Runtime model

- **Reconnects:** outbound sends wait up to 10 seconds for a reconnecting account. If `message send` reports pending delivery, the Gateway has kept the message for recovery. Do not resend it.
- **Offline queue:** queued messages can stay pending until the account reconnects.
- **Catch-up:** after startup or reconnect, established sessions can auto-reply to offline DMs up to 24 hours old and group messages up to 20 minutes old. A DM older than 20 minutes is skipped if you replied to it from your phone.
- **Group mentions:** `@+<digits>` and `@<digits>` in text and captions become native mentions when they match a current participant.
- **Ignored chats:** `@status` and `@broadcast`.
- **Sessions:** direct chats follow `session.dmScope` (default `main`, the agent main session). With the default `session.groupScope: "per-group"`, each group uses `agent:<agentId>:whatsapp:group:<jid>`.
- **Channels/Newsletters:** send to their `@newsletter` JID; sessions use `agent:<agentId>:whatsapp:channel:<jid>`.
- **Proxy:** transport and media uploads honor `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, and their lowercase variants on the Gateway host. Media proxy URLs must use HTTP or HTTPS; an invalid one fails uploads but not login or text.

## Call the current requester with MeowCaller (experimental)

The `whatsapp_call` tool uses [MeowCaller](https://github.com/purpshell/meowcaller) to call the verified WhatsApp requester of the current turn and play an OpenClaw TTS message. You cannot give it a destination number, and it refuses turns without a verified requester. Calls are one-to-one outbound audio, capped at 60 seconds of audio; each call ends within 115-175 seconds.

<Warning>
MeowCaller is experimental, has no tagged release, and needs its own linked-device session on the same WhatsApp account; it cannot reuse the plugin's credentials. Scan with the identity used by OpenClaw. It cannot call itself, so use a dedicated OpenClaw number to call your personal number.
</Warning>

<Steps>
  <Step title="Enable experimental calls">

    Set `channels.whatsapp.actions.calls: true` (default `false`, which hides the tool). Changes follow [hot reload](/gateway/configuration/hot-reload).

  </Step>

  <Step title="Install the reviewed MeowCaller CLI">

    Until [MeowCaller PR #7](https://github.com/purpshell/meowcaller/pull/7) merges, build the reviewed branch:

```bash
git clone --branch feat/send-only-notify https://github.com/steipete/meowcaller.git
cd meowcaller
git checkout 752050471fc2bf7a8cdfbf7dbd3cd4e865d85d3f
mkdir -p "$HOME/.local/bin"
go build -o "$HOME/.local/bin/meowcaller" ./cmd/meowcaller
```

    Add `$HOME/.local/bin` to the Gateway service's `PATH`, then restart the Gateway. This revision's `notify` command opens no microphone, speaker, or camera. Do not use the upstream `play` command.

  </Step>

  <Step title="Pair the MeowCaller linked device">

    The `whatsapp_call` status action reports the state directory and pairing command for each account (a PowerShell command on Windows). For the default account:

```bash
state_dir="$HOME/.openclaw/credentials/whatsapp-calls/default"
mkdir -p "$state_dir"
chmod 700 "$state_dir"
meowcaller pair --store "$state_dir/wa-voip.db"
```

    Run this interactively, scan the QR from **WhatsApp > Linked devices**, and wait for `MeowCaller linked device ready`. Keep `wa-voip.db` private; it is the MeowCaller session.

  </Step>

  <Step title="Configure TTS and call from WhatsApp">

    Configure a telephony-capable [TTS provider](/tools/tts), then send a request such as `Call me and say the build finished.` A timeout or nonzero MeowCaller exit fails the tool call.

  </Step>
</Steps>

## Approval prompts

WhatsApp can show exec and plugin approval prompts that you answer with `👍`/`👎` reactions:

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

`approvals.exec` and `approvals.plugin` are independent. Session mode covers approvals that originate from WhatsApp; target mode sends only to the listed targets.

Approvers must be in `allowFrom` (or `"*"`). In groups, they must also pass `groupPolicy` and `groupAllowFrom`. `defaultTo` does not make someone an approver. Manual `/approve` commands use normal sender authorization.

<a id="question-reactions" />

## Agent questions

WhatsApp does not expose the [`ask_user`](/tools/ask-user) tool. The agent asks in an ordinary message and you reply in plain text.

## Plugin hooks and privacy

Inbound `message_received` hook payloads include message content and phone numbers. Plugins receive them only when you set `channels.whatsapp.pluginHooks.messageReceived: true`, or `channels.whatsapp.accounts.<id>.pluginHooks.messageReceived` for one account. Enable it only for trusted plugins.

## Access control

### Access control and activation

**DMs.** `channels.whatsapp.dmPolicy` (default `pairing`) and `allowFrom` follow the shared [DM policies](/channels/pairing#dm-policies).

- `allowFrom` takes E.164-style numbers. It controls DM senders only, not outbound sends to groups or `@newsletter` JIDs.
- Approved pairings merge with `allowFrom`, but cron and heartbeat fallback recipients come only from explicit targets or configured `allowFrom`.

**Groups.** A group message must pass two checks:

1. **Group** (`channels.whatsapp.groups`): if omitted, all groups are eligible; if present, it is a group allowlist (`"*"` admits all).
2. **Sender** (`groupPolicy`): `open` admits any sender, `allowlist` requires a `groupAllowFrom` (or `*`) match, `disabled` blocks all group inbound.

If `groupAllowFrom` is unset, sender checks use `allowFrom` when it has entries. With no `channels.whatsapp` block at all, groups use `groupPolicy: "allowlist"`, even if `channels.defaults.groupPolicy` differs.

Named accounts use `channels.whatsapp.accounts.<id>.groups`, else `accounts.default.groups`, else `channels.whatsapp.groups`. Maps replace each other whole; an empty map (`{}`) also replaces.

**Mentions.** Group replies require a mention by default. These count:

- a native WhatsApp mention of the bot
- a match in `agents.entries.*.groupChat.mentionPatterns`, else `messages.groupChat.mentionPatterns`, else patterns derived from the agent's `identity.name` and `identity.emoji`; an explicit `mentionPatterns: []` turns off the derived patterns
- the transcript of an authorized group voice note
- a reply to the bot's message

Replying satisfies the mention check only; it does **not** authorize a blocked sender.

To process all allowed messages in a group, set `groups["<group-id>"].requireMention: false` in the map that already applies to the account. If you create a new account map, copy the inherited map first so other groups stay admitted; with no prior map, add `"*": {}`.

[`/activation mention` or `/activation always`](/channels/groups#activation-owner-only) sets session state, which takes precedence over config. Named accounts use only their own activation.

### Configured ACP bindings

Bind a chat to an ACP agent with top-level `bindings[]`. Direct chats match E.164 numbers; groups use `peer: { kind: "group", id: "120363424282127706@g.us" }`:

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
  ],
}
```

Group allowlists, sender policy, and mention gating apply first. Broadcast groups do not fan out a bound chat.

### Personal-number and self-chat behavior

`channels.whatsapp.selfChatMode` (per account: `channels.whatsapp.accounts.<id>.selfChatMode`) controls DMs from the linked number to itself:

| Value   | Self-DMs                                                                               | Self-chat safeguards                             |
| ------- | -------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `true`  | Admitted even when the number is not in `allowFrom`, unless `dmPolicy` is `"disabled"` | On                                               |
| unset   | Same as `true`                                                                         | On only when the linked number is in `allowFrom` |
| `false` | Ignored, even when your number is in `allowFrom`                                       | Off                                              |

Safeguards skip read receipts, suppress native self-mention triggers, and add an identity reply prefix when none is configured. Other DMs and group messages keep their own access policies.

## Messaging and delivery

### Message normalization and context

- **Quoted replies** add a block from `[Replying to <sender> id:<stanzaId>]` to `[/Replying]`. `ReplyToId`, `ReplyToBody`, and `ReplyToSender` are set when available. Quoted downloadable media is exposed as `MediaPath`/`MediaType`.
- **Media-only messages** become `<media:image>`, `<media:video>`, `<media:audio>`, `<media:document>`, or `<media:sticker>`.
- **Albums:** Linked photos and videos arrive together with their caption.
- **Forwarded messages** are marked as forwarded for the agent. WhatsApp does not say who wrote them. Slash commands inside forwarded text do not run.
- **Locations** render as coordinates. Location labels, contact cards, and ad details appear as fenced untrusted metadata.
- **Read receipts** are sent for accepted messages. Turn them off with `channels.whatsapp.sendReadReceipts: false` or `channels.whatsapp.accounts.<id>.sendReadReceipts`.

**Pending group history.** When the bot is mentioned, it also receives unread group messages, between `[Chat messages since your last reply - for context]` and `[Current message - respond to this]`. `channels.whatsapp.historyLimit` sets the limit (fallback `messages.groupChat.historyLimit`, default `50`; `0` excludes earlier unquoted messages).

Edits and withdrawals update a question until it starts. To get a reply to an edit after that, send a new mentioned message. To ask about a shared contact card, mention the assistant or quote the card.

With `followup` queueing, pending questions survive a graceful Gateway restart. Finish pending questions before downgrading: older builds can discard saved quote corrections.

### Delivery, chunking, and media

| Setting (`channels.whatsapp.*`) | Default   | Behavior                                                                                                                  |
| ------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------- |
| `textChunkLimit`                | `4000`    | Maximum characters per message, formatting markers included                                                               |
| `streaming.chunkMode`           | `length`  | `newline` prefers paragraph boundaries, then falls back to length                                                         |
| `markdown.tables`               | `bullets` | `off`, `bullets`, or `code`; `block` falls back to `code`. Per account: `channels.whatsapp.accounts.<id>.markdown.tables` |
| `mediaMaxMb`                    | `50`      | Cap for inbound saves and outbound sends. Per account: `channels.whatsapp.accounts.<id>.mediaMaxMb`                       |

- Images, video, audio, and documents can come from HTTP(S), `file://`, or a local path.
- Audio sends as a push-to-talk voice note. Formats other than Ogg/Opus are transcoded with `ffmpeg`. To send the original audio file instead, set `forceDocument`/`asDocument`.
- Captions go on the first media item. Voice notes send their caption as a separate text message.
- `gifPlayback: true` plays a video as an animated GIF. `forceDocument`/`asDocument` sends images, GIFs, videos, and audio as documents, unchanged; otherwise images are resized to fit limits.
- `/tts latest` sends the latest reply as one voice note. `/tts chat on|off|default` controls auto-TTS for the chat.
- Inbound downloads stop after 4 minutes; the message arrives with `[whatsapp attachment unavailable]`. A failed outbound media send becomes a text warning.
- A message-tool send to the current chat counts as the reply, so the agent can finish with `NO_REPLY`.

### Reply quoting

`channels.whatsapp.replyToMode` (per account: `channels.whatsapp.accounts.<id>.replyToMode`) controls native quoting of the inbound message:

| Value       | Behavior                                                       |
| ----------- | -------------------------------------------------------------- |
| unset       | Quote only when the sender used WhatsApp's Reply action        |
| `"off"`     | Never quote                                                    |
| `"first"`   | Quote only the first outbound reply chunk                      |
| `"all"`     | Quote every outbound reply chunk                               |
| `"batched"` | Quote queued batched replies; leave immediate replies unquoted |

If the original message is not cached when the reply prepares its quote, the reply sends unquoted. Normal cache expiry does not discard a quote already prepared for that send. For direct messages, OpenClaw omits a deleted quote if it processes the deletion before handing the reply to WhatsApp. A reply already handed off cannot be changed.

## Reactions and typing

### Reaction level

`channels.whatsapp.reactionLevel` (per account: `channels.whatsapp.accounts.<id>.reactionLevel`) controls emoji reactions:

| Level                 | Ack reactions | Agent-initiated reactions  |
| --------------------- | ------------- | -------------------------- |
| `"off"`               | No            | No                         |
| `"ack"`               | Yes           | No                         |
| `"minimal"` (default) | Yes           | Yes, conservative guidance |
| `"extensive"`         | Yes           | Yes, encouraged guidance   |

### Acknowledgment reactions

`messages.ackReaction` sends an immediate reaction on receipt. Omit it or set it to `""` to disable:

```json5
{
  messages: {
    ackReaction: "👀",
    ackReactionScope: "group-mentions", // all | direct | group-all | group-mentions | off
  },
}
```

The default scope is `"group-mentions"`; in a group with `always` activation it acks every message.

With the default scope and `messages.ackReaction` set, a message that joins a running task gets 👍 if it has no ack or status reaction from OpenClaw. This includes DMs, but not broadcasts or chats where the agent replies only through the message tool. Any other scope, or `reactionLevel: "off"`, turns it off.

### Lifecycle status reactions

Set `messages.statusReactions.enabled: true` to replace the ack reaction with turn states such as queued, thinking, tool activity, compaction, done, and error. `messages.ackReactionScope` still applies. A failure, a Stop, a queue-cap drop, or a turn with no visible reply shows the error state. Unconfirmed delivery clears the reaction.

### Active-turn typing

WhatsApp shows a typing indicator while an automatic turn runs, unless typing is suppressed. Clients may not show it continuously. After WhatsApp accepts a reply, OpenClaw asks it to clear the indicator without waiting for that update. A failed typing update never retries the message.

## Multi-account and credentials

- **Accounts:** IDs come from `channels.whatsapp.accounts`. The default account is `default` if present, otherwise the first ID alphabetically.
- **Inheritance:** named accounts resolve settings from the account, then `accounts.default`, then the channel root. The default account's `authDir`, `enabled`, `name`, and `selfChatMode` are not inherited.
- **Credentials:** stored in `~/.openclaw/credentials/whatsapp/<accountId>/creds.json` (backup: `creds.json.bak`) unless you set `authDir`.
- **Legacy credentials:** `openclaw doctor --fix` moves default auth from `~/.openclaw/credentials/` into the account directory and keeps `.migrated` backups. If current and legacy credentials differ, Doctor warns and changes neither.
- **Logout:** `openclaw channels logout --channel whatsapp [--account <id>]` stops the listener and clears its auth state. Logout clears nothing if a nonblank `--account` matches no configured account and can't form an account ID. `openclaw channels remove --channel whatsapp` stops the listener, then disables or deletes the config. Credential directories outside the managed account tree are left in place.

## Tools, actions, and config writes

- Agents can use the WhatsApp reaction action (`react`).
- `channels.whatsapp.actions.reactions` and `channels.whatsapp.actions.polls` default to `true`; `channels.whatsapp.actions.calls` defaults to `false`.
- Config writes from the channel are on by default; disable them with `channels.whatsapp.configWrites: false`.

## Troubleshooting

If a DM goes unanswered after a restart or reconnect, run `openclaw channels logs --channel whatsapp --json` and search for `Skipped WhatsApp DM`. The entry has the `messageId` and the reason.

Access denials appear in Gateway logs as `Inbound message blocked (reason=...)`, at most once per reason per minute.

<AccordionGroup>
  <Accordion title="Not linked (QR required)">
    Run `openclaw channels login --channel whatsapp`, then `openclaw channels status`.
  </Accordion>

  <Accordion title="Linked but disconnected / reconnect loop">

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
    If login fails with `status=408 Request Time-out` or a TLS socket disconnect before showing a usable QR, check that the Gateway process inherits the proxy environment and that `NO_PROXY` does not match `mmg.whatsapp.net`.
  </Accordion>

  <Accordion title="No active listener when sending">
    Confirm the Gateway is running and the account is linked. Do not resend a message reported as pending delivery.
  </Accordion>

  <Accordion title="Reply appears in transcript but not in WhatsApp">
    Neither the transcript nor an ack reaction proves delivery. Check Gateway logs for `auto-reply delivery failed` or `auto-reply was not accepted by WhatsApp provider`.
  </Accordion>

  <Accordion title="Group messages unexpectedly ignored">
    Check in this order: `groupPolicy`, `groupAllowFrom`/`allowFrom`, `groups` entries (when present, unlisted groups are dropped; add the JID or `groups["*"]`), mention gating, and duplicate keys in `openclaw.json` (later entries win).
  </Accordion>

  <Accordion title="Bun runtime warning">
    Node is the recommended Gateway runtime. Bun 1.4.4+ with WAL-reset-safe `node:sqlite` is a supported opt-in; Doctor migrates unsupported Bun services to Node.
  </Accordion>
</AccordionGroup>

## System prompts

Set per-chat prompts in the `groups` and `direct` maps. If an account defines its own `groups` or `direct` key, even `{}`, it replaces the root map entirely.

1. **Specific prompt** (`groups["<groupId>"].systemPrompt` or `direct["<id>"].systemPrompt`): used when the key is defined. An empty string (`""`) applies no prompt.
2. **Wildcard prompt** (`groups["*"].systemPrompt` or `direct["*"].systemPrompt`): used otherwise.

`groups` is also the group allowlist, so `groups["*"]` admits all groups in that scope. To keep a fixed set of groups, repeat the prompt on each one. `direct["*"]` applies only to DMs already admitted.

```json5
{
  channels: {
    whatsapp: {
      // Used by accounts that do not define their own maps.
      groups: { "*": { systemPrompt: "Default prompt for all groups." } },
      direct: { "*": { systemPrompt: "Default prompt for all direct chats." } },
      accounts: {
        work: {
          // Replaces the root groups map; only this group is admitted.
          groups: {
            "120363406415684625@g.us": {
              requireMention: false,
              systemPrompt: "Focus on project management.",
            },
          },
        },
      },
    },
  },
}
```

## Configuration reference pointers

See the [WhatsApp configuration reference](/gateway/config-channels#whatsapp) for every field. Fields not covered above:

- `accounts.<id>.enabled`, `accounts.<id>.authDir`, and `enabled`
- `messages.inbound.debounceMs` and `messages.inbound.byChannel.whatsapp` for inbound batching
- `dmHistoryLimit` and the per-DM override `dms.<id>.historyLimit`

## Related

- [Pairing](/channels/pairing)
- [Groups](/channels/groups)
- [Security](/gateway/security)
- [Channel routing](/channels/channel-routing)
- [Reactions](/tools/reactions)
- [Multi-agent routing](/concepts/multi-agent)
- [Troubleshooting](/channels/troubleshooting)
