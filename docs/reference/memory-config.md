---
summary: "Built-in memory search and indexing configuration"
title: "Memory configuration reference"
sidebarTitle: "Memory config"
doc-schema-version: 1
read_when:
  - You want to configure memory search providers or embedding models
  - You want to understand hybrid search, MMR, or temporal-decay defaults
  - You want to enable multimodal memory indexing
  - You see a memory file-watching pressure warning
---

Configuration reference for OpenClaw memory search. For how it works, see [Memory overview](/concepts/memory), the [builtin engine](/concepts/memory-builtin), [memory search](/concepts/memory-search), and [Active Memory](/concepts/active-memory).

Shared settings live under `memory` in `openclaw.json`. Unless a section says otherwise, keys on this page are relative to `memory.search`. `agents.entries.*.memory.search` overrides them per agent. Switching providers uses the new provider's model defaults.

To set up an embedding provider interactively, run `openclaw configure --section memory`. To check the result, run `openclaw memory status --deep --agent <id>`.

## Remember across conversations

This is the recommended recall setting for a personal agent. Targeting, model, prompt, and latency controls live under `plugins.entries.active-memory`; see [Active Memory](/concepts/active-memory).

| Key                           | Type      | Default                                                    | Description                                                                    |
| ----------------------------- | --------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `rememberAcrossConversations` | `boolean` | On for personal installs; off with configured DM isolation | Use relevant context from this agent's other recognized private conversations. |

The default is on only when global `session.dmScope` is unset or `"main"` and no binding overrides `session.dmScope`. An explicit `true` or `false` always wins. When on, OpenClaw indexes session transcripts and adds `sessions` to the agent's memory sources.

To enable it for one trusted agent:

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

Recall is limited to the same agent's recognized private conversations, excluding the one being answered. Groups and channels are never sources or destinations, unknown conversation kinds block recall, and sandboxed recall cannot use it. Recall that times out or is unavailable does not block the reply.

The setting does not change `tools.sessions.visibility`, session keys, transcript storage, delivery routing, or the permissions of `sessions_list`, `sessions_history`, and `sessions_send`.

The built-in memory provider supports this setting; other providers may not, and then it is skipped. `openclaw doctor` reports an unsupported provider, or an Active Memory `toolsAllow` list that omits `memory_search`.

## Provider selection

