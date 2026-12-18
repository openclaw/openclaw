---
summary: "Route credential-scoped models through ClawRouter and show managed quotas"
title: "ClawRouter"
read_when:
  - You want one managed key for multiple model providers
  - You need ClawRouter model discovery or quota reporting in OpenClaw
---

ClawRouter gives OpenClaw one policy-scoped key for multiple upstream model
providers. The bundled `clawrouter` plugin (`enabledByDefault: true`) discovers
only the models your key allows, routes each through its declared protocol, and
reports the key's budget and usage. Upstream credentials stay in ClawRouter, so
you do not install or authenticate upstream provider plugins on the OpenClaw host.

| Property      | Value                                    |
| ------------- | ---------------------------------------- |
| Provider      | `clawrouter`                             |
| Plugin        | bundled (included in OpenClaw)           |
| Auth          | `CLAWROUTER_API_KEY`                     |
| Default URL   | `https://clawrouter.openclaw.ai`         |
| Model catalog | Credential-scoped via `/v1/catalog`      |
| Quotas        | Monthly budget and usage via `/v1/usage` |

The ClawRouter key is the only credential OpenClaw sends. A missing, rejected,
or ungranted key never falls back to upstream provider keys (OpenAI, Anthropic,
AWS, Google, MiniMax, Gradium, OpenCode, Vercel) or to another auth profile.

## Getting started

<Steps>
  <Step title="Get a scoped credential">
    Ask your ClawRouter administrator for a key whose policy includes the
    providers, models, and monthly budget you need. Keys are revealed once when issued.
  </Step>
  <Step title="Configure OpenClaw">
    ```bash
    export CLAWROUTER_API_KEY="..."
    openclaw onboard --auth-choice clawrouter-api-key
    openclaw plugins enable clawrouter
    ```

    If your configuration sets `plugins.allow`, add `clawrouter` to it. For a
    custom deployment, set `models.providers.clawrouter.baseUrl` to the
    ClawRouter origin (default `https://clawrouter.openclaw.ai`).

  </Step>
  <Step title="List granted models">
    ```bash
    openclaw models list --all --provider clawrouter
    ```

    Use the returned refs exactly, for example `clawrouter/openai/gpt-5.5`,
    `clawrouter/anthropic/claude-sonnet-4-6`, or
    `clawrouter/google/gemini-3.5-flash`. If `agents.defaults.modelPolicy.allow`
    is configured, add each selected ref to it.

  </Step>
  <Step title="Select a model">
    ```bash
    openclaw models set clawrouter/<provider>/<model>
    ```

    For one run: `openclaw agent --model clawrouter/<provider>/<model> --message "..."`.

  </Step>
</Steps>

## Model discovery

`GET /v1/catalog` returns `{ providers: [...] }`; each provider lists its
`models[]` (upstream id, capabilities, pricing) and supported routes. A catalog
model is offered for chat when the key's policy grants its provider, the model
advertises `llm.responses`, `llm.chat`, `llm.messages`, or `llm.stream` (with a
matching streaming route), and the provider exposes a route for one of these
transports:

| Catalog capability / route                               | OpenClaw transport     |
| -------------------------------------------------------- | ---------------------- |
| `llm.responses` (OpenAI-compatible provider)             | `openai-responses`     |
| `llm.chat` (OpenAI-compatible provider)                  | `openai-completions`   |
| `llm.messages` + `anthropic.messages` route              | `anthropic-messages`   |
| `llm.stream` + streaming `google.generate_content` route | `google-generative-ai` |

Providers that expose only another request format are not listed; normalize them
in ClawRouter. The plugin applies the matching replay and tool-schema policies.
Perplexity tool schemas drop `patternProperties` and `additionalProperties` and
always declare `properties`.

Model metadata:

- `input` (`["text"]` or `["text", "image"]`) wins when declared; malformed
  declarations are text-only. Without it, the row inherits input and reasoning
  from the bundled first-party row with the same upstream id and API; otherwise
  it is text-only and non-reasoning unless the router lists reasoning efforts.
- OpenAI Responses and Anthropic Messages rows inherit the bundled Code Mode tier,
  `temperature` support, and image size limits for exact upstream id matches.
