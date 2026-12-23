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

### Decision model escalation

In `mode: "escalate"`, Active Memory can ask the agent's
[Decision model](/concepts/decision-models), with
[Decision assistance](/concepts/experimental-features) enabled, whether a turn needs deep recall
instead of relying only on the built-in intent matcher:

```json5
{
  agents: {
    defaults: {
      experimental: { decisionAssistance: true },
      decisionModel: "onnx/gliclass-edge-v3.0",
    },
  },
  plugins: {
    entries: {
      "active-memory": {
        enabled: true,
        config: { mode: "escalate", escalationDecision: true },
      },
    },
  },
}
```

Active Memory asks one Boolean question (`deepRecall`) for purpose
`active-memory/escalation`, only after rule-based recall has not produced a
strong hit. A `probabilityTrue` of at least 0.5 runs deep recall; a lower value
skips it. The request carries only the bounded latest user message and search
query, and it must answer within the remaining preflight budget (at most one
second); a late answer never replaces the matcher. The request uses optional
priority, so it never takes a provider's last free evaluation slot. Without Decision assistance
or a selected Decision model, and when the model is unavailable or busy, fails, times
out, or returns an invalid answer, the built-in intent matcher decides as
before. Active Memory checks both opt-ins once, when the turn starts; a change applies to the next turn. Modes `"off"` and `"always"` never ask. Hosted Decision models receive
that bounded text and may charge for each evaluation; prefer a local model for
per-turn use.
