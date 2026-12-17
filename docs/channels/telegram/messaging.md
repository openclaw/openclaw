---
summary: "Telegram message flow, stream previews, commands, forum topics, rich messages, buttons, approvals, media, reactions, and error replies"
read_when:
  - Understanding how Telegram messages flow through the gateway
  - Tuning live previews, tool-progress lines, or reply threading
  - Routing a forum topic to its own agent or binding an ACP session to a topic
  - Sending buttons, rich blocks, widgets, media, or stickers from an agent
  - Approving exec requests from inside Telegram
  - Waking an agent on a Telegram reaction or stopping error replies in a chat
title: "Telegram message behavior"
sidebarTitle: "Message behavior"
---

How inbound and outbound Telegram messages are routed, previewed, formatted, and delivered.

## Runtime behavior

- Telegram message handling runs inside the gateway process.
- Replies to Telegram messages go back to Telegram (the model does not pick channels).
- If a DM is queued behind a busy reply, you can edit its text or caption; the agent uses the latest edit it has received when it starts preparing that input. Replacing the attachment keeps the original file and caption. Later edits do not restart the reply. Commands, albums, and messages combined into one turn keep their original text.
- Inbound messages normalize into the shared channel envelope with reply metadata, media placeholders, and reply-chain context for replies the gateway has observed.
- Dice rolls fold into the message body as a one-line marker (`[Dice 🎲 = 4]`). In a mention-required group, a bare roll is unmentioned and goes to the group history window when one is configured (`historyLimit: 0` disables it). A roll sent as a reply to the bot counts as an implicit mention.
- Group sessions are isolated by group ID. Forum topics append `:topic:<threadId>`.
- When the bot joins an allowed group or supergroup, it posts one introduction based on the group title, description, and pinned message. The Bot API cannot read messages from before the bot joined, so introductions never claim prior chat history. Introductions are on by default, never run in private chats, and can be disabled with `channels.telegram.joinIntro: false` or per account with `channels.telegram.accounts.<accountId>.joinIntro`. See [group join introductions](/channels#group-join-introductions).
- DM messages can carry `message_thread_id`; OpenClaw preserves it for replies. DM topic sessions split only when Telegram `getMe` reports `has_topics_enabled: true` (BotFather threaded mode); otherwise DMs stay on the flat session. The retired `channels.telegram.dm.threadReplies` and `channels.telegram.direct.<chatId>.threadReplies` keys are removed by `openclaw doctor --fix`.
- Updates are processed in order for each chat and topic.
- Only one poller can use a bot token at a time. Persistent `getUpdates` 409 conflicts mean another OpenClaw gateway, script, or external poller uses the same token.
- The polling watchdog restarts after 120 seconds without completed `getUpdates` liveness.
- Telegram Bot API has no read-receipt support (`sendReadReceipts` does not apply).

Context restored from the session transcript includes confirmed final replies sent with the `message` tool, but not progress updates.

Changes to `replyToMode`, `streaming`, and `textChunkLimit` apply to the next assembled turn without reconnecting Telegram, including account overrides. Active turns keep their captured delivery settings.

## Inbound text batching

Telegram batches rapid text messages from the same sender into one agent turn by default. Ordinary text waits for a 300ms quiet window; a non-forwarded message of at least 4000 characters allows up to 1500ms for likely long-paste continuations.

- Short and long text share one batch, so a short introduction, long paste, and short follow-up can arrive as one turn. Message IDs do not need to be consecutive.
- Batches stay isolated by bot account, sender, chat, and topic. Reply metadata and source message IDs are preserved.
- `messages.inbound.byChannel.telegram` overrides `messages.inbound.debounceMs`, which overrides the 300ms ordinary-text default. An explicit `0` disables ordinary burst batching but keeps automatic long-paste assembly.
- Control commands bypass batching and dispatch immediately. Stop/abort commands cancel pending text for their target conversation.
- Forwarded messages use a separate 1-second collection window, because Telegram delivers each message of a multi-forward as its own update. A single forward therefore starts its turn about one second after it arrives. Forwards cannot overtake earlier text from the same sender; collection is bounded by the 5-second batch deadline.
- Forwarded text reaches the agent as ordinary content: slash commands and directives inside a forward or forward burst are not run.

Inbound photo albums use a 500ms quiet window, bounded to 20 seconds from the first buffered member.

Ordinary text batches are bounded to 12 messages and 50,000 characters. Their collection deadline is 7.5 seconds from the first message, or the configured quiet window if longer. Messages arriving after a batch flushes cannot join it, and Telegram does not guarantee that every paste fragment arrives together. See [Inbound debouncing](/concepts/messages#inbound-debouncing) for hot-reload behavior.

## Message behavior

<AccordionGroup>
  <Accordion title="Live stream preview (message edits)">
    OpenClaw streams partial replies in real time in direct chats, groups, and topics: send a preview message, then `editMessageText` repeatedly, finalizing in place.

    - `channels.telegram.streaming` is `off | partial | block | progress` (default: `progress`); set `mode: "partial"` to stream answer text into the preview instead of a status draft
    - short initial answer previews are debounced, then materialized after a bounded delay if the run is still active
    - `progress` keeps one editable status draft, shows the stable status label when answer activity arrives before tool progress, clears it at completion, and sends the final answer as a normal message. Status drafts are sent silently; final replies keep their usual notification behavior. By default the draft shows only the status headline, commentary, plan milestones, and approval requests. Intermediate tool failures and nonzero command exits are hidden; terminal task errors still use normal error delivery. `streaming.progress.toolProgress: true` adds the rolling tool log, including tool failures.
    - `streaming.preview.toolProgress` controls whether tool/progress updates reuse the same edited preview message in `partial` and `block` modes (default: `true` when preview streaming is active)
    - `streaming.preview.commandText` controls command/exec detail inside those lines: `status` (default, tool label only) or `raw` (explicit command text)
    - completed assistant preambles update the status headline by default; a new preamble keeps the previous readable status until it finishes
    - `streaming.progress.commentary` (default: `false`) shows those preambles as interleaved commentary rows instead of a headline; commentary remains visible beside plan steps
    - successful background-process polls and internal waits stay out of the progress log; failures still follow the selected tool-progress policy, and `/verbose` retains diagnostic summaries
    - legacy `channels.telegram.streamMode`, boolean `streaming` values, and retired native draft preview keys are migrated by `openclaw doctor --fix`

    Tool-progress lines are the short status updates shown while tools run (command execution, file reads, planning updates, patch summaries, Codex preamble/commentary in app-server mode). `partial` and `block` previews show them by default; the `progress` draft shows them only with `streaming.progress.toolProgress: true`. Compaction status follows the same settings and appears as soon as compaction starts.

    In the rolling log, each tool row shows its tool icon, a bold operation label, and context separated by `·`. Running and failed states show as italic status text; completed operations omit the status word. These statuses describe the operation, not whether the overall task is verified.

    In default `progress` mode, `/verbose on` sends separate tool summaries and `/verbose full` also sends completed tool output. An explicit `toolProgress: false` wins over `/verbose`; `streaming.mode: "off"` also suppresses these diagnostics.

    Native questions keep their buttons and stay visible when a progress update is retired at the same time.

    Keep answer-preview edits but hide tool-progress lines:

    ```json
    {
      "channels": {
        "telegram": {
          "streaming": {
            "mode": "partial",
            "preview": { "toolProgress": false }
          }
        }
      }
    }
    ```

    `progress` mode can show the tool log without editing the final answer into that message. Opt in with `toolProgress: true` and put the command-text policy under `streaming.progress`:

    ```json
    {
      "channels": {
        "telegram": {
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

    `streaming.mode: "off"` disables preview edits and suppresses generic tool/progress chatter instead of sending it as standalone status messages; approval prompts, media, and errors still route through normal final delivery.

    <Note>
      Selected quote replies are the exception. When `replyToMode` is `first`, `all`, or `batched` and the inbound message has selected quote text, OpenClaw sends the final answer through Telegram's native quote-reply path and skips draft previews for that turn. Current-message replies without selected quote text still stream; with reply threading enabled, their previews carry automatic quote excerpts. Set `replyToMode: "off"` when tool-progress visibility matters more than native quote replies. To keep native quote replies and hide tool-progress lines, use `streaming.progress.toolProgress: false` in `progress` mode or `streaming.preview.toolProgress: false` in `partial` and `block` modes.
    </Note>

    For text-only replies, short previews get the final edit in place; long finals that split into multiple messages reuse the preview as the first chunk and send only the remainder; progress-mode finals clear the status draft and use normal final delivery. If the final edit fails, OpenClaw falls back to normal final delivery and cleans up the stale preview. Replies with media always use normal final delivery.

    Preview streaming and block streaming are mutually exclusive. An explicit non-`off` preview mode overrides inherited `agents.defaults.blockStreamingDefault: "on"`; explicit `streaming.block.enabled: true` overrides the preview. For ordinary single-agent turns, when a reply-modifying plugin hook prevents previews, completed answer blocks use normal hooked delivery instead, unless block streaming is disabled globally with `agents.defaults.blockStreamingDefault: "off"` or for Telegram with `streaming.block.enabled: false`. Configured multi-agent group-thread turns keep the configured block delivery policy.

    Reasoning: `/reasoning stream` streams reasoning into the live preview while generating, then deletes the reasoning preview after final delivery (use `/reasoning on` to keep it visible). The final answer is sent without reasoning text.

  </Accordion>

  <Accordion title="Native commands and custom commands">
    Telegram's command menu is registered at startup with `setMyCommands`. `commands.native: "auto"` enables native commands for Telegram.

    In groups, a trailing mention of the bot addresses a native command without becoming part of its arguments. For example, `/goal read me @your_bot` saves `read me`. Other mentions, mentions inside code, and mentions followed by more text remain part of the arguments.

    Add custom command menu entries:

```json5
{
  channels: {
    telegram: {
      customCommands: [
        { command: "backup", description: "Git backup" },
        { command: "generate", description: "Create an image" },
      ],
    },
  },
}
```

    Rules: names are normalized (strip leading `/`, lowercase); valid pattern `a-z`, `0-9`, `_`, length 1-32; custom commands cannot override native commands; conflicts/duplicates are skipped and logged.

    When Telegram menu limits require trimming, configured custom commands come first unless omitted per-skill entries are replaced by a leading `/skill` fallback.

    Custom commands are menu entries only — they do not auto-implement behavior. Plugin/skill commands can still work when typed even if not shown in the Telegram menu. If native commands are disabled, built-ins are removed; custom/plugin commands may still register if configured.

    Common setup failures:

    - `setMyCommands failed` with `BOT_COMMANDS_TOO_MUCH` after a trim retry means the menu still overflows; reduce plugin/skill/custom commands or disable `channels.telegram.commands.native`.
    - `apiRoot must be the Bot API root` means `channels.telegram.apiRoot` includes a full `/bot<TOKEN>` endpoint. Run `openclaw doctor --fix` to remove that suffix. Custom proxy paths remain supported.
    - `getMe returned 401` means Telegram rejected the configured bot token. Update `botToken`, `tokenFile`, or `TELEGRAM_BOT_TOKEN` (default account) with the current BotFather token; OpenClaw stops before polling.
    - `setMyCommands failed` with network/fetch errors usually means outbound DNS/HTTPS to `api.telegram.org` is blocked.

    ### Device pairing commands (`device-pair` plugin)

    When installed:

    1. `/pair` generates a setup code
    2. paste the code in the iOS app
    3. `/pair pending` lists pending requests (including role/scopes)
    4. approve: `/pair approve <requestId>`, `/pair approve` (only pending request), or `/pair approve latest`

    If a device retries with changed auth details (role, scopes, public key), the previous pending request is superseded with a new `requestId`; re-run `/pair pending` before approving.

    More detail: [Pairing](/channels/pairing#pair-via-telegram).

  </Accordion>

  <Accordion title="Reply threading tags">
    Explicit reply threading tags in generated output:

    - `[[reply_to_current]]` — replies to the triggering message
    - `[[reply_to:<id>]]` — replies to a specific message ID

    `channels.telegram.replyToMode`: `off` (default), `first`, `all`.

    With `first`, message-tool sends share one implicit reply target per turn; each admitted queued follow-up starts with a fresh target. Explicit replies are still honored. Final answers and streaming previews keep their own reply-target tracking.

    When reply threading is enabled and the original text/caption is available, OpenClaw adds a native quote excerpt automatically. Telegram caps native quote text at 1024 UTF-16 code units; longer messages are quoted from the start and fall back to a plain reply if Telegram rejects the quote.

    With `all`, if you quote selected text from another person’s message and send `/followup` while a turn is running, the queued answer replies to that selection rather than to the `/followup` command.

    `off` disables implicit reply threading only; explicit `[[reply_to_*]]` tags are still honored.

    In partial streaming mode, a final reply that targets a different message replaces the preview instead of editing it in place, because Telegram edits cannot change a message's reply target.

  </Accordion>

  <Accordion title="Ack reactions">
    `ackReaction` sends an acknowledgement emoji while OpenClaw processes an inbound message. `messages.ackReactionScope` decides *when* it is sent.

    **Emoji resolution order:**

    - `channels.telegram.accounts.<accountId>.ackReaction`
    - `channels.telegram.ackReaction`
    - `messages.ackReaction`
    - agent identity emoji fallback (`agents.entries.*.identity.emoji`, else "👀")

    Telegram expects a unicode emoji (for example "👀"); use `""` to disable the reaction for a channel or account.

    **Scope (`messages.ackReactionScope`, default `"group-mentions"`; no Telegram-account or Telegram-channel override):**

    `all` (DMs + groups, including ambient room events), `direct` (DMs only), `group-all` (every group message except ambient room events, no DMs), `group-mentions` (groups when the bot is mentioned; **no DMs** — default), `off` / `none` (disabled).

    <Note>
    The default scope (`group-mentions`) does not fire ack reactions in DMs or ambient room events. Use `direct` or `all` for DMs; only `all` acknowledges ambient room events. Changes follow [hot reload](/gateway/configuration/hot-reload) and apply to subsequent messages.
    </Note>

  </Accordion>

  <a id="retained-group-history" />

  <Accordion title="Retained group history">
    Telegram groups and forum topics use a recent automatic context window plus explicit history reads. With `requireMention: true`, permitted unmentioned messages are recorded without starting agent turns. A later addressed turn receives recent context, and the agent can use `message(action="read")` when it needs earlier discussion.

    - `channels.telegram.historyLimit` or `messages.groupChat.historyLimit` caps the automatic observed-message window (default 50, hard ceiling 200). `0` disables automatic history injection, not recording or explicit reads. The JSON integer maximum (`9007199254740991`) selects the 50-message default.
    - Automatic context examines a bounded recent slice before applying topic and sender permissions, so a busy group can supply fewer messages than configured. The agent can page farther back with explicit history reads.
    - History reads stay within the authorized account, chat, and topic, and use Telegram message IDs for references and paging. Omitting a topic does not expand a topic-scoped read to the whole group.
    - Agent reads default to 50 messages per page, up to 100. Use `before` with the returned `oldestMessageId` to read older messages, `after` to read newer messages, or `messageId` for an exact reference. Reads require the agent's authenticated current group/topic; they do not fetch Telegram server history.
    - `/new` and `/reset` reset automatic session context, not the retained conversation.
    - Retained group messages survive Gateway restarts and are not evicted by message count. Direct-message cache stays bounded.
    - History contains only messages OpenClaw received and was permitted to record. It cannot recover messages Telegram did not deliver or messages from before the bot joined. Media references do not guarantee that attachment bytes remain available indefinitely.

    No separate observation setting is needed. Keep Telegram [group visibility](/channels/telegram/setup#privacy-mode-and-group-visibility) enabled so the bot receives ordinary messages. Enabling history does not change explicit `requireMention: false` activation.

    <Warning>
    Do not run older OpenClaw releases against expanded retained history. Downgrading requires a compatible pre-update backup.
    </Warning>

  </Accordion>

  <Accordion title="DM topic auto-naming">
    For private chats with bot topics enabled, OpenClaw can generate a topic name from the first eligible non-command message. `channels.telegram.autoTopicLabel` is enabled by default; it does not rename group forum topics.

    - `false` disables automatic naming.
    - `true` uses the built-in naming prompt.
    - `{ enabled: false }` also disables naming; `{ prompt: "..." }` enables it with a custom prompt.

    Account settings use `channels.telegram.accounts.<accountId>.autoTopicLabel`. A per-chat `direct.<chatId>.autoTopicLabel` setting overrides the account setting. For example, disable naming by default and enable it for one DM:

```json5
{
  channels: {
    telegram: {
      autoTopicLabel: false,
      direct: {
        "123456789": {
          autoTopicLabel: { prompt: "Name this topic in 2-4 words, without emoji." },
        },
      },
    },
  },
}
```

    Naming runs in the background without delaying reply delivery. An empty result or a naming failure leaves the topic name unchanged.

  </Accordion>

  <Accordion title="Limits and CLI targets">
    - `channels.telegram.textChunkLimit` default 4000; `streaming.chunkMode="newline"` prefers paragraph boundaries (blank lines) before length splitting.
    - `channels.telegram.mediaMaxMb` caps inbound and outbound media size. When it is not set, outbound media uses 100 MB and downloads use the cloud Bot API's 20 MB `getFile` limit, or 100 MB with a custom `apiRoot`. `agents.defaults.mediaMaxMb` also applies to downloads. On the cloud Bot API, a value above 20 MB does not raise the download limit.
    - Inbound albums in one chat or topic reach the agent in arrival order.
    - When an inbound attachment cannot be downloaded and the message proceeds to the agent, its body includes a `[media unavailable: ...]` notice. Oversize notices include the effective size limit; partial albums include the failed and total attachment counts. This also applies to admitted channel posts.
    - Replies to downloaded media keep the saved attachment kind and MIME type. An image sent as a file reaches the agent as an image; genuine documents stay documents. Selected quote text is preserved.
    - Reply/quote/forward context normalizes into one conversation context window when the gateway has observed the parent messages. Telegram includes only one shallow `reply_to_message` per update, so older chains are limited to that payload.
    - Telegram allowlists primarily gate who can trigger the agent, not a full supplemental-context redaction boundary.
    - DM history: `channels.telegram.dmHistoryLimit`, `channels.telegram.dms["<user_id>"].historyLimit`. Automatic observed-DM context defaults to 10 messages and is capped at 200; `0` disables that extra context, and the JSON integer maximum selects the default.
    - These channel/account/DM fields also control embedded session transcript trimming in **user turns**, not observed messages. That limiter treats `0` as no trimming.

    CLI and message-tool send targets accept a numeric chat ID, username, or forum topic target:

```bash
openclaw message send --channel telegram --target 123456789 --message "hi"
openclaw message send --channel telegram --target @name --message "hi"
openclaw message send --channel telegram --target -1001234567890:topic:42 --message "hi topic"
```

    Polls use `openclaw message poll` and support forum topics:

```bash
openclaw message poll --channel telegram --target 123456789 \
  --poll-question "Ship it?" --poll-option "Yes" --poll-option "No"
openclaw message poll --channel telegram --target -1001234567890:topic:42 \
  --poll-question "Pick a time" --poll-option "10am" --poll-option "2pm" \
  --poll-duration-seconds 300 --poll-public
```

    Telegram-only poll flags: `--poll-duration-seconds` (5-604800; up to seven days), `--poll-anonymous`, `--poll-public`, `--thread-id` (or a `:topic:` target). `--poll-option` repeats 2-12 times (Telegram's option cap).

    Telegram send also supports `--presentation` with `buttons` blocks for inline keyboards (when `channels.telegram.capabilities.inlineButtons` allows it), `--pin` or `--delivery '{"pin":true}'` to request pinned delivery when the bot can pin in that chat, and `--force-document` to send outbound images, GIFs, and videos as documents instead of compressed/animated/video uploads.

    Message-tool sends accept `effectId` (alias `effect`) for Telegram message effects: a numeric Bot API `message_effect_id`. The effect applies once per send, on its first message (for location sends, on the location itself). Effects are forwarded only for known private chats; other targets and non-numeric effect names send without an effect.

    Action gating: `channels.telegram.actions.sendMessage=false` disables all outbound messages including polls; `channels.telegram.actions.poll=false` disables poll creation while leaving regular sends enabled.

  </Accordion>
</AccordionGroup>

## Forum topics and sessions

<AccordionGroup>
  <Accordion title="Forum topics and thread behavior">
    Forum supergroups: topic session keys append `:topic:<threadId>`; replies and typing target the topic thread; topic config path is `channels.telegram.groups.<chatId>.topics.<threadId>`.

    Topic IDs must be positive integers. OpenClaw rejects topic `0` in delivery targets and explicit thread options.

    The General topic (`threadId=1`) is a special case: message sends omit `message_thread_id` (Telegram rejects `sendMessage(...thread_id=1)` with "thread not found"), but typing actions still include it so the typing indicator appears.

    Topic entries inherit group settings unless overridden (`requireMention`, `requireMentionInBotThreads`, `allowFrom`, `skills`, `systemPrompt`, `enabled`, `groupPolicy`). `agentId` is topic-only and does not inherit from group defaults. `topics."*"` sets defaults for every topic in that group; exact topic IDs still win over `"*"`.

    **Per-topic agent routing**: each topic can route to a different agent via `agentId` in the topic config, giving it its own workspace, memory, and session:

    ```json5
    {
      channels: {
        telegram: {
          groups: {
            "-1001234567890": {
              topics: {
                "1": { agentId: "main" },      // General topic -> main agent
                "3": { agentId: "zu" },        // Dev topic -> zu agent
                "5": { agentId: "coder" }      // Code review -> coder agent
              }
            }
          }
        }
      }
    }
    ```

    Each topic then has its own session key, for example `agent:zu:telegram:group:-1001234567890:topic:3`.

    **Persistent ACP topic binding**: forum topics can pin ACP harness sessions through top-level typed bindings (`bindings[]` with `type: "acp"`, `match.channel: "telegram"`, `peer.kind: "group"`, and a topic-qualified id like `-1001234567890:topic:42`). This applies to forum topics in groups/supergroups. See [ACP Agents](/tools/acp-agents).

    **Thread-bound ACP spawn from chat**: `/acp spawn <agent> --thread here|auto` binds the current topic to a new ACP session; follow-ups route there directly, and OpenClaw pins the spawn confirmation in-topic. Controlled by `session.threadBindings.spawnSessions` (default: `true`).

    Bindings to ordinary OpenClaw sessions keep their target after reload or restart. Idle and maximum-age expiry still apply. Disabling `threadBindings.enabled` globally, for Telegram, or for one account leaves ordinary Telegram messages working.

    Template context exposes `MessageThreadId` and `IsForum`. DM chats with `message_thread_id` use thread-aware session keys when Telegram reports topics enabled; native private-topic messages and title updates also establish topic scope.

    Private-topic creation and rename events update the session name in the Control UI without starting an agent turn. A manually chosen session label keeps priority over the native topic name. Renaming an unmessaged topic does not create a session.

    Some Telegram clients create a DM topic in threaded mode but deliver the user's first message to the root chat. When the same user's root message arrives within 3 seconds of a topic they created, OpenClaw treats it as the first message of that topic, so the session and the reply land in the topic. Topics created by the bot and group chats are not affected.

  </Accordion>
</AccordionGroup>

### Bot-created forum topics

Set `requireMentionInBotThreads` on a group or topic to override mention gating only in forum topics created by the receiving bot. `false` allows unmentioned messages to start turns there; `true` requires a mention, including for replies to the bot. Omission keeps the ordinary mention policy. A topic setting wins over the selected group setting. The same paths are available under `channels.telegram.accounts.<accountId>.groups`.

OpenClaw records the creator from an observed `forum_topic_created` service message or from a successful topic creation by the bot. Ownership is specific to that bot: another bot's topic or a human-created topic keeps its ordinary mention policy. Replying in a topic does not make the bot its creator.

OpenClaw remembers ownership for up to 2,048 recently used topics. Topics created before OpenClaw observed them, or evicted from that cache, keep the ordinary mention policy, because Telegram has no topic-owner lookup. This setting does not change DM topics, authorization, group silence policy, or visible-reply policy. See [Mention behavior](/channels/telegram/access-control#access-control-and-activation).

## Rich messages and approvals

<AccordionGroup>
  <Accordion title="Rich message formatting">
    Outbound text uses standard Telegram HTML messages by default, readable across current clients: bold, italic, links, code, spoilers, quotes — not Bot API 10.3 rich-only blocks (native tables, details, rich media, formulas). Fenced code keeps its literal content and spacing.

    Opt into Bot API 10.3 rich messages:

```json5
{
  channels: {
    telegram: {
      richMessages: true,
    },
  },
}
```

    When enabled, every agent turn delivered to this bot/account (replies, heartbeats, cron announces, and subagent announces) is told rich messages are available, with the supported Markdown + HTML-island authoring contract. Markdown renders as typed Bot API 10.3 rich blocks (headings, tables, details, checklists, rich media, formulas, maps, collages). Media captions still use Telegram HTML captions, capped at 1024 characters.

    Rich body text preserves parsed Markdown spaces and newlines. Entities decode once: `&amp;` displays `&`, while `\&amp;` and `&amp;amp;` display literal `&amp;`. Escaped tags such as `&lt;b&gt;` stay visible text. Unsupported HTML stays visible without suppressing Markdown formatting inside it.

    Model text stays away from Telegram's rich-Markdown sigils, so currency like `$400-600K` is not parsed as math. Long rich text splits automatically across Telegram's limits. Tables over the 20-column limit fall back to a code block. A table followed by a quote, list, heading, code block, or paragraph stays a separate block; tables authored inside a quote or list stay inside that container.

    Default: off, for client compatibility — some current Desktop, Web, Android, and third-party clients render accepted rich messages as unsupported. Keep this off unless every client used with the bot can render them. `/status` shows whether the current session has rich messages on or off.

    With rich messages off, tight numbered Markdown lists keep indented bullet children attached to their parent. Caller-authored HTML escapes literal `<` characters, and a supported start tag without a matching end tag (such as `<b>` mentioned in prose) stays visible as text instead of making Telegram reject the message.

    Link previews are on by default. `channels.telegram.linkPreview: false` disables automatic entity detection for rich text. Bare URLs stay tappable, except URLs containing `&`, which stay plain; use a labeled Markdown link for those.

    `<tg-time unix="1647531900" format="wDT">22:45 tomorrow</tg-time>` becomes a native rich date-time shown in the reader's time zone and language: `r` relative, `w` weekday, `d`/`D` short/long date, `t`/`T` short/long time; without `format` the text shows as-is. `unix` is in seconds and must fit Telegram's 32-bit time (up to 2038-01-19). Telegram rejects dates more than about three years ahead, and such a message falls back to plain text. The tag text is the fallback for clients that cannot format the date, so formatting inside a valid tag is dropped. A tag with a missing or invalid `unix` or `format` is sent as its ordinary content.

  </Accordion>

  <Accordion title="Inline buttons">
    Configure inline keyboard scope, globally or per account:

```json5
{
  channels: {
    telegram: {
      capabilities: {
        inlineButtons: "allowlist",
      },
      accounts: {
        main: {
          capabilities: {
            inlineButtons: "allowlist",
          },
        },
      },
    },
  },
}
```

    Scopes: `off`, `dm`, `group`, `all`, `allowlist` (default). Legacy `capabilities: ["inlineButtons"]` maps to `"all"`. An account with `capabilities: []` inherits the channel capabilities. Use `capabilities: { inlineButtons: "off" }` to disable inline buttons explicitly.

    `ask_user` uses these native controls for one single-select question. Choices use one row each, and **Other…** opens Telegram's reply input.

    Availability follows the layered [tool policy](/gateway/config-tools/tool-policy). A Telegram account must be configured and enabled, the `message` tool must be allowed for the run, and `channels.telegram.actions.sendMessage` must not be disabled. For button-bearing sends, `inlineButtons: "off"` blocks the controls, while `"dm"` and `"group"` restrict the target chat type. Callback clicks are authorized separately by Telegram access policy; `"allowlist"` applies the configured sender authorization.

    Shared `message` tool example:

```json5
{
  action: "send",
  channel: "telegram",
  to: "123456789",
  message: "Choose an option:",
  presentation: {
    blocks: [
      {
        type: "buttons",
        buttons: [
          { label: "Yes", action: { type: "callback", value: "yes" }, style: "success" },
          { label: "No", action: { type: "callback", value: "no" }, style: "danger" },
          { label: "Cancel", action: { type: "callback", value: "cancel" } },
        ],
      },
    ],
  },
}
```

    Mini App button (private chats between a user and the bot only):

```json5
{
  action: "send",
  channel: "telegram",
  to: "123456789",
  message: "Open app:",
  presentation: {
    blocks: [
      {
        type: "buttons",
        buttons: [
          {
            label: "Launch",
            action: { type: "web-app", url: "https://example.com/app" },
          },
        ],
      },
    ],
  },
}
```

    Buttons with `disabled: true` never send a callback to the agent. With `richMessages` on, they render as Telegram disabled buttons. With `richMessages` off, the label moves to the message text instead, because older clients show a whole message containing a disabled button as unsupported.

    Callback values from `message` actions (send, edit, and replies) that no plugin interactive handler claims reach the agent as text: `callback_data: <value>`, including after a Gateway restart. A value that starts with `/` stays data and does not run as a command; use `action: { type: "command" }` for a command button. A callback value can be at most 62 UTF-8 bytes (Telegram's 64-byte `callback_data` limit minus 2 bytes OpenClaw uses). Other typed callback controls belong to the plugin that sent them; when no handler claims a tap, Telegram removes the controls and replies "This action is no longer available."

    Agent messages created from button clicks use the time OpenClaw received the click, not the original card's send time.

  </Accordion>

  <Accordion title="Telegram message actions for agents and automation">
    Actions:

    - `sendMessage` (`to`, `content`, optional `mediaUrl`, `replyToMessageId`, `messageThreadId`)
    - `react` (`chatId`, `messageId`, `emoji`)
    - `emoji-list` (optional `chatId`, `limit`)
    - `deleteMessage` (`chatId`, `messageId`)
    - `editMessage` (`chatId`, `messageId`, plus `content`, `caption`, or a button `presentation`)
    - `createForumTopic` (`chatId`, `name`, optional `iconColor`, `iconCustomEmojiId`)

    `editMessage` has no copy of the previous keyboard. To keep a known keyboard when editing text, send the new `content` with the complete `presentation`, including every button and its action. To update only the keyboard, send `chatId`, `messageId`, and the button `presentation`.

    Ergonomic aliases: `send`, `react`, `delete`, `edit`, `sticker`, `sticker-search`, `topic-create`.

    Gating: `channels.telegram.actions.sendMessage`, `poll`, `deleteMessage`, `reactions`, `editMessage`, `createForumTopic`, and `editForumTopic` are enabled by default; set one to `false` to disable it. Poll creation requires both `sendMessage` and `poll`. `sticker` is disabled by default and must be enabled explicitly. `reactions` controls both `react` and `emoji-list`. Sends use the config and secrets snapshot from the last startup or reload, so `SecretRef` values are not re-resolved per send.

    Use `emoji-list` to inspect reactions in the current trusted chat and account. Agents cannot inspect another chat; direct operators may provide a different `chatId`. `limit` defaults to and cannot exceed 100:

```json
{
  "ok": true,
  "emojis": [
    { "name": "👍", "identifier": "👍" },
    { "identifier": "5368324170671202286", "type": "custom_emoji" }
  ]
}
```

    Pass a Unicode identifier or numeric custom emoji identifier directly to `react`. Chats without reaction restrictions return the known standard Telegram reactions and a `note` explaining that all standard reactions are allowed. When Telegram rejects a reaction, the error includes a short sample of allowed reactions when the lookup succeeds.

    Reaction removal semantics: [/tools/reactions](/tools/reactions).

  </Accordion>

  <Accordion title="Exec approvals in Telegram">
    Telegram supports exec approvals in approver DMs and can optionally post prompts in the originating chat or topic. Approvers must be numeric Telegram user IDs.

    - `channels.telegram.execApprovals.enabled` (`"auto"` enables when at least one approver is resolvable)
    - `channels.telegram.execApprovals.approvers` (falls back to numeric owner IDs from `commands.ownerAllowFrom`)
    - `channels.telegram.execApprovals.target`: `dm` (default) | `channel` | `both`
    - `agentFilter`, `sessionFilter`

    `channels.telegram.allowFrom`, `groupAllowFrom`, and `defaultTo` control who can talk to the bot and where it sends normal replies — they do not make someone an exec approver. DM pairing approval sets `commands.ownerAllowFrom` only with the CLI's `--owner` flag or the Control UI's explicit owner checkbox, and only when no command owner exists yet. One-owner setups can then use that owner without duplicating IDs under `execApprovals.approvers`.

    If an already-approved sender lacks owner access, the refusal from an owner-only command shows the exact command to set `commands.ownerAllowFrom`. Do not reuse the consumed pairing code.

    Channel delivery shows the command text in the chat; only enable `channel` or `both` in trusted groups/topics. In a forum topic, the approval prompt and follow-up stay in that topic. Exec approvals expire after 30 minutes by default.

    Delegated OpenClaw change approvals return their final result to the requesting chat or topic, even when the approval card was sent to an approver DM.

    Inline approval buttons also require `channels.telegram.capabilities.inlineButtons` to allow the target surface (`dm`, `group`, or `all`). Approval IDs prefixed with `plugin:` resolve through plugin approvals; others resolve through exec approvals first.

    See [Exec approvals](/tools/exec-approvals).

  </Accordion>

  <Accordion title="Message widgets">
    Opt in to send `show_widget` as a [Telegram message widget](https://core.telegram.org/bots/widgets) (Bot API 10.4), a small interactive card inside a private chat with the bot:

```json5
{
  channels: {
    telegram: {
      widgets: true,
    },
  },
}
```

    Default: off, for client compatibility. Older Telegram clients cannot render widgets, so keep this off unless every client used with the bot is current. The setting also works per account (`channels.telegram.accounts.<id>.widgets`). `/status` shows whether widgets are on. While it is off, `show_widget` uses the normal widget surfaces and taps on earlier widgets are dropped. Private bot chat topics are supported, and widget requests return to the originating topic. Groups, channels, and channel direct-message topics always use the normal widget surfaces.

    - **No network.** Widgets run in Telegram's sandbox without CDNs, libraries, or remote images. The agent draws charts with inline SVG or canvas and inlines images as `data:` URLs.
    - **Limits.** 32 KB of HTML and 4 KB after compression. There are no text inputs; widgets use buttons.
    - **Trial run.** Before sending, OpenClaw runs the widget once in a sandbox and taps every enabled button. Script errors, endless loops, removed elements, unsupported CSS (`vh`, `sticky`, scrolling, `color-mix()`), network use, element and CSS-rule limits, and `request()` outside a tap go back to the agent to fix before the widget is sent. Approximate findings (more than 16 translucent or shadowed elements, `undefined`/`NaN` on screen) are passed to the agent as notes while the widget is still sent. Widgets that use web APIs the trial run does not model, such as `URL`, are sent unchecked.
    - **Taps.** A widget that calls `TelegramWidget.request(data)` reaches the agent as `widget_request: <data>`. The agent answers by calling `show_widget` with only the new `state` (at most 1,024 bytes), which updates the tapped widget in place. New widget code always sends a new message, and a typed message always starts a new one.
    - **Refused delivery.** The production Bot API can refuse widgets for ordinary bots, even in private chats, with `INPUT_MEDIA_WIDGET_NOT_ALLOWED`. The agent then gets the Telegram error and answers in plain text. The `widgets` setting stays as you set it.
    - **Rate limits.** Widget code cannot send `/` or `!` commands. Each widget gets at most 10 requests per minute, and the same request text reaches the agent once per minute.

  </Accordion>
</AccordionGroup>

## Media and attachments

<AccordionGroup>
  <Accordion title="Photo albums, audio, video, and stickers">
    ### Photo albums

    Send multiple image attachments in one `message` tool call. OpenClaw groups consecutive photos into Telegram albums of up to 10 images, in their original order. Automatic replies with multiple photos use the same grouping. A single photo, including a final remainder of one, is sent separately.

```json5
{
  action: "send",
  channel: "telegram",
  to: "123456789",
  message: "Trip photos",
  attachments: [
    { type: "image", media: "https://example.com/photo-1.jpg" },
    { type: "image", media: "https://example.com/photo-2.jpg" },
  ],
}
```

    The caption goes on the first photo. Text that exceeds the caption limit follows the album as a separate message. Photos sent as documents, other media types, and messages with inline buttons are sent separately.

    Media captions use Telegram HTML rather than rich message blocks. Rich lists become separate marker lines (including nested lists and checkboxes), and asides become blockquotes. Caption edits use the same rendering.

    ### Audio messages

    Telegram distinguishes voice notes from audio files. Default: audio-file behavior; tag `[[audio_as_voice]]` in the agent reply to force a voice-note send. Inbound voice-note transcripts reach the agent quoted under a machine-transcription label, with the same sender and authority as a typed message; mention detection uses the raw transcript so mention-gated voice messages keep working.

    When `ffprobe` is installed, OpenClaw includes the duration for OGG/Opus, MP3, and M4A uploads so Telegram can display it. If duration probing fails, the upload proceeds without duration metadata.

```json5
{
  action: "send",
  channel: "telegram",
  to: "123456789",
  media: "https://example.com/voice.ogg",
  asVoice: true,
}
```

    ### Video messages

    Telegram distinguishes video files from video notes. Video notes do not support captions; provided message text sends separately.

```json5
{
  action: "send",
  channel: "telegram",
  to: "123456789",
  media: "https://example.com/video.mp4",
  asVideoNote: true,
}
```

    ### Locations and venues

    Use the `send` action with one standalone `location` object. Coordinates send a native pin; adding both `name` and `address` sends a native venue card. Location sends cannot be combined with message text or media.

```json5
{
  action: "send",
  channel: "telegram",
  to: "123456789",
  location: {
    latitude: 48.858844,
    longitude: 2.294351,
    accuracy: 12,
    name: "Eiffel Tower",
    address: "Champ de Mars, Paris",
  },
}
```

    ### Stickers

    Inbound: static WEBP is downloaded and processed (placeholder `<media:sticker>`). When sticker media is unavailable, including animated TGS and video WEBM, OpenClaw uses the sticker's emoji as the message text, or `<media:sticker>` if there is no emoji. Cached descriptions take precedence over this fallback.

    Sticker context fields: `Sticker.emoji`, `Sticker.setName`, `Sticker.fileId`, `Sticker.fileUniqueId`, `Sticker.cachedDescription`. Descriptions are cached to reduce repeated vision calls.

    Sticker descriptions use `agents.defaults.imageModel` before automatic image-model selection. The description uses one selected model and does not try the configured fallback list. A failed description is not cached; general media analysis can still run separately with its normal fallback handling.

    Enable sticker actions:

```json5
{
  channels: {
    telegram: {
      actions: {
        sticker: true,
      },
    },
  },
}
```

    Send:

```json5
{
  action: "sticker",
  channel: "telegram",
  to: "123456789",
  fileId: "CAACAgIAAxkBAAI...",
}
```

    Search cached stickers:

```json5
{
  action: "sticker-search",
  channel: "telegram",
  query: "cat waving",
  limit: 5,
}
```

  </Accordion>
</AccordionGroup>

### Inbound attachments that fail to download

A message's attachments (all photos of an album, all items of a forwarded burst) share two minutes for Telegram's `getFile` lookups and downloads, and replied-to media gets two more. If an attachment fails or runs out of time, OpenClaw still delivers the message: the agent sees the text with `[media unavailable: download failed]`, and the chat gets "⚠️ Failed to download media. Please try again." Later messages in the same chat or topic are not held behind the failed attachment, and the other photos of an album still arrive. A message interrupted by a Gateway shutdown is replayed after restart.

## Events and operations

<AccordionGroup>
  <Accordion title="Reaction notifications">
    Telegram reactions arrive as `message_reaction` updates, separate from message payloads. When enabled, OpenClaw enqueues system events like `Telegram reaction added: 👍 by Alice (@alice) on msg 42`. Custom emoji are reported as `custom emoji <id>`; paid reactions are ignored.

    | Key                                       | Values                                  | Default   |
    | ----------------------------------------- | --------------------------------------- | --------- |
    | `channels.telegram.reactionNotifications` | `off`, `own`, `all`                     | `own`     |
    | `channels.telegram.reactionLevel`         | `off`, `ack`, `minimal`, `extensive`    | `minimal` |

    `own` means user reactions to bot-sent messages only (best-effort). Reaction events respect Telegram access controls (`dmPolicy`, `allowFrom`, `groupPolicy`, `groupAllowFrom`); unauthorized senders are dropped.

    Telegram does not provide topic metadata in reaction updates. Ordinary non-forum groups stay chat-scoped. Forum, channel Direct Messages, and private-chat topic reactions recover the originating topic from recently seen messages, so topic config, topic agents, and conversation bindings still apply. Forum and channel Direct Messages reactions are skipped with a warning if the topic is unknown or belongs to a different scope. A private-chat reaction without a known topic stays on the base DM session; with `requireTopic`, it is dropped instead.

    `allowed_updates` for polling/webhook include `message_reaction` automatically.

  </Accordion>

  <Accordion title="Config writes from Telegram events and commands">
    Channel config writes are enabled by default (`configWrites !== false`). Telegram-triggered writes include group migration events (`migrate_to_chat_id`, updates `channels.telegram.groups`) and `/config set` / `/config unset` (requires command enablement).

    Disable:

```json5
{
  channels: {
    telegram: {
      configWrites: false,
    },
  },
}
```

  </Accordion>
</AccordionGroup>

### Error reply controls

When the agent hits a delivery or provider error, the error policy controls whether error messages reach the Telegram chat:

| Key                             | Values                     | Default  | Description                                                                                                                                                                |
| ------------------------------- | -------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `channels.telegram.errorPolicy` | `always`, `once`, `silent` | `always` | `always` sends every error message to the chat. `once` sends each unique error message once per built-in cooldown window. `silent` never sends error messages to the chat. |

Per-account, per-group, and per-topic overrides are supported (same inheritance as other Telegram config keys).

```json5
{
  channels: {
    telegram: {
      errorPolicy: "always",
      groups: {
        "-1001234567890": {
          errorPolicy: "silent", // suppress errors in this group
        },
      },
    },
  },
}
```

If a gateway restart interrupts a reply saved for recovery, Telegram says “Restarting. I'll finish this reply when I'm back.” You don't need to resend the request. If delivery fails and the reply wasn't saved, Telegram asks you to ask again.

## Receive OpenClaw notifications

OpenClaw can send its [inbox notifications](/web/notifications#receive-notifications-in-chat-apps) (agent finished, questions, approval requests, mentions, OpenClaw ID owner alerts) as Telegram direct messages from your bot. Notifications only ever go to your DM with the bot, never to a group or topic.

1. **Start the bot.** Telegram refuses to let a bot message anyone who hasn't opened it and pressed **Start**, or sent it a message.
2. **Link your Telegram account to your profile.** Any of these works:
   - An administrator approves your [DM pairing request](/channels/pairing) in the Control UI and links it to you.
   - In the Control UI, open **Profile → Channel accounts**, choose **Connect** for the Telegram bot account, and send the bot the `link` code it shows, for example `link ABCD-EFGH`. Send the code on its own, in a DM with the bot.
   - An administrator links your numeric Telegram user ID to your profile. Link the numeric ID, not your `@username`: bots can't open a DM by username.

   Linking through a DM, by pairing or with a code, also proves you started the bot.

3. **Turn the account on** in **Settings → Notifications → Chat apps**. A linked account stays off until you do.

Each Telegram bot account is linked and switched on separately. In a multi-account setup, notifications for an account come from that account's bot, so start that bot too.

Messages arrive with a bold title that links into the Control UI. A reply that the agent already sent to this DM does not also arrive as a notification here.

If Telegram refuses a notification, nothing retries it. **Settings → Notifications → Chat apps** shows why next to the account, such as an unstarted or blocked bot, until a later notification gets through. See [A chat app account says Not delivered](/web/notifications#a-chat-app-account-says-not-delivered).
