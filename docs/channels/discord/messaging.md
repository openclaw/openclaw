---
summary: "Runtime model, reply tags, link previews, live stream previews, ack reactions, and mention aliases"
read_when:
  - Understanding how Discord messages flow through the gateway
  - Tuning reply threading, acknowledgements, or outbound mentions
title: "Discord message behavior"
sidebarTitle: "Message behavior"
---

How inbound and outbound Discord messages are routed, formatted, acknowledged, and previewed.

## Runtime model

- Gateway owns the Discord connection.
- Replies to Discord messages go back to Discord.
- Bot replies and thread-bound persona replies share Markdown formatting, including CommonMark bold and configured table conversion.
- Both delivery paths reapply caller-supplied character limits after formatting and mention expansion.
- Forwarded message snapshots reach the agent together with any accompanying caption. Forwarded text is not treated as a typed command; command classification uses only the sender’s own message text.
- Discord guild/channel metadata is added to the model prompt as untrusted context, not as a user-visible reply prefix. If a model copies that envelope back, OpenClaw strips the copied metadata from outbound replies and from future replay context.
- By default (`session.dmScope=main`), direct chats share the agent main session (`agent:main:main`).
- Guild channels are isolated session keys (`agent:<agentId>:discord:channel:<channelId>`).
- Group DMs are ignored by default (`channels.discord.dm.groupEnabled=false`).
- Native slash commands run in isolated command sessions (`agent:<agentId>:discord:slash:<userId>`), while still carrying `CommandTargetSessionKey` to the routed conversation session.
- Text-only cron/heartbeat announce delivery to Discord collapses to the final assistant-visible answer, sent once. Media and structured component payloads remain multi-message when the agent emits multiple deliverable payloads.
- A send response without a Discord message ID stays unconfirmed. Queued delivery records the missing identity for recovery instead of reporting success or immediately sending a duplicate; inspect delivery warnings with `openclaw health --verbose`.

Messages in the same channel continue reaching the [reply queue](/concepts/queue) while an earlier message waits for its turn. Discord messages use durable ingress admission, so `collect` keeps queued messages as separate followup turns, like `followup`. This prevents one message from committing before another rejects a combined turn. Deferring a message preserves its durable recovery state.

If the bot creates a thread on the message it is answering, its automatic reply goes into that thread, even when the request was queued.

During recovery, native bot mentions sent within the last 15 minutes take priority
over other pending messages. An active claim or retry backoff can still delay them.
Ambient messages remain queued and pass through normal preflight and history recording.

## Message behavior