| Key        | Type      | Default          | Description                                                                                                                                                                                                                                                     |
| ---------- | --------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`  | `boolean` | `true`           | Enable or disable memory search                                                                                                                                                                                                                                 |
| `provider` | `string`  | `"openai"`       | Embedding adapter ID from [Supported embedding providers](/concepts/memory-builtin#supported-embedding-providers), `openai-compatible`, or a configured `models.providers.<id>` whose `api` points at a memory embedding adapter or OpenAI-compatible model API |
| `model`    | `string`  | provider default | Embedding model name                                                                                                                                                                                                                                            |
| `fallback` | `string`  | `"none"`         | Fallback adapter ID when the primary fails                                                                                                                                                                                                                      |

Legacy `provider: "auto"` resolves to `openai`. `none` and `auto` are case-insensitive; custom provider IDs keep their spelling.

[Interactive setup](/cli/configure#memory-section) saves only after the route returns a valid vector for test text. It does not re-index files or download a local model, and existing settings survive a skipped or failed check. Ollama and LM Studio need a running server with the embedding model already downloaded.

For [oMLX](/providers/omlx), set `provider: "omlx"` and an embedding model ID from the server's `/v1/models` endpoint. Memory shares `models.providers.omlx.baseUrl` and credentials with chat. For a memory-only connection, set `memory.search.remote.apiKey`, for example to `"${OMLX_API_KEY}"`.

For [Rapid-MLX](/providers/rapid-mlx), set `provider: "rapid-mlx"` and an embedding model ID from the server's `/v1/models` endpoint. Memory shares `models.providers.rapid-mlx.baseUrl` and credentials with chat. For a memory-only connection, set `memory.search.remote.apiKey`, for example to `"${RAPID_MLX_API_KEY}"`.

<Warning>
Changing the embedding provider, model, provider settings, sources, scope,
chunking, or tokenizer can make the existing index incompatible.

- **Scope-only change:** the next memory search rebuilds the index before it
  returns results. This can re-embed content and incur provider costs.
- **Any other change:** vector search pauses with a warning until you rebuild.

Inspect with `openclaw memory status --index --agent <id>`. Rebuild with
`openclaw memory index --force --agent <id>`.
</Warning>

### When the provider is unavailable

| `provider`                                                  | Behavior                                                                                                                                  |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Unset, `"auto"`, `"none"`, or `"local"`                     | Recall can use keyword (FTS) ranking                                                                                                      |
| Any other explicit provider, including Ollama and LM Studio | `memory_search` returns an unavailable result. Fix the provider or credentials, switch provider, or set `"none"` for keyword-only recall. |

If a `fallback` provider takes over but cannot read the index, later searches retry the primary at most every 30 seconds and resume when it responds. An index built with the fallback stays on the fallback.

### Custom provider ids

`provider` can name a `models.providers.<id>` entry whose `api` is a memory adapter such as `ollama`, or an OpenAI-compatible API such as `openai-responses` or `openai-completions`. This lets you send embeddings to a specific host:

```json5
{
  models: {
    providers: {
      "ollama-5080": {
        api: "ollama",
        baseUrl: "http://gpu-box.local:11435",
        apiKey: "ollama-local",
        models: [{ id: "qwen3-embedding:0.6b", name: "Qwen3 Embedding 0.6B" }],
      },
    },
  },
  memory: {
    search: {
      provider: "ollama-5080",
      model: "qwen3-embedding:0.6b",
    },
  },
}
```

For Azure OpenAI, set `baseUrl` to the deployment URL and put `api-version` in the provider's `headers`. On Azure OpenAI and Azure AI Foundry hosts, OpenClaw moves it into the URL query; a non-empty `api-version` already in the URL wins.

### API key resolution

| Provider       | Env var                                             | Config key                          |
| -------------- | --------------------------------------------------- | ----------------------------------- |
| Bedrock        | AWS credential chain, or `AWS_BEARER_TOKEN_BEDROCK` | No API key needed                   |
| DeepInfra      | `DEEPINFRA_API_KEY`                                 | `models.providers.deepinfra.apiKey` |
| Gemini         | `GEMINI_API_KEY`                                    | `models.providers.google.apiKey`    |
| GitHub Copilot | `COPILOT_GITHUB_TOKEN`                              | Auth profile via device login       |
| Mistral        | `MISTRAL_API_KEY`                                   | `models.providers.mistral.apiKey`   |
| Ollama         | `OLLAMA_API_KEY` (placeholder)                      | --                                  |
| oMLX           | `OMLX_API_KEY` (via setup or `remote.apiKey`)       | `models.providers.omlx.apiKey`      |
| OpenAI         | `OPENAI_API_KEY`                                    | `models.providers.openai.apiKey`    |
| Rapid-MLX      | `RAPID_MLX_API_KEY` (setup / `remote.apiKey`)       | `models.providers.rapid-mlx.apiKey` |
| Voyage         | `VOYAGE_API_KEY`                                    | `models.providers.voyage.apiKey`    |

Bedrock can use instance roles, SSO, access keys, or a Bedrock API key.

For custom OpenAI-compatible providers, `models.providers.<id>.apiKey` can name a profile saved with [`openclaw models auth`](/cli/models#auth-profiles), such as `my-embeddings:default`. Literal keys are used as written.

OpenAI embeddings can use a stored Codex OAuth profile when the account grants embedding access. The separate Sign in with ChatGPT token-sharing grant does not. Run `openclaw memory status --deep` to check.

## Remote endpoint config

Use `provider: "openai-compatible"` for a generic `/v1/embeddings` server that should not inherit your OpenAI chat credentials.

| Key              | Type     | Description                                |
| ---------------- | -------- | ------------------------------------------ |
| `remote.baseUrl` | `string` | Custom API base URL                        |
| `remote.apiKey`  | `string` | API key for that URL                       |
| `remote.headers` | `object` | Extra HTTP headers; values must be strings |

Provider credentials and headers are inherited only when `remote.baseUrl` resolves to the provider's configured destination. Set `remote.apiKey` for any other destination.

```json5
{
  memory: {
    search: {
      provider: "openai-compatible",
      model: "text-embedding-3-small",
      remote: {
        baseUrl: "https://api.example.com/v1/",
        apiKey: "YOUR_KEY",
      },
    },
  },
}
```

An unresolved environment reference in a header stops indexing or search with an error that names the setting. Servers that need no authentication work without credentials.

**Private networks.** `models.providers.<id>.request.allowPrivateNetwork` controls private destinations: `false` blocks them, `true` allows them. Set it on the embedding provider's ID: `openai`, `google` for Gemini, or your LM Studio provider ID.

| Provider                  | Default                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------ |
| OpenAI-compatible, Gemini | Configured custom and local origins are trusted, but not redirects to another origin |
| LM Studio                 | Private-network requests and redirects are allowed                                   |

Known provider hostnames that resolve to private addresses, such as Azure OpenAI private endpoints or split-horizon DNS, need `models.providers.<id>.request.allowPrivateNetwork: true`.

## Query and document prefixes

OpenClaw formats text automatically for EmbeddingGemma, Nemotron-3-Embed, and Nemotron-3.5-Embed when it recognizes the model name. NVIDIA's [Nemotron-3 model card](https://huggingface.co/nvidia/Nemotron-3-Embed-8B-BF16#usage) and [Nemotron-3.5 saved prompts](https://huggingface.co/nvidia/Nemotron-3.5-Embed-8B-BF16/blob/main/config_sentence_transformers.json) specify `"query: "` and `"passage: "`, each with one trailing space. Set prefixes yourself when a model runs under an alias or needs another format.

| Key                    | Applies to                                                                    | Reindex after a change                                            |
| ---------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `queryInstruction`     | Query text only. Replaces `inputFormat.query` and automatic query formatting. | No                                                                |
| `inputFormat.query`    | Query text                                                                    | No                                                                |
| `inputFormat.document` | Indexed text                                                                  | Yes: semantic search pauses until `openclaw memory index --force` |

Both `inputFormat` strings are required:

```json5
{
  memory: {
    search: {
      provider: "ollama",
      model: "my-embedding-alias:latest",
      inputFormat: { query: "query: ", document: "passage: " },
    },
  },
}
```

Prefixes are added literally. Include any space or newline you need; OpenClaw does not trim or expand them. An empty `inputFormat` string selects raw text for that side. A per-agent `inputFormat` replaces the whole inherited pair. When an OpenClaw upgrade changes a built-in format, affected indexes rebuild automatically once.

To send an API `input_type` label instead of text, use [input types](#provider-specific-config).

### Query instructions

Use `queryInstruction` when only queries need a prefix:

```json5
{
  memory: {
    search: {
      provider: "openai-compatible",
      model: "my-nomic-alias",
      remote: { baseUrl: "http://127.0.0.1:1234/v1" },
      queryInstruction: "search_query: ",
    },
  },
}
```

Override it per agent with `agents.entries.<id>.memory.search.queryInstruction`; an empty string turns off an inherited instruction.

### Ollama model aliases

OpenClaw reads the model digest from Ollama's `/api/tags` when it opens the provider. A changed digest invalidates the index and embedding cache. An alias retargeted while the provider is open is noticed only after it reopens.

| Situation                                                              | What to do                                                                                                      |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| The server returns HTTP 404/405 or no digest for the model             | OpenClaw cannot detect a retargeted alias. Run `openclaw memory reset` after you retarget it, then index again. |
| You retargeted an alias before upgrading from an index without digests | Run `openclaw memory reset`, then index again. Otherwise the index adopts the first digest it sees.             |
| Connection failure, timeout, or server error, including HTTP 501       | Ollama is reported as unavailable. The index does not change.                                                   |

## Provider-specific config

<AccordionGroup>
  <Accordion title="Gemini">
    Set `provider: "gemini"` or its alias `provider: "google"`. Switching between
    the two names needs no reindex.

    | Key                    | Type     | Default                | Description                                |
    | ---------------------- | -------- | ---------------------- | ------------------------------------------- |
    | `model`                | `string` | `gemini-embedding-001` | Also supports `gemini-embedding-2`         |
    | `outputDimensionality` | `number` | `3072`                 | 128-3072; recommended: 768, 1536, or 3072  |

    The legacy `gemini-embedding-2-preview` identifier is still accepted.

    <Warning>
    Changing the model or `outputDimensionality` pauses vector search until you
    rebuild the index.

    Upgrading from a version before 2026.8.1 can cause the same pause with
    `gemini-embedding-2`, or with an explicit `outputDimensionality` on
    `gemini-embedding-001`, even if you change nothing. Check with
    `openclaw memory status --deep --agent <id>`, then rebuild with
    `openclaw memory index --force --agent <id>`.
    </Warning>

  </Accordion>
  <Accordion title="OpenAI-compatible input types">
    For models that need different `input_type` labels for queries and documents:

    | Key                 | Type     | Default | Description                                             |
    | ------------------- | -------- | ------- | -------------------------------------------------------- |
    | `inputType`         | `string` | unset   | Shared `input_type` for query and document embeddings   |
    | `queryInputType`    | `string` | unset   | Query-time `input_type`; overrides `inputType`          |
    | `documentInputType` | `string` | unset   | Index/document `input_type`; overrides `inputType`      |

    ```json5
    {
      memory: {
        search: {
          provider: "openai-compatible",
          remote: {
            baseUrl: "https://embeddings.example/v1",
            apiKey: "${EMBEDDINGS_API_KEY}",
          },
          model: "asymmetric-embedder",
          queryInputType: "query",
          documentInputType: "passage",
        },
      },
    }
    ```

    Reindex after a change if the model treats the labels differently.

  </Accordion>
  <Accordion title="OpenAI-compatible output dimensions">
    | Key                    | Type     | Default       | Description                                    |
    | ---------------------- | -------- | ------------- | ---------------------------------------------- |
    | `outputDimensionality` | `number` | model default | Requested vector size, sent as `dimensions`    |

    This applies to `openai-compatible`, `omlx`, `rapid-mlx`, and custom OpenAI-compatible
    providers. Set it only when the server supports `dimensions` for the model.

    ```json5
    {
      memory: {
        search: {
          provider: "openai-compatible",
          remote: { baseUrl: "http://127.0.0.1:8000/v1" },
          model: "local-embedder",
          outputDimensionality: 512,
        },
      },
    }
    ```

    If the server returns another size, OpenClaw fails with
    `expected <requested> dimensions, got <returned>` and stores nothing. Omit
    the setting or use a server that honors it.

    | Provider | `outputDimensionality` |
    | --- | --- |
    | `local`, `ollama` | Shortens and L2-normalizes the native vector. A value above the native size fails. |
    | `lmstudio` | Warns and keeps native vectors. No rebuild needed. |

    For every provider that applies the setting, rebuild with
    `openclaw memory index --force --agent <id>` after you change or remove it.
    Also rebuild managed-local indexes that kept native vectors despite it.

  </Accordion>
  <Accordion title="Bedrock">
    ### Bedrock embedding config

    Bedrock uses AWS credentials, so no API key is stored in config. On EC2 with
    a Bedrock-enabled instance role, set only the provider and model:

    ```json5
    {
      memory: {
        search: {
          provider: "bedrock",
          model: "amazon.titan-embed-text-v2:0",
        },
      },
    }
    ```

    | Key                    | Type     | Default                        | Description                     |
    | ---------------------- | -------- | ------------------------------- | -------------------------------- |
    | `model`                | `string` | `amazon.titan-embed-text-v2:0` | Any Bedrock embedding model ID  |
    | `outputDimensionality` | `number` | model default                  | Choose a supported length |

    **Embedding dimensions**

    | Model ID                                   | Provider   | Default Dims | Configurable Dims          |
    | ------------------------------------------- | ---------- | ------------- | -------------------------- |
    | `amazon.titan-embed-text-v2:0`             | Amazon     | 1024         | 256, 512, 1024             |
    | `amazon.titan-embed-text-v1`               | Amazon     | 1536         | --                          |
    | `amazon.titan-embed-g1-text-02`            | Amazon     | 1536         | --                          |
    | `amazon.titan-embed-image-v1`              | Amazon     | 1024         | 256, 384, 1024             |
    | `amazon.nova-2-multimodal-embeddings-v1:0` | Amazon     | 1024         | 256, 384, 1024, 3072       |
    | `cohere.embed-english-v3`                  | Cohere     | 1024         | --                          |
    | `cohere.embed-multilingual-v3`             | Cohere     | 1024         | --                          |
    | `cohere.embed-v4:0`                        | Cohere     | 1536         | 256, 512, 1024, 1536       |
    | `twelvelabs.marengo-embed-3-0-v1:0`        | TwelveLabs | 512          | --                          |
    | `twelvelabs.marengo-embed-2-7-v1:0`        | TwelveLabs | 1024         | --                          |

    Throughput suffixes and region prefixes share these limits. Leave fixed
    lengths unset. Use 384 or 768 for Cohere v4 only on endpoints that support them.

    **Region** is the first of `memory.search.remote.baseUrl`,
    `models.providers.amazon-bedrock.baseUrl`, `AWS_REGION`, `AWS_DEFAULT_REGION`,
    then `us-east-1`.

    **Authentication** checks `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` or
    `AWS_BEARER_TOKEN_BEDROCK` first, then the AWS SDK default chain:

    1. Environment variables, unless `AWS_PROFILE` is also set
    2. SSO, when SSO fields are configured
    3. Shared credentials and config files, including `AWS_PROFILE`
    4. `credential_process` in the AWS config file
    5. Web identity token
    6. ECS or EC2 instance metadata

    Rotated credentials are picked up without a Gateway restart.

    **IAM permissions**

    ```json
    {
      "Effect": "Allow",
      "Action": "bedrock:InvokeModel",
      "Resource": "*"
    }
    ```

    For least privilege, set `Resource` to the model:

    ```text
    arn:aws:bedrock:*::foundation-model/amazon.titan-embed-text-v2:0
    ```

  </Accordion>
  <Accordion title="Local (managed llama.cpp server)">
    | Key               | Type     | Default         | Description             |
    | ----------------- | -------- | --------------- | ----------------------- |
    | `local.modelPath` | `string` | auto-downloaded | Path to GGUF model file |

    1. Install the official [llama.cpp provider](/plugins/llama-cpp).
    2. Choose llama.cpp in interactive setup. OpenClaw installs a verified
       `llama-server` and writes its loopback `localService` configuration. A new
       setup uses `embeddinggemma-2-Q8_0.gguf` (~0.3 GB, auto-downloaded, text-only).
    3. Verify and index:

    ```bash
    openclaw memory status --deep --agent main
    openclaw memory index --force --agent main
    ```

    `provider: "local"` must be set explicitly. `local.modelPath` also accepts full
    `hf:` file references and HTTPS GGUF URLs that carry integrity data.

    Upgrades keep EmbeddingGemma 300M or your explicit model. To move to the new
    model, see [upgrading local embeddings](/plugins/llama-cpp#upgrading-local-embeddings).

  </Accordion>
</AccordionGroup>

## Indexing behavior

The memory engine manages sync, batching, file watching, and indexing after compaction. There are no timing settings.

### File-watcher pressure

The warning "Memory file watching is tracking ..." gives a count of watched paths. It does not mean that a host limit was reached.

1. Remove `memory.search.extraPaths` entries you do not need, or narrow their directories. Global and `agents.entries.<id>.memory.search.extraPaths` entries are combined, so an empty per-agent list does not remove global ones.
2. Limit depth with a simple `pattern`. `*/README.md` watches two levels. Patterns with `**`, braces, brackets, parentheses, or `.`/`..` segments filter files but do not reduce watching.
3. If that is not enough, review the file-watch and open-file limits on the Gateway host. There is no supported `memory.search.sync.watch` setting.
4. Restart the Gateway, then run `openclaw memory index --force --agent <id>` on its host with the same profile and environment, including `OPENCLAW_STATE_DIR` or `OPENCLAW_CONFIG_PATH`. The warning prints the exact command. See [memory index](/cli/memory#memory-index).

The default `MEMORY.md`, `USER.md`, and `memory/` roots are always watched.

## Hybrid search config

| Key                | Type     | Default | Description                                                                              |
| ------------------ | -------- | ------- | ---------------------------------------------------------------------------------------- |
| `query.maxResults` | `number` | `6`     | Max memory hits returned before injection                                                |
| `query.minScore`   | `number` | `0.35`  | Minimum relevance score before recency decay, including importance and project weighting |

`query.maxResults` applies to `memory_search` with `corpus=memory` or `corpus=sessions`. `corpus=wiki` and `corpus=all` default to 10. A `maxResults` in the tool call overrides either.

These ranking steps are fixed: hybrid retrieval, a 30-day recency half-life for dated daily notes, an importance multiplier, and MMR diversity ordering with a lambda of `0.7`. `MEMORY.md`, `USER.md`, and other evergreen files do not decay.

A strong trigger match can inject up to three short memories into an interactive turn. Only root `MEMORY.md` and `USER.md` entries qualify, never daily notes or transcripts.

### Full example

```json5
{
  memory: {
    search: {
      query: {
        maxResults: 6,
        minScore: 0.35,
      },
    },
  },
}
```

## Additional memory paths

| Key            | Type                                                                       | Description                                    |
| -------------- | -------------------------------------------------------------------------- | ---------------------------------------------- |
| `extraPaths`   | `Array<string \| { path: string; pattern?: string; evergreen?: boolean }>` | Additional directories or files to index       |
| `excludePaths` | `string[]`                                                                 | Workspace-relative globs omitted from indexing |

```json5
{
  memory: {
    search: {
      extraPaths: [
        "../team-docs",
        { path: "/srv/shared-notes", pattern: "runbooks/**/*.md", evergreen: true },
      ],
      excludePaths: ["memory/archive/**"],
    },
  },
}
```

**Paths and globs**

- Paths can be absolute or workspace-relative. Directories are scanned recursively; a file entry is indexed exactly.
- `pattern` is a glob relative to that directory, with `/` separators. Braces and extglobs work. Dotfiles need an explicit pattern such as `.*.md` or `.notes/**/*.md`.
- The builtin engine skips symlinks. If a configured root is a symlink, `openclaw memory status` names it; configure its real absolute path.
- For notes shared between workspaces, keep each workspace's `memory/` directory local and add the shared directory's real path to `extraPaths`.

**`evergreen: true`** stops matching files from losing rank as they age. Use it for stable references. It does not affect `memory/YYYY-MM-DD*.md` daily notes and needs no reindex. If entries repeat the same path and pattern, the last one wins.

<Warning>
Before you downgrade to a version without `evergreen`, remove the property from
every global and per-agent `extraPaths` object, including `evergreen: false`.
Older versions reject the config.
</Warning>

**`excludePaths`** globs match workspace-relative paths, including default memory files and overlapping `extraPaths`. Extra roots outside the workspace are not affected. A leading `./` or `/` is ignored, and `memory/archive/` equals `memory/archive/**`. Per-agent entries add to the global list.

A change to `excludePaths` rebuilds the index at the next search or sync, which can re-embed content (see [Provider selection](/reference/memory-config#provider-selection)). `openclaw memory index --agent <id>` rebuilds on demand. Exclusions do not delete files or block `memory_get`. Reports under `memory/dreaming/` are never indexed.

### Doctor reports an unsafe Memory Core event source

This concerns the legacy journal `memory/.dreams/events.jsonl`. Symlinks below the workspace root are refused; a symlink to the workspace root itself is fine.

1. Check the path and permissions that `openclaw doctor --fix` names.
2. Back up the journal before you replace any symlink.
3. Put its contents in `memory/.dreams/events.jsonl` as a regular file, under regular directories, in the intended workspace.
4. Run `openclaw doctor --fix` again.

Doctor skips retired Dreaming events and leaves rejected files alone. If it warns that `events.jsonl.migrated` changed, keep the file for inspection: the edited contents were not imported, and later event imports in that workspace wait. Unsafe source paths and failed imports stop Doctor.

<a id="multimodal-memory-gemini" />

## Multimodal memory

Index images and audio with an embedding model that supports them. `gemini-embedding-2` and its legacy preview identifier support both. Other providers are text-only unless their plugin declares media support.

| Key                       | Type       | Default    | Description                            |
| ------------------------- | ---------- | ---------- | -------------------------------------- |
| `multimodal.enabled`      | `boolean`  | `false`    | Enable multimodal indexing             |
| `multimodal.allowPartial` | `boolean`  | `false`    | Skip unsupported media modalities      |
| `multimodal.modalities`   | `string[]` | --         | `["image"]`, `["audio"]`, or `["all"]` |
| `multimodal.maxFileBytes` | `number`   | `10485760` | Max file size for indexing (10 MiB)    |

<Note>
Applies only to files in `extraPaths`. Default memory roots stay Markdown-only. `fallback` must be `"none"`.
</Note>

If the model cannot embed every configured modality, memory search rejects it and keeps the existing index. With `multimodal.allowPartial: true` it indexes what the model supports, and `openclaw memory status` lists the rest under **Skipped media**. A rebuild then removes skipped media from the index, not your files.

| Media  | Formats                                                          |
| ------ | ---------------------------------------------------------------- |
| Images | `.jpg`, `.jpeg`, `.png`, `.webp`, `.gif`, `.heic`, `.heif`       |
| Audio  | `.mp3`, `.wav`, `.ogg`, `.opus`, `.m4a`, `.m2a`, `.aac`, `.flac` |

The provider may reject some of these formats.

## Embedding cache

| Key             | Type      | Default | Description                      |
| --------------- | --------- | ------- | -------------------------------- |
| `cache.enabled` | `boolean` | `true`  | Cache chunk embeddings in SQLite |

The cache avoids re-embedding unchanged text during a reindex or transcript update.

## Batch indexing

| Key                    | Type      | Default | Description                |
| ---------------------- | --------- | ------- | -------------------------- |
| `remote.batch.enabled` | `boolean` | `false` | Enable batch embedding API |

Available for `gemini`, `openai`, and `voyage`. OpenAI batch is typically fastest and cheapest for large backfills. The provider controls concurrency, polling, and timeouts.

Without the batch API, OpenClaw retries a rejected or timed-out request in smaller batches and keeps the parts that succeed. A single input that still fails ends the pass and is reported.

<a id="session-memory-search-experimental" />

## Session memory search

Index session transcripts and return them from `memory_search`:

| Key                           | Type       | Default                                     | Description                                                   |
| ----------------------------- | ---------- | ------------------------------------------- | ------------------------------------------------------------- |
| `rememberAcrossConversations` | `boolean`  | [See above](#remember-across-conversations) | Index transcripts and allow private cross-conversation recall |
| `experimental.sessionMemory`  | `boolean`  | `false`                                     | Index transcripts for `memory_search`                         |
| `sources`                     | `string[]` | `["memory"]`                                | Add `"sessions"` to search transcripts                        |

`sources` alone does not index transcripts: also set `memory.search.experimental.sessionMemory: true` or `memory.search.rememberAcrossConversations: true`. `openclaw memory status` and `openclaw doctor` report a `"sessions"` source that is not enabled; `openclaw doctor --lint` does not fail on it. A `memory_search` request for the `sessions` corpus then explains how to enable it.

This example also limits transcript recall to the same agent:

```json5
{
  memory: {
    search: {
      experimental: { sessionMemory: true },
      sources: ["memory", "sessions"],
    },
  },
  tools: {
    sessions: { visibility: "agent" },
  },
}
```

<Warning>
Active transcripts are in the agent's SQLite database, and retained transcript
files can be on disk. Treat access to both as one trust boundary. The default
`tools.sessions.visibility: "all"` lets unsandboxed callers read other agents'
sessions, including other users' transcripts.
</Warning>

Indexing is asynchronous, so results can be slightly stale. Ordinary transcripts stay searchable after a reset or deletion, while an archive is retained. Dreaming, cron, and heartbeat transcripts are never indexed. Sessions removed with [`openclaw memory forget`](/cli/memory#memory-forget) stay excluded, even after a forced reindex.

**Who can read what.** Model-invoked transcript search follows [`tools.sessions.visibility`](/gateway/config-tools#tools-sessions). `memory_search` covers only the selected agent's index; use [`sessions_search`](/concepts/session-search) for all agents. `rememberAcrossConversations` does not widen visibility.

| Visibility      | Access                                                                                                |
| --------------- | ----------------------------------------------------------------------------------------------------- |
| `all` (default) | Every agent, subject to `tools.agentToAgent` (`enabled: false` blocks it, `allow` limits agent pairs) |
| `agent`         | Same agent only                                                                                       |
| `tree`          | Current session and the sessions it spawned; main still sees all same-agent sessions                  |
| `self`          | Current session only                                                                                  |

Native subagent and ACP sessions that the requester owns stay reachable under `tree` or `all`. A per-peer DM scope does not restrict session tools. Sandbox and incognito limits still apply.

<Note>
The [session-memory hook](/automation/hooks/bundled-hooks#session-memory) saves conversation excerpts to `<workspace>/memory/`, so with transcript indexing on, the same conversation can appear twice.

- Hook only: set `sources: ["memory"]` and `rememberAcrossConversations: false`.
- Transcripts only: run `openclaw hooks disable session-memory`.
</Note>

## SQLite vector acceleration (sqlite-vec)

| Key                          | Type      | Default | Description                       |
| ---------------------------- | --------- | ------- | --------------------------------- |
| `store.vector.enabled`       | `boolean` | `true`  | Use sqlite-vec for vector queries |
| `store.vector.extensionPath` | `string`  | bundled | Override sqlite-vec path          |

Without sqlite-vec, OpenClaw compares vectors in process. For Bun on macOS, install Homebrew SQLite to enable extension loading; see [Bun SQLite setup](/install/bun-compatibility#sqlite-library-selection) and the `OPENCLAW_SQLITE_LIBRARY` override.

## Index storage

Built-in indexes live in each agent's database at `agents/<agentId>/agent/openclaw-agent.sqlite`.

| Key                   | Type     | Default     | Description                               |
| --------------------- | -------- | ----------- | ----------------------------------------- |
| `store.fts.tokenizer` | `string` | `unicode61` | FTS5 tokenizer (`unicode61` or `trigram`) |

`trigram` also matches terms shorter than three characters, such as `AI` and `UK`, by substring.

## Citations

`memory.citations` controls the source footer on built-in memory results:

| Value            | Behavior                                               |
| ---------------- | ------------------------------------------------------ |
| `auto` (default) | Include `Source: <path#line>` when useful              |
| `on`             | Always include the source footer                       |
| `off`            | Omit the footer; the path remains available internally |

## Memory admission policy

Exclude sessions from [manual session imports](/cli/memory#memory-session-backfill), including previews, with `plugins.entries.memory-core.config.memoryPolicy.excludeSessions`:

| Key                          | Type       | Default | Matches                                                    |
| ---------------------------- | ---------- | ------- | ---------------------------------------------------------- |
| `hookExternalContentSources` | `string[]` | `[]`    | Recorded external-content hook sources, such as `"gmail"`. |
| `channels`                   | `string[]` | `[]`    | Recorded channel/plugin identifiers, not room IDs.         |
| `chatTypes`                  | `string[]` | `[]`    | Recorded chat type: `"direct"`, `"group"`, or `"channel"`. |

```json5
{
  plugins: {
    entries: {
      "memory-core": {
        config: {
          memoryPolicy: {
            excludeSessions: {
              hookExternalContentSources: ["gmail"],
            },
          },
        },
      },
    },
  },
}
```

- Values are trimmed, then matched exactly and case-sensitively. There are no globs, substrings, or message searches.
- Lists combine with **OR**. A hook source plus `chatTypes: ["group"]` excludes that source **and every group session**.
- Hook sources are `email` for IMAP, `gmail` for Gmail hooks, and `webhook` for generic webhooks. For all mail, use `hookExternalContentSources: ["email", "gmail"]`.
- Missing session metadata never matches. Older sessions may have lost their exact source; forget those by full session ID.

If you remove a rule, its sessions become eligible again. Sessions chosen with [`memory forget`](/cli/memory#memory-forget) stay excluded from imports and transcript indexing, whatever the rules say. Later sessions from the same source are not affected.

<Warning>
These rules do not cover transcript indexing, direct agent writes, or
session-memory hooks. Use tool permissions and hook configuration when a session
must not write memory at all.

Adding a rule does not remove memories already saved. Preview them with
`memory forget --dry-run` and read the
[deletion boundaries](/concepts/memory-provenance#what-deletion-does-not-cover)
first. Source transcripts stay in the session store.
</Warning>

See [Memory provenance and deletion](/concepts/memory-provenance) for coverage and deletion workflows.

## Related

- [Configuration reference](/gateway/configuration-reference)
- [Memory overview](/concepts/memory)
- [Memory search](/concepts/memory-search)
