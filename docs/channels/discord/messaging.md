---
summary: "Discord message flow, replies, previews, components, approvals, threads, sessions, events, and presence"
read_when:
  - Understanding how Discord messages flow through the gateway
  - Tuning reply threading, acknowledgements, or outbound mentions
  - Sending buttons, selects, or other Discord components from an agent
  - Approving exec requests from inside Discord
  - Posting to a Discord forum or media channel, or mapping threads to sessions
  - Waking an agent on Discord reactions or presence changes
  - Setting bot presence, a gateway proxy, or PluralKit support
title: "Discord messaging"
sidebarTitle: "Messaging"
---

How Discord messages are routed, formatted, threaded, and acknowledged, plus components, approvals, and event wakes.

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

## Session and thread behavior

<AccordionGroup>
  <Accordion title="History, context, and thread behavior">
    | Key                                                | Default                                | Description                                                         |
    | -------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------- |
    | `channels.discord.historyLimit`                    | `20` (fallback `messages.groupChat.historyLimit`) | Recent guild or thread messages added as context. `0` turns off automatic reads, not explicit reads or reply context. |
    | `channels.discord.dmHistoryLimit`                  |                                        | DM history limit.                                                   |
    | `channels.discord.dms["<user_id>"].historyLimit`   |                                        | Per-DM history limit.                                               |

    Guild turns read their recent history from Discord, also after a Gateway restart. Thread turns read the thread, not its parent. Messages already in the turn, later messages, messages before the session boundary, and the bot's own output are left out, and sender visibility still applies, so you can get fewer messages than the limit. Messages from other bots stay in context even when `allowBots: false`.

    Requests that a completed answer already covered are not quoted again. Edits, new discussion, unfinished requests, and attachments stay eligible.

    Human replies carry their parent message even with `allowBots: false`. If the parent is deleted or unavailable, its reply ID stays in context. `contextVisibility` controls which reply content is included.

    Discord owns the history: OpenClaw keeps no separate archive, and reads reflect current content, deletions, and permissions. If a history read fails, OpenClaw logs it and continues the turn. Old attachments without local media are marked unavailable.

    `message(action="read")` keeps native pagination and exact message lookup, also after restart or `/new`. It needs the **Read Message History** permission.

    Thread behavior:

    - Threads route as channel sessions and inherit parent channel config unless overridden.
    - Threads inherit the parent channel's `/model` selection as a fallback; a thread-local `/model` wins. The parent transcript is not copied unless transcript inheritance is on.
    - Message-tool reactions can resolve `user:<id>` DM targets.
    - `guilds.<guild>.channels.<channel>.requireMention: false` is kept during reply-stage activation fallback.

    | Key                                                                       | Default   | Description                                                                                                                          |
    | ------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------ |
    | `channels.discord.thread.inheritParent`                                   | `false`   | New auto-threads start from the parent transcript. Per account: `channels.discord.accounts.<id>.thread.inheritParent`.               |
    | `channels.discord.guilds.<guild>.channels.<channel>.autoThread`           | `false`   | Creates a thread from each new top-level message in a guild text channel. Never in forum, media, voice, or stage channels; skips bot messages. Per account: `channels.discord.accounts.<id>.guilds.<guild>.channels.<channel>.autoThread`. |
    | `channels.discord.guilds.<guild>.channels.<channel>.autoThreadName`       | `message` | `message` names the thread from the message text; `generated` asks the model for a title and renames the thread.                    |
    | `channels.discord.guilds.<guild>.channels.<channel>.autoArchiveDuration`  | `60`      | Minutes of inactivity before Discord archives an auto-thread: `60`, `1440`, `4320`, or `10080`.                                      |
    | `channels.discord.guilds.<guild>.channels.<channel>.includeThreadStarter` | `true`    | Set `false` to leave the thread starter message out of context.                                                                      |

    Channel topics reach the model as **untrusted** context. Allowlists control who can trigger the agent; they do not redact supplemental context.

  </Accordion>

  <Accordion title="Thread-bound sessions for subagents">
    Discord can bind a thread to a session, so follow-up messages in that thread keep going to the same session, including subagent sessions.

    Commands:

    - `/session unbind` removes the current thread binding without closing its session
    - `/agents` shows active runs and binding state
    - `/session idle <duration|off>` shows or sets inactivity expiry for the current binding
    - `/session max-age <duration|off>` shows or sets the hard maximum age for the current binding

