---
doc-schema-version: 1
summary: "The default SQLite-based memory backend with keyword, vector, and hybrid search"
title: "Builtin memory engine"
read_when:
  - You want to understand the default memory backend
  - You want to configure embedding providers or hybrid search
  - You are migrating from the removed QMD memory backend
---

The builtin engine is the default memory backend. It stores the memory index in the
agent's SQLite database and needs no setup. If your agents use PostgreSQL, see
[PostgreSQL search and requirements](/gateway/postgresql#search-on-postgresql).

## What it provides

- **Keyword search**, including Chinese, Japanese, and Korean.
- **Vector search** with embeddings from any supported provider.
- **Hybrid search** that combines both, ranks by relevance, age, and importance, and
  reduces near-duplicate results.
- **Trigger recall** that adds matching memories before a reply without a model call.
- **sqlite-vec acceleration** for faster vector search (optional).

It does not rerank results with a model.

If vector search takes longer than 30 seconds, `memory_search` returns the keyword
matches from memory files with a partial-result warning.

<a id="when-to-use" />

It suits most users. Consider [Honcho](/concepts/memory-honcho) if you want automatic user
modeling across sessions.

## Getting started

By default, the builtin engine uses OpenAI embeddings. If `OPENAI_API_KEY` or
`models.providers.openai.apiKey` is already configured, vector search works
with no extra memory config.

To set a provider explicitly:

```json5
{
  memory: {
    search: {
      provider: "openai",
    },
  },
}
```

Without an embedding provider, only keyword search is available.

To force local GGUF embeddings, configure the bundled
[llama.cpp provider](/plugins/llama-cpp), then point `local.modelPath` at a
GGUF file:

```json5
{
  memory: {
    search: {
      provider: "local",
      fallback: "none",
      local: {
        modelPath: "hf:ggml-org/embeddinggemma-2-GGUF/embeddinggemma-2-Q8_0.gguf",
      },
    },
  },
}
```

If you already have a local index, read
[upgrading local embeddings](/plugins/llama-cpp#upgrading-local-embeddings) before you
change the model.

## Supported embedding providers

<!-- openclaw-plugin-inventory:embedding-start -->

<!-- Generated from plugin manifests. Run `pnpm plugins:inventory:gen` to rebuild. -->

These repository plugins serve memory embeddings, and availability on your host depends on installation, configuration, and credentials.
Run `openclaw infer embedding providers` to see providers on this host.

| Provider id      | Plugin                                              | Availability                                                         |
| ---------------- | --------------------------------------------------- | -------------------------------------------------------------------- |
| `bedrock`        | [amazon-bedrock](/plugins/reference/amazon-bedrock) | [Install separately](/plugins/reference/amazon-bedrock#distribution) |
| `clawrouter`     | [clawrouter](/plugins/reference/clawrouter)         | Included in OpenClaw                                                 |
| `deepinfra`      | [deepinfra](/plugins/reference/deepinfra)           | [Install separately](/plugins/reference/deepinfra#distribution)      |
| `gemini`         | [google](/plugins/reference/google)                 | Included in OpenClaw                                                 |
| `github-copilot` | [github-copilot](/plugins/reference/github-copilot) | Included in OpenClaw                                                 |
| `google`         | [google](/plugins/reference/google)                 | Included in OpenClaw                                                 |
| `lmstudio`       | [lmstudio](/plugins/reference/lmstudio)             | Included in OpenClaw                                                 |
| `local`          | [llama-cpp](/plugins/llama-cpp)                     | Included in OpenClaw                                                 |
| `mistral`        | [mistral](/plugins/reference/mistral)               | [Install separately](/plugins/reference/mistral#distribution)        |
| `ollama`         | [ollama](/plugins/reference/ollama)                 | Included in OpenClaw                                                 |
| `omlx`           | [omlx](/plugins/reference/omlx)                     | Included in OpenClaw                                                 |
| `openai`         | [openai](/plugins/reference/openai)                 | Included in OpenClaw                                                 |
| `qianfan`        | [qianfan](/plugins/reference/qianfan)               | [Install separately](/plugins/reference/qianfan#distribution)        |
| `voyage`         | [voyage](/plugins/reference/voyage)                 | [Install separately](/plugins/reference/voyage#distribution)         |

<!-- openclaw-plugin-inventory:embedding-end -->

For any other OpenAI-compatible `/v1/embeddings` endpoint, use `openai-compatible`.

## How indexing works

OpenClaw indexes `MEMORY.md`, `USER.md` if it exists, and `memory/*.md`. It stores the
index in `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`. Text is split into
chunks of 400 tokens with an 80-token overlap by default.

**When changes become searchable**

| Source              | Indexed                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------ |
| Memory files        | About 1.5 seconds after a change, by default                                                     |
| Session transcripts | After the agent has been idle for 30 seconds, or between turns if it is busy for about 5 minutes |

After a Gateway start, this begins when the agent first uses memory.

If results are out of date, search returns a warning. OpenClaw also checks for missed
changes every five minutes. `openclaw memory search` updates the index before it returns.

**When transcripts are indexed**

OpenClaw indexes session transcripts only while something reads them: Active Memory (off by
default), [Voice Call](/plugins/voice-call) fast context with the `sessions` source, or
`memory_search` with [`sessions` in `sources`](/reference/memory-config#session-memory-search).
After you turn one on, the first recall can wait for the index.

When nothing reads them, OpenClaw keeps the existing index but adds no new messages. A deleted
chat leaves it within about five minutes if the agent has used memory since the Gateway
started, or else soon after it next does. An index rebuild can delay this. If the chat was
archived rather than permanently deleted, its archive can be indexed again once something reads
transcripts. An archive that is already indexed stays until its file is removed.

A rebuild while nothing reads transcripts leaves them out. To keep them out, also set
`rememberAcrossConversations: false` and remove `sessions` from `sources`.

**When you must rebuild**

After you add, remove, or exclude a folder, OpenClaw rebuilds the index on its own, starting
with the next search. Until it finishes, search returns notes that were already indexed, with a
warning. Notes in removed or excluded folders disappear at once.

If you change the embedding provider, model, or sources, search can stop until you
rebuild. See [provider selection](/reference/memory-config#provider-selection). To rebuild:

```bash
openclaw memory index --force --agent <id>
```

Search keeps using the old index during a rebuild, and if the rebuild fails.

**When the embedding provider fails**

Keyword search still works. OpenClaw tries again on its own. Failed session indexing is
tried again after 1, 5, and 15 minutes.

**File watching**

If the system cannot watch files, OpenClaw checks for changes on a timer and logs a
warning. Fix the problem and restart the Gateway to use native watching again. The
default check interval is 30 seconds. `CHOKIDAR_USEPOLLING` forces this mode, and
`CHOKIDAR_INTERVAL` sets the interval in milliseconds (minimum 20). Short intervals use
more CPU.

**After an upgrade**

Automatic recall can stay empty for a while as OpenClaw updates older entries in the
background. Replies continue as normal. Before you go back to an older build, read
[database versioning and rollback](/reference/database-schemas/versioning).

If you use another memory plugin, that plugin handles recall and this index is not used.

<Info>
You can also index Markdown files outside the workspace with
`memory.search.extraPaths`. See the
[configuration reference](/reference/memory-config#additional-memory-paths).
</Info>

## Migrating from QMD

The QMD memory backend was removed. Run:

```bash
openclaw doctor --fix
```

Doctor removes the `memory.backend`, `memory.qmd`, and `memory.search.qmd` settings. It
moves QMD paths and collections to `memory.search.extraPaths`. If QMD indexed your
sessions, Doctor turns on session indexing here too.

Your memory files are not changed. OpenClaw indexes them again on the next sync.

Doctor does not delete QMD folders that contain files. You can delete
`~/.openclaw/agents/<agentId>/qmd/` yourself after you back it up and check that no
separate QMD install uses it. Leaving it there does no harm.

QMD's model-based reranking and HyDE are not available. If you used QMD's local
embeddings, set up the [llama.cpp provider](/plugins/llama-cpp) and set
`memory.search.provider: "local"`. Without an embedding provider, only keyword search
works.

## Troubleshooting

**Memory search disabled?** Check `openclaw memory status`. If no provider is
detected, set one explicitly or add an API key.

**Local provider not detected?** Run the interactive
[llama.cpp](/plugins/llama-cpp) setup once with `openclaw onboard`, confirm the
local path exists, and run:

```bash
openclaw memory status --deep --agent main
openclaw memory index --force --agent main
```

**Stale results?** Run `openclaw memory index --force` to rebuild.

**Vector search not working?** Run `openclaw memory status --deep`:

- `Embeddings: unavailable`: check the provider, its credentials, and the model.
- `Vector store: unavailable`: sqlite-vec did not load. Search still works, but more
  slowly. The logs show the error.

### Safe index recovery

To rebuild after stale results or an embedding-provider change, select the
affected agent explicitly:

```bash
openclaw memory status --agent <agent-id> --deep
openclaw memory index --agent <agent-id> --force --verbose
openclaw memory status --agent <agent-id> --deep
```

<Warning>
The index shares `openclaw-agent.sqlite` with stored sessions, transcripts,
and other durable agent state. Never delete that database or its `-wal`, `-shm`,
or `-journal` sidecars to reset memory. Memory indexing cannot reconstruct
conversation history lost this way.
</Warning>

To discard the derived index and embedding cache before rebuilding, use
[`memory reset`](/cli/memory#memory-reset):

```bash
openclaw memory reset --agent <agent-id>
openclaw memory index --agent <agent-id>
```

Reset asks for confirmation; add `--yes` to skip that. It keeps your sessions,
transcripts, and memory files. If indexing is busy, wait and try again. Reset does not
make the database file smaller.

If indexing fails or the database grows unexpectedly, keep the database files and
[create and verify a backup](/cli/backup) first. Reindexing cannot bring back session
history. If history is missing,
[restore a backup](/install/backups#restore-a-full-archive).

### Reclaim disk space

Run `openclaw memory status --agent <agent-id> --json` to see the database size, the
reusable (free) space inside it, and the size of the embedding cache and of each source
(`sourceCounts[].chunkBytes`).

To shrink the database, create and verify a [backup](/cli/backup). Then stop the Gateway and
anything else that writes to the database. Keep them stopped until you finish:

```bash
openclaw memory reset --agent <agent-id> --yes
openclaw doctor --session-sqlite compact --session-sqlite-agent <agent-id>
openclaw memory index --agent <agent-id>
openclaw memory status --agent <agent-id>
```

Then start the Gateway again.

- To free only unused space, skip `memory reset` and `memory index`. This keeps the index.
- Compaction needs free disk space while it runs.
- Rebuilding can call the embedding provider and cost money.
- Your stored sessions are not removed.

## Configuration

See the [Memory configuration reference](/reference/memory-config) for all settings.

## Related

- [Memory overview](/concepts/memory)
- [Memory search](/concepts/memory-search)
- [Active memory](/concepts/active-memory)
