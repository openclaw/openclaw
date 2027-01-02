---
summary: "Heartbeat migration, system agent, compaction, context pruning, block streaming, and typing indicators"
read_when:
  - Migrating heartbeat settings or configuring the system agent
  - Tuning auto-compaction or context pruning
  - Changing how partial replies and typing indicators are sent
title: "Configuration — agent heartbeat, compaction, and streaming"
---

`agents.defaults.*` keys for background ownership, compaction, pruning, and how partial replies reach a chat.

## `agents.defaults.heartbeat`

Heartbeats are now ordinary automation jobs. If your config still has `agents.defaults.heartbeat` or `agents.entries.<id>.heartbeat`, run `openclaw doctor --fix` before you start the upgraded Gateway. Doctor keeps the schedule, model, and delivery settings.

Edit or disable the job in **Automations**. See [Heartbeat migration](/gateway/heartbeat) and [Monitoring policies](/automation/cron-jobs/schedules#monitoring-policies).

## `agents.defaults.systemAgent`

Chooses the agent that owns system work when a request names no agent. That includes background tasks, unbound channel messages, sessions without an agent, and Talk:

```json5
{
  agents: {
    defaults: {
      systemAgent: { agentId: "ops" },
    },
  },
}
```

Set it with `openclaw config set agents.defaults.systemAgent.agentId <id>`. You need it only when you have several agents; a single agent owns this work automatically.

An `agentId` in a request, `--agent <id>`, and channel bindings always win. Some commands, such as `openclaw models`, still require `--agent`. Without an owner, background work fails with an error that tells you what to set.

Doctor may also write two keys during an upgrade. Leave them in place:

| Key                                       | Purpose                                            |
| ----------------------------------------- | -------------------------------------------------- |
| `agents.defaults.authInheritance.agentId` | Which agent's credentials others inherit.          |
| `agents.defaults.sessionStore.agentId`    | Which agent owns old sessions without an agent id. |

## `agents.defaults.compaction`

```json5
{
  agents: {
    defaults: {
      compaction: {
        enabled: true, // compact before a request that would not fit (default: true)
        idle: true, // prepare summaries in the background, near the limit and while idle (default: true)
        keepRecentTokens: 20000,
        timeoutSeconds: 180,
        postIndexSync: "async", // off | async | await
        maxActiveTranscriptBytes: "20mb", // fresh-thread seed and model-switch history limit
        notifyUser: true, // start/complete and memory-flush notices (default: false)
        memoryFlush: {
          enabled: true,
          softThresholdTokens: 4000,
          forceFlushTranscriptBytes: "2mb",
        },
      },
    },
  },
}
```

Compaction replaces older history with a summary. The session's own model writes it, except after a long break without a ready summary, when a utility model from the same provider and account does. See [Compaction](/concepts/compaction).

| Key                                     | Default   | Effect                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `enabled`                               | `true`    | Compact before a request that would not fit. When `false`, `/compact` and overflow recovery still work.                                                                                                                                                                                                                                                                              |
| `idle`                                  | `true`    | Prepare summaries in the background: after a reply that brings a session within 60,000 tokens of its compaction limit (15% of the window if that is smaller), and while a session of at least 150,000 prompt tokens is idle. Each one is an extra model request. Off when `promptCacheKeepWarm` or `enabled` is `false`. See [Idle summary](/reference/prompt-caching#idle-summary). |
| `keepRecentTokens`                      | `20000`   | How much recent conversation stays word for word.                                                                                                                                                                                                                                                                                                                                    |
| `timeoutSeconds`                        | `180`     | Stop a compaction request or background memory save after this long without output. Even with continuous output, background saves stop after 3 times this value (9 minutes by default) and compaction stops after 10 times this value.                                                                                                                                               |
| `postIndexSync`                         | `"async"` | Reindex session memory afterward. `"await"` waits for it. `"off"` skips it.                                                                                                                                                                                                                                                                                                          |
| `maxActiveTranscriptBytes`              | Unset     | Limit the history sent when a runtime such as [Codex](/plugins/codex-harness/compaction) starts a new thread, or after a [model switch](/concepts/model-failover). Bytes or a string such as `"20mb"`. `0` disables it.                                                                                                                                                              |
| `notifyUser`                            | `false`   | Send short notices when compaction starts or finishes, a summary is degraded, or only recent history fits. The Gateway log always records the last two.                                                                                                                                                                                                                              |
| `memoryFlush.enabled`                   | `true`    | Let the agent save important memories before compaction.                                                                                                                                                                                                                                                                                                                             |
| `memoryFlush.softThresholdTokens`       | `4000`    | Save memories when the context is this close to compaction, or earlier, once a background summary is ready.                                                                                                                                                                                                                                                                          |
| `memoryFlush.forceFlushTranscriptBytes` | `"2mb"`   | Save memories when the history reaches this size. `0` disables it.                                                                                                                                                                                                                                                                                                                   |

Custom summary construction belongs to a [context engine](/concepts/context-engine). Use
`before_prompt_build` when post-compaction context must be injected into later
model prompts.

## `agents.defaults.contextPruning`

Removes **old tool results** from what is sent to the model. Saved session history does not change. Set `mode: "cache-ttl"` to turn it on.

```json5
{
  agents: {
    defaults: {
      contextPruning: {
        mode: "cache-ttl", // off (default) | cache-ttl
        ttl: "1h", // duration string; bare numbers are minutes (default 5m)
        tools: { allow: [], deny: [] }, // tool names eligible for / excluded from pruning
        anthropicToolClearing: false, // true lets Anthropic clear old results (direct API key only)
        hardClear: {
          enabled: true, // false skips the hard-clear step
          placeholder: "[Old tool result content cleared]",
        },
      },
    },
  },
}
```

<Accordion title="cache-ttl mode behavior">

- After `ttl` passes, OpenClaw shortens large tool results to their beginning and end. If that is not enough, it replaces older results with the placeholder.
- `ttl` defaults to 5 minutes. With the bundled Anthropic plugin, it is `1h`.
- Images and the most recent assistant messages are never removed.

</Accordion>

See [Session Pruning](/concepts/session-pruning) for behavior details.

## `agents.defaults.promptCacheKeepWarm`

Keeps an idle session's prompt cache warm, so your next message costs less. Shortly before the cache expires, the Gateway sends a small request. On by default.

```json5
{
  agents: {
    defaults: {
      promptCacheKeepWarm: false, // default true
    },
  },
}
```

See [Prompt caching](/reference/prompt-caching#idle-keep-warm) for what it covers and what it costs.

## Block streaming

```json5
{
  agents: {
    defaults: {
      blockStreamingDefault: "off", // on | off
      blockStreamingBreak: "text_end", // text_end | message_end
      blockStreamingChunk: { minChars: 800, maxChars: 1200, breakPreference: "paragraph" },
      blockStreamingCoalesce: { idleMs: 1000 },
      humanDelay: { mode: "natural" }, // off (default) | natural | custom (use minMs/maxMs)
    },
  },
}
```

- Non-Telegram channels require explicit `*.streaming.block.enabled: true` to enable block replies. QQ Bot is the exception: it has no `streaming.block` keys and streams block replies unless `channels.qqbot.streaming.mode` is `"off"`.
- Channel overrides: `channels.<channel>.streaming.block.coalesce` (and per-account variants). Discord, Google Chat, Mattermost, MS Teams, Signal, and Slack default `minChars: 1500` / `idleMs: 1000`.
- `blockStreamingChunk.breakPreference`: preferred chunk boundary (`"paragraph" | "newline" | "sentence"`).
- `humanDelay`: randomized pause between block replies. Default: `off`. `natural` = 800-2500ms. `custom` uses `minMs`/`maxMs` (falls back to the natural range for any unset bound). Per-agent override: `agents.entries.*.humanDelay`.

See [Streaming](/concepts/streaming) for behavior + chunking details.

## Typing indicators

```json5
{
  agents: {
    defaults: {
      typingMode: "instant", // never | instant | thinking | message
      typingIntervalSeconds: 6,
    },
  },
}
```

- Defaults: `instant` for direct chats/mentions, `message` for unmentioned group chats.
- Per-agent override: `agents.entries.*.typingMode`.

See [Typing Indicators](/concepts/typing-indicators).

## Related

- [Configuration — agents](/gateway/config-agents)
- [Compaction](/concepts/compaction)
- [Automations](/automation/cron-jobs)
