---
summary: "Route credential-scoped models through ClawRouter and show managed quotas"
title: "ClawRouter"
read_when:
  - You want one managed key for multiple model providers
  - You need ClawRouter model discovery or quota reporting in OpenClaw
---

ClawRouter gives OpenClaw one key for multiple model providers. The bundled
`clawrouter` plugin, on by default, lists only the models your key allows and
reports the key's budget and usage.

| Property      | Value                                    |
| ------------- | ---------------------------------------- |
| Provider      | `clawrouter`                             |
| Auth          | `CLAWROUTER_API_KEY`                     |
| Default URL   | `https://clawrouter.openclaw.ai`         |
| Model catalog | Credential-scoped via `/v1/catalog`      |
| Quotas        | Monthly budget and usage via `/v1/usage` |

Upstream credentials stay in ClawRouter. A missing, rejected, or ungranted key never
falls back to your other provider keys or auth profiles.

## Getting started

<Steps>
  <Step title="Get a scoped credential">
    Ask your ClawRouter administrator for a key whose policy includes the
    providers, models, and monthly budget you need. Keys are shown once when issued.
  </Step>
  <Step title="Configure OpenClaw">
    In Quick start, choose **I have an API key → More… → ClawRouter**. Confirm your key, then select a chat model from the list. If the key grants just one chat model, OpenClaw uses it automatically.

    From the command line:
    ```bash
    export CLAWROUTER_API_KEY="..."
    openclaw onboard --auth-choice clawrouter-api-key
    openclaw plugins enable clawrouter
    ```

    If you set `plugins.allow`, add `clawrouter` to it. For a custom deployment, set
    `models.providers.clawrouter.baseUrl` to its origin.

  </Step>
  <Step title="Select a granted model">
    ```bash
    openclaw models list --all --provider clawrouter
    openclaw models set clawrouter/<provider>/<model>
    ```

    Use the listed refs exactly, for example `clawrouter/openai/gpt-5.5`. If you set
    `agents.defaults.modelPolicy.allow`, add the ref to it. For one run, use
    `openclaw agent --model clawrouter/<provider>/<model> --message "..."`.

  </Step>
</Steps>

## Model discovery

A model appears for chat when your key grants its provider and the provider offers one
of these:

| Catalog capability / route                               | OpenClaw transport     |
| -------------------------------------------------------- | ---------------------- |
| `llm.responses` (OpenAI-compatible provider)             | `openai-responses`     |
| `llm.chat` (OpenAI-compatible provider)                  | `openai-completions`   |
| `llm.messages` + `anthropic.messages` route              | `anthropic-messages`   |
| `llm.stream` + streaming `google.generate_content` route | `google-generative-ai` |

New models need no OpenClaw release. The catalog is cached for one hour; select
**Refresh** in Models to update it.

For ClawRouter operators, these catalog fields affect what users see:

