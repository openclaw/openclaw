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

How Telegram messages reach an agent and how replies come back. Rich messages, buttons, approvals, widgets, polls, and media are on [Telegram rich messages and media](/channels/telegram/rich-messages-and-media).

## Runtime behavior

- Replies to Telegram messages go back to the same chat.
- Group sessions are separate per group ID. Forum topics append `:topic:<threadId>`. DM topics get their own sessions when topics are enabled for the bot.
- You can edit a DM that is still waiting behind a busy reply; the agent uses the latest text. Later edits do not restart the reply, and replacing the attachment has no effect.
- Dice rolls reach the agent as `[Dice 🎲 = 4]`. In a group that requires a mention, a roll sent as a reply to the bot counts as one.
- When the bot joins an allowed group, it posts one introduction. Disable it with `channels.telegram.joinIntro: false` or `channels.telegram.accounts.<accountId>.joinIntro`. See [group join introductions](/channels#group-join-introductions).
- Only one process can poll with a bot token. Repeated `getUpdates` 409 conflicts mean another Gateway or script uses the same token.
- Telegram bots cannot send read receipts, so `sendReadReceipts` does not apply.

Changes to `replyToMode`, `streaming`, and `textChunkLimit` apply to the next turn without reconnecting Telegram. `openclaw doctor --fix` removes the retired `dm.threadReplies` and `direct.<chatId>.threadReplies` keys.

## Inbound text batching

OpenClaw joins rapid messages from the same sender into one agent turn.

| Input                        | Wait before the turn starts                                  |
| ---------------------------- | ------------------------------------------------------------ |
| Ordinary text                | 300 ms after the last message                                |
| A paste of 4,000+ characters | Up to 1.5 seconds, so Telegram's split parts arrive together |
| Forwarded messages           | 1 second                                                     |
| Photo albums                 | 500 ms after the last photo, at most 20 seconds              |

- Set `messages.inbound.byChannel.telegram` to change the ordinary text wait. It overrides `messages.inbound.debounceMs`. `0` turns it off but still joins long pastes.
- A batch holds at most 12 messages and 50,000 characters.
- Control commands run immediately. Stop and abort commands also cancel text that is still waiting.
- Slash commands inside forwarded text do not run.
- Telegram does not guarantee that every part of a paste arrives together.

See [Inbound debouncing](/concepts/messages#inbound-debouncing).

## Message behavior

<AccordionGroup>
  <Accordion title="Live stream preview (message edits)">
    `channels.telegram.streaming.mode` controls live previews:

    | Mode                 | Behavior                                                                                       |
    | -------------------- | ---------------------------------------------------------------------------------------------- |
    | `off`                | No previews or tool updates. Approvals, media, and errors are still sent                       |
    | `partial`, `block`   | Answer text appears in a preview message, which becomes the final reply                        |
    | `progress` (default) | One silent status draft while the agent works, then the answer as a normal message             |

    While the agent works, the live message has a **⏹ Stop** button that does the same as `/stop`, for people allowed to use that command. It disappears when the task ends. There is no button when streaming is `off`, before the first live message appears, or when `capabilities.inlineButtons` turns buttons off for the chat.

    By default the progress draft shows a status headline, plan steps, and approval requests. Failed tool calls along the way are hidden; errors that end the task are still reported.

    | Key under `channels.telegram.streaming`       | Default  | Description                                                       |
    | --------------------------------------------- | -------- | ----------------------------------------------------------------- |
    | `progress.toolProgress`                       | `false`  | Add a rolling tool log, including failures, to the progress draft |
    | `progress.commentary`                         | `false`  | Show the model's commentary as rows instead of a headline         |
    | `preview.toolProgress`                        | `true`   | Show tool lines in `partial` and `block` previews                 |
    | `preview.commandText`, `progress.commandText` | `status` | `status` shows only the tool label; `raw` shows the command text  |
    | `block.enabled`                               | unset    | `true` uses block streaming instead of previews                   |

    In `progress` mode, `/verbose on` sends separate tool summaries and `/verbose full` adds tool output. An explicit `toolProgress: false` or `mode: "off"` suppresses both.

    `openclaw doctor --fix` migrates `channels.telegram.streamMode` and boolean `streaming` values.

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

    Show the tool log in `progress` mode:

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

    <Note>
      When a message quotes selected text and `replyToMode` is `first`, `all`, or `batched`, OpenClaw sends a native quote reply and skips the preview for that turn. Set `replyToMode: "off"` to always see previews.
    </Note>

    An explicit preview mode other than `off` overrides `agents.defaults.blockStreamingDefault: "on"`.

    Reasoning: `/reasoning stream` shows reasoning in the live preview, then deletes it after the final answer. Use `/reasoning on` to keep it visible.

  </Accordion>

  <Accordion title="Native commands and custom commands">
    OpenClaw registers the Telegram command menu when the account starts. `commands.native: "auto"` enables native commands for Telegram.

    The `/` menu stays short: your custom commands, then `/new`, `/stop`, `/status`, `/model`, `/skill`, `/commands` and `/help`. Every other built-in, plugin and skill command still works when you type it.

    - `/commands` lists everything, a page at a time. `/commands <word>` searches it.
    - `/skill` lists your skills as buttons; tap one to run it. `/skill <name> <request>` runs one with a request. If no skill has that name, `/skill <word>` searches instead. Where [inline buttons](/channels/telegram/rich-messages-and-media#inline-buttons) are off, both lists arrive as text.

    If private chats still show a menu another app set, clear that menu once, then reopen the chat:

    ```bash
    curl "https://api.telegram.org/bot<token>/deleteMyCommands" -d 'scope={"type":"all_private_chats"}'
    ```

    In groups, end a command with the bot's mention to address it. For example, `/goal read me @your_bot` saves `read me`.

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

    Custom commands are menu entries only; they add no behavior. To put a plugin command or a skill in the menu, add a custom command with the name `/commands` shows for it, including any number at the end, such as `export_session_2`. If several names differ only in hyphens, underscores or capitals, only one of them can be in the menu.

    Common setup failures:

    - `setMyCommands failed` with `BOT_COMMANDS_TOO_MUCH` means the menu has too many entries; reduce custom commands or disable `channels.telegram.commands.native`.
    - `apiRoot must be the Bot API root` means `channels.telegram.apiRoot` includes a full `/bot<TOKEN>` endpoint. Run `openclaw doctor --fix` to remove that suffix.
    - `getMe returned 401` means Telegram rejected the configured bot token. Update `botToken`, `tokenFile`, or `TELEGRAM_BOT_TOKEN` with the current BotFather token.
    - `setMyCommands failed` with network/fetch errors usually means outbound DNS/HTTPS to `api.telegram.org` is blocked.

    ### Device pairing commands (`device-pair` plugin)

    1. `/pair` generates a setup code
    2. paste the code in the iOS app
    3. `/pair pending` lists pending requests (including role/scopes)
    4. approve: `/pair approve <requestId>`, `/pair approve` (only pending request), or `/pair approve latest`

    If the device retries, run `/pair pending` again before approving; the `requestId` can change. See [Pairing](/channels/pairing#pair-via-telegram).

  </Accordion>

  <Accordion title="Reply threading tags">
    - `[[reply_to_current]]` — replies to the triggering message
    - `[[reply_to:<id>]]` — replies to a specific message ID

    `channels.telegram.replyToMode`: `off` (default), `first`, `all`, or `batched`.

    Every mode except `off` quotes the original text, up to 1,024 characters. `off` still honors explicit `[[reply_to_*]]` tags.

  </Accordion>

  <Accordion title="Ack reactions">
    `ackReaction` adds an emoji to a message while OpenClaw processes it. The first value set wins:

    - `channels.telegram.accounts.<accountId>.ackReaction`
    - `channels.telegram.ackReaction`
    - `messages.ackReaction`
    - agent identity emoji (`agents.entries.*.identity.emoji`, else "👀")

    Use a unicode emoji. `""` disables the reaction.

    `messages.ackReactionScope` decides which messages get it. There is no Telegram-only override.

    | Value                        | Reacts on                                           |
    | ---------------------------- | --------------------------------------------------- |
    | `group-mentions` (default)   | Group messages that mention the bot; **no DMs**     |
    | `group-all`                  | Every group message except ambient room events       |
    | `direct`                     | DMs only                                            |
    | `all`                        | DMs and groups, including ambient room events       |
    | `off`, `none`                | Never                                               |

    With the default scope, a message that joins a running task gets 👍 if it has no other reaction from the bot. This includes DMs. An empty `ackReaction` or `reactionLevel: "off"` turns it off. With any other scope, only the reactions in the table appear.

    A message that waits for its own turn gets a silent notice instead: "Queued. I'll start when the current task ends." Each chat or topic shows one notice at a time. It is skipped if the message already got a reply, such as a queue confirmation. OpenClaw removes it when no message is waiting. After a Gateway restart, an old notice can stay in the chat.

    In chats where the agent replies only through the message tool, neither sign appears.

  </Accordion>

  <a id="retained-group-history" />

  <Accordion title="Retained group history">
    With `requireMention: true`, OpenClaw records permitted messages that do not mention the bot. The next mention brings recent ones along as context, and the agent can page back with `message(action="read")`.

    - `channels.telegram.historyLimit` or `messages.groupChat.historyLimit` caps the automatic window (default 50, maximum 200). `0` turns off automatic context, not recording or reads.
    - Reads return 50 messages per page by default, up to 100. Use `before` with the returned `oldestMessageId` for older messages, `after` for newer ones, or `messageId` for one message.
    - Reads cover only the current group or topic.
    - Attachments come back as a `mediaRef` such as `telegram:file/<id>`. To open one, pass it as `fileId` with the same message's `messageId` to `message(action="download-file")`. Only messages a read could return work; files from other chats, topics, accounts, or blocked senders are refused before Telegram is contacted. Downloads use the inbound size limit (see Limits and CLI targets). Images up to 10 MiB come back as image content, and every download returns a saved path for `view_image` or `pdf`.
    - `/new` and `/reset` clear the session context, not the recorded history. History survives Gateway restarts.
    - History holds only messages the bot received. Messages from before it joined are not available, and older attachments may be gone.

    The bot must receive ordinary group messages; see [group visibility](/channels/telegram/setup#privacy-mode-and-group-visibility).

    <Warning>
    Restore a backup from before the update if you downgrade OpenClaw. Older releases cannot use this history.
    </Warning>

  </Accordion>

  <Accordion title="DM topic auto-naming">
    In private chats with topics enabled, OpenClaw names an unnamed or automatically suggested topic from your first task. It skips commands like `/model` and asks the label model to defer greeting-only messages. The title appears in Telegram and the Control UI. `channels.telegram.autoTopicLabel` is on by default.

    After `/reset`, an unnamed topic or a Telegram suggestion can still get a title from the next task. Reset does not replace an established title, even one OpenClaw generated. Telegram may not report a manual rename, so OpenClaw cannot safely infer the current title from its cache. To change an established title, rename it in Telegram or use `topic-edit`. OpenClaw does not automatically rename group forum topics.

    - `false` disables automatic naming.
    - `{ prompt: "..." }` sets a custom prompt.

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

  </Accordion>

  <Accordion title="Limits and CLI targets">
    - `channels.telegram.textChunkLimit` default 4000; `streaming.chunkMode="newline"` prefers paragraph boundaries (blank lines) before length splitting.
    - `channels.telegram.mediaMaxMb` caps inbound and outbound media size. When it is not set, outbound media uses 100 MB and downloads use the cloud Bot API's 20 MB `getFile` limit, or 100 MB with a custom `apiRoot`. `agents.defaults.mediaMaxMb` also applies to downloads. The cloud Bot API's 20 MB download limit still applies when you set a higher value. Fractional values work.
    - When an attachment cannot be downloaded, the agent sees a `[media unavailable: ...]` notice with the limit or the number of missing files.
    - Allowlists decide who can start a turn. They do not hide other people's messages from quoted or forwarded context.
    - DM context: `channels.telegram.dmHistoryLimit` and `channels.telegram.dms["<user_id>"].historyLimit` (default 10 messages, maximum 200). `0` disables it.
    - These history keys also limit the session transcript, counted in user turns. There, `0` means no limit.

    CLI and message-tool send targets accept a numeric chat ID, username, or forum topic target:

```bash
openclaw message send --channel telegram --target 123456789 --message "hi"
openclaw message send --channel telegram --target @name --message "hi"
openclaw message send --channel telegram --target -1001234567890:topic:42 --message "hi topic"
```

    For polls, buttons, pins, and documents, see [Polls and send options](/channels/telegram/rich-messages-and-media#polls-and-send-options).

  </Accordion>
</AccordionGroup>

## Forum topics and sessions

<AccordionGroup>
  <Accordion title="Forum topics and thread behavior">
    Configure a topic at `channels.telegram.groups.<chatId>.topics.<threadId>`. Replies stay in the topic.

    Topic IDs are positive integers. The General topic is `1`.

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

    **Persistent ACP topic binding**: pin an ACP session to a group forum topic with a top-level `bindings[]` entry (`type: "acp"`, `match.channel: "telegram"`, `peer.kind: "group"`, and an id like `-1001234567890:topic:42`). See [ACP Agents](/tools/acp-agents).

    **Thread-bound ACP spawn from chat**: `/acp spawn <agent> --thread here|auto` binds the current topic to a new ACP session. Follow-ups go there directly. Controlled by `session.threadBindings.spawnSessions` (default: `true`).

    **Private topics**: renaming a DM topic renames its session in the Control UI, unless you set the session name yourself.

  </Accordion>
</AccordionGroup>

### Bot-created forum topics

Use `continueSession: true` on `topic-create` only when the owner explicitly
requests sharing the current session's full context. Both surfaces stay attached
until `/session unbind`; ordinary creation stays separate. If attachment fails
after creation, reuse the returned topic instead of repeating `topic-create`.

`requireMentionInBotThreads` applies only in forum topics the receiving bot created. `false` lets unmentioned messages start turns there; `true` requires a mention, even for replies to the bot. Without it, the ordinary mention rules apply. Set it on a group, a topic, or under `channels.telegram.accounts.<accountId>.groups`; a topic setting wins.

OpenClaw learns who created a topic when it sees the creation. Topics created earlier keep the ordinary mention rules, and so do topics beyond the 2,048 most recently used. See [Mention behavior](/channels/telegram/access-control#access-control-and-activation).

## Events and operations

<AccordionGroup>
  <Accordion title="Reaction notifications">
    The agent sees reactions as system events like `Telegram reaction added: 👍 by Alice (@alice) on msg 42`. Paid reactions are ignored.

    | Key                                       | Values                                  | Default   |
    | ----------------------------------------- | --------------------------------------- | --------- |
    | `channels.telegram.reactionNotifications` | `off`, `own`, `all`                     | `own`     |
    | `channels.telegram.reactionLevel`         | `off`, `ack`, `minimal`, `extensive`    | `minimal` |

    `own` covers reactions to messages the bot sent. Reactions follow the DM and group access rules.

    Telegram does not say which topic a reaction belongs to. OpenClaw works it out from recently seen messages and skips forum reactions it cannot place.

  </Accordion>

  <Accordion title="Config writes from Telegram events and commands">
    Telegram can change config by default: when a group gets a new chat ID, OpenClaw updates `channels.telegram.groups`, and `/config set` or `/config unset` work when that command is enabled.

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

`channels.telegram.errorPolicy` controls whether provider and delivery errors reach the chat. You can also set it per account, group, or topic.

| Value              | Behavior                                          |
| ------------------ | ------------------------------------------------- |
| `always` (default) | Send every error message                          |
| `once`             | Send each distinct error once per cooldown period |
| `silent`           | Send no error messages                            |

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

If a Gateway restart interrupts a reply, the bot says “Restarting. I'll finish this reply when I'm back.” You do not need to resend. If the reply could not be saved, the bot asks you to ask again.

## Receive OpenClaw notifications

OpenClaw can send its [inbox notifications](/web/notifications#receive-notifications-in-chat-apps) (agent finished, questions, approval requests, mentions, OpenClaw ID owner alerts) as Telegram direct messages from your bot. Notifications only ever go to your DM with the bot, never to a group or topic.

1. **Start the bot.** Telegram refuses to let a bot message anyone who hasn't opened it and pressed **Start**, or sent it a message.
2. **Link your Telegram account to your profile.** Any of these works:
   - An administrator approves your [DM pairing request](/channels/pairing) in the Control UI and links it to you.
   - In the Control UI, open **Profile → Channel accounts**, choose **Connect** for the Telegram bot account, and send the bot the `link` code it shows, for example `link ABCD-EFGH`. Send the code on its own, in a DM with the bot.
   - An administrator links your numeric Telegram user ID to your profile. Link the numeric ID, not your `@username`: bots can't open a DM by username.

   Linking through a DM, by pairing or with a code, also proves you started the bot.

3. **Turn the account on** in **Settings → Notifications → Chat apps**. A linked account stays off until you do.

Link, start, and turn on each Telegram bot account separately.

A refused notification is not retried. **Settings → Notifications → Chat apps** shows the reason next to the account. See [A chat app account says Not delivered](/web/notifications#a-chat-app-account-says-not-delivered).
