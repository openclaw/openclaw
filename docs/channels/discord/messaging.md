---
summary: "Discord message flow, replies, previews, components, approvals, and forum channels"
read_when:
  - Understanding how Discord messages flow through the gateway
  - Tuning reply threading, acknowledgements, or outbound mentions
  - Sending buttons, selects, or other Discord components from an agent
  - Approving exec requests from inside Discord
  - Posting to a Discord forum or media channel, or mapping threads to sessions
title: "Discord messaging"
sidebarTitle: "Messaging"
---

How Discord messages are routed, formatted, threaded, and acknowledged, plus components and approvals. Sessions, event wakes, and DM notifications are in [Discord sessions and events](/channels/discord/sessions-and-events).

## Runtime model

- The Gateway owns the Discord connection. Replies to Discord messages go back to Discord.
- Bot replies and thread-bound persona replies use the same Markdown formatting, including CommonMark bold and configured table conversion.
- Forwarded message snapshots reach the agent with their caption. Forwarded text is never treated as a typed command.
- Guild and channel metadata reaches the model as untrusted context, not as a reply prefix. If a model copies it back, OpenClaw strips it from the reply.
- With the default `session.dmScope=main`, direct chats share the agent main session (`agent:main:main`).
- Guild channels use isolated session keys (`agent:<agentId>:discord:channel:<channelId>`).
- Group DMs are ignored by default (`channels.discord.dm.groupEnabled=false`).
- Native slash commands run in isolated command sessions (`agent:<agentId>:discord:slash:<userId>`) and carry `CommandTargetSessionKey` to the routed conversation session.
- Text-only cron and heartbeat announcements to Discord send only the final answer, once. Media and component payloads can still send several messages.
- A send that returns no Discord message ID stays unconfirmed; it is not reported as delivered and is not sent again at once. Inspect delivery warnings with `openclaw health --verbose`.

Messages that arrive while an earlier message waits stay in the [reply queue](/concepts/queue). For Discord, the `collect` queue mode keeps each queued message as a separate followup turn, like `followup`.

If the bot creates a thread on the message it answers, its automatic reply goes into that thread.

## Message behavior

