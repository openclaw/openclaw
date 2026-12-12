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
to chat. OpenClaw receives the browser callback and saves the credential before
reporting success. Use `/login cancel` to cancel a pending sign-in.

Login saves access without choosing a starter model. If current model restrictions
hide every OpenRouter model, login adds `openrouter/*` to them. In the Control UI, use
**Settings → Models → Connect** for the same credential-only flow, then use the
model menu to choose a model from the Gateway's catalog.

Chat browser sign-in uses the Gateway's managed [Tailscale HTTPS address](/gateway/tailscale).
With Tailscale Serve, your browser must have access to the same tailnet. If no
managed HTTPS address is available, enable Serve and retry, or use the CLI flow
below. The callback does not sign you in to the Control UI.

The Control UI receives the return automatically at the managed HTTPS address
or when opened directly on the local Gateway's loopback address and port.
Other addresses use manual redirect completion. If pasted input is incomplete
or invalid, correct it in the same sign-in attempt and submit again.

<Tabs>
  <Tab title="OAuth">
    <Steps>
      <Step title="Run OAuth onboarding">
        ```bash
        openclaw onboard --auth-choice openrouter-oauth
        ```

        OpenClaw opens OpenRouter's browser sign-in flow (PKCE), exchanges the
        code for an OpenRouter API key, and stores it in the default
        OpenRouter auth profile. While it waits for the browser to return, it
        also asks for the redirect URL, so a browser on another computer can
        finish sign-in by pasting the address it ended on.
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

Bundled starter models enrich a nonempty public catalog. A failed live request
reports a discovery failure rather than substituting these rows; a successful
empty response stays empty:

| Model ref                         | Notes                        |
| --------------------------------- | ---------------------------- |
| `openrouter/auto`                 | OpenRouter automatic routing |
| `openrouter/moonshotai/kimi-k2.6` | Kimi K2.6 via MoonshotAI     |
| `openrouter/moonshotai/kimi-k2.5` | Kimi K2.5 via MoonshotAI     |