```json5
{
  session: {
    threadBindings: {
      enabled: true,
      idleHours: 24,
      maxAgeHours: 0,
      spawnSessions: true,
      defaultSpawnContext: "fork",
    },
  },
}
```

    - `session.threadBindings.*` is the shared policy for Discord and Telegram. If thread bindings are off, thread-bound spawns are unavailable.
    - `spawnSessions` (default `true`) creates and binds threads for `sessions_spawn({ thread: true })` and ACP thread spawns.
    - `defaultSpawnContext` (default `"fork"`) sets native subagent context for thread-bound spawns.
    - `openclaw doctor --fix` migrates the deprecated `spawnSubagentSessions` and `spawnAcpSessions` keys.
    - Bindings to ordinary sessions survive reload and restart. Idle and maximum-age expiry still apply.

    See [Sub-agents](/tools/subagents), [ACP Agents](/tools/acp-agents), and [Configuration Reference](/gateway/configuration-reference).

  </Accordion>

  <Accordion title="Persistent ACP channel bindings">
    For always-on ACP workspaces, add top-level typed ACP bindings (`bindings[]` with `type: "acp"` and `match.channel: "discord"`).

```json5
{
  agents: {
    entries: {
      codex: {
        runtime: {
          type: "acp",
          acp: {
            agent: "codex",
            backend: "acpx",
            mode: "persistent",
            cwd: "/workspace/openclaw",
          },
        },
      },
    },
  },
  bindings: [
    {
      type: "acp",
      agentId: "codex",
      match: {
        channel: "discord",
        accountId: "default",
        peer: { kind: "channel", id: "222222222222222222" },
      },
      acp: { label: "codex-main" },
    },
  ],
  channels: {
    discord: {
      guilds: {
        "111111111111111111": {
          channels: {
            "222222222222222222": {
              requireMention: false,
            },
          },
        },
      },
    },
  },
}
```

    - `/acp spawn codex --bind here` binds the current channel or thread to the same ACP session. Thread messages inherit the parent channel binding.
    - In a bound channel or thread, `/new` and `/reset` reset that ACP session in place. Temporary thread bindings take precedence while active.
    - `spawnSessions` gates child thread creation and binding with `--thread auto|here`.

    See [ACP Agents](/tools/acp-agents).

  </Accordion>
</AccordionGroup>

## Events and operations

<AccordionGroup>
  <Accordion title="Reaction notifications">
    `guilds.<id>.reactionNotifications` sets which reactions become system events on the routed Discord session: `off`, `own` (default), `all`, or `allowlist` (uses `guilds.<id>.users`).

  </Accordion>

  <Accordion title="Online presence events">
    Wake the routed agent when a human member comes online:

    ```json5
    {
      channels: {
        discord: {
          intents: { presence: true },
          guilds: {
            "111111111111111111": {
              presenceEvents: {
                channelId: "222222222222222222",
                users: ["333333333333333333"], // optional; further narrow channel viewers
                reconnectSuppressSeconds: 300, // optional; new-session quiet window (0 disables)
                burstLimit: 8, // optional; max events per burst window
                burstWindowSeconds: 60, // optional; sliding burst-detection window
              },
            },
          },
        },
      },
    }
    ```

    | Key                                       | Default | Description                                                                 |
    | ----------------------------------------- | ------- | --------------------------------------------------------------------------- |
    | `presenceEvents.channelId`                |         | Only members who can view this channel or thread are eligible.              |
    | `presenceEvents.users`                    |         | Narrows eligible members further.                                           |
    | `presenceEvents.reconnectSuppressSeconds` | `300`   | Quiet window after a new Discord Gateway session (`READY`). `0` disables.   |
    | `presenceEvents.burstLimit`               | `8`     | Maximum events per guild in each burst window.                              |
    | `presenceEvents.burstWindowSeconds`       | `60`    | Sliding burst window.                                                       |

    Requirements: an enabled heartbeat for the routed agent, `intents.presence: true`, and the privileged **Presence Intent** on the application's Bot page in the Discord Developer Portal.

    - Members must be able to view `channelId` (**View Channel** on the channel or parent; private threads also need membership or **Manage Threads**) and pass the guild or channel `users`/`roles` sender allowlist.
    - A member counts as newly online on an offline-to-online change, or on the first online signal for a member that was not in the guild snapshot.
    - Bots and unchanged states are ignored. Each user has an eight-hour cooldown that survives Gateway restarts. A resumed session does not trigger the quiet window.
    - Discord limits snapshots for guilds above 75,000 members; there, a member must go offline before a greeting can fire.
    - The system event carries user, guild, and channel IDs, not display names. The agent decides whether to greet.

  </Accordion>

  <Accordion title="Presence configuration">
    OpenClaw updates bot presence when you set a status or activity field, or turn on auto presence.

    Status only:

```json5
{
  channels: {
    discord: {
      status: "idle",
    },
  },
}
```

    Activity (custom status is the default type when `activity` is set):

```json5
{
  channels: {
    discord: {
      activity: "Focus time",
      activityType: 4,
    },
  },
}
```

    Streaming:

```json5
{
  channels: {
    discord: {
      activity: "Live coding",
      activityType: 1,
      activityUrl: "https://twitch.tv/openclaw",
    },
  },
}
```

    | `activityType` | Meaning                                                                 |
    | -------------- | ----------------------------------------------------------------------- |
    | `0`            | Playing                                                                 |
    | `1`            | Streaming (requires `activityUrl`; `activityUrl` requires `activityType: 1`) |
    | `2`            | Listening                                                               |
    | `3`            | Watching                                                                |
    | `4`            | Custom (activity text is the status; emoji optional)                    |
    | `5`            | Competing                                                               |

    Auto presence maps runtime health to Discord status: healthy is online, degraded or unknown is idle, exhausted or unavailable is dnd.

```json5
{
  channels: {
    discord: {
      autoPresence: {
        enabled: true,
        intervalMs: 30000,
        minUpdateIntervalMs: 15000,
      },
    },
  },
}
```

    Defaults: `intervalMs` 30000, `minUpdateIntervalMs` 15000 (must be less than or equal to `intervalMs`).

  </Accordion>

  <Accordion title="Config writes">
    Channel-initiated config writes (`/config set|unset`, when command features are on) are enabled by default. To disable:

```json5
{
  channels: {
    discord: {
      configWrites: false,
    },
  },
}
```

  </Accordion>

  <Accordion title="Gateway proxy">
    `channels.discord.proxy` routes the Discord gateway WebSocket and startup REST lookups (application ID and allowlist resolution) through an HTTP(S) proxy. The WebSocket does not use proxy environment variables from the Gateway process; set this key explicitly.

```json5
{
  channels: {
    discord: {
      proxy: "http://proxy.example:8080",
    },
  },
}
```

    Per account:

```json5
{
  channels: {
    discord: {
      accounts: {
        primary: {
          proxy: "http://proxy.example:8080",
        },
      },
    },
  },
}
```

  </Accordion>

  <Accordion title="PluralKit support">
    PluralKit resolution maps proxied messages to the system member identity:

```json5
{
  channels: {
    discord: {
      pluralkit: {
        enabled: true,
        token: "pk_live_...", // optional; needed for private systems
      },
    },
  },
}
```

    - Allowlists can use `pk:<memberId>`.
    - Member display names match by name or slug only with `channels.discord.dangerouslyAllowNameMatching: true`.
    - Lookups query the PluralKit API with the original message ID.
    - If lookup fails, proxied messages count as bot messages and are dropped unless `allowBots` allows them.

  </Accordion>
</AccordionGroup>

## Receive OpenClaw notifications

OpenClaw can send its [inbox notifications](/web/notifications#receive-notifications-in-chat-apps) (agent finished, questions, approval requests, mentions, OpenClaw ID owner alerts) as Discord DMs from your bot. Notifications only go to your DM with the bot, never to a server channel or thread.

1. **Share a server with the bot.** Discord lets a bot message only people who share a server with it and allow DMs from that server's members (**Server settings → Privacy settings → Direct Messages**, on by default).
2. **Link your Discord account to your profile.** Any of these works:
   - An administrator approves your [DM pairing request](/channels/pairing) in the Control UI and chooses **Link to person** for you.
   - Once the bot accepts your DMs (an approved pairing request or a DM allowlist entry), open **Profile → Channel accounts** in the Control UI, choose **Connect** for the Discord bot account, and send the bot the `link` code it shows, for example `link ABCD-EFGH`. Send the code on its own, in a DM with the bot. Under `dmPolicy: "pairing"`, a sender the bot does not accept yet gets a pairing code instead, and the `link` code is not read.
   - An administrator links your numeric Discord user ID to your profile. Use the numeric ID (with Developer Mode on, right-click your name and choose **Copy User ID**), not your username: bots cannot open a DM by username.
3. **Turn the account on** in **Settings → Notifications → Chat apps**. A linked account stays off until you do.

Each Discord bot account is linked and turned on separately. In a multi-account setup, notifications come from that account's bot, so share a server with that bot too.

Notifications arrive as message components with a bold title that links into the Control UI. A reply the agent already sent to this DM does not also arrive as a notification.

If Discord refuses a notification, nothing retries it. **Settings → Notifications → Chat apps** shows the reason next to the account, such as no shared server or DMs turned off, until a later notification gets through. See [A chat app account says Not delivered](/web/notifications#a-chat-app-account-says-not-delivered).