<AccordionGroup>
  <Accordion title="Introductions when joining a server">
    When the bot joins an allowed server, OpenClaw posts one introduction. It uses the server's system channel when the bot can view and send there; otherwise it uses the first text channel with **View Channel** and **Send Messages**. If no channel qualifies, it sends nothing.

    Introductions use the channel name, topic, and recent messages. Recent messages need **Read Message History**; without it, OpenClaw uses only channel metadata.

    Introductions are on by default, apply only to newly joined servers, and never run in DMs. Set `channels.discord.joinIntro: false` to turn them off, or `channels.discord.accounts.<accountId>.joinIntro` to override one account. See [group join introductions](/channels#group-join-introductions).

  </Accordion>

  <Accordion title="Reply tags and native replies">
    Agent output can use reply tags:

    - `[[reply_to_current]]`
    - `[[reply_to:<id>]]`

    `channels.discord.replyToMode` controls implicit native replies:

    | Value           | Behavior                                                                                                          |
    | --------------- | ----------------------------------------------------------------------------------------------------------------- |
    | `off` (default) | No implicit reply reference. Explicit `[[reply_to_*]]` tags still work.                                           |
    | `first`         | The first outbound message of the turn replies to the inbound message.                                            |
    | `all`           | Every outbound message replies to the inbound message.                                                            |
    | `batched`       | When several inbound messages are debounced into one turn, the first outbound message quotes the last one. Single-message turns get no quote. |

    Message IDs appear in context and history so agents can target specific messages. Reply anchors must be native Discord message IDs (snowflakes); replies to other IDs post without a reply reference. Replies to bot messages, including automation alerts, keep the referenced text as untrusted context when context visibility allows it.

    In bound threads, native replies use the bot identity and need the bot to have send permission there. Other bound-thread messages keep the webhook persona.

  </Accordion>

  <Accordion title="Link previews">
    OpenClaw suppresses Discord's generated link embeds on outbound messages by default, so URLs stay plain links. To allow previews:

```json5
{
  channels: {
    discord: {
      suppressEmbeds: false,
    },
  },
}
```

    Set `channels.discord.accounts.<id>.suppressEmbeds` to override one account. A message-tool send can pass `suppressEmbeds: false` for one message. Explicit `embeds` payloads are not suppressed.

  </Accordion>

  <Accordion title="Live stream preview">
    OpenClaw can stream a draft reply by sending a temporary message and editing it. `channels.discord.streaming.mode` defaults to `progress`. `streamMode` is a legacy alias; run `openclaw doctor --fix` to rewrite it to the nested `streaming` format.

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

    | Mode                 | Behavior                                                                                                                                                       |
    | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | `off`                | No preview edits.                                                                                                                                              |
    | `partial`            | Edits one preview message as tokens arrive.                                                                                                                    |
    | `block`              | Sends draft-sized chunks. Tune with `streaming.preview.chunk` (`minChars`, `maxChars`, `breakPreference`), clamped to `textChunkLimit`.                        |
    | `progress` (default) | Keeps one status draft until the final reply: the latest preamble as a headline, 💬 commentary and 🧠 reasoning when they stream, ✅ / ▸ / ▢ plan steps, and approval requests. |

    | Key                                                              | Default  | Description                                                                                         |
    | ---------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------- |
    | `streaming.progress.toolProgress`                                | `false`  | Adds tool rows such as `🛠️ Exec: running` or `📖 Read from notes.txt` under the headline.           |
    | `streaming.preview.toolProgress`                                 | `true`   | Tool rows in `partial` and `block` modes.                                                           |
    | `streaming.progress.commentary`                                  | `false`  | Shows raw assistant commentary in the temporary draft. Does not change the final reply.             |
    | `streaming.progress.maxLines`                                    | `8`      | Maximum lines in the progress draft.                                                                |
    | `streaming.progress.maxLineChars`                                | `120`    | Per-line budget. Prose shortens on word boundaries; commands and paths keep useful suffixes.        |
    | `streaming.preview.commandText` / `streaming.progress.commandText` | `status` | `status` shows the tool label only; `raw` shows the command text.                                   |

    An explicit non-`off` preview mode overrides inherited `agents.defaults.blockStreamingDefault: "on"`; explicit `streaming.block.enabled: true` overrides the preview. If a turn cannot use previews, inherited block delivery still applies.

    Previews are text-only. Media, error, and explicit-reply finals cancel pending preview edits and use normal delivery.

    Show tool rows but hide raw command text:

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

  </Accordion>

  <Accordion title="Ack reactions">
    `ackReaction` adds an acknowledgement emoji while OpenClaw processes an inbound message. The reaction stays stable during work; actual failures switch to the error reaction.

    Resolution order:

    1. `channels.discord.accounts.<accountId>.ackReaction`
    2. `channels.discord.ackReaction`
    3. `messages.ackReaction`
    4. agent identity emoji (`agents.entries.*.identity.emoji`, else "👀")

    Discord accepts unicode emoji or custom emoji names. Use `""` to disable the reaction for a channel or account.

    `messages.ackReactionScope` values:

    | Value                        | Reacts to                                                    |
    | ---------------------------- | ------------------------------------------------------------ |
    | `"all"`                      | DMs and groups, including ambient room events                |
    | `"direct"`                   | DMs only                                                     |
    | `"group-all"`                | Every group message except ambient room events; no DMs       |
    | `"group-mentions"` (default) | Group messages that mention the bot; no DMs                  |
    | `"off"` / `"none"`           | Nothing                                                      |

    <Note>
    To get ack reactions on Discord DMs and quiet room events, set `messages.ackReactionScope` to `"all"`.
    </Note>

  </Accordion>

  <Accordion title="Outbound mention aliases">
    Use `mentionAliases` so agents can mention known Discord users by handle. Keys are handles without the leading `@`; values are Discord user IDs. Unknown handles, `@everyone`, `@here`, and mentions inside URLs, email addresses, or Markdown code spans and fences stay unchanged.

    Ambiguous cached names and unmatched discriminator tags stay as text. Use an explicit `<@userId>` mention or a `mentionAliases` entry to pick the person.

    Trailing punctuation (`.`, `,`, `!`, `?`, `:`, `;`, `)`) is kept after known mentions, including dotted handles such as `@alice.dev.`. The longest known handle wins.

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

## Interactive components

<a id="components-v2-ui" />

Agents send Discord components v2 containers with the message tool's `components` payload. Interaction results route back to the agent as normal inbound messages and follow `replyToMode`. OpenClaw also uses components v2 for exec approvals and cross-context markers.

`components` is a Discord-specific message tool extension, available whenever Discord is configured. Use `presentation` when the same rich message must work across channels. Legacy `embeds` still work but are ignored when components v2 are present.

Supported blocks:

- `text`, `section`, `separator`, `actions`, `media-gallery`, `file`
- Action rows allow up to 5 buttons or one select menu
- Buttons support emoji, including link buttons
- Select types: `string`, `user`, `role`, `mentionable`, `channel`

Components are single use by default. Set `components.reusable=true` to allow buttons, selects, and forms to be used until they expire. To restrict who can click a button, set `allowedUsers` on it (Discord user IDs, tags, or `*`). Other users get an ephemeral denial.

Callback buttons and selects sent through a `message` action (`presentation` with `action: { type: "callback" }` or a legacy `value`) do not expire and survive Gateway restarts. A tap reaches the agent as `callback_data: <value>` after normal sender checks. Each is single use unless the button sets `reusable: true`; a tap removes the agent's buttons and selects and keeps links and other controls. A value longer than about 90 characters does not fit Discord's 100-character component ID and uses the expiring callback registry instead.

Native `components` and form callbacks expire after 30 minutes by default. `channels.discord.agentComponents.ttlMs` sets the lifetime in milliseconds (default `1800000`, positive integer, maximum `86400000`); per account, use `channels.discord.accounts.<accountId>.agentComponents.ttlMs`. A longer TTL keeps old buttons usable for longer, so use the shortest value that fits your review workflow.

The `/model` and `/models` slash commands open an ephemeral model picker with provider, model, and runtime dropdowns, usable only by the invoking user. `/models add` is deprecated and returns a deprecation message. Discord select menus hold at most 25 options, so add `provider/*` entries to `agents.defaults.modelPolicy.allow` to show discovered models only for selected providers such as `openai` or `vllm`.

File attachments:

- `file` blocks must point to an attachment reference (`attachment://<filename>`)
- Provide the attachment with `media`/`path`/`filePath` (one file); use `media-gallery` for several files
- Use `filename` to override the upload name so it matches the attachment reference
- Captions keep text-block order and repeated paragraphs

Modal forms:

- Add `components.modal` with up to 5 fields
- Field types: `text`, `checkbox`, `radio`, `select`, `role-select`, `user-select`
- OpenClaw adds the trigger button

Example:

```json5
{
  channel: "discord",
  action: "send",
  to: "channel:123456789012345678",
  message: "Optional fallback text",
  components: {
    reusable: true,
    text: "Choose a path",
    blocks: [
      {
        type: "actions",
        buttons: [
          {
            label: "Approve",
            style: "success",
            allowedUsers: ["123456789012345678"],
          },
          { label: "Decline", style: "danger" },
        ],
      },
      {
        type: "actions",
        select: {
          type: "string",
          placeholder: "Pick an option",
          options: [
            { label: "Option A", value: "a" },
            { label: "Option B", value: "b" },
          ],
        },
      },
    ],
    modal: {
      title: "Details",
      triggerLabel: "Open form",
      fields: [
        { type: "text", label: "Requester" },
        {
          type: "select",
          label: "Priority",
          options: [
            { label: "Low", value: "low" },
            { label: "High", value: "high" },
          ],
        },
      ],
    },
  },
}
```

## Approvals

<AccordionGroup>
  <Accordion title="Approvals in Discord">
    Discord shows approval buttons in DMs and can also post approval prompts in the originating channel.

    | Key                                                    | Default | Description                                                          |
    | ------------------------------------------------------ | ------- | -------------------------------------------------------------------- |
    | `channels.discord.execApprovals.enabled`               | unset   | `true` or `"auto"` turns on native approvals. Unset or `false` turns them off. |
    | `channels.discord.execApprovals.approvers`             | unset   | Approver IDs. Falls back to `commands.ownerAllowFrom`.               |
    | `channels.discord.execApprovals.target`                | `dm`    | `dm`, `channel`, or `both`.                                          |
    | `agentFilter`, `sessionFilter`, `cleanupAfterResolve`  |         | Optional filters and cleanup under `execApprovals`.                  |

    Native approvals need at least one resolved approver. Discord does not infer approvers from channel `allowFrom`, legacy `dm.allowFrom`, or direct-message `defaultTo`.

    With `target: "channel"` or `"both"`, the prompt is visible in the channel, but only resolved approvers can use the buttons; others get an ephemeral denial. Prompts include the command text, so use channel delivery only in trusted channels. If the channel ID cannot be derived from the session key, OpenClaw uses DM delivery.

    Owner-only group commands such as `/diagnostics` and `/export-trajectory` send approval prompts and results privately: by Discord DM when the owner has a Discord owner route, otherwise by the first available route in `commands.ownerAllowFrom`, such as Telegram.

    The approval buttons are the main approval path. If the native approval runtime is not active, OpenClaw keeps the `/approve <id> <decision>` prompt visible. If no target can receive the native card, OpenClaw posts a notice in the same chat with the exact `/approve` command. Approvals expire after 30 minutes by default.

    See [Exec approvals](/tools/exec-approvals).

  </Accordion>
</AccordionGroup>

## Forum channels

Discord forum and media channels accept only thread posts. Create one in either way:

- Send a message to the forum parent (`channel:<forumId>`). The first non-empty line becomes the thread title (truncated to Discord's 100-character limit).
- Use `openclaw message thread create`. Do not pass `--message-id` for forum channels.

```bash
openclaw message send --channel discord --target channel:<forumId> \
  --message "Topic title\nBody of the post"
```

```bash
openclaw message thread create --channel discord --target channel:<forumId> \
  --thread-name "Topic title" --message "Body of the post"
```

Forum parents do not accept components. Send components to the thread itself (`channel:<threadId>`).

When `thread-create` delivers all initial content, the result has `initialMessageDelivery` with `status: "delivered"`, the first message ID as `messageId`, and a `receipt` for every initial message. `threadSnapshot: "creation"` means the `thread` fields describe creation time; do not retry content based on `message_count` or `last_message_id`. Partial failures report accepted chunks separately. `failedChunkDelivery: "unknown"` means the failed chunk may have been delivered, so check the thread before you retry.
