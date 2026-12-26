---
summary: "How memory search finds relevant notes using embeddings and hybrid retrieval"
title: "Memory search"
read_when:
  - You want to understand how memory_search works
  - You want to choose an embedding provider
  - You want to tune search quality
---

`memory_search` finds relevant notes in your memory files, even when the wording differs from the original text. It searches with embeddings, keywords, or both.

The number of results is set with `maxResults` (an integer of at least 1). `max_results` and `limit` are aliases. When several are given, `maxResults` wins, then `max_results`, then `limit`.

## Quick start

OpenClaw uses OpenAI embeddings by default. To use another provider, set it:

```json5
{
  memory: {
    search: {
      provider: "openai", // or "gemini", "voyage", "mistral", "bedrock", "local", "ollama", "omlx", "lmstudio", "github-copilot", "openai-compatible"
    },
  },
}
```

`provider` can also name a custom `models.providers.<id>` entry, such as `ollama-5080`. Set that entry's `api` to `"ollama"` or another provider with embedding support. Entries with `api: "openai-completions"`, `api: "openai-responses"`, or only a `baseUrl` are treated as OpenAI-compatible. For ClawRouter, see [Text embeddings for memory](/providers/clawrouter#text-embeddings-for-memory).

For local embeddings without an API key, choose llama.cpp in interactive setup, then set `provider: "local"`. Setup installs `llama-server` and downloads the embedding model.