- `displayName` is the picker label. Without it, OpenClaw shows the provider name and catalog `id`.
- `input` (`["text"]` or `["text", "image"]`) sets image support. Without it, OpenClaw uses its built-in metadata for the same upstream model, or treats the model as text-only.
- `"audio"` in `nativeCapabilities.endpoints.responses.input` (`clawrouter.native-capabilities.v1`) lets the Control UI [send recordings](/web/control-ui/chat#send-a-recording) directly to the model.

## Chat speed

On OpenAI Responses routes, OpenClaw uses the fastest speed your key allows, up to
your selection: Ultrafast, Fast, then Standard. Your saved speed does not change.

## Reply length

Agent replies from `openai/` GPT-5 and later models use `low` text verbosity by
default, as they do with a direct OpenAI key. To change it for one model:

```json5
{
  agents: {
    defaults: {
      models: {
        "clawrouter/openai/gpt-6.3-astra": { params: { textVerbosity: "medium" } }, // or "high"
      },
    },
  },
}
```

## Utility model

When `agents.defaults.utilityModel` is unset, a ClawRouter primary model uses a small
model from the same vendor for titles, progress narration, Activity recaps, and
composer predictions, if your key grants it:

| Primary model vendor       | Automatic utility model                 |
| -------------------------- | --------------------------------------- |
| `clawrouter/openai/...`    | `clawrouter/openai/gpt-6-luna`          |
| `clawrouter/anthropic/...` | `clawrouter/anthropic/claude-haiku-5-5` |

Set `utilityModel` to choose another model, or `""` to disable utility routing.

## Decision models

Native Decisions is not generally available on the hosted ClawRouter service
([service support](https://github.com/openclaw/clawrouter/pull/277) is pending). Use
it only after your administrator confirms support:

```json5
{
  agents: {
    defaults: { decisionModel: "clawrouter/openai/gpt-6-luna" },
    entries: {
      quiet: { decisionModel: "" }, // disables decisions for this agent
    },
  },
}
```

| Limit or rule  | Value                                                                   |
| -------------- | ----------------------------------------------------------------------- |
| Question types | Boolean, choice, score                                                  |
| Inputs         | Text/JSON or inline PNG, JPEG, WebP images up to 4 MiB                  |
| Batch size     | 400 questions with `contractVersion: 2`; 256 for V1 callers             |
| Choices        | Up to 255 alternatives                                                  |
| Reasoning      | `auto` or omitted                                                       |
| Key grant      | `openai/gpt-6-luna` with `llm.decisions` and the native Decisions route |

Without the grant or route, decisions fail; chat is not used instead. For custom
deployments, add the Luna row under `models.providers.clawrouter.models` with
`api: "openai-responses"`. See [Decision models](/concepts/decision-models).

## Text embeddings for memory

Your key must grant the embedding model, and the deployment must serve
`POST /v1/embeddings`. `models list` does not list embedding models. Use the API base
ending in `/v1` and an explicit `apiKey`:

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

Leave batch indexing disabled. `memory.search.outputDimensionality` sends
`dimensions` and rejects vectors of other sizes. `fallback: "none"` prevents use of
another provider. Image and audio embeddings are not supported. To test:

```bash
openclaw infer embedding create --agent <id> \
  --model clawrouter/openai/text-embedding-3-large \
  --text "A short memory note" --json
openclaw memory status --agent <id> --deep
```

The CLI ref needs the `clawrouter/` prefix; the memory `model` setting does not.

For Bedrock, use the exact `bedrock/<upstream-model>` ID, such as
`bedrock/amazon.titan-embed-text-v2:0`. The key needs `aws-bedrock` with the
`embed_text` endpoint and `aws_bedrock.invoke` formats. Only nine Titan text, Cohere,
Nova, and Marengo IDs are accepted (Marengo 2.7 includes the `us.` prefix). See
[Memory search](/concepts/memory-search) and
[embedding dimensions](/reference/memory-config#provider-specific-config).

## Native routes

These routes need router support and an exact grant in the key's catalog. They do not
fall back to Chat or local credentials.

| Model or capability                                               | Requirement                                                                                                                                                                                            |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `aws-bedrock/amazon.nova-lite-v1:0` (Bedrock Converse)            | `llm.chat` and `aws_bedrock.converse_stream` → `aws_bedrock.converse_eventstream`; route `/v1/native/aws-bedrock/model/<encoded-model>/converse-stream` or manifest `/v1/proxy/aws-bedrock/<endpoint>` |
| `vercel-ai-gateway/anthropic/claude-sonnet-4.6` (native Messages) | `POST /v1/native/vercel-ai-gateway/v1/messages` with `anthropic.messages` request and response formats ([path mapping](https://github.com/openclaw/clawrouter/pull/583))                               |
| OpenCode Console and Go                                           | Exact HTTP POST offer for the model and Chat, Responses, or Messages format                                                                                                                            |

Other Bedrock models do not work over Converse. Local AWS credentials do not affect
these routes.

### OpenCode session identity

OpenClaw sends the conversation identity in `x-clawrouter-session-id`; an explicit
`x-opencode-session` header overrides it. Explicit values must be 1–256 characters
from `A-Z`, `a-z`, digits, `. _ ~ : / + @ = -`. The header is attribution, not
authorization.

On Go Chat routes, `deepseek-v4-pro` has high and max effort. `deepseek-v4-flash` and
`deepseek-v4.1-flash` have low, high, and max. `/think off` disables thinking.
Google/Gemini and WebSocket OpenCode transports are not supported.

## Hosted web search

OpenAI Responses and first-party Anthropic Messages routes can use the upstream provider's
hosted `web_search`. The catalog for your key must advertise both:

- `nativeCapabilities.version` `clawrouter.native-capabilities.v1` with `web_search` in the
  selected endpoint's `hostedTools` (`nativeCapabilities.endpoints.responses.hostedTools` or
  `nativeCapabilities.endpoints.messages.hostedTools`)
- on the eligible Responses offer or the native `/v1/native/anthropic/v1/messages` offer, `hostedToolAdmission.version`
  `clawrouter.hosted-tool-admission.v1` and `hostedToolAdmission.web_search`
  `admitted`

Otherwise, or if you disable web search, deny `web_search`, or select another search
provider, hosted search is not used.

## Image generation

There is no default ClawRouter image model. Select one your key grants:

```bash
openclaw infer image generate \
  --model clawrouter/openai/gpt-image-2.5-flare \
  --prompt "A blue square on a white background" \
  --size 1024x1024 --output-format png --output ./square.png
```

It also works with the `image_generate` tool.

| Model                                                                                       | Catalog requirement                                                                                | Limits                                                                                                                                                            |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openai/gpt-image-2.5-flare`, `openai/gpt-image-2.5-sunburst` (and `-2026-09-08` snapshots) | `image.generation` on `/v1/images/generations`; `image.edit` on `/v1/images/edits` for references  | Up to 16 inline PNG/JPEG/WebP references, 4 MiB each, 8 MiB request. No masks, variations, or streaming                                                           |
| `google/gemini-3.1-flash-image`, `google/gemini-3-pro-image`                                | `google-gemini` with `image.generate`, `google.image_generate` → `google.image`                    | Up to five references; `1K`/`2K`/`4K`; one generation per call; 8 MiB request and response; no HEIC/HEIF                                                          |
| `minimax/MiniMax-H3-Image`, `minimax/MiniMax-H3-Image-Highspeed`                            | `minimax` with `image.generate`, `minimax.h3_images`; `images_generations` or `images_edits` route | 1–10 images; `png`/`jpeg`/`webp`; `1K`/`2K`/`4K`; aspect ratio up to 3:1 or `WxH` 655,360–20,000,000 pixels; up to 16 edit references; 610 s default edit timeout |

Generation and editing are granted independently. Paid image requests are not retried.

## Native Gradium speech

If the router supports it and your key grants `gradium.speech`, you can use Gradium
for speech:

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

It never uses `GRADIUM_API_KEY`. Do not set a speech `model`/`modelId` or agent
`voiceModel`. Speed and instruction overrides are rejected. Audio files use WAV, voice
notes use Opus, and output is capped at 16 MiB. Telephony and streaming are not
supported.

## Explicit Google continuation

For plugin authors: a native Google stream that finishes with `CONTINUATION` can
return a `providerReplay` receipt. Pass it as
`GoogleContinuationOptions.googleContinuation` on a separate call with the same input
and settings. OpenClaw never continues automatically.

## Quotas and usage

Requests, tokens, spend, and the remaining monthly budget appear in `/status`, the
usage UI, and `openclaw status --usage`. Other clients on the same policy share the
budget. A failed quota lookup does not block model calls.

## Pool dashboard

Open **ClawRouter** in the Control UI sidebar to see the subscription pool behind your
key: allowed models, accounts and plans, credential status, quota windows, and spend.
It appears when `models.providers.clawrouter` is configured; restart the Gateway after
configuring it. The API-equivalent value is not necessarily the subscription's bill.

The page needs `operator.read` (`clawrouter.pool.get`). Ask your ClawRouter admin to
enable pool visibility (`/v1/pool`) on the policy.

## Managed non-interactive deployment

Keep the key in the workload's secret injection, as `CLAWROUTER_API_KEY` in the
Gateway process environment, and store only a SecretRef in the config:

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
          "X-ClawRouter-Project-Id": "fakeco", // optional workload tag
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

```bash
openclaw config patch --file ./clawrouter.patch.json5 --dry-run --json
openclaw config patch --file ./clawrouter.patch.json5
```

To rotate the key, update the external secret and restart the Gateway. Source-built
Docker images already include ClawRouter; see
[source-built images with selected plugins](/install/docker#source-built-images-with-selected-plugins).

## Readiness and live proof

```bash
# Health and readiness only; no model call.
curl -fsS https://clawrouter.internal.example/v1/health
curl -fsS http://127.0.0.1:18789/readyz

# Minimal real inference.
openclaw models status --probe --probe-provider clawrouter --probe-max-tokens 8 --json

# Workload canary with a granted model ref.
openclaw agent --agent main \
  --model clawrouter/openai/gpt-5.5 \
  --message "Reply exactly: CLAWROUTER_CANARY_OK" \
  --json
```

To diagnose requests, set `OPENCLAW_DEBUG_MODEL_TRANSPORT=1` in the Gateway process and
look for `[model-fetch]` lines in the logs. They never contain credentials, prompts, or
completions. See
[model transport diagnostics](/gateway/logging#model-transport-diagnostics).

To match OpenClaw events to ClawRouter's audit trail, use `X-Request-ID`, which carries
the model call's `callId`. The plugin also sends
`X-ClawRouter-Client`, `X-ClawRouter-Agent-Id`, and `X-ClawRouter-Session-Id`.

## Troubleshooting

| Symptom                                            | Check                                                                                                                                                    |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No ClawRouter models                               | Confirm the plugin is enabled and allowed by `plugins.allow`, then check that the key is active and grants at least one ready provider.                  |
| A configured ClawRouter model is missing           | Check its `/v1/catalog` capability and route support. Unsupported formats are not listed.                                                                |
| Model override rejected by policy                  | Add the exact catalog ref or `clawrouter/*` to `agents.defaults.modelPolicy.allow`.                                                                      |
| `401` or `403` from catalog or usage               | Reissue or re-scope the ClawRouter key.                                                                                                                  |
| `402 provider_budget_exhausted`                    | Choose another provider on the same key. OpenClaw tries a configured fallback unless you pinned the model.                                               |
| Anthropic `403 oauth_not_allowed_for_organization` | The upstream organization does not allow this sign-in method. Choose another model or use a configured fallback; the shared ClawRouter key stays usable. |
| `429`                                              | Rate limits and overloads don't pause the key locally. A key-wide budget denial does.                                                                    |
| OpenAI or Anthropic `429` for credit or spending   | OpenClaw can try a configured fallback on the same key unless you locked the model.                                                                      |
| Model call fails after discovery                   | Check the provider connection and upstream health in ClawRouter.                                                                                         |
| Anthropic `400` with `credit balance is too low`   | The upstream account needs credit; ask the ClawRouter operator. OpenClaw tries the next fallback model unless you pinned one.                            |
| `invalid_request_error`                            | Read `providerError` in the HTTP `400` `[model-fetch]` log.                                                                                              |
| Usage has totals but no percentage                 | The policy has no monthly budget.                                                                                                                        |
| Pool page reports no pool status                   | The deployment does not serve `/v1/pool`, or pool status is disabled for the policy.                                                                     |

## Related

- [Model providers](/concepts/model-providers)
- [Usage tracking](/concepts/usage-tracking)
