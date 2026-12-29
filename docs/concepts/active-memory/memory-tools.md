---
summary: "Choose the memory tools active memory may call, with setups for built-in memory, LanceDB, and Lossless Claw."
read_when:
  - You are choosing which recall tools active memory may call
  - You are wiring active memory to a specific memory provider
title: "Memory tools"
---

## Memory tools

Active Memory uses the recall tools that your memory provider declares:

| Memory provider | Default `toolsAllow`              |
| --------------- | --------------------------------- |
| Built-in memory | `["memory_search", "memory_get"]` |
| LanceDB         | `["memory_recall"]`               |

Set `config.toolsAllow` to choose different tools. Use exact tool names.
Wildcards, `group:*` entries, and core agent tools (`read`, `exec`, `message`,
`web_search`, and similar) are ignored.

`toolsAllow` limits recall; it does not grant access. The parent agent's tool
policy must allow each tool too. If it uses a restrictive profile, add the tools
to `tools.alsoAllow`, as in the
[Lossless Claw example](/concepts/active-memory/memory-tools#lossless-claw).
That also lets the parent agent call them. Explicit denies, and provider, agent,
and sandbox restrictions, still apply.

If only some tools are allowed, recall runs with those. If none are, recall is
skipped and the main reply continues without memory context.

### Built-in memory

No tool settings needed:

```json5
{
  plugins: {
    entries: {
      "active-memory": {
        enabled: true,
        config: {
          agents: ["main"],
        },
      },
    },
  },
}
```

### LanceDB memory

[Install and configure LanceDB](/plugins/memory-lancedb) first. Active Memory
then uses `memory_recall` automatically:

```json5
{
  plugins: {
    entries: {
      "active-memory": {
        enabled: true,
        config: {
          agents: ["main"],
          promptAppend: "Use memory_recall for long-term user preferences, past decisions, and previously discussed topics. If recall finds nothing useful, return NONE.",
        },
      },
    },
  },
}
```

This searches LanceDB's stored memories. `rememberAcrossConversations` does not
make private session transcripts available through `memory_recall`.

### Lossless Claw

[Lossless Claw](https://github.com/martian-engineering/lossless-claw) is an
external context-engine plugin with its own recall tools. Install it with
`openclaw plugins install @martian-engineering/lossless-claw`, and set it up as a
[context engine](/concepts/context-engine).

Then allow its tools for the parent agent and list them in `toolsAllow`. Merge
this into your existing agent config:

```json5
{
  agents: {
    entries: {
      main: {
        tools: {
          profile: "coding",
          alsoAllow: ["lcm_grep", "lcm_describe", "lcm_expand_query"],
        },
      },
    },
  },
  plugins: {
    slots: {
      contextEngine: "lossless-claw",
    },
    entries: {
      "lossless-claw": {
        enabled: true,
      },
      "active-memory": {
        enabled: true,
        config: {
          agents: ["main"],
          toolsAllow: ["memory_search", "lcm_grep", "lcm_describe", "lcm_expand_query"],
          promptAppend: "Use lcm_grep first for compacted conversation recall. Use lcm_describe to inspect a specific summary. Use lcm_expand_query only when the latest user message needs exact details that may have been compacted away. Return NONE if the retrieved context is not clearly useful.",
        },
      },
    },
  },
}
```

- `tools.allow` and `tools.alsoAllow` cannot be used in the same scope. If the
  agent already sets `tools.allow`, see [Tool policy](/gateway/config-tools).
- Do not add `lcm_expand`. Lossless Claw uses it internally.
- Keep `memory_search` in the list if you use `rememberAcrossConversations`.
  Without it, recall across conversations stops working.
