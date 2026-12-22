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

OpenRouter routes requests to many models behind one API and one key. Chat uses
the OpenAI-compatible `openai-completions` transport. Typed decisions use the
separate System One API.

## Getting started

In a private chat, send `/login openrouter` or select OpenRouter from `/login`.
Choose **Sign in with OpenRouter**, approve access in your browser, and return
to chat. Use `/login cancel` to cancel a pending sign-in. In the Control UI, use
**Settings → Models → Connect**. Login saves the credential without choosing a
model; if model restrictions hide every OpenRouter model, login adds
`openrouter/*` to them.

Chat browser sign-in uses the Gateway's managed
[Tailscale HTTPS address](/gateway/tailscale), so your browser must be on the
same tailnet. If no managed HTTPS address is available, enable Serve and retry,
or use the CLI flow below. The callback does not sign you in to the Control UI.
The Control UI completes the return automatically at the managed HTTPS address
or the local loopback address; other addresses ask you to paste the redirect.

<Tabs>
  <Tab title="OAuth">
    <Steps>
      <Step title="Run OAuth onboarding">
        ```bash
        openclaw onboard --auth-choice openrouter-oauth
        ```

        OpenClaw opens OpenRouter's PKCE browser sign-in, exchanges the code
        for an OpenRouter API key, and stores it in the `openrouter:default`
        profile. A browser on another computer can finish sign-in by pasting the
        redirect URL it ended on.
      </Step>
      <Step title="(Optional) Switch to a specific model">
        Onboarding defaults to `openrouter/auto`. Pick a concrete model later:

        ```bash
        openclaw models set openrouter/<provider>/<model>
        ```

      </Step>
    </Steps>

  </Tab>
  <Tab title="API key">
    <Steps>
      <Step title="Get your API key">
        Create an API key at [openrouter.ai/keys](https://openrouter.ai/keys).
      </Step>
      <Step title="Run API-key onboarding">
        ```bash
        openclaw onboard --auth-choice openrouter-api-key
        ```
      </Step>
      <Step title="(Optional) Switch to a specific model">
        Onboarding defaults to `openrouter/auto`. Pick a concrete model later:

        ```bash
        openclaw models set openrouter/<provider>/<model>
        ```

      </Step>
    </Steps>

  </Tab>
</Tabs>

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

<Note>
Model refs follow the pattern `openrouter/<provider>/<model>`. For the full list of
providers and models OpenRouter routes to, see [OpenRouter's model catalog](https://openrouter.ai/models).
For how OpenClaw resolves model refs and failover, see [Model selection](/concepts/model-providers).
</Note>

Bundled starter models:

| Model ref                         | Notes                        |
| --------------------------------- | ---------------------------- |
| `openrouter/auto`                 | OpenRouter automatic routing |
| `openrouter/moonshotai/kimi-k2.6` | Kimi K2.6 via MoonshotAI     |
| `openrouter/moonshotai/kimi-k2.5` | Kimi K2.5 via MoonshotAI     |

Any other `openrouter/<provider>/<model>` ref, including
`openrouter/openrouter/fusion` (see [Fusion router](#fusion-router)), resolves
dynamically against OpenRouter's live model catalog.

When a model's `supported_parameters` omits `tools`, OpenClaw sends no tool
definitions. On `openrouter.ai` routes, tool definitions use
`function.strict: false`; `compat.supportsStrictMode: false` omits the field.

Routing suffixes `:nitro`, `:floor`, `:exacto`, and `:online` (alone or
combined) reuse the base model's catalog capabilities; the request keeps the
suffixes. Variants such as `:free` and `:thinking` have their own catalog
entries. See [OpenRouter model variants](https://openrouter.ai/docs/guides/routing/model-variants/overview).

## Spending budget errors

OpenRouter returns HTTP 403 when a guardrail, workspace, or API-key spending
budget is exhausted. OpenClaw reports this as a billing problem; signing in
again does not help. Wait for the reported reset time or ask your administrator
to raise the limit. Lifetime workspace budgets do not reset.

See OpenRouter's [budget error reference](https://openrouter.ai/docs/api_reference/errors-and-debugging#budget-errors)
and [workspace budgets](https://openrouter.ai/docs/guides/features/workspaces/workspace-budgets).

## Typed decisions

### Parallel Decisions Fast

Parallel Decisions Fast answers typed questions using live web evidence; it is
not a chat or tool-calling model. Select it as your [decision model](/concepts/decision-models)
with your existing OpenRouter API key, without a separate Parallel account:

```json5
{
  agents: {
    defaults: { decisionModel: "openrouter/parallel/decisions-fast" },
  },
}
```

`openrouter/parallel/decisions-fast:free` also works when OpenRouter offers it
on your account.

Both routes accept text or JSON state, up to 100 Boolean, choice, or score
questions, and up to 32,000 input tokens per question including shared state.
Choice questions support 2–255 options; score questions support 2–10 levels.
Images, bounding boxes, sorting, and tagging are not supported. Web sources
are returned in `result.metadata.annotations`. Every request runs web
research, so use it only when the context may be sent to Parallel.

See [Parallel on OpenRouter](https://parallel.ai/blog/decisions-openrouter),
[Parallel question types](https://docs.parallel.ai/decisions/question-types), and
[OpenRouter Decisions adapters](https://openrouter.ai/docs/guides/community/multimodal-decisions#what-each-endpoint-accepts)
for the upstream contracts.

<a id="typed-decisions-with-jev" />

### Jev

Select Jev as the [decision model](/concepts/decision-models), using your existing
OpenRouter connection and auth profiles. No separate TypeSafe login is needed:

```json5
{
  agents: {
    defaults: { decisionModel: "openrouter/typesafe/jev-1.14" },
  },
}
```

The catalog includes `openrouter/typesafe/jev-1.13`, `openrouter/typesafe/jev-1.14`,
and `openrouter/~typesafe/jev-latest` as **decision-only** routes. They do not
appear as chat choices and do not change your primary or utility model. The
latest alias follows new releases; pin 1.14 for reproducibility.

| Input or limit | Value                                                                                           |
| -------------- | ----------------------------------------------------------------------------------------------- |
| State          | Text, JSON objects/arrays, or one inline PNG/JPEG image (max 4 MiB decoded) with optional text  |
| Question types | Boolean, Choice (2–255 options), Score (2–10 non-null levels); Box on 1.14 and latest           |
| Budget         | 262,144 tokens of state plus questions                                                          |
| Rejected       | Sorting, tags, explicit reasoning controls (omit reasoning or use `auto`), chat-only parameters |
| Price          | $0.042 per million input tokens; output free                                                    |

Supply instructions for every question. Boolean criteria, when given, must
describe both true and false. Jev returns no prose or reasoning trace. Remote
images are not fetched or resized, and Image and Box support are experimental
upstream. OpenClaw reports token counts and actual `usage.cost` as returned.

Requests go to `/systemone` on the OpenRouter base URL, including a custom
proxy path prefix, with your auth and provider routing preferences. A
`baseUrl` override alone does not enable decisions: the plugin must declare the
route in its [manifest model catalog](/plugins/manifest/models#modelcatalog-reference).

Use `contractVersion: 2` with the `decision_evaluate` tool and tagged state
(for example, `{ type: "text", text: "Ticket contents" }`); plugins should use
`api.runtime.decisions.evaluateV2`. The V1 adapter returns `unsupported-input`
when a result would lose billing or provider metadata.

For an image, pass `{ type: "image", dataUri: "data:image/png;base64,...", text: "Listing photo" }`
and a question such as `{ type: "box", instructions: "the product in the listing photo" }`.
Box answers contain `box: { top, bottom, left, right }`, normalized to image
size from the top-left corner. A Box answer does not mean the target exists, so
ask a Boolean presence question in the same batch.

See [Jev on OpenRouter](https://openrouter.ai/docs/guides/community/jev),
[Multimodal Decisions](https://openrouter.ai/docs/guides/community/multimodal-decisions),
[Box](https://docs.typesafe.ai/primitives/box), and the
[System One API](https://openrouter.ai/docs/api/api-reference/systemone/submit-a-system-one-request).

## Image generation

OpenRouter can back the `image_generate` tool. Set an OpenRouter image model
under `agents.defaults.mediaModels.image`:

```json5
{
  env: { vars: { OPENROUTER_API_KEY: "sk-or-..." } },
  agents: {
    defaults: {
      mediaModels: {
        image: {
          primary: "openrouter/google/gemini-3.1-flash-image-preview",
          timeoutMs: 180000,
        },
      },
    },
  },
}
```

Requests use OpenRouter's image API (`POST /api/v1/images`); Gemini image
models also receive `aspect_ratio` and `resolution`, and edits send source
images as `input_references`. Custom `baseUrl` destinations use the
chat-completions image route instead. A per-call `image_generate` `timeoutMs`
overrides `agents.defaults.mediaModels.image.timeoutMs`.

## Video generation

OpenRouter can back the `video_generate` tool through its asynchronous
`/videos` API. Set an OpenRouter video model under
`agents.defaults.mediaModels.video`:

```json5
{
  env: { vars: { OPENROUTER_API_KEY: "sk-or-..." } },
  agents: {
    defaults: {
      mediaModels: {
        video: {
          primary: "openrouter/google/veo-3.1-fast",
        },
      },
    },
  },
}
```

Text-to-video and image-to-video are supported. Reference images default to
first/last frames; images tagged `reference_image` are sent as input
references. The bundled `google/veo-3.1-fast` default supports 4/6/8
second durations, `720P`/`1080P` resolutions, and `16:9`/`9:16` aspect ratios.
Video-to-video is not supported: the upstream API only accepts text and image
references.

## Music generation

OpenRouter can back the `music_generate` tool through chat-completions audio
output. Set an OpenRouter audio model under
`agents.defaults.mediaModels.music`:

```json5
{
  env: { vars: { OPENROUTER_API_KEY: "sk-or-..." } },
  agents: {
    defaults: {
      mediaModels: {
        music: {
          primary: "openrouter/google/lyria-3-pro-preview",
          timeoutMs: 180000,
        },
      },
    },
  },
}
```

The bundled OpenRouter music provider defaults to `google/lyria-3-pro-preview`
and also exposes `google/lyria-3-clip-preview`. Lyria models accept one
reference image through `music_generate image=...`. Output size is bounded by
`agents.defaults.mediaMaxMb` (default audio cap 16 MB).

## Text-to-speech

OpenRouter can act as a TTS provider through its OpenAI-compatible
`/audio/speech` endpoint.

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

If `tts.providers.openrouter.apiKey` is omitted, TTS falls back to
`models.providers.openrouter.apiKey`, then `OPENROUTER_API_KEY`.

## Speech-to-text (inbound audio)

OpenRouter can transcribe inbound voice/audio attachments through the shared
`tools.media.audio` path, using its STT endpoint (`/audio/transcriptions`).
Requests are JSON with base64 audio under `input_audio`, not multipart form uploads.

```json5
{
  tools: {
    media: {
      models: [
        {
          provider: "openrouter",
          model: "openai/whisper-large-v3-turbo",
          capabilities: ["audio"],
        },
      ],
      audio: { enabled: true },
    },
  },
}
```

`providerOptions.openrouter` on `tools.media.audio` or an audio entry in
`tools.media.models[]` sets `temperature` on the request; every other key is
sent to the upstream provider as OpenRouter `provider.options.<slug>`, where
`<slug>` is the model's prefix (`elevenlabs` for `elevenlabs/scribe-v2`).
OpenRouter drops options when a different provider serves the model. For
example, to turn off ElevenLabs Scribe's audio-event tags such as
`(laughter)`:

```json5
{
  tools: {
    media: {
      models: [
        {
          provider: "openrouter",
          model: "elevenlabs/scribe-v2",
          capabilities: ["audio"],
        },
      ],
      audio: {
        enabled: true,
        providerOptions: {
          openrouter: { tag_audio_events: false },
        },
      },
    },
  },
}
```

## Fusion router

OpenRouter Fusion sends one OpenClaw model ref to several OpenRouter models in
parallel, has OpenRouter judge their answers, and returns one final response
through the normal OpenRouter endpoint. The upstream model slug is
`openrouter/fusion`, so the OpenClaw model ref carries both the OpenClaw
provider prefix and the upstream OpenRouter namespace:

```bash
openclaw models set openrouter/openrouter/fusion
```

Configure Fusion's panel and judge through the model's `params.extraBody`;
those fields forward directly into the OpenRouter chat-completions request
body. Fusion works with either OAuth or API-key onboarding; if you use OAuth,
omit the `env.vars.OPENROUTER_API_KEY` line below.

```json5
{
  env: { vars: { OPENROUTER_API_KEY: "sk-or-..." } },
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
                  analysis_models: [
                    "google/gemini-3.5-flash",
                    "moonshotai/kimi-k2.6",
                    "deepseek/deepseek-v4-pro",
                  ],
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

`analysis_models` is the parallel panel; `model` inside the Fusion plugin is
the judge. Do not set top-level `tool_choice` to `"required"` to force Fusion;
it may pick one of OpenClaw's tools instead. The system prompt lists the
configured panel and judge so the agent can describe them.

Fusion is slower than a single-model request. Use it for deliberate answers or
escalation, keep the panel small, and pick fast models for lower latency.

Test a configured ref with a one-shot local call:

```bash
openclaw infer model run --local \
  --model openrouter/openrouter/fusion \
  --prompt "Reply with exactly: FUSION_OK" \
  --json
```

## Authentication and headers

OAuth and manual setup both store an OpenRouter API key in the
`openrouter:default` auth profile.

To sign in or rotate the stored key on an existing install without rerunning
full onboarding:

```bash
openclaw models auth login --provider openrouter --method oauth
openclaw models auth login --provider openrouter --method api-key
```

On requests to OpenRouter endpoints (`openrouter.ai`), OpenClaw adds OpenRouter's
documented app-attribution headers. This applies to the bundled `openrouter`
provider and to custom provider ids whose `baseUrl` points at OpenRouter:

| Header                    | Value                      |
| ------------------------- | -------------------------- |
| `HTTP-Referer`            | `https://openclaw.ai`      |
| `X-OpenRouter-Title`      | `OpenClaw`                 |
| `X-OpenRouter-Categories` | `personal-agent,cli-agent` |

<Warning>
If you repoint the OpenRouter provider at some other proxy or base URL, OpenClaw
does **not** inject those OpenRouter-specific headers or prompt-cache markers.
</Warning>

## Advanced configuration

<AccordionGroup>
  <Accordion title="Response caching">
    OpenRouter response caching is opt-in. Enable it per model:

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

    This is separate from prompt caching and applies only on `openrouter.ai`
    routes, not custom proxy base URLs.

  </Accordion>

  <Accordion title="Anthropic cache markers">
    On `openrouter.ai` routes, Anthropic model refs get `cache_control`
    markers on system/developer prompt blocks and conversation history for
    prompt-cache reuse.
  </Accordion>

  <Accordion title="Anthropic reasoning prefill">
    On verified OpenRouter routes, Anthropic model refs with reasoning enabled
    drop trailing assistant prefill turns before the request reaches
    OpenRouter, matching Anthropic's requirement that reasoning conversations
    end with a user turn.
  </Accordion>

  <Accordion title="Thinking / reasoning injection">
    Thinking choices follow the model's advertised reasoning efforts; models
    that require reasoning have no off choice, and models without an effort
    selector show on/off (or **always on**). The selected level is sent as
    OpenRouter reasoning payload, except for `openrouter/auto`, unsupported
    model hints, and retired `openrouter/hunter-alpha` refs. Omitting a
    thinking request keeps the model's default; configured reasoning budgets
    are preserved.

  </Accordion>

  <Accordion title="DeepSeek V4 reasoning replay">
    `openrouter/deepseek-v4-flash` and `openrouter/deepseek-v4-pro` expand to
    `openrouter/deepseek/deepseek-v4-flash` and
    `openrouter/deepseek/deepseek-v4-pro`, keeping routing suffixes. On verified
    routes, OpenClaw fills missing `reasoning_content` on replayed turns.
    `xhigh`/`max` map to `reasoning.effort: "xhigh"`, other levels to `high`,
    and `/think off` sends `reasoning.effort: "none"` and removes replay fields.
  </Accordion>

  <Accordion title="OpenAI-only request shaping">
    OpenRouter runs through the proxy-style OpenAI-compatible path, so native
    OpenAI-only request shaping such as `serviceTier`, Responses `store`,
    OpenAI reasoning-compat payloads, and prompt-cache hints is not forwarded.
  </Accordion>

  <Accordion title="Gemini-backed routes">
    On `openrouter.ai` routes, `google/gemini*` refs (including `~google/`
    aliases and `:variant` suffixes) get one `cache_control: { type:
    "ephemeral" }` marker on the system/developer message. `cacheRetention:
    "none"` disables it; `"short"` and `"long"` keep the provider's default
    window. The model's minimum cacheable prompt size applies. See
    [Prompt caching](/reference/prompt-caching#openrouter).

  </Accordion>

  <Accordion title="Provider routing metadata">
    OpenRouter supports a `provider` request object for underlying provider
    routing. Configure a default policy for all OpenRouter text-model requests
    with `models.providers.openrouter.params.provider`:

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

    It is forwarded as the request `provider` object. Use OpenRouter's
    snake_case fields, including `sort`,
    `only`, `ignore`, `order`, `allow_fallbacks`, `require_parameters`,
    `data_collection`, `quantizations`, `max_price`, `preferred_max_latency`,
    `preferred_min_throughput`, `zdr`, and `enforce_distillable_text`.

    Per-model params override the provider-wide routing object:

    ```json5
    {
      agents: {
        defaults: {
          models: {
            "openrouter/anthropic/claude-sonnet-4-6": {
              params: {
                provider: {
                  order: ["anthropic"],
                  allow_fallbacks: false,
                },
              },
            },
          },
        },
      },
    }
    ```

    This only applies on OpenRouter chat-completions routes. Direct Anthropic,
    Google, OpenAI, or custom provider routes ignore OpenRouter routing params.

  </Accordion>
</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="Model selection" href="/concepts/model-providers" icon="layers">
    Choosing providers, model refs, and failover behavior.
  </Card>
  <Card title="Configuration reference" href="/gateway/configuration-reference" icon="gear">
    Full config reference for agents, models, and providers.
  </Card>
  <Card title="Arcee" href="/providers/arcee" icon="server">
    Arcee models reachable with an OpenRouter key.
  </Card>
  <Card title="Image generation" href="/tools/image-generation" icon="image">
    Shared image tool parameters and provider selection.
  </Card>
  <Card title="Video generation" href="/tools/video-generation" icon="video">
    Shared video tool parameters and provider selection.
  </Card>
  <Card title="Music generation" href="/tools/music-generation" icon="music">
    Shared music tool parameters and provider selection.
  </Card>
</CardGroup>