<AccordionGroup>
  <Accordion title="Introductions when joining a server">
    When the bot joins an allowed Discord server, OpenClaw posts one room-specific introduction. It prefers the server's system channel when the bot can view and send messages there; otherwise, it uses the first text channel with both **View Channel** and **Send Messages** permissions. If no eligible channel exists, no introduction is sent.

    Introductions use the channel name and topic, plus recent messages when available. Reading earlier messages also requires **Read Message History**; when that permission is missing, OpenClaw still introduces itself using channel metadata instead of failing.

    Introductions are enabled by default, apply only to newly joined servers, and never run in direct messages. Set `channels.discord.joinIntro: false` to disable them, or set `channels.discord.accounts.<accountId>.joinIntro` to override one account. See [group join introductions](/channels#group-join-introductions) for the history limits, target-channel selection, once-per-room behavior, and untrusted-content handling.

  </Accordion>

  <Accordion title="Reply tags and native replies">
    Discord supports reply tags in agent output:

    - `[[reply_to_current]]`
    - `[[reply_to:<id>]]`

    Controlled by `channels.discord.replyToMode`:

    - `off` (default): no implicit reply threading; explicit `[[reply_to_*]]` tags are still honored
    - `first`: attaches the implicit native reply reference to the first outbound Discord message of the turn
    - `all`: attaches it to every outbound message
    - `batched`: when several inbound messages are debounced into one turn, only the first outbound message quotes the last message in that batch. This also applies when the answer is queued. Single-message turns get no implicit quote.

    Message IDs are surfaced in context/history so agents can target specific messages. Replies to bot messages, including automation alerts, retain the referenced text as untrusted context when context visibility allows it. The bot's own inbound events are still ignored, and referenced self-authored media is not downloaded again.
    Reply anchors use native Discord message IDs (snowflakes). Internal IDs, such as those of session-event turns, are not reply anchors; those replies post without a native reply reference.
    Native replies in bound threads use the bot identity and require the bot to have permission to send there. Ordinary bound-thread messages without a native reply retain the webhook persona. Chunked native reply receipts retain the reply target selected for each chunk.

  </Accordion>

  <Accordion title="Link previews">
    Discord generates rich link embeds for URLs by default. OpenClaw suppresses those generated embeds on outbound Discord messages by default, so agent-sent URLs stay plain links unless you opt in:

```json5
{
  channels: {
    discord: {
      suppressEmbeds: false,
    },
  },
}
```

    Set `channels.discord.accounts.<id>.suppressEmbeds` to override one account. Agent message-tool sends can also pass `suppressEmbeds: false` for a single message. Explicit Discord `embeds` payloads are not suppressed by the default link-preview setting.

  </Accordion>

  <Accordion title="Live stream preview">
    OpenClaw can stream draft replies by sending a temporary message and editing it as text arrives. Discord preview streaming defaults to `progress`, which keeps one editable work message without tool rows. Set `channels.discord.streaming.mode` to `partial` or `block` to preview answer text, or `off` to disable previews. `streamMode` is a legacy alias; run `openclaw doctor --fix` to rewrite persisted config to the current nested `streaming` format.

```json5
{
  channels: {
    discord: {
      streaming: {
        mode: "progress",
        progress: {
          maxLines: 8,
          maxLineChars: 120,
          toolProgress: false,
          commentary: false,
        },
      },
    },
  },
}
```

    - `off` disables Discord preview edits.
    - `partial` edits a single preview message as tokens arrive.
    - `block` emits draft-sized chunks; tune size and breakpoints with `streaming.preview.chunk` (`minChars`, `maxChars`, `breakPreference`), clamped to `textChunkLimit`. An explicit non-`off` preview mode overrides inherited `agents.defaults.blockStreamingDefault: "on"`; explicit `streaming.block.enabled: true` overrides the preview. If a turn cannot use previews, inherited block delivery still applies.
    - `progress` keeps one editable status draft until final delivery. By default it is quiet: the agent's latest preamble or narration as a status headline, 💬 commentary and 🧠 reasoning when they stream, ✅ / ▸ / ▢ plan steps, and any approval request. Ordinary tool calls and delegated-task lifecycle events do not add rows unless `streaming.progress.toolProgress` is enabled.
    - Media, error, and explicit-reply finals cancel pending preview edits.
    - `streaming.progress.toolProgress: true` adds the rolling tool log underneath the headline: rows such as `🛠️ Exec: running` or `📖 Read from notes.txt` (default `false`). Each tool row starts with a text glyph for its tool. `streaming.preview.toolProgress` controls tool rows in `partial` and `block` modes, where they default to `true`.
    - `streaming.progress.commentary` (default `false`) opts into raw assistant commentary in the temporary progress draft. The default preamble/narration status line is independent of this option. Commentary is cleaned before display, stays transient, and does not change final answer delivery.
    - `streaming.progress.maxLineChars` controls the per-line progress preview budget. Prose is shortened on word boundaries; command and path details keep useful suffixes.
    - `streaming.preview.commandText` / `streaming.progress.commandText` controls command/exec detail in compact progress lines: `status` (default, tool label only) or `raw` (explicit command text).

    Show the rolling tool log while hiding raw command/exec text:

    ```json
    {
      "channels": {
        "discord": {
          "streaming": {
            "mode": "progress",
            "progress": {
              "toolProgress": true,
              "commandText": "status"
            }
          }
        }
      }
    }
    ```

    Preview streaming is text-only; media replies fall back to normal delivery.

  </Accordion>

  <Accordion title="Ack reactions">
    Status reactions keep the acknowledgement stable throughout work. They do not add per-tool emoji, inactivity warnings, or a success flash. Actual failures retain the error reaction lifecycle.

    `ackReaction` sends an acknowledgement emoji while OpenClaw processes an inbound message.

    Resolution order:

    - `channels.discord.accounts.<accountId>.ackReaction`
    - `channels.discord.ackReaction`
    - `messages.ackReaction`
    - agent identity emoji fallback (`agents.entries.*.identity.emoji`, else "👀")

    Notes:

    - Discord accepts unicode emoji or custom emoji names.
    - Use `""` to disable the reaction for a channel or account.

    **Scope (`messages.ackReactionScope`):**

    Values: `"all"` (DMs + groups, including ambient room events), `"direct"` (DMs only), `"group-all"` (every group message except ambient room events, no DMs), `"group-mentions"` (groups when the bot is mentioned; **no DMs**, default), `"off"` / `"none"` (disabled).

    <Note>
    The default scope (`"group-mentions"`) does not fire ack reactions in direct messages or ambient room events. To get an ack reaction on inbound Discord DMs and quiet room events, set `messages.ackReactionScope` to `"all"`.
    </Note>

  </Accordion>

  <Accordion title="Outbound mention aliases">
    Use `mentionAliases` when agents need to mention known Discord users by handle. Keys are handles without the leading `@`; values are Discord user IDs. Unknown handles, `@everyone`, `@here`, and mentions inside URLs, email addresses, or Markdown backtick code spans and fences are left unchanged.

    Ambiguous cached names and unmatched discriminator tags stay as text instead of pinging a guessed user. Use an explicit `<@userId>` mention or a configured `mentionAliases` entry to select the intended person.

    Trailing punctuation (`.`, `,`, `!`, `?`, `:`, `;`, `)`) is preserved after known mentions, including dotted handles such as `@alice.dev.`. The longest known handle takes precedence over treating its trailing periods as punctuation.

```json5
{
  channels: {
    discord: {
      mentionAliases: {
        SupportLead: "123456789012345678",
      },
      accounts: {
        ops: {
          mentionAliases: {
            OpsLead: "234567890123456789",
          },
        },
      },
    },
  },
}
```

  </Accordion>
</AccordionGroup>

## Receive OpenClaw notifications

OpenClaw can send its [inbox notifications](/web/notifications#receive-notifications-in-chat-apps) (agent finished, questions, approval requests, mentions, OpenClaw ID owner alerts) as Discord direct messages from your bot. Notifications only ever go to your DM with the bot, never to a server channel or thread.

1. **Share a server with the bot.** Discord only lets a bot message people who are in a server with it and allow direct messages from that server's members (**Server settings → Privacy settings → Direct Messages**, on by default).
2. **Link your Discord account to your profile.** Any of these works:
   - An administrator approves your [DM pairing request](/channels/pairing) in the Control UI and chooses **Link to person** for you.
   - Once the bot accepts your direct messages (an approved pairing request or a DM allowlist entry), open **Profile → Channel accounts** in the Control UI, choose **Connect** for the Discord bot account, and send the bot the `link` code it shows, for example `link ABCD-EFGH`. Send the code on its own, in a DM with the bot. Under `dmPolicy: "pairing"`, a sender the bot doesn't accept yet gets a pairing code instead, and the `link` code is not read.
   - An administrator links your numeric Discord user ID to your profile. Link the numeric ID (with Developer Mode on, right-click your name and choose **Copy User ID**), not your username: bots can't open a DM by username.
3. **Turn the account on** in **Settings → Notifications → Chat apps**. A linked account stays off until you do.

Each Discord bot account is linked and switched on separately. In a multi-account setup, notifications for an account come from that account's bot, so share a server with that bot too.

Messages arrive as message components with a bold title that links into the Control UI. A reply that the agent already sent to this DM does not also arrive as a notification here.

If Discord refuses a notification, nothing retries it. **Settings → Notifications → Chat apps** shows why next to the account, such as no shared server or direct messages turned off, until a later notification gets through. See [A chat app account says Not delivered](/web/notifications#a-chat-app-account-says-not-delivered).
