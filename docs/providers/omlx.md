---
summary: "Use oMLX for local chat and memory embeddings on Apple Silicon"
read_when:
  - You want to use oMLX with OpenClaw
  - You want local memory embeddings on an Apple Silicon Mac
title: "oMLX"
---

[oMLX](https://github.com/jundot/omlx) serves MLX models on Apple Silicon.
OpenClaw's bundled oMLX provider supports chat, vision-language models (VLMs),
decision models, and memory embeddings through its OpenAI-compatible API at
`http://127.0.0.1:8000/v1`.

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
for the macOS app, source installation, and models. Native custom kernels are
optional for some models and require full Xcode when built locally.

Check the models exposed by the running server:

```bash
curl http://127.0.0.1:8000/v1/models
```

Use the exact `id` values returned by this endpoint. A model alias configured
in oMLX is also an API-visible ID; it may differ from the download directory.

### Connect OpenClaw

```bash
openclaw models auth login --provider omlx
```

Confirm the server URL, leave the API key blank for a local server with
authentication disabled, and choose a chat model. Alternatively, run
`openclaw onboard` and choose **oMLX**. Guided setup detects the running local
server and discovers models through `/v1/models`.

Entering a new key replaces saved request authentication, including custom
headers. An explicitly blank key disables authentication. In noninteractive
setup, omit `--custom-api-key` to reuse the saved connection, or pass
`--custom-api-key ""` to clear its authentication.

The server's model list can include chat, embedding, and audio models. Choose a
chat model for conversations and configure the embedding model separately below.

Chat model references use the `omlx/` prefix:

```bash
openclaw models set "omlx/<chat-model-id>"
```

## Refresh a model's serving limit

After changing a model’s context window in oMLX, run:

```bash
openclaw models list --refresh --provider omlx --json
```

Use `contextTokens` when listed: it is the effective budget. A configured
`contextWindow` can still show a higher native ceiling. Refresh does not edit
configuration. New connections discover limits from the server; explicit
`models.mode: "replace"` keeps a fixed inventory instead.

Older versions copied discovered rows into `models.providers.omlx.models`. A
saved limit is indistinguishable from one you set yourself. Refresh respects a
lower serving limit and can recover up to the saved ceiling. To follow a server
increase **above** that ceiling, remove just the copied `contextWindow` from the
affected row. Keep any intentional `contextTokens` or `maxTokens` limits. If the
entire row was generated and you want discovery to choose the output budget as
well, remove that row, leaving the provider connection intact.

## Memory embeddings

Choose an embedding model served by oMLX, then set its exact API-visible ID in
`memory.search.model`. The chat model and embedding model are separate choices;
a chat model cannot produce memory embeddings.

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

If an existing index uses the generic `openai-compatible` provider, keep that
provider, URL, model, and current credentials for the first search after upgrading.
A successful search migrates a compatible legacy cache identity without rebuilding
or embedding your notes again. You can then rotate declared request-auth
credentials without invalidating the index. `memory status` is read-only and does
not perform this migration.

Switching from `openai-compatible` to the named `omlx` provider changes the index
identity and requires a rebuild, even when both use the same server and model.
After switching embedding providers or models, rebuild the index and verify it:

```bash
openclaw memory index --force
openclaw memory status --deep
openclaw memory search "a fact from your notes"
```

oMLX owns model loading. OpenClaw sends embedding requests to `/v1/embeddings`
and does not install models or call oMLX management endpoints.

## Server URL and authentication

The default endpoint needs no configuration. To use a different port or host,
set `models.providers.omlx.baseUrl`. Both chat and memory embeddings use this
provider configuration:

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

Keep `/v1` on the base URL. For authenticated chat, set `OMLX_API_KEY` in the
Gateway environment or configure `models.providers.omlx.apiKey`. Embeddings
reuse the provider connection saved by setup. For an authenticated memory-only
setup, set `memory.search.remote.apiKey`, for example to `"${OMLX_API_KEY}"`;
the environment variable alone does not configure memory authentication.
No real key is required when authentication is disabled on a local server.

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

When an oMLX `/v1/models` row advertises explicit image modality or capability
metadata (such as `input_modalities` containing `"image"`,
`capabilities.image_input.supported: true`, or `capabilities.vision: true`),
OpenClaw detects `input: ["text", "image"]` automatically.

oMLX's `model_type: "vlm"` can also identify text-only models that use its
`mlx-vlm` engine, so OpenClaw does not infer image support from `model_type: "vlm"`
alone or the model name. For an image-capable model without explicit modality
metadata, append `--custom-image-input` to the onboarding command above. This
saves `input: ["text", "image"]` for the selected `--custom-model-id`, allowing
`openclaw infer model run --local --file` to send images to it. Use
`--custom-text-input` instead to explicitly mark that model text-only; do not
pass both flags.

The flags change only the selected model's input capabilities. Existing model
settings and other rows are preserved, and a new override does not pin discovered
token limits. Refresh and later setup without either flag keep your explicit
choice. With neither flag nor explicit modality metadata or a saved override,
models remain text-only.

## Decision models

oMLX exposes typed decision models (such as Clef, OpenJev, d3, and d1) in
`GET /v1/models` with `model_type: "decision"` and evaluates typed `boolean`
(`predicate`), `choice`, and `score` questions through `POST /v1/decisions`.

Discovered `model_type: "decision"` models stay out of chat model pickers
(`chat: false`) and appear in OpenClaw's Decision model catalog (`models.list.decisionModels`).
Select one as your decision model:

```json5
{
  agents: {
    defaults: {
      decisionModel: "omlx/<decision-model-id>",
    },
  },
}
```

OpenClaw enforces oMLX's `/v1/decisions` bounds before dispatch (up to 200
questions per batch, 2–255 choice options, and 2–10 score levels) and reuses
your configured oMLX server URL, API key, or keyless local connection.

Decision models default to text/JSON evidence unless the server advertises
explicit image modality/capability metadata or you configure
`input: ["text", "image"]` on that model row under `models.providers.omlx.models`
for an image-capable decision model (such as `d1-Omni`) and refresh the model
catalog (`openclaw models list --refresh --provider omlx`).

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
