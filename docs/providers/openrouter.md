---
summary: "Use OpenRouter's unified API to access many models in OpenClaw"
read_when:
  - You want a single API key for many LLMs
  - You want to run models via OpenRouter in OpenClaw
  - You want to use Jev or Parallel for typed decisions through OpenRouter
  - You want to use OpenRouter for image generation
  - You want to use OpenRouter for music generation
  - You want to use OpenRouter for video generation
title: "OpenRouter"
---

OpenRouter routes requests to many models behind one API and one key.

## Getting started

- **Private chat:** send `/login openrouter`, choose **Sign in with OpenRouter**, approve access in your browser, and return to chat. Your browser must be on the same tailnet as the Gateway, with a managed [Tailscale HTTPS address](/gateway/tailscale). Use `/login cancel` to stop.
- **Control UI:** use **Settings → Models → Connect**. You may be asked to paste the redirect URL.
- **CLI:** sign in with OAuth, or use a key from [openrouter.ai/keys](https://openrouter.ai/keys):

  ```bash
  openclaw onboard --auth-choice openrouter-oauth
  openclaw onboard --auth-choice openrouter-api-key
  ```

Onboarding defaults to `openrouter/auto`; chat and Control UI login does not choose a model. If your model restrictions hide every OpenRouter model, login adds `openrouter/*` to them. To pick one:

```bash
openclaw models set openrouter/<provider>/<model>
```

## Start free

You can use OpenClaw without paying for an AI subscription. When setup asks **Do you already pay for an AI subscription?**, choose **No, start free** and sign in to OpenRouter. You do not need a card. From the command line:

```bash
openclaw onboard --auth-choice openrouter-free
```

This selects `openrouter/free`, which sends each request to a free model that is available.

- **Daily limit:** 50 requests a day, or 1,000 after you buy at least 10 credits. One chat message can use several requests. See [OpenRouter limits](https://openrouter.ai/docs/api_reference/limits).
- **Privacy:** some free models can train on your messages. Do not send private information. You control this in [OpenRouter privacy settings](https://openrouter.ai/settings/privacy); if you turn off training, fewer free models are available.
- **Paid models:** setup never replaces the free model with a paid one. Fallback models you already configured still apply and can cost money. To use a paid model, connect another provider or run `openclaw models set`.

## Config example

```json5
{
  env: { vars: { OPENROUTER_API_KEY: "sk-or-..." } },
  agents: {
    defaults: {
      model: { primary: "openrouter/auto" },
    },
  },
}
```

## Model references

Any `openrouter/<provider>/<model>` ref from [OpenRouter's model catalog](https://openrouter.ai/models) works. Starter models:

| Model ref                         | Notes                        |
| --------------------------------- | ---------------------------- |
| `openrouter/auto`                 | OpenRouter automatic routing |
| `openrouter/free`                 | Free models only             |
| `openrouter/moonshotai/kimi-k2.6` | Kimi K2.6 via MoonshotAI     |
| `openrouter/moonshotai/kimi-k2.5` | Kimi K2.5 via MoonshotAI     |

You can add the routing suffixes `:nitro`, `:floor`, `:exacto`, and `:online`, alone or combined. Variants such as `:free` and `:thinking` are separate models. See [OpenRouter model variants](https://openrouter.ai/docs/guides/routing/model-variants/overview).

OpenClaw sends no tools to a model whose `supported_parameters` omits `tools`. Tool definitions use `function.strict: false`; set `compat.supportsStrictMode: false` to omit the field.

## Spending budget errors

HTTP 403 can mean that a guardrail, workspace, or API-key spending budget is used up. OpenClaw reports this as a billing problem; signing in again does not help. Wait for the reported reset time or ask your administrator to raise the limit. Lifetime workspace budgets do not reset. See OpenRouter's [budget errors](https://openrouter.ai/docs/api_reference/errors-and-debugging#budget-errors) and [workspace budgets](https://openrouter.ai/docs/guides/features/workspaces/workspace-budgets).

## Typed decisions

Set a [decision model](/concepts/decision-models) with your existing OpenRouter key. It does not change your primary or utility model:

```json5
{
  agents: {
    defaults: { decisionModel: "openrouter/typesafe/jev-1.14" },
  },
}
```

### Parallel Decisions Fast

`openrouter/parallel/decisions-fast` (and `openrouter/parallel/decisions-fast:free`, when offered) answers typed questions using live web evidence. Every request runs web research, so use it only when the context may be sent to Parallel.

It accepts text or JSON state, up to 100 Boolean, choice (2–255 options), or score (2–10 levels) questions, and up to 32,000 input tokens per question including shared state. Images, bounding boxes, sorting, and tagging are not supported. Web sources are returned in `result.metadata.annotations`.

See [Parallel on OpenRouter](https://parallel.ai/blog/decisions-openrouter),
[Parallel question types](https://docs.parallel.ai/decisions/question-types), and
[OpenRouter Decisions adapters](https://openrouter.ai/docs/guides/community/multimodal-decisions#what-each-endpoint-accepts).

<a id="typed-decisions-with-jev" />

### Jev

Choose `openrouter/typesafe/jev-1.13`, `openrouter/typesafe/jev-1.14`, or `openrouter/~typesafe/jev-latest`, which follows new releases.

| Input or limit | Value                                                                                           |
| -------------- | ----------------------------------------------------------------------------------------------- |
| State          | Text, JSON objects/arrays, or one inline PNG/JPEG image (max 4 MiB decoded) with optional text  |
| Question types | Boolean, Choice (2–255 options), Score (2–10 non-null levels); Box on 1.14 and latest           |
| Budget         | 262,144 tokens of state plus questions                                                          |
| Rejected       | Sorting, tags, explicit reasoning controls (omit reasoning or use `auto`), chat-only parameters |
| Price          | $0.042 per million input tokens; output free                                                    |

- Supply instructions for every question. Boolean criteria, when given, must describe both true and false.
- Use `contractVersion: 2` with the `decision_evaluate` tool and tagged state, for example `{ type: "text", text: "Ticket contents" }`. Plugins should use `api.runtime.decisions.evaluateV2`; the V1 adapter returns `unsupported-input` when a result would lose billing or provider metadata.
- For an image, pass `{ type: "image", dataUri: "data:image/png;base64,...", text: "Listing photo" }` and a question such as `{ type: "box", instructions: "the product in the listing photo" }`. Remote images are not fetched. Image and Box support are experimental upstream.
- Box answers contain `box: { top, bottom, left, right }`, normalized to image size from the top-left corner. A Box answer does not mean the target exists, so also ask a Boolean presence question.
- Requests go to `/systemone` on your OpenRouter base URL. A `baseUrl` override alone does not enable decisions: the plugin must declare the route in its [manifest model catalog](/plugins/manifest/models#modelcatalog-reference).

See [Jev on OpenRouter](https://openrouter.ai/docs/guides/community/jev),
[Multimodal Decisions](https://openrouter.ai/docs/guides/community/multimodal-decisions),
[Box](https://docs.typesafe.ai/primitives/box), and the
[System One API](https://openrouter.ai/docs/api/api-reference/systemone/submit-a-system-one-request).

<a id="image-generation" />
<a id="video-generation" />
<a id="music-generation" />

## Image, video, and music generation

Set the OpenRouter models you want under `agents.defaults.mediaModels`:

```json5
{
  agents: {
    defaults: {
      mediaModels: {
        image: { primary: "openrouter/google/gemini-3.1-flash-image", timeoutMs: 180000 },
        video: { primary: "openrouter/google/veo-3.1-fast" },
        music: { primary: "openrouter/google/lyria-3-pro-preview", timeoutMs: 180000 },
      },
    },
  },
}
```

- **[Image](/tools/image-generation):** a per-call `timeoutMs` wins. Hosted OpenRouter and custom endpoints default to `google/gemini-3.1-flash-image`. Hosted requests map Gemini Flash and Pro preview IDs to their stable IDs before dispatch. A denial of a hosted preview ID also blocks its stable ID, which must independently be authorized. A custom `baseUrl` uses chat completions and preserves explicit preview IDs. When a role permits only preview Flash on a custom endpoint, an unpinned request uses preview directly. If a custom endpoint rejects the implicit Flash default with `model_not_found` or an explicit missing-model error naming that ID (HTTP 400 or 404), OpenClaw tries the preview ID once if the caller’s model policy allows it. Explicit model selections do not trigger this retry. Set `agents.defaults.mediaModels.image.primary` to an explicit `openrouter/` model if your endpoint serves a different ID.
- **[Video](/tools/video-generation):** text-to-video and image-to-video only. Reference images are used as first/last frames unless tagged `reference_image`. `google/veo-3.1-fast` supports 4/6/8 second durations, `720P`/`1080P`, and `16:9`/`9:16`.
- **[Music](/tools/music-generation):** `google/lyria-3-pro-preview` (default) and `google/lyria-3-clip-preview` accept one reference image through `music_generate image=...`. `agents.defaults.mediaMaxMb` limits output size (default audio cap 16 MB).

## Text-to-speech

```json5
{
  tts: {
    auto: "always",
    provider: "openrouter",
    providers: {
      openrouter: {
        model: "hexgrad/kokoro-82m",
        speakerVoice: "af_alloy",
        responseFormat: "mp3",
      },
    },
  },
}
```

The key comes from `tts.providers.openrouter.apiKey`, then
`models.providers.openrouter.apiKey`, then `OPENROUTER_API_KEY`.

## Speech-to-text (inbound audio)

```json5
{
  tools: {
    media: {
      models: [
        {
          provider: "openrouter",
          model: "elevenlabs/scribe-v2", // or "openai/whisper-large-v3-turbo"
          capabilities: ["audio"],
        },
      ],
      audio: {
        enabled: true,
        providerOptions: {
          openrouter: { tag_audio_events: false }, // Scribe: no "(laughter)" tags
        },
      },
    },
  },
}
```

`providerOptions.openrouter`, here or on a `tools.media.models[]` entry, sets
`temperature`. Other keys go to the provider named in the model's prefix; OpenRouter
drops them when a different provider serves the model.

## Fusion router

OpenRouter Fusion sends your request to several models, has one judge their answers,
and returns one reply. It is slower than a single model, so keep the panel small.

```json5
{
  agents: {
    defaults: {
      model: { primary: "openrouter/openrouter/fusion" },
      models: {
        "openrouter/openrouter/fusion": {
          params: {
            extraBody: {
              plugins: [
                {
                  id: "fusion",
                  // The panel:
                  analysis_models: [
                    "google/gemini-3.5-flash",
                    "moonshotai/kimi-k2.6",
                    "deepseek/deepseek-v4-pro",
                  ],
                  // The judge:
                  model: "google/gemini-3.5-flash",
                },
              ],
            },
          },
        },
      },
    },
  },
}
```

Do not set `tool_choice` to `"required"` to force Fusion; it may pick an OpenClaw tool
instead. To test:

```bash
openclaw infer model run --local \
  --model openrouter/openrouter/fusion \
  --prompt "Reply with exactly: FUSION_OK" \
  --json
```

## Authentication and headers

OAuth and manual setup both store an API key in the `openrouter:default` auth profile.
If you already have an OpenRouter profile, starting with free models during setup
saves the new key in a separate profile and keeps the existing one.
To sign in again or rotate the key:

```bash
openclaw models auth login --provider openrouter --method oauth
openclaw models auth login --provider openrouter --method api-key
```

On `openrouter.ai` requests, OpenClaw adds these app-attribution headers. It does **not**
send them, or prompt-cache markers, to other base URLs.

| Header                    | Value                      |
| ------------------------- | -------------------------- |
| `HTTP-Referer`            | `https://openclaw.ai`      |
| `X-OpenRouter-Title`      | `OpenClaw`                 |
| `X-OpenRouter-Categories` | `personal-agent,cli-agent` |

## Advanced configuration

<AccordionGroup>
  <Accordion title="Response caching">
    Opt in per model. This is separate from prompt caching and works only on
    `openrouter.ai` routes:

    ```json5
    {
      agents: {
        defaults: {
          models: {
            "openrouter/auto": {
              params: {
                responseCache: true,
                responseCacheTtlSeconds: 300,
              },
            },
          },
        },
      },
    }
    ```

    | Param | Alias | Description |
    | --- | --- | --- |
    | `responseCache` | `response_cache` | Sends `X-OpenRouter-Cache: true`. |
    | `responseCacheTtlSeconds` | `response_cache_ttl_seconds`, `responseCacheTtl`, `response_cache_ttl` | Sends `X-OpenRouter-Cache-TTL`; clamped to 1–86400 seconds. |
    | `responseCacheClear` | `response_cache_clear` | Refreshes and re-stores the cached response for this request. |

  </Accordion>

  <Accordion title="Prompt caching">
    On `openrouter.ai` routes, Anthropic and Gemini models get `cache_control`
    markers. For Gemini, `cacheRetention: "none"` disables them; `"short"` and
    `"long"` keep the provider's default window. See
    [Prompt caching](/reference/prompt-caching#openrouter).
  </Accordion>

  <Accordion title="Thinking and reasoning">
    Thinking choices follow the model's advertised reasoning efforts. Some models have
    no off choice, and some show only on/off. `openrouter/auto` gets no reasoning
    setting.

    `openrouter/deepseek-v4-flash` and `openrouter/deepseek-v4-pro` are short for
    `openrouter/deepseek/deepseek-v4-flash` and `openrouter/deepseek/deepseek-v4-pro`.
    For them, `xhigh`/`max` send `xhigh`, other levels send `high`, and `/think off`
    disables reasoning.

  </Accordion>

  <Accordion title="OpenAI-only request shaping">
    `serviceTier`, Responses `store`, OpenAI reasoning payloads, and OpenAI
    prompt-cache hints are not sent to OpenRouter.
  </Accordion>

  <Accordion title="Provider routing metadata">
    Set a default provider routing policy for all text
    models with `models.providers.openrouter.params.provider`:

    ```json5
    {
      models: {
        providers: {
          openrouter: {
            params: {
              provider: {
                sort: "latency",
                require_parameters: true,
                data_collection: "deny",
              },
            },
          },
        },
      },
    }
    ```

    Use OpenRouter's snake_case fields: `sort`, `only`, `ignore`, `order`,
    `allow_fallbacks`, `require_parameters`, `data_collection`, `quantizations`,
    `max_price`, `preferred_max_latency`, `preferred_min_throughput`, `zdr`, and
    `enforce_distillable_text`. To override it for one model, set `params.provider` on
    its entry in `agents.defaults.models`. Only OpenRouter routes use these settings.

  </Accordion>
</AccordionGroup>

## Related

- [Model selection](/concepts/model-providers)
- [Configuration reference](/gateway/configuration-reference)
- [Arcee](/providers/arcee)
