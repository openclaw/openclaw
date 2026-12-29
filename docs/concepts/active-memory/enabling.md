---
summary: "Let a personal agent remember across conversations, or start from an advanced Active Memory config."
read_when:
  - You want cross-conversation recall for a personal agent
  - You want a safe advanced starter config for the plugin
title: "Enabling active memory"
---

## Remember across conversations

For a personal or fully trusted agent, one setting lets it search its other
private conversations before it replies:

```json5
{
  agents: {
    entries: {
      personal: {
        memory: {
          search: {
            rememberAcrossConversations: true,
          },
        },
      },
    },
  },
}
```

This is on by default when `session.dmScope` is unset or `"main"` and no binding
overrides `session.dmScope`. If you configured any DM isolation, it is off by
default. An explicit `true` or `false` always wins.

What it can and cannot recall:

- Private direct chats and persistent private UI chats can recall one another.
- Groups and channels are never searched, and never receive recalled text.
- Other agents' transcripts are never searched.

It does not change `tools.sessions.visibility` or give the agent wider
`sessions_*` access. `MEMORY.md` and `memory/*.md` work as before.

The Active Memory plugin must stay enabled. Recall can add a short delay to a
reply. This setting needs a memory provider that supports it; the built-in one
does. Run `openclaw doctor` to find an unsupported provider or a missing
`memory_search` tool.

## Advanced Active Memory quick start

Use the plugin config when you want control over agents, chat types, and
prompts. This example enables recall for the `main` agent in direct messages:

```json5
{
  plugins: {
    entries: {
      "active-memory": {
        enabled: true,
        config: {
          enabled: true,
          mode: "escalate",
          agents: ["main"],
          allowedChatTypes: ["direct"],
          modelFallback: "google/gemini-3-flash",
          queryMode: "recent",
          promptStyle: "balanced",
          timeoutMs: 15000,
          maxSummaryChars: 220,
          persistTranscripts: false,
          logging: true,
        },
      },
    },
  },
}
```

The Gateway applies this change [without a restart](/gateway/configuration#what-hot-applies-vs-what-needs-a-restart).

To watch it work in a conversation, send:

```text
/verbose on
/trace on
```

See the [configuration reference](/concepts/active-memory/configuration) for
every key, and [When it runs](/concepts/active-memory/how-it-works#when-it-runs)
for eligible conversations.
