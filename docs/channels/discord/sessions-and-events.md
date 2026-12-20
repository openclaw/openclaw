---
summary: "Discord thread-to-session mapping, event wakes, presence, gateway proxy, PluralKit, and DM notifications"
read_when:
  - Mapping Discord threads or channels to sessions
  - Waking an agent on Discord reactions or presence changes
  - Setting bot presence, a gateway proxy, or PluralKit support
  - Receiving OpenClaw notifications as Discord DMs
title: "Discord sessions and events"
sidebarTitle: "Sessions and events"
---

How Discord threads map to sessions, which events wake an agent, and how OpenClaw notifications reach you by DM. For message flow, components, and approvals, see [Discord messaging](/channels/discord/messaging).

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