- Audio input is reported only when the Responses endpoint lists `"audio"` in
  `nativeCapabilities.endpoints.responses.input`
  (`clawrouter.native-capabilities.v1`). On those models, the Control UI can [send a recording](/web/control-ui/chat#send-a-recording) directly to the model.
- `displayName` is the picker label. Without it, OpenClaw shows the provider
  name and catalog `id`, for example `Anthropic · claude-sonnet-4-6`.
  Responses and Chat Completions send the catalog `id`; native Anthropic and
  Gemini routes send `upstream`.

New models on a supported provider need no OpenClaw release. Catalog responses
are cached for one hour per endpoint and credential; select **Refresh** in Models
to bypass the cache. ClawRouter checks current grants and budgets on every request.

## Chat speed

On OpenAI Responses routes, OpenClaw uses the fastest speed your key allows up
to your selection: Ultrafast, Fast, then Standard. If ClawRouter rejects the
tier, OpenClaw retries at a lower speed with the same model and key, stopping at
Standard. Your saved speed does not change.

## Utility model

When `agents.defaults.utilityModel` is unset, a ClawRouter primary model uses a
small model from the same vendor for titles, progress narration, Activity
recaps, Side chat, and composer predictions:

| Primary model vendor       | Automatic utility model                 |
| -------------------------- | --------------------------------------- |
| `clawrouter/openai/...`    | `clawrouter/openai/gpt-6-luna`          |
| `clawrouter/anthropic/...` | `clawrouter/anthropic/claude-haiku-5-5` |

It is used only when your key's catalog lists it. An explicit `utilityModel`,
or `""` to disable utility routing, always wins.

## Decision models

Native Decisions needs both ClawRouter service support and an eligible key. It
is not generally available on the hosted ClawRouter service
([service support](https://github.com/openclaw/clawrouter/pull/277) is pending).
Use this only after your administrator confirms support:

```json5
{
  agents: {
    defaults: { decisionModel: "clawrouter/openai/gpt-6-luna" },
    entries: {
      support: { decisionModel: "clawrouter/openai/gpt-6-luna" },
      quiet: { decisionModel: "" },
    },
  },
}
```

An empty string disables that agent's decisions. Primary, fallback, utility,
thinking, and Fast settings are unchanged.

| Limit or rule  | Value                                                                   |
| -------------- | ----------------------------------------------------------------------- |
| Question types | Boolean, choice, score                                                  |
| Inputs         | Text/JSON or inline PNG, JPEG, WebP images up to 4 MiB                  |
| Batch size     | 400 questions with `contractVersion: 2`; 256 for V1 callers             |
| Choices        | Up to 255 alternatives                                                  |
| Reasoning      | `auto` or omitted                                                       |
| Key grant      | `openai/gpt-6-luna` with `llm.decisions` and the native Decisions route |
| Endpoint       | `/v1/native/openai/v1/decisions`, upstream model `gpt-6-luna`           |

Each evaluation checks the key's `/v1/catalog`. Without the grant or route,
decisions fail; chat access is not substituted. SystemOne and SubQ are not
implemented. For custom deployments, add the Luna row under
`models.providers.clawrouter.models` with `api: "openai-responses"`.
See [Decision models](/concepts/decision-models).

## Text embeddings for memory

ClawRouter embeddings use OpenClaw's OpenAI-compatible embedding bridge. Your
key must grant the embedding model and the deployment must serve
`POST /v1/embeddings`. `models list` is not an embedding inventory.

Merge these settings into your configuration and keep your existing auth
bindings. Use the API base ending in `/v1`:

```json5
{
  models: {
    providers: {
      clawrouter: {
        baseUrl: "https://clawrouter.openclaw.ai/v1",
        apiKey: { source: "env", provider: "default", id: "CLAWROUTER_API_KEY" },
      },
    },
  },
  memory: {
    search: {
      provider: "clawrouter",
      model: "openai/text-embedding-3-large",
      fallback: "none",
      remote: { batch: { enabled: false } },
    },
  },
}
```

The bridge needs an explicit `models.providers.clawrouter.apiKey` (a SecretRef
or saved-profile binding); it does not pick a conversational auth profile. Leave
batch indexing disabled. `memory.search.outputDimensionality` sends `dimensions`
and rejects vectors of other sizes. `fallback: "none"` prevents cross-provider
recovery. Image and audio embeddings are not supported.

```bash
openclaw infer embedding create --agent <id> \
  --model clawrouter/openai/text-embedding-3-large \
  --text "A short memory note" --json
openclaw memory status --agent <id> --deep
```

The CLI ref includes the `clawrouter/` prefix; the memory `model` setting does
not. The JSON result reports the bridge provider `openai-compatible`.

For Bedrock text embeddings, select the exact `bedrock/<upstream-model>` id, such
as `bedrock/amazon.titan-embed-text-v2:0`. The key's catalog needs the
`aws-bedrock` provider with the `embed_text` endpoint and `aws_bedrock.invoke`
formats. Only the nine qualified Titan text, Cohere, Nova, and Marengo ids are
accepted (Marengo 2.7 includes the `us.` prefix). See
[Memory search](/concepts/memory-search) and
[embedding dimensions](/reference/memory-config#provider-specific-config).

## Native routes

These routes need router support and an exact grant in the key's current
catalog. Missing or ineligible offers fail; they do not fall back to Chat or
local credentials.

| Model or capability                                               | Requirement                                                                                                                                                                                            |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `aws-bedrock/amazon.nova-lite-v1:0` (Bedrock Converse)            | `llm.chat` and `aws_bedrock.converse_stream` → `aws_bedrock.converse_eventstream`; route `/v1/native/aws-bedrock/model/<encoded-model>/converse-stream` or manifest `/v1/proxy/aws-bedrock/<endpoint>` |
| `vercel-ai-gateway/anthropic/claude-sonnet-4.6` (native Messages) | `POST /v1/native/vercel-ai-gateway/v1/messages` with `anthropic.messages` request and response formats ([path mapping](https://github.com/openclaw/clawrouter/pull/583))                               |
| OpenCode Console and Go                                           | Exact HTTP POST offer for the model and Chat, Responses, or Messages format                                                                                                                            |

Claude models, regional aliases, and Bedrock inference profiles do not inherit
the Converse qualification. AWS environment credentials, profiles, and
`AWS_BEDROCK_SKIP_AUTH` do not affect proxy routing. Direct Amazon Bedrock
configuration is unaffected.

### OpenCode session identity

OpenClaw sends conversation identity in `x-clawrouter-session-id`. An explicit
`x-opencode-session` header overrides it. Explicit identities must be 1–256
characters from `A-Z`, `a-z`, digits, `. _ ~ : / + @ = -`; conflicting session
values fail before dispatch. The header is attribution, not authorization.

Qualified Go Chat routes apply native thinking and replay policies:

- `kimi-k2.5`, `kimi-k2.6`, `kimi-k2.7-code`: unsupported reasoning is removed
  from outbound replay.
- `deepseek-v4-pro`: off/none disables thinking; xhigh/max uses max effort;
  other levels use high.
- `deepseek-v4-flash`, `deepseek-v4.1-flash`: low maps to low, max to max,
  other enabled levels to high; off/none disables thinking.

Google/Gemini and WebSocket OpenCode session transports are not supported.

## Hosted web search

OpenClaw uses OpenAI's hosted `web_search` on a ClawRouter Responses route only
when the catalog advertises both:

- `nativeCapabilities.version` `clawrouter.native-capabilities.v1` with
  `web_search` in `nativeCapabilities.endpoints.responses.hostedTools`; and
- on the `/v1/responses` offer, `hostedToolAdmission.version`
  `clawrouter.hosted-tool-admission.v1` and `hostedToolAdmission.web_search`
  `admitted`.

Otherwise managed search stays in use. Disabling web search, denying
`web_search` in tool policy, or selecting another search provider also keeps
managed search. Citations appear as clickable source links. If a route rejects
hosted search, OpenClaw surfaces the error.

## Image generation

ClawRouter is registered with the image runtime, the `image_generate` tool, and
`openclaw infer image generate`. There is no default ClawRouter image model;
select an entitled model explicitly:

```bash
openclaw infer image generate \
  --model clawrouter/openai/gpt-image-2.5-flare \
  --prompt "A blue square on a white background" \
  --size 1024x1024 --output-format png --output ./square.png
```

| Model                                                                                       | Catalog requirement                                                                                | Limits                                                                                                                                                            |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openai/gpt-image-2.5-flare`, `openai/gpt-image-2.5-sunburst` (and `-2026-09-08` snapshots) | `image.generation` on `/v1/images/generations`; `image.edit` on `/v1/images/edits` for references  | Up to 16 inline PNG/JPEG/WebP references, 4 MiB each, 8 MiB request. No masks, variations, or streaming                                                           |
| `google/gemini-3.1-flash-image`, `google/gemini-3-pro-image`                                | `google-gemini` with `image.generate`, `google.image_generate` → `google.image`                    | Up to five references; `1K`/`2K`/`4K`; one generation per call; 8 MiB request and response; no HEIC/HEIF                                                          |
| `minimax/MiniMax-H3-Image`, `minimax/MiniMax-H3-Image-Highspeed`                            | `minimax` with `image.generate`, `minimax.h3_images`; `images_generations` or `images_edits` route | 1–10 images; `png`/`jpeg`/`webp`; `1K`/`2K`/`4K`; aspect ratio up to 3:1 or `WxH` 655,360–20,000,000 pixels; up to 16 edit references; 610 s default edit timeout |

Generation and editing are granted independently. Prompt, image-count, and size
limits come from the model's catalog entry. Paid image requests are not retried.

## Native Gradium speech

ClawRouter speech can use a Gradium offer (`gradium.speech` → `audio.binary` at
`POST /api/post/speech/tts`) when the router supports it and your key's catalog
grants it. Select Gradium in the ClawRouter speech settings:

```json5
{
  tts: {
    provider: "clawrouter",
    providers: {
      clawrouter: {
        upstreamProvider: "gradium",
        voiceId: "your-gradium-voice",
      },
    },
  },
  talk: {
    provider: "clawrouter",
    providers: {
      clawrouter: {
        upstreamProvider: "gradium",
        speakerVoiceId: "your-gradium-voice",
      },
    },
  },
}
```

Keep `models.providers.clawrouter` configured. Missing credentials never fall
back to `GRADIUM_API_KEY`. Do not set a speech `model`/`modelId` or agent
`voiceModel`. Speed and instruction overrides are rejected. Audio files use WAV,
voice notes use Opus, and output is capped at 16 MiB. Proxy telephony and
streaming are not supported.

## Explicit Google continuation

A completed native Google stream with a `CONTINUATION` finish can return an
opaque `providerReplay` receipt. Typed transport callers can pass it as
`GoogleContinuationOptions.googleContinuation` on a separate call with the same
input and settings. OpenClaw never continues automatically.

## Quotas and usage

`/v1/usage` feeds OpenClaw's usage surfaces: request, token, and spend totals,
plus a monthly budget window when the key has a limit (unmetered keys show totals
without a percentage). A failed quota lookup does not block model calls. The budget is policy-wide, so other clients on the same
policy change the remaining percentage.

```bash
openclaw status --usage
openclaw models status
```

The same snapshot appears in `/status` and the usage UI.

## Pool dashboard

Open **ClawRouter** in the Control UI sidebar to inspect the subscription pool
behind your key. It appears when `models.providers.clawrouter` is configured;
restart the Gateway after configuring it.

The read-only page shows allowed models, subscriptions with headroom per model,
account and plan details, credential status, quota windows and resets,
extra-usage spend, and usage totals. API-equivalent value is not necessarily the
subscription's bill. The paid-fallback summary includes direct paid routing. Select
**Refresh** for a new snapshot; missing measurements show **Not reported**.

The page calls `clawrouter.pool.get`, which requires `operator.read`, and uses
`/v1/pool` with the same key as model requests. Pool visibility is opt-in on the
ClawRouter policy; ask your admin to enable it.

## Managed non-interactive deployment

Keep the key in the workload's secret injection and store only a SecretRef in
`openclaw.json`:

| Purpose       | Config or environment field                                              |
| ------------- | ------------------------------------------------------------------------ |
| Router origin | `models.providers.clawrouter.baseUrl`                                    |
| Credential    | `models.providers.clawrouter.apiKey` -> env SecretRef                    |
| Secret value  | `CLAWROUTER_API_KEY` in the gateway process environment                  |
| Default model | `agents.defaults.model.primary` -> `clawrouter/<provider>/<model>`       |
| Workload tag  | `models.providers.clawrouter.headers.X-ClawRouter-Project-Id` (optional) |

```json5
{
  plugins: {
    entries: { clawrouter: { enabled: true } },
  },
  models: {
    providers: {
      clawrouter: {
        baseUrl: "https://clawrouter.internal.example",
        apiKey: {
          source: "env",
          provider: "default",
          id: "CLAWROUTER_API_KEY",
        },
        headers: {
          "X-ClawRouter-Project-Id": "fakeco",
        },
      },
    },
  },
  agents: {
    defaults: {
      model: { primary: "clawrouter/openai/gpt-5.5" },
    },
  },
}
```

If the deployment sets `plugins.allow`, add `clawrouter`. Apply without a wizard:

```bash
openclaw config patch --file ./clawrouter.patch.json5 --dry-run --json
openclaw config patch --file ./clawrouter.patch.json5
```

The dry run never prints the secret. To rotate the key, update the external
secret and restart the gateway. Source-built Docker images already include
ClawRouter; see
[source-built images with selected plugins](/install/docker#source-built-images-with-selected-plugins).

## Readiness and live proof

```bash
# ClawRouter process health only.
curl -fsS https://clawrouter.internal.example/v1/health

# OpenClaw gateway readiness only; no model call.
curl -fsS http://127.0.0.1:18789/readyz

# Credential-scoped catalog discovery.
openclaw models list --all --provider clawrouter --json

# Minimal real inference.
openclaw models status --probe --probe-provider clawrouter --probe-max-tokens 8 --json

# Workload canary with a granted model ref.
openclaw agent --agent main \
  --model clawrouter/openai/gpt-5.5 \
  --message "Reply exactly: CLAWROUTER_CANARY_OK" \
  --json
```

Only the probe and the canary prove inference. For diagnosis, set
`OPENCLAW_DEBUG_MODEL_TRANSPORT=1` in the gateway process and check the logs:

```text
[model-fetch] start provider=clawrouter api=openai-responses model=openai/gpt-5.5 method=POST url=https://clawrouter.internal.example/v1/responses
[model-fetch] response provider=clawrouter api=openai-responses model=openai/gpt-5.5 status=200
```

See [model transport diagnostics](/logging#targeted-model-transport-diagnostics).
Diagnostics never log credentials, prompts, or completions.

The plugin sends `X-ClawRouter-Client`, `X-ClawRouter-Agent-Id`, and
`X-ClawRouter-Session-Id` (up to 256 characters) when available, and maps each
model call's `callId` (`<run-id>:model:<n>`) to `X-Request-ID` (up to 128
characters; longer values are hashed) so you can join OpenClaw events to
ClawRouter's audit trail. Headers you configure, including `X-Request-ID`, win.

## Troubleshooting

An upstream Anthropic `400` with `credit balance is too low` is an upstream
account problem, not a rejected key. OpenClaw tries the next configured fallback
model; ask the ClawRouter operator to repair the account. An explicit chat model
pin still prevents model switching.

Rate-limit and overload failures never put the ClawRouter key into local
cooldown, even with a long `Retry-After`. A `429` that reports a billing or
budget denial, and key authentication failures, do cool down the key.

`invalid_request_error` alone does not identify the cause. Check the
credential-redacted `providerError` in the HTTP `400` `[model-fetch]` log.

| Symptom                                  | Check                                                                                                                                              |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| No ClawRouter models                     | Confirm the plugin is enabled and allowed by `plugins.allow`, then check that the ClawRouter key is active and grants at least one ready provider. |
| A configured ClawRouter model is missing | Inspect its `/v1/catalog` capability and route support. Unsupported transport contracts are intentionally filtered.                                |
| Model override rejected by policy        | Add the exact catalog ref or `clawrouter/*` to `agents.defaults.modelPolicy.allow`.                                                                |
| `401` or `403` from catalog or usage     | Reissue or re-scope the ClawRouter key; OpenClaw does not fall back to upstream provider keys.                                                     |
| Model call fails after discovery         | Check the provider connection and upstream health in ClawRouter, then retry after its readiness state recovers.                                    |
| Usage has totals but no percentage       | The policy is unmetered; add a monthly budget in ClawRouter to expose a percentage window.                                                         |
| Pool page reports no pool status         | The deployment does not serve `/v1/pool`, or pool status is disabled for the policy.                                                               |

## Related

<CardGroup cols={2}>
  <Card title="Model providers" href="/concepts/model-providers" icon="layers">
    Provider configuration and model selection.
  </Card>
  <Card title="Usage tracking" href="/concepts/usage-tracking" icon="chart-line">
    OpenClaw usage and status surfaces.
  </Card>
</CardGroup>