Any other `openrouter/<provider>/<model>` ref, including
`openrouter/openrouter/fusion` (see [Fusion router](#fusion-router)), resolves
dynamically against OpenRouter's live model catalog.

Discovered models use OpenRouter's advertised tool support. When a model's
`supported_parameters` list omits `tools`, OpenClaw sends requests without tool
definitions or tool choice. Models without that metadata keep the default tool
behavior.

On public `openrouter.ai` chat-completions routes, OpenClaw sends
`function.strict: false` for tool definitions and preserves the schema's required
fields, so optional inputs stay optional. Custom proxy endpoints keep their
existing compatibility policy. An explicit `compat.supportsStrictMode: false`
omits the strict field.

## Spending budget errors

OpenRouter can return HTTP 403 when a guardrail, workspace, or API-key spending
budget is exhausted. OpenClaw classifies these documented budget failures as
billing problems, not failed sign-ins. Signing in again does not raise the budget.
Wait for the reported reset time, or ask your organization administrator to raise
the applicable limit. A lifetime workspace budget does not reset automatically.
Other permission or content-policy refusals are not spending-budget failures.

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

The plugin also supports `openrouter/parallel/decisions-fast:free` when that
route is available on your OpenRouter account. Availability and trial pricing
are controlled by OpenRouter; OpenClaw does not assume a permanent free tier.

Both routes use OpenRouter's typed Decisions API, not chat completions. They accept
text or JSON state, up to 100 related Boolean, choice, or score questions, and
up to 32,000 input tokens per question including the shared state. Choice
questions support 2–255 options; score questions support 2–10 ordered levels.
Images, bounding boxes, sorting, and tagging are not supported. Responses
preserve probabilities and per-question refusals; request-level web sources
are returned in `result.metadata.annotations` as OpenRouter URL citations.
Native web research happens on every request, so use this route only for
decisions whose context may be sent to Parallel for web-grounded evaluation.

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

The canonical catalog includes `openrouter/typesafe/jev-1.13`, `openrouter/typesafe/jev-1.14`, and
`openrouter/~typesafe/jev-latest` as **decision-only** routes. They do not appear as chat
choices, and selecting a decision model does not change your primary or utility
model. The latest alias follows future releases; it is not a version pin. Pin 1.14 for
reproducible model selection.

The OpenClaw adapter accepts text, structured JSON objects/arrays, or one inline
PNG/JPEG image with optional text. Both versions support Boolean, Choice, and Score
questions. Jev 1.14 and the latest alias also support Box questions. Supply
instructions for every question. Choice
supports 2–255 options; Score supports 2–10 non-null levels. Boolean criteria are optional, but when
provided must describe both true and false. Sorting, tags and explicit
reasoning controls are rejected before inference. Omit reasoning or use `auto`.
Jev returns no free-form prose or reasoning trace.

OpenClaw sends one request to `/systemone` appended to the effective OpenRouter
API base URL, including a declared custom proxy path prefix. A `baseUrl` override
alone does not declare native decision support: the owning plugin must publish
that route and protocol in its [manifest model catalog](/plugins/manifest/models#modelcatalog-reference).
Foreign endpoints without that declaration are refused. It preserves normal prepared
auth and provider routing preferences (including privacy restrictions). Unsupported
chat-only parameters are rejected rather than silently dropped. No session IDs,
user identity or trace fields are added to the request body.

This integration declares a 262,144-token state-plus-questions budget. Images are
limited to 4 MiB decoded and must meet TypeSafe's current dimension requirements;
OpenClaw does not fetch remote images or resize them. Image and Box support are
experimental upstream. Jev's
published input price is $0.042 per million tokens; output tokens are free.
The adapter preserves reported token
counts and actual `usage.cost`, including explicit zero. Missing actual cost stays
missing; the adapter never invents a bill or finalizes usage a second time.

Use `contractVersion: 2` with the `decision_evaluate` core tool and tagged state
(for example, `{ type: "text", text: "Ticket contents" }`). Plugin consumers
should use `api.runtime.decisions.evaluateV2`. V1-only consumers cannot
automatically consume OpenRouter results carrying native USD billing or provider
metadata. Native model identity, upstream provider,
selected labels, fractional scores and rounded distributions remain unchanged.
The legacy V1 adapter succeeds only when the response is representable without
losing billing or metadata; otherwise it returns `unsupported-input` rather than
silently discarding those facts.

For an image, pass tagged state `{ type: "image", dataUri: "data:image/png;base64,...", text: "Listing photo" }`
and a question such as `{ type: "box", instructions: "the product in the listing photo" }`.
Box answers contain `box: { top, bottom, left, right }`, measured from the top-left
corner and normalized to image width and height. A Box answer does not mean the
target exists: ask a Boolean presence question in the same batch. See
[Multimodal Decisions](https://openrouter.ai/docs/guides/community/multimodal-decisions)
and [Box](https://docs.typesafe.ai/primitives/box) for upstream behavior.

The known Jev routes are bounded canonical manifest declarations. The ordinary
live text catalog does not turn `decisions` output rows into synthetic chat
models. See [Jev on OpenRouter](https://openrouter.ai/docs/guides/community/jev)
and the [System One API](https://openrouter.ai/docs/api/api-reference/systemone/submit-a-system-one-request)
for the upstream contract.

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

OpenClaw sends standard OpenRouter image requests to the dedicated image API
(`POST /api/v1/images`). Gemini image models additionally receive
`aspect_ratio` and `resolution` hints, and image edits pass source images as
`input_references`. Generated images come back as base64 (`b64_json`) with an
optional `media_type`; when `media_type` is absent, OpenClaw sniffs the image
format from the bytes.

Configured custom OpenRouter `baseUrl` destinations retain the existing
chat-completions image route for compatibility with proxies that do not expose
the dedicated endpoint. Use `agents.defaults.mediaModels.image.timeoutMs` for
slower models; the `image_generate` tool's per-call `timeoutMs` still wins.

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

OpenClaw submits text-to-video and image-to-video jobs, polls the returned
`polling_url`, and downloads the finished video from OpenRouter's
`unsigned_urls` or the job content endpoint. Reference images default to
first/last-frame images; images tagged `reference_image` are sent as input
references instead. The bundled `google/veo-3.1-fast` default supports 4/6/8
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
and also exposes `google/lyria-3-clip-preview`. OpenClaw sends `modalities:
["text", "audio"]`, streams the response, collects the audio chunks, and saves
the result as generated media for channel delivery. Lyria models accept one
reference image through the shared `music_generate image=...` parameter.
Streaming audio, transcript retention, and the derived SSE event envelope are
bounded by `agents.defaults.mediaMaxMb` (the default audio cap is 16 MB).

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
This applies to any channel plugin that forwards inbound voice/audio into
media understanding preflight.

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

OpenClaw sends OpenRouter STT requests as JSON with base64 audio under
`input_audio` (OpenRouter's STT contract), not as multipart OpenAI form
uploads.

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

`analysis_models` is the parallel panel; `model` inside the Fusion plugin
config is the judge model. Do not set top-level `tool_choice` to `"required"`
in normal agent/chat turns to try to force Fusion: OpenClaw turns can include
its own tool definitions, and a top-level required tool choice may pick one of
those instead of the Fusion router. When this Fusion plugin config is present,
OpenClaw adds a sanitized system-prompt note listing the configured analysis
models and judge model, so the agent can answer questions about its own Fusion
panel. Other `extraBody` fields are not copied into the prompt.

Fusion is slower by design: OpenRouter fans the prompt out to multiple
analysis models, then runs a judge/synthesis step, so latency runs higher than
a direct single-model request. Use it for deliberate, high-quality answers or
escalation paths, not as a latency-sensitive default. Keep the panel small and
pick faster analysis/judge models for quicker responses.

Test a configured ref with a one-shot local call:

```bash
openclaw infer model run --local \
  --model openrouter/openrouter/fusion \
  --prompt "Reply with exactly: FUSION_OK" \
  --json
```

## Authentication and headers

OpenRouter uses a Bearer token from your API key. OpenRouter OAuth is a PKCE
login flow that issues an OpenRouter API key, so OpenClaw stores the result in
the same `openrouter:default` API-key auth profile used by manual API-key
setup.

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

    OpenClaw sends `X-OpenRouter-Cache: true` and, when configured,
    `X-OpenRouter-Cache-TTL`. `responseCacheClear: true` forces a refresh for
    the current request and stores the replacement response. Snake_case
    aliases (`response_cache`, `response_cache_ttl_seconds`,
    `response_cache_clear`) are accepted, as is `responseCacheTtl` /
    `response_cache_ttl` without the `Seconds` suffix.
    TTL values are truncated and clamped to 1–86400 seconds; non-finite values are ignored.

    This is separate from provider prompt caching and from OpenRouter's
    `cache_control` prompt-cache markers. It only applies on verified
    `openrouter.ai` routes, not custom proxy base URLs.

  </Accordion>

  <Accordion title="Anthropic cache markers">
    On verified OpenRouter routes, Anthropic model refs keep OpenRouter's
    Anthropic `cache_control` markers for better prompt-cache reuse on
    system/developer prompt blocks. Opening turns also checkpoint session-shared
    guidance before producer-delimited Runtime facts; later turns reserve the
    fourth marker for conversation history.
  </Accordion>

  <Accordion title="Anthropic reasoning prefill">
    On verified OpenRouter routes, Anthropic model refs with reasoning enabled
    drop trailing assistant prefill turns before the request reaches
    OpenRouter, matching Anthropic's requirement that reasoning conversations
    end with a user turn.
  </Accordion>

  <Accordion title="Thinking / reasoning injection">
    OpenClaw uses the selected model's advertised reasoning efforts for its
    thinking choices and request payloads. Models that require reasoning omit
    the off choice. Agent turns and standalone completions share these controls
    and reasoning-replay rules. On supported non-`auto` routes, OpenClaw maps the selected thinking level
    to OpenRouter proxy reasoning payloads. `openrouter/auto` and unsupported
    model hints skip that injection. Stale `openrouter/hunter-alpha` refs also
    skip it, because OpenRouter could return final answer text in reasoning
    fields on that retired route.

    Models without an effort selector show on/off controls, or **always on**
    when reasoning is mandatory. These models receive binary reasoning controls
    without a scalar effort. Omitting a thinking request leaves their native
    reasoning default unchanged; configured reasoning budgets are preserved.

    Streamed `reasoning.summary` details count as hidden thinking progress during
    compaction, just like `reasoning.text`. They do not become visible summary
    text or change the silence timeout, cancellation, or overall deadline.

  </Accordion>

  <Accordion title="DeepSeek V4 reasoning replay">
    On verified OpenRouter routes, `openrouter/deepseek/deepseek-v4-flash` and
    `openrouter/deepseek/deepseek-v4-pro` fill missing `reasoning_content` on
    replayed assistant turns, keeping thinking/tool conversations in DeepSeek
    V4's required follow-up shape. OpenClaw sends OpenRouter-supported
    `reasoning.effort` values for these routes: `xhigh`/`max` map to `xhigh`,
    every other non-off level maps to `high`. `/think off` explicitly sends
    `reasoning.effort: "none"` and removes reasoning replay fields instead of
    falling back to the provider's reasoning default.
  </Accordion>

  <Accordion title="OpenAI-only request shaping">
    OpenRouter runs through the proxy-style OpenAI-compatible path, so native
    OpenAI-only request shaping such as `serviceTier`, Responses `store`,
    OpenAI reasoning-compat payloads, and prompt-cache hints is not forwarded.
  </Accordion>

  <Accordion title="Gemini-backed routes">
    Gemini-backed OpenRouter refs stay on the proxy-Gemini path: OpenClaw keeps
    Gemini thought-signature sanitation there, but does not enable native
    Gemini replay validation or bootstrap rewrites.

    On verified OpenRouter routes, `google/gemini*` refs (including `~google/`
    aliases and `:variant` suffixes) receive one `cache_control: { type:
    "ephemeral" }` marker on the complete system/developer message. OpenClaw
    moves only producer-delimited Runtime facts to the first eligible user turn;
    other instructions remain in the system message. Without a user carrier,
    the complete prompt stays there. Gemini caches the whole `systemInstruction`,
    so OpenClaw does not mark tools or history. `cacheRetention: "none"` disables
    the marker; `"short"` and `"long"` keep the provider's default cache window.
    The model's minimum cacheable prompt size still applies. See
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

    OpenClaw forwards that object to OpenRouter as the request `provider`
    payload. Use OpenRouter's documented snake_case fields, including `sort`,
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

## Routing variants

On the canonical OpenRouter endpoint, routing suffixes `:nitro`, `:floor`,
`:exacto`, and `:online` reuse the underlying catalog entry’s capabilities while
OpenClaw sends the requested model ID unchanged. Combined routing suffixes are
supported. Catalog variants such as `:free`, `:batch`, `:thinking`, and `:extended`
remain distinct; unknown suffixes are not stripped. Exact catalog rows still win;
configured limits and explicit reasoning overrides are preserved. Custom endpoints do not
use this routing fallback. See [OpenRouter model variants](https://openrouter.ai/docs/guides/routing/model-variants/overview).
