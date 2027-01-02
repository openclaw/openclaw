---
summary: "Configure the official external LanceDB memory plugin, including local Ollama-compatible embeddings"
read_when:
  - You are configuring the memory-lancedb plugin
  - You want LanceDB-backed long-term memory with auto-recall or auto-capture
  - You are using local OpenAI-compatible embeddings such as Ollama
title: "Memory LanceDB"
sidebarTitle: "Memory LanceDB"
---

`memory-lancedb` is an official external plugin that stores long-term memory in
LanceDB with vector search. It can recall relevant memories before a model turn
and capture important facts after a response.

## Installation

```bash
openclaw plugins install @openclaw/memory-lancedb
```

Installing it enables the plugin and switches `plugins.slots.memory` to
`memory-lancedb`. If another plugin currently owns the memory slot, that plugin
is disabled with a warning.

<Note>
`memory.search.rememberAcrossConversations` does not work with LanceDB. Use
`autoRecall`, or the `memory_recall` tool through
[advanced Active Memory](/concepts/active-memory#lancedb-memory).
</Note>

## Quick start

```json5
{
  plugins: {
    slots: {
      memory: "memory-lancedb",
    },
    entries: {
      "memory-lancedb": {
        enabled: true,
        config: {
          embedding: {
            provider: "openai",
            model: "text-embedding-3-small",
          },
          autoRecall: true,
          autoCapture: false,
        },
      },
    },
  },
}
```

The change applies to a running Gateway automatically. To check the plugin:

```bash
openclaw plugins inspect memory-lancedb --runtime --json
```

## Host memory status and search

When `memory-lancedb` owns the memory slot, Doctor, `openclaw memory status`, and
the Control UI Memory overview report it as the memory provider. It answers the
Gateway methods `memory.status`, `memory.search` with `version: 2`, and
`memory.get`. Operators and owner-private sessions can read that agent's memories.
Other sessions receive no stored hits. The plugin's own tools and
automatic recall follow that rule only with `ownerOnly` on; see
[Who can use stored memories](#who-can-use-stored-memories).

The Control UI Memories tab cannot search or open LanceDB memories. Use
`memory_recall`, `openclaw ltm`, or the Gateway methods instead.

| Status        | Meaning                                                    |
| ------------- | ---------------------------------------------------------- |
| `ready`       | The store is readable and no embedding failure is recorded |
| `degraded`    | The latest embedding request failed                        |
| `unavailable` | The store cannot be read                                   |

Status does not test the embedding service.

If embedding credentials are unavailable, inspect the Gateway log, resolve the
secret-provider failure, run `openclaw secrets reload`, and retry memory search.

## Who can use stored memories

By default, an agent's stored memories are open to its group chats, channels, and
direct chats with anyone. People there can get your memories in a reply and can
have the agent delete them.

Turn on `ownerOnly` if your bot is in group chats or channels, or if anyone but
you can message it:

```bash
openclaw config set plugins.entries.memory-lancedb.config.ownerOnly true
```

With it on, `memory_recall`, `memory_forget`, and automatic recall work only on
turns the Gateway gives an owner-private memory audience for that agent: the
owner's own turns in direct chats, the sessions spawned from them, and scheduled
runs linked to one of them. The owner is whoever `commands.ownerAllowFrom` lists,
plus Control UI and local WebChat clients with `operator.admin`. A channel's
`allowFrom` or a pairing approval lets someone talk to the agent but does not
make them the owner.

`ownerOnly` limits which turns can use stored memories, not who can read the
replies. Your turn in a dashboard chat counts as an owner's direct chat even if
other people can read that session. They can see any stored memory the agent uses
in a reply there, and the reply stays in the session's history for later turns,
including theirs. The session's [sharing settings](/concepts/multi-user) decide
who can read it.

Set an owner before you turn it on, or your own channel chats are refused too. If
none is configured yet, you can
[make a sender the first owner](/channels/pairing#approve-from-the-cli) when you
approve their pairing request. `openclaw doctor` warns when no owner is
configured.

Every other turn is refused: group chats and channels (including the owner's own
messages there), messages from anyone else in a direct chat, and sessions with no
chat, such as unlinked scheduled jobs, hook runs, Gateway `tools.invoke` calls,
and `openclaw agent --session-key` runs on a key that names no chat. The tools
return a refusal that names the reason and the next step, and automatic recall
skips the turn before its prompt reaches the embedding provider. Each turn's
access is fixed when its tools are prepared, from the audience the Gateway gave
that turn.

`ownerOnly` does not limit saving. `memory_store` works wherever the turn's tool
policy allows it, and automatic capture also needs `autoCapture`. Neither saves
from incognito sessions. A turn that cannot recall gets the same receipt whether
the text is new or already stored. Operators can still list and search the store
with `openclaw ltm`.

After you turn `ownerOnly` on, stop the Gateway and start it again. Until then,
other people can still get stored memories: the automatic reload waits for running
turns, and an older OpenClaw version can repeat an Active Memory summary made
before the change. A restart that keeps the same process does not clear that
summary. Then send `/new` in shared chats that already used stored memories,
because their history still contains them. With `gateway.reload.mode: "off"`, the
setting does nothing until you restart the Gateway.

Plugin versions without this setting have no owner-only protection. If you go
back to one, guests can recall and delete stored memories again. Remove the
setting before you install that version, because it will not install while the
setting is saved, even as `false`.

If you remove the setting while the Gateway is running, the protection ends
without a restart. To keep guests out, stop the Gateway first and keep it stopped
until LanceDB is disabled:

1. Stop the Gateway. If you use OpenClaw.app, quit it first, because it can start
   the Gateway again. Then run `openclaw gateway stop`, or use whatever else runs
   your Gateway. Continue only when `openclaw gateway status` shows a failed
   connectivity check and no running service.
2. Run `openclaw config unset plugins.entries.memory-lancedb.config.ownerOnly`.
3. Install the older version. Do not let the install start the Gateway.
4. Run `openclaw plugins disable memory-lancedb`.
5. Start the Gateway again, or reopen OpenClaw.app.

Disabling LanceDB turns memory off for you too, and keeps the plugin's settings
and stored memories.

If the older version is already installed and the Gateway will not start, do
step 1 first, so the Gateway cannot start again with LanceDB on. Then delete
`ownerOnly` from `openclaw.json` by hand and continue with step 4. Do not use
`openclaw doctor --fix` for this: it can turn the plugin off and remove all its
settings.

## Embedding config

`embedding` is required and must include at least one field. `provider`
defaults to `openai`; `model` defaults to `text-embedding-3-small`.

| Field                  | Type          | Notes                                                                    |
| ---------------------- | ------------- | ------------------------------------------------------------------------ |
| `embedding.provider`   | string        | Adapter id, e.g. `openai`, `github-copilot`, `ollama`. Default `openai`. |
| `embedding.model`      | string        | Default `text-embedding-3-small`.                                        |
| `embedding.apiKey`     | string        | Optional; supports `${ENV_VAR}` expansion.                               |
| `embedding.baseUrl`    | string        | Optional; supports `${ENV_VAR}` expansion.                               |
| `embedding.dimensions` | integer (>=1) | Required for models not in the built-in table (see below).               |

Choose one of two setups:

- **Provider adapter** (default): set `embedding.provider` and omit
  `embedding.apiKey` and `embedding.baseUrl`. The plugin uses the provider's auth
  profile, environment variable, or `models.providers.<provider>.apiKey`. Use this
  for `github-copilot`, `ollama`, and other bundled providers with embeddings.
- **OpenAI-compatible endpoint**: leave `embedding.provider` unset (or
  `"openai"`) and set `embedding.apiKey` plus `embedding.baseUrl`.

<Warning>
Existing memories are not re-embedded when you change `embedding.provider`,
`embedding.model`, or `embedding.dimensions`. Plan a rebuild of the store before
you change any of them.
</Warning>

For OpenAI, a stored Codex OAuth profile works when the account grants embedding
access. Sign in with ChatGPT token sharing does not. You can also use an API key
through a profile, `OPENAI_API_KEY`, or `models.providers.openai.apiKey`.

```json5
{
  plugins: {
    entries: {
      "memory-lancedb": {
        enabled: true,
        config: {
          embedding: {
            provider: "github-copilot",
            model: "text-embedding-3-small",
          },
        },
      },
    },
  },
}
```

### Dimensions

OpenClaw knows the dimensions of `text-embedding-3-small` (1536) and
`text-embedding-3-large` (3072) only. Any other model needs an explicit
`embedding.dimensions`, for example ZhiPu `embedding-3` at 2048 dimensions:

```json5
{
  plugins: {
    entries: {
      "memory-lancedb": {
        enabled: true,
        config: {
          embedding: {
            apiKey: "${ZHIPU_API_KEY}",
            baseUrl: "https://open.bigmodel.cn/api/paas/v4",
            model: "embedding-3",
            dimensions: 2048,
          },
        },
      },
    },
  },
}
```

## Ollama embeddings

Set `embedding.provider: "ollama"`. It follows the same auth and base URL rules as
the [Ollama](/providers/ollama) provider.

```json5
{
  plugins: {
    slots: {
      memory: "memory-lancedb",
    },
    entries: {
      "memory-lancedb": {
        enabled: true,
        config: {
          embedding: {
            provider: "ollama",
            baseUrl: "http://127.0.0.1:11434",
            model: "mxbai-embed-large",
            dimensions: 1024,
          },
          recallMaxChars: 400,
          autoRecall: true,
          autoCapture: false,
        },
      },
    },
  },
}
```

`mxbai-embed-large` needs explicit `dimensions`. For small local embedding models,
lower `recallMaxChars` if the server returns context-length errors.

## Recall and capture limits

| Setting           | Default | Range                       | Applies to                                                        |
| ----------------- | ------- | --------------------------- | ----------------------------------------------------------------- |
| `recallMaxChars`  | `1000`  | 100-10000                   | Recall query length and each escaped model-visible recalled item. |
| `captureMaxChars` | `500`   | 100-10000                   | `memory_store` input limit and auto-capture eligibility.          |
| `customTriggers`  | `[]`    | 0-50 items, each ≤100 chars | Literal phrases that make auto-capture consider a message.        |

`recallMaxChars` applies to automatic recall, `memory_recall`, `memory_forget`
queries, and `openclaw ltm search`. Automatic recall and `memory_recall` each have
15 seconds.

`memory_store` rejects text longer than `captureMaxChars`.

Auto-capture considers messages with built-in English, Czech, Chinese, Japanese,
and Korean memory phrases (`remember`, `prefer`, `记住`, `覚えて`, `기억해`, and
similar) plus your `customTriggers`. It saves at most 3 memories per turn, and
skips text that looks like transport metadata or prompt injection. It requires
`memory_store` to be allowed for that turn. A message is not captured twice while
it stays in the conversation.

Older versions could save OpenClaw's own "Your previous reply was not delivered"
instructions as memories. Recall and Knowledge imports skip a row that still has
the instruction's full wording. Skipped rows stay in the database, and
`openclaw ltm list` still shows them.

Every memory belongs to one agent, and other agents cannot read or delete it. An
agent with memory search disabled (`memory.search.enabled: false`) gets no memory
tools, automatic recall, or capture.

Incognito sessions skip automatic recall and capture, and `memory_store` refuses to
save. Explicit recall calls still work normally.

## Commands

`openclaw ltm` is available whenever the plugin is installed, even when it does not
own the memory slot:

```bash
openclaw ltm list [--agent <id>] [--limit <n>] [--order-by-created-at]
openclaw ltm search <query> [--agent <id>] [--limit <n>]
openclaw ltm stats [--agent <id>]
openclaw ltm optimize
```

`ltm stats` times out after 60 seconds. A database with no memory table reports
zero.

### Compact a local table

Stop every Gateway and command using the table, including other profiles that
share its `dbPath`, then run:

```bash
openclaw ltm optimize
```

The command compacts small fragments of the whole table, across all agents, and
prints counts before and after. No memories are deleted. Older table versions are
kept, so disk usage may not shrink.

It refuses to run while a Gateway or another plugin process has the table open.
Older plugin versions and external LanceDB scripts are not detected, so stop them
too. Remote tables are not supported. Restart the Gateways afterwards.

### Query memories

`ltm query` runs a non-vector query directly against the LanceDB table:

```bash
openclaw ltm query --agent research --cols id,text,createdAt --limit 20
openclaw ltm query --filter "category = 'preference'" --order-by createdAt:desc
```

| Flag                              | Default                                 | Notes                                                                                                                         |
| --------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `--agent <id>`                    | configured default agent                | Selects the agent. Available on `list`, `search`, `query`, and `stats`.                                                       |
| `--cols <columns>`                | `id,text,importance,category,createdAt` | Comma-separated columns.                                                                                                      |
| `--filter <condition>`            | none                                    | One comparison over an output column, such as `category = 'preference'` or `importance >= 0.8`. String values must be quoted. |
| `--limit <n>`                     | `10`                                    | Positive integer.                                                                                                             |
| `--order-by <column>:<asc\|desc>` | none                                    | Sorts the results.                                                                                                            |

Agents get three tools from the active memory plugin:

- `memory_recall`: vector search over stored memories.
- `memory_store`: save a fact, preference, decision, or entity. Rejects text
  that looks like prompt injection and skips exact duplicates.
- `memory_forget`: delete by `memoryId`, or by `query`. A single match above 90%
  is deleted automatically; otherwise the tool lists candidate IDs.

## Storage

LanceDB data defaults to `memory/lancedb` under the active OpenClaw state
directory: `~/.openclaw/memory/lancedb` for the default profile.
`OPENCLAW_STATE_DIR` or `--profile <name>` (`~/.openclaw-<name>`) move it with
the state directory. See [Paths and instances](/help/environment#paths-and-instances).

If you upgrade from a release that shared `~/.openclaw/memory/lancedb` between
profiles, named profiles and custom state directories start with an empty store.
Set `dbPath: "~/.openclaw/memory/lancedb"` to keep using the shared one.

Override the path with `dbPath`:

```json5
{
  plugins: {
    entries: {
      "memory-lancedb": {
        enabled: true,
        config: {
          dbPath: "/srv/openclaw/memory/lancedb",
          embedding: {
            apiKey: "${OPENAI_API_KEY}",
            model: "text-embedding-3-small",
          },
        },
      },
    },
  },
}
```

If your database predates per-agent ownership, run `openclaw doctor --fix`. It
assigns the old memories to the configured default agent. They stay unavailable
until then.

`storageOptions` accepts string key/value pairs for LanceDB storage backends
(e.g. S3-compatible object storage) and supports `${ENV_VAR}` expansion:

```json5
{
  plugins: {
    entries: {
      "memory-lancedb": {
        enabled: true,
        config: {
          dbPath: "s3://memory-bucket/openclaw",
          storageOptions: {
            access_key: "${AWS_ACCESS_KEY_ID}",
            secret_key: "${AWS_SECRET_ACCESS_KEY}",
            endpoint: "${AWS_ENDPOINT_URL}",
          },
          embedding: {
            apiKey: "${OPENAI_API_KEY}",
            model: "text-embedding-3-small",
          },
        },
      },
    },
  },
}
```

## Runtime dependencies and platform support

npm installs the LanceDB binary for your platform. If it is missing or fails to
load, reinstall or update the plugin and restart the Gateway.

LanceDB has no native build for `darwin-x64` (Intel Mac). There, use the default
memory backend, run the Gateway on another platform, or disable `memory-lancedb`.

## Troubleshooting

### Embedding provider cleanup failed

Restart the Gateway to free the remaining resources.

### Input length exceeds the context length

The embedding model rejected the recall query:

```text
memory-lancedb: recall failed: Error: 400 the input length exceeds the context length
```

Lower `recallMaxChars`; the new limit applies to the next memory operation:

```json5
{
  plugins: {
    entries: {
      "memory-lancedb": {
        config: {
          recallMaxChars: 400,
        },
      },
    },
  },
}
```

For Ollama, also verify the embedding server is reachable from the Gateway
host using its native embed endpoint:

```bash
curl http://127.0.0.1:11434/api/embed \
  -H "Content-Type: application/json" \
  -d '{"model":"mxbai-embed-large","input":"hello"}'
```

### Unsupported embedding model

Set `embedding.dimensions` to the vector size the model reports. See
[Dimensions](#dimensions).

### Plugin loads but no memories appear

Confirm `plugins.slots.memory` points at `memory-lancedb`, then run:

```bash
openclaw ltm stats
openclaw ltm search "recent preference"
```

If `autoCapture` is disabled, the plugin still recalls existing memories but
does not store new ones automatically. Use the `memory_store` tool, or enable
`autoCapture`.

## Related

- [Memory overview](/concepts/memory)
- [Active memory](/concepts/active-memory)
- [Memory search](/concepts/memory-search)
- [Memory Wiki](/plugins/memory-wiki)
- [Ollama](/providers/ollama)
