---
summary: "Telegram message flow, stream previews, commands, forum topics, reactions, error replies, and notifications"
read_when:
  - Understanding how Telegram messages flow through the gateway
  - Tuning live previews, tool-progress lines, or reply threading
  - Routing a forum topic to its own agent or binding an ACP session to a topic
  - Waking an agent on a Telegram reaction or stopping error replies in a chat
title: "Telegram message behavior"
sidebarTitle: "Message behavior"
---

How inbound and outbound Telegram messages are routed, previewed, and delivered. Rich messages, buttons, approvals, widgets, polls, and media are on [Telegram rich messages and media](/channels/telegram/rich-messages-and-media).

## Runtime behavior

- Telegram message handling runs inside the gateway process.
- Replies to Telegram messages go back to Telegram (the model does not pick channels).
- If a DM is queued behind a busy reply, you can edit its text or caption; the agent uses the latest edit it has received when it starts preparing that input. Replacing the attachment keeps the file and caption captured when it entered the reply queue. Later edits do not restart the reply. Albums and combined messages use edits received before their buffer starts dispatching; command handling follows the batching rules below.
- Inbound messages normalize into the shared channel envelope with reply metadata, media placeholders, and reply-chain context for replies the gateway has observed.
- Dice rolls fold into the message body as a one-line marker (`[Dice 🎲 = 4]`). In a mention-required group, a bare roll is unmentioned and goes to the group history window when one is configured (`historyLimit: 0` disables it). A roll sent as a reply to the bot counts as an implicit mention.
- Group sessions are isolated by group ID. Forum topics append `:topic:<threadId>`.
- When the bot joins an allowed group or supergroup, it posts one introduction based on the group title, description, and pinned message. The Bot API cannot read messages from before the bot joined, so introductions never claim prior chat history. Introductions are on by default, never run in private chats, and can be disabled with `channels.telegram.joinIntro: false` or per account with `channels.telegram.accounts.<accountId>.joinIntro`. See [group join introductions](/channels#group-join-introductions).
- DM messages can carry `message_thread_id`; OpenClaw preserves it for replies. DM topics split into their own sessions when Telegram reports topic support or marks an incoming message as a topic message; otherwise DMs stay on the flat session. The retired `channels.telegram.dm.threadReplies` and `channels.telegram.direct.<chatId>.threadReplies` keys are removed by `openclaw doctor --fix`.
- Updates are processed in order for each chat and topic.
- Only one poller can use a bot token at a time. Persistent `getUpdates` 409 conflicts mean another OpenClaw gateway, script, or external poller uses the same token.
- The polling watchdog restarts after 120 seconds without completed `getUpdates` liveness.
- Telegram Bot API has no read-receipt support (`sendReadReceipts` does not apply).

Context restored from the session transcript includes confirmed final replies sent with the `message` tool, but not progress updates.

Changes to `replyToMode`, `streaming`, and `textChunkLimit` apply to the next assembled turn without reconnecting Telegram, including account overrides. Active turns keep their captured delivery settings.

## Inbound text batching

Telegram batches rapid text messages from the same sender into one agent turn by default. Ordinary text waits for a 300ms quiet window; a non-forwarded message of at least 4000 characters allows up to 1500ms for likely long-paste continuations.

- Short and long text share one batch, so a short introduction, long paste, and short follow-up can arrive as one turn. Message IDs do not need to be consecutive. Editing a fragment does not change whether its continuation is joined directly or starts on a new line.
- Batches stay isolated by bot account, sender, chat, and topic. Reply metadata and source message IDs are preserved.
- Before a text batch, forwarded burst, or album starts dispatching, OpenClaw uses the latest authorized text or caption edits it has received for each message. This applies in DMs and allowed groups or channels. Command checks use the assembled text, not each fragment separately. Batches containing recognized command or directive forms keep their original text, as do edits that introduce those forms or redirect input to another bot. This guard is conservative: a recognized form, including a session-disabled skill command, stays unchanged even when current settings would treat it as ordinary text. Caption edits preserve the album’s original reply and reaction target. The later single-DM queue refresh can still replace text, but does not execute edited commands. Replacing an attachment preserves the original file and caption for the buffered input. Literal command-looking text, including forwards and code formatting, does not clear conversation history. Edits do not start another turn or extend the collection window.
- `messages.inbound.byChannel.telegram` overrides `messages.inbound.debounceMs`, which overrides the 300ms ordinary-text default. An explicit `0` disables ordinary burst batching but keeps automatic long-paste assembly.
- Control commands bypass batching and dispatch immediately. Stop/abort commands cancel pending text for their target conversation.
- Forwarded messages use a separate 1-second collection window, because Telegram delivers each message of a multi-forward as its own update. A single forward therefore starts its turn about one second after it arrives. Forwards cannot overtake earlier text from the same sender; collection is bounded by the 5-second batch deadline.
- Forwarded text reaches the agent as ordinary content: slash commands and directives inside a forward or forward burst are not run. Commands you type yourself still work.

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

    Polls, `--presentation` buttons, pinned delivery, `--force-document`, message effects, and send gating: see [Polls and send options](/channels/telegram/rich-messages-and-media#polls-and-send-options).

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

### Automatic names for private topics

With `autoTopicLabel` enabled, the first ordinary message gives a private topic its
initial name. Slash commands do not name it. After six follow-up task messages,
the utility model checks the current title once and keeps it if it still fits,
including a title you edited manually.

`/reset` keeps the title while clearing context. The next ordinary message compares
its task with that title before deciding whether to change it; an intervening
`/model` command does not consume this comparison. See
[automatic session names](/concepts/session#automatic-session-names).

### Bot-created forum topics

Set `requireMentionInBotThreads` on a group or topic to override mention gating only in forum topics created by the receiving bot. `false` allows unmentioned messages to start turns there; `true` requires a mention, including for replies to the bot. Omission keeps the ordinary mention policy. A topic setting wins over the selected group setting. The same paths are available under `channels.telegram.accounts.<accountId>.groups`.

OpenClaw records the creator from an observed `forum_topic_created` service message or from a successful topic creation by the bot. Ownership is specific to that bot: another bot's topic or a human-created topic keeps its ordinary mention policy. Replying in a topic does not make the bot its creator.

OpenClaw remembers ownership for up to 2,048 recently used topics. Topics created before OpenClaw observed them, or evicted from that cache, keep the ordinary mention policy, because Telegram has no topic-owner lookup. This setting does not change DM topics, authorization, group silence policy, or visible-reply policy. See [Mention behavior](/channels/telegram/access-control#access-control-and-activation).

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
