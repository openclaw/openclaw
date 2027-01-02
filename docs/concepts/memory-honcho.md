---
summary: "AI-native cross-session memory via the Honcho plugin"
title: "Honcho memory"
read_when:
  - You want persistent memory that works across sessions and channels
  - You want AI-powered recall and user modeling
---

[Honcho](https://honcho.dev) is an external plugin that saves conversations to a dedicated service and builds a profile of each user and agent over time.

## What it provides

- **Cross-session memory**: conversations are saved after every turn, so context survives session resets, compaction, and channel switches.
- **User modeling**: a profile for each user (preferences, facts, communication style) and for the agent (personality, learned behaviors).
- **Semantic search**: search observations from past conversations.
- **Multi-agent awareness**: parent agents track the sub-agents they spawn.

## Available tools

Honcho registers tools the agent can use during conversation:

**Data retrieval (fast, no LLM call):**

| Tool                        | What it does                                           |
| --------------------------- | ------------------------------------------------------ |
| `honcho_context`            | Full user representation across sessions               |
| `honcho_search_conclusions` | Semantic search over stored conclusions                |
| `honcho_search_messages`    | Find messages across sessions (filter by sender, date) |
| `honcho_session`            | Current session history and summary                    |

**Q&A (LLM-powered):**

| Tool         | What it does                                                              |
| ------------ | ------------------------------------------------------------------------- |
| `honcho_ask` | Ask about the user. `depth='quick'` for facts, `'thorough'` for synthesis |

## Getting started

Install the plugin and run setup:

```bash
openclaw plugins install @honcho-ai/openclaw-honcho
openclaw honcho setup
openclaw gateway restart
```

If no Gateway is running and you have no background service, run `openclaw gateway` instead of the last command.

Setup prompts for your API credentials, writes the config, and offers to migrate existing workspace memory files.

The API key comes from [Honcho](https://honcho.dev), not OpenClaw. You need it only for the managed API at `api.honcho.dev`. You can also run Honcho yourself, with no key.

## Configuration

Settings live under `plugins.entries["openclaw-honcho"].config`:

```json5
{
  plugins: {
    entries: {
      "openclaw-honcho": {
        config: {
          apiKey: "your-api-key", // omit for self-hosted
          workspaceId: "openclaw", // memory isolation
          baseUrl: "https://api.honcho.dev",
        },
      },
    },
  },
}
```

For self-hosted instances, point `baseUrl` to your local server (for example
`http://localhost:8000`) and omit the API key.

## Migrating existing memory

`openclaw honcho setup` detects `USER.md`, `MEMORY.md`, `IDENTITY.md`, and `memory/`, and offers to upload them to Honcho. It never deletes or moves the originals.

## Honcho vs builtin memory

|                   | Builtin memory              | Honcho                              |
| ----------------- | --------------------------- | ----------------------------------- |
| **Storage**       | Workspace Markdown files    | Dedicated service (local or hosted) |
| **Cross-session** | Via memory files            | Automatic, built-in                 |
| **User modeling** | Manual (write to MEMORY.md) | Automatic profiles                  |
| **Search**        | Vector + keyword (hybrid)   | Semantic over observations          |
| **Multi-agent**   | Not tracked                 | Parent/child awareness              |
| **Dependencies**  | None                        | Plugin install                      |

You can use both: builtin search keeps local Markdown available alongside Honcho.

## CLI commands

```bash
openclaw honcho setup                        # Configure API key and migrate files
openclaw honcho status                       # Check connection status
openclaw honcho ask <question>               # Query Honcho about the user
openclaw honcho search <query> [-k N] [-d D] # Semantic search over memory
```

## Further reading

- [Plugin source code](https://github.com/plastic-labs/openclaw-honcho)
- [Honcho documentation](https://docs.honcho.dev)
- [Honcho OpenClaw integration guide](https://docs.honcho.dev/v3/guides/integrations/openclaw)

## Related

- [Memory overview](/concepts/memory)
- [Builtin memory engine](/concepts/memory-builtin)
- [Context Engines](/concepts/context-engine)
