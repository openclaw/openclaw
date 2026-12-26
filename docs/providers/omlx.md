---
summary: "Use oMLX for local chat and memory embeddings on Apple Silicon"
read_when:
  - You want to use oMLX with OpenClaw
  - You want local memory embeddings on an Apple Silicon Mac
title: "oMLX"
---

[oMLX](https://github.com/jundot/omlx) serves MLX models on Apple Silicon.
OpenClaw's bundled oMLX provider supports chat and memory embeddings through
its OpenAI-compatible API at `http://127.0.0.1:8000/v1`.

## Quick start

### Install and start oMLX

Install oMLX with Homebrew:

```bash
brew tap jundot/omlx https://github.com/jundot/omlx
brew install jundot/omlx/omlx
omlx serve --model-dir ~/models
```

Download a supported MLX chat model and an embedding model into your model
directory. See the [oMLX installation and model guide](https://github.com/jundot/omlx#install)
for the macOS app, source installation, and models.

Check the models exposed by the running server:

```bash
curl http://127.0.0.1:8000/v1/models
```

Use the exact `id` values returned by this endpoint. An `id` can be an alias you set
in oMLX, not the download directory name.

### Connect OpenClaw

```bash
openclaw models auth login --provider omlx
```

Confirm the server URL and choose a chat model. Leave the API key blank if the
server does not require one. You can also run `openclaw onboard` and choose
**oMLX**.

A new key replaces the saved authentication, including custom headers. In
non-interactive setup, omit `--custom-api-key` to reuse the saved connection, or
pass `--custom-api-key ""` to clear it.

Chat model references use the `omlx/` prefix:

```bash
openclaw models set "omlx/<chat-model-id>"
```

## Refresh a model's serving limit

After changing a model’s context window in oMLX, run:

```bash
openclaw models list --refresh --provider omlx --json
```

`contextTokens` shows the limit OpenClaw uses. If you raised the limit in oMLX but
OpenClaw still uses the old one, remove `contextWindow` from that model in
`models.providers.omlx.models`. Older OpenClaw versions saved it there. Keep any
`contextTokens` or `maxTokens` limits you set yourself.

## Memory embeddings

Set `memory.search.model` to the exact ID of an embedding model. A chat model cannot
produce embeddings.

```json5
{
  memory: {
    search: {
      provider: "omlx",
      model: "bge-m3", // Replace with your embedding model's /v1/models ID.
    },
  },
}
```

If your index uses the `openai-compatible` provider, run one search with the same
provider, URL, model, and credentials after you upgrade. You can then change the
credentials without rebuilding the index.

If you switch to `omlx`, or change the embedding model, rebuild the index and check
it:

```bash
openclaw memory index --force
openclaw memory status --deep
openclaw memory search "a fact from your notes"
```

## Server URL and authentication

To use a different port or host, set `models.providers.omlx.baseUrl`. Chat and
memory embeddings both use it:

```json5
{
  models: {
    providers: {
      omlx: {
        baseUrl: "http://127.0.0.1:8001/v1",
        api: "openai-completions",
        models: [],
      },
    },
  },
}
```

Keep `/v1` on the base URL. For an authenticated server, set `OMLX_API_KEY` in the
Gateway environment or configure `models.providers.omlx.apiKey`. If you use oMLX only
for memory, set `memory.search.remote.apiKey`, for example to `"${OMLX_API_KEY}"`;
the environment variable alone is not enough.

## Non-interactive onboarding

Pass the chat model ID without the `omlx/` prefix:

```bash
openclaw onboard \
  --non-interactive \
  --accept-risk \
  --skip-health \
  --auth-choice omlx \
  --custom-base-url http://127.0.0.1:8000/v1 \
  --custom-model-id "<chat-model-id>"
```

For an authenticated server, also pass `--custom-api-key "$OMLX_API_KEY"`.
Configure the embedding model separately under `memory.search`.

### Image input

For an image-capable model, add `--custom-image-input` to the command above. For a
text-only model, add `--custom-text-input`. Do not pass both. OpenClaw cannot detect
image support from oMLX's `vlm` model type, so choose image input only when the model
supports it. Later setup runs keep your choice.

## Troubleshooting

- **Connection refused:** start oMLX and check that the configured host and port
  match `curl http://127.0.0.1:8000/v1/models`.
- **HTTP 401 or 403:** check that the oMLX API key permits access to the model
  list. Leave it blank only when the server permits unauthenticated requests.
- **Other HTTP errors or an invalid model list:** check that the base URL ends
  in `/v1` and that the running server returns a model list at `GET /v1/models`.
- **No chat models:** load a chat model in oMLX. If setup rejects
  `--custom-model-id`, use the exact ID of a chat model from that list, not an
  embedding or audio model.
- **Embedding model rejected:** use the exact ID of an embedding model in
  `/v1/models`, not a chat model or its `omlx/` chat reference.
- **Index identity warning after switching models:** run
  `openclaw memory index --force` to rebuild with the new embeddings.

## Related

- [Memory search](/concepts/memory-search)
- [Memory configuration](/reference/memory-config)
- [Model selection](/concepts/models)
- [Local models](/gateway/local-models)