- **Label types.** Some OpenAI-compatible endpoints need different `input_type` labels for searches and documents. Set `queryInputType` and `documentInputType`. See [Provider-specific config](/reference/memory-config#provider-specific-config).
- **Query prefix.** Some models need a prefix on the query. Set [`memory.search.queryInstruction`](/reference/memory-config#query-instructions), for example `"search_query: "` for a Nomic model under a generic alias. You do not need to rebuild the index.
- **EmbeddingGemma.** OpenClaw adds its task prefixes for you. Remove any proxy workaround that also adds them.
- **Indexing speed.** `local`, Ollama, and OpenAI-compatible servers on loopback addresses index one file at a time unless batch indexing is on. Other endpoints run four indexing jobs.

## Supported providers

See [Supported embedding providers](/concepts/memory-builtin#supported-embedding-providers) for the provider table and installation requirements. OpenAI-compatible `/v1/embeddings` endpoints also work.

To move off Ollama, [llmman](/providers/llmman#advanced-configuration) serves the same `/api/embed`, so `provider: "ollama"` only needs a new `remote.baseUrl`.

### When the provider is missing or fails

| `memory.search.provider`      | What happens                                                                                                                       |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Unset, `"auto"`, or `"local"` | Search falls back to keywords. `debug.embeddingBootstrap` in the result gives the reason.                                          |
| `"none"`                      | Keyword search only, on purpose. Status shows `fts-only`.                                                                          |
| Any other named provider      | `memory_search` reports that memory is unavailable. Fix the provider or its sign-in, or set `provider: "none"` for keyword search. |

With `provider` unset or `"auto"`, embeddings go to the OpenAI provider's endpoint, which can be a custom `models.providers.openai.baseUrl`. If that endpoint answers its first embedding request with 404, 405, or 501, OpenClaw logs one warning and uses keyword search from then on. `openclaw memory status` shows the reason on its `Embeddings` line. To check the endpoint again, run `openclaw memory status --index`, or change the endpoint or model. Setting `memory.search.fallback` uses the fallback provider instead.

If the query and the index have different embedding dimensions, search reports a mismatch. Check the provider's model, then run `openclaw memory index --force --agent <agent-id>`.

## How search works

OpenClaw runs two retrieval paths in parallel and merges the results:

```mermaid
flowchart LR
    Q["Query"] --> E["Embedding"]
    Q --> T["Tokenize"]
    E --> VS["Vector search"]
    T --> BM["Text search"]
    VS --> M["Weighted merge"]
    BM --> M
    M --> D["Recency and importance"]
    D --> R["MMR diversity"]
    R --> O["Top results"]
```

- **Vector search** matches similar meaning: "gateway host" matches "the machine running OpenClaw".
- **Keyword search** matches exact terms such as IDs, error strings, and config keys. It first looks for notes with every query term. If nothing matches, it tries again with any term.
- **Filename search** matches paths. Exact paths, file names, and file stems rank above partial matches.

If only one of vector and keyword search is available, it runs alone. OpenClaw merges the results, then ranks them by relevance, age, and importance. A strong match in meaning usually ranks above a note that only shares a common word.

`minScore` applies to relevance before the age adjustment, so an older note can appear with a final `score` below `minScore`. Keyword matches can still be returned when every result is below `minScore`. Matches by meaning alone must reach it.

<a id="deterministic-trigger-recall" />

<a id="rule-based-trigger-recall" />

## Automatic recall by trigger phrase

Some saved entries have short trigger phrases. When your message matches one strongly, OpenClaw adds up to three short entries to the agent's hidden context before it replies. No extra model call is made.

Only trusted entries from the root `MEMORY.md` and `USER.md` are added this way. Daily notes, imported transcripts, and session transcripts are available through the memory tools or [Active memory](/concepts/active-memory).

## Improving search quality

Two ranking rules are always on for hybrid search. Neither needs configuration.

### Recency decay

Dated notes lose ranking weight with age: a 30-day-old note keeps 50% of its weight. This covers `YYYY-MM-DD.md` and `YYYY-MM-DD-<slug>.md` files at any depth, and session transcripts by their last activity. `MEMORY.md`, `USER.md`, and undated files under `memory/` do not decay.

### MMR (diversity)

If several notes say nearly the same thing, search prefers a similarly relevant note with different content. This does not run for keyword-only or vector-only searches.

### Ranking profiles

`memory.search.query.rankingProfile` selects the hybrid ranking policy. It is opt-in, resolved per agent through `agents.entries.<id>.memory.search.query.rankingProfile`, and applies to hybrid retrieval only.

| Profile               | Keyword retrieval                                                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `"current"` (default) | One strict query. Only an empty result broadens to any single term.                                                                   |
| `"lexical-priority"`  | Strict query first, then per-term probes while the non-exact candidate pool is thin, gated vector-score completion, raw BM25 scaling. |

The lexical profile recovers notes that a strong single term or an exact path matches but a strict full-query match misses. It ranks some queries lower, so compare it against your own notes before adopting it: run `openclaw memory search` with the same queries under both profiles. Switching profiles is search-time only and never reindexes.

Keyword-only lookups (`lexicalOnly` tool calls, Active Memory trigger recall), fts-only providers, and PostgreSQL keep `"current"` semantics. On PostgreSQL, `openclaw memory status --json` reports the configured profile as inactive (`active: "current"`, `applied: false`).

## Multimodal memory

With an embedding model that supports media, such as `gemini-embedding-2`, you can index images and audio alongside Markdown and find them with text queries. This applies only to files under `memory.search.extraPaths`. The model must support every configured media type unless you opt in to partial indexing. See [Multimodal memory](/reference/memory-config#multimodal-memory).

## Session memory search

For exact text from past conversations, use [`sessions_search`](/concepts/session-search), then open a result with `sessions_history`.

To let `memory_search` find past conversations by meaning, turn on the experimental session index: set `memory.search.experimental.sessionMemory: true` and add `"sessions"` to `memory.search.sources` (default `["memory"]`). To search only notes, pass `corpus: "memory"`.

Session results follow `tools.sessions.visibility`:

| Value             | Transcripts the agent can recall                                                |
| ----------------- | ------------------------------------------------------------------------------- |
| `"all"` (default) | Every visible session, which can include other users' conversations             |
| `"agent"`         | The same agent's sessions                                                       |
| `"tree"`          | The current session and those it spawned. The main session sees the whole agent |
| `"self"`          | The current session only                                                        |

`memory_search` searches only the selected agent's index. For other agents' transcripts, use `sessions_search`. Cross-agent access is on by default. Set `tools.agentToAgent.enabled: false` to block it, or use `allow` to limit agent pairs. Sub-agent and ACP sessions that the requester started stay reachable under `tree` or `all`.

`session.dmScope` separates DM context, but does not restrict transcript access. Sandbox limits and incognito exclusions still apply.

## PostgreSQL

Memory search also runs on [supported PostgreSQL versions](/gateway/postgresql#support-matrix). See [PostgreSQL memory search](/concepts/memory#postgresql-memory-search) for the extensions it needs. Scores and ordering can differ from SQLite.

A query can have at most 4,096 UTF-16 code units and 128 terms. It returns at most 200 results, with snippets of up to 700 characters. A larger query returns an error.

## Troubleshooting

**No results?** Run `openclaw memory status` to check the index. If it is empty, run `openclaw memory index --force`.

**Only keyword matches?** Your embedding provider may not be configured or reachable. Run `openclaw memory status --deep`.

**Embeddings time out?** Run `openclaw memory status --deep` to check the server before you rebuild the index. The check waits 60 seconds for remote providers and 5 minutes for `local`, unless the provider sets its own limit, then reports `memory embedding probe timed out after Ns`.

**CJK text not found?** Rebuild the index with `openclaw memory index --force`.

## Related

- [Memory overview](/concepts/memory)
- [Memory architecture](/concepts/memory-architecture)
- [Active memory](/concepts/active-memory)
- [Builtin memory engine](/concepts/memory-builtin)
- [Memory configuration reference](/reference/memory-config)
- [Memory LanceDB](/plugins/memory-lancedb)
