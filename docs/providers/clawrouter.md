---
summary: "Route credential-scoped models through ClawRouter and show managed quotas"
title: "ClawRouter"
read_when:
  - You want one managed key for multiple model providers
  - You need ClawRouter model discovery or quota reporting in OpenClaw
---

ClawRouter gives OpenClaw one policy-scoped key for multiple upstream model
providers. The bundled `clawrouter` plugin discovers only the models allowed
for that key, routes each model through its declared protocol, and reports
the key's budget and aggregate usage on OpenClaw usage surfaces.

Upstream credentials and provider-specific forwarding stay in ClawRouter, so
you never install or authenticate each upstream provider plugin on the
OpenClaw host. The plugin ships bundled with OpenClaw (`enabledByDefault: true`);
you only need an issued ClawRouter key.

| Property      | Value                                    |
| ------------- | ---------------------------------------- |
| Provider      | `clawrouter`                             |
| Plugin        | bundled (included in OpenClaw)           |
| Auth          | `CLAWROUTER_API_KEY`                     |
| Default URL   | `https://clawrouter.openclaw.ai`         |
| Model catalog | Credential-scoped via `/v1/catalog`      |
| Quotas        | Monthly budget and usage via `/v1/usage` |

## Getting started

<Steps>
  <Step title="Get a scoped credential">
    Ask your ClawRouter administrator for a ClawRouter key whose policy
    includes the providers, models, and monthly budget you should use.
    ClawRouter keys are revealed once when issued.
  </Step>
  <Step title="Configure OpenClaw">
    ```bash
    export CLAWROUTER_API_KEY="..."
    openclaw onboard --auth-choice clawrouter-api-key
    openclaw plugins enable clawrouter
    ```

    `clawrouter` is bundled and enabled by default. If your configuration sets
    `plugins.allow`, add `clawrouter` to that list before enabling it. For a
    custom deployment, set `models.providers.clawrouter.baseUrl` to the
    ClawRouter origin; the default is `https://clawrouter.openclaw.ai`.
    Live and retained model catalogs must come from that configured origin.
    Static capability declarations remain scoped to their declared endpoints.

  </Step>
  <Step title="List granted models">
    ```bash
    openclaw models list --all --provider clawrouter
    ```

    Use the returned model refs exactly as shown. They retain the upstream
    namespace, such as `clawrouter/openai/gpt-5.5`,
    `clawrouter/anthropic/claude-sonnet-4-6`, or
    `clawrouter/google/gemini-3.5-flash`. If `agents.defaults.modelPolicy.allow`
    is configured, add each selected ClawRouter ref to it.

  </Step>
  <Step title="Select a model">
    ```bash
    openclaw models set clawrouter/<provider>/<model>
    ```

    You can also select a returned model for one run with
    `openclaw agent --model clawrouter/<provider>/<model> --message "..."`.

  </Step>
</Steps>

## Chat speed

On OpenAI Responses routes, OpenClaw uses the fastest speed your key allows
up to your selection: Ultrafast, Fast, then Standard. If permissions change
after discovery and ClawRouter rejects the tier before accepting the request,
OpenClaw retries at a lower speed with the same model and key. It stops at
Standard and keeps your saved speed for the next request.

## Bedrock Converse

The exact `aws-bedrock/amazon.nova-lite-v1:0` row can use the native Bedrock
ConverseStream SDK when a current proxy-key catalog grants `llm.chat` and the
`aws_bedrock.converse_stream` → `aws_bedrock.converse_eventstream` operation.
This requires qualified router runtime support and an explicit model declaration;
client support alone does not activate an offer or prove live AWS entitlement.
Claude models, regional aliases and inference profiles do not inherit this qualification.

Native transport uses `/v1/native/aws-bedrock/model/<encoded-model>/converse-stream`.
Manifest transport uses its declared `/v1/proxy/aws-bedrock/<endpoint>` and wraps
the **final AWS-serialized JSON** in `{ method, pathParams: { model }, query, body }`.
The selected model owns the path. The SDK retains native message, tool and image
serialization and EventStream decoding. The client accepts a complete bounded
response; this is not an incremental-delivery guarantee.

Both transports use only the selected ClawRouter key, recheck its fresh catalog,
honor caller cancellation and disable SDK retries. AWS environment credentials,
profiles and `AWS_BEDROCK_SKIP_AUTH` cannot change proxy authentication or destination.
Direct Amazon Bedrock configuration keeps its existing behavior.

## Vercel native Messages

The frozen `vercel-ai-gateway/anthropic/claude-sonnet-4.6` row uses OpenClaw's
native Anthropic SDK and replay handling when the current key's catalog grants
the exact native Messages offer. A simultaneous Chat offer does not change that
model's protocol. Other rows and mixed providers keep their existing selection behavior.

This requires a deployment that advertises
`POST /v1/native/vercel-ai-gateway/v1/messages` with matching
`anthropic.messages` request and response formats. The SDK base is
`/v1/native/vercel-ai-gateway`; it appends `/v1/messages`. The router must map
that public path to upstream `/messages` under its configured Vercel `/v1` base.
The older public `/messages` route is not SDK-compatible and is not substituted.
The [published path-mapping contract](https://github.com/openclaw/clawrouter/pull/583)
does not activate this provider declaration by itself.

Only the ClawRouter credential is used. For this model, missing or ineligible
native offers, mismatched upstream identities and unsupported formats do not
fall back to Chat or local Anthropic/Vercel credentials. This client support does not establish live
Vercel entitlement or an upstream tariff.

## Utility model

When `agents.defaults.utilityModel` is unset, a ClawRouter primary model uses a
small model from the same vendor for short internal tasks such as titles,
progress narration, Activity recaps, Side chat, and composer predictions:

| Primary model vendor       | Automatic utility model                 |
| -------------------------- | --------------------------------------- |
| `clawrouter/openai/...`    | `clawrouter/openai/gpt-6-luna`          |
| `clawrouter/anthropic/...` | `clawrouter/anthropic/claude-haiku-5-5` |

OpenClaw selects it only when your key's model catalog lists it. Other vendors,
and keys without that grant, keep the behavior of having no automatic utility
model. An explicit `utilityModel`, or
`""` to disable utility routing, always wins.

## Decision models

Native Decisions requires both ClawRouter service support and an eligible router
key. **Hosted availability:** as of October 20, 2026, native Decisions is not
generally available on the hosted ClawRouter service.
[Service support](https://github.com/openclaw/clawrouter/pull/277) is still pending;
the bundled OpenClaw adapter does not enable it by itself.

The following example is conditional: use it only after your ClawRouter
administrator confirms that your deployment and key support the native Decisions
route. This applies to compatible self-hosted deployments and future hosted
availability. Select Luna independently of the conversational model:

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

An agent override selects its own decision model; an empty string disables
that agent's decisions instead of inheriting the default. This does not change
primary, fallback, utility, thinking, or Fast settings.

The bundled `clawrouter` owner implements native OpenAI Decisions for Boolean,
choice, and score questions. Inputs are explicit text/JSON or inline PNG, JPEG,
or WebP images (up to 4 MiB). V2 batches support up to 400 questions and 255 choice
alternatives. Legacy V1 callers retain the host's 256-question limit; use
`contractVersion: 2` for larger batches. Reasoning accepts only `auto` (or omission).
Provider probabilities, confidence, usage, and individual refusals remain typed; there is no chat/JSON
fallback, invented probability, or ambient conversation history.

Static decision catalog support is **not a key grant**. Each evaluation checks
the effective ClawRouter endpoint's `/v1/catalog` with that call's prepared router
credential. The key must grant `openai/gpt-6-luna` with `llm.decisions` and the
native OpenAI Decisions route. Inference then posts to
`/v1/native/openai/v1/decisions` using upstream model `gpt-6-luna` and the same
prepared auth/transport. No upstream OpenAI key is looked up on the host.
A deployment without that native service route or key grant cannot evaluate
these decisions; its existing chat access is not substituted. SystemOne and
SubQ protocols are not implemented by this adapter.

The typed-only declaration stays out of conversational model selection unless
live chat discovery independently grants that model. For custom deployments,
implicit native inventory is endpoint-scoped: explicitly author the Luna model
row under `models.providers.clawrouter.models` with `api: "openai-responses"`;
this still does not bypass the per-call key grant check.

See [Decision models](/concepts/decision-models) for the shared API and selector
semantics.

## Text embeddings for memory

ClawRouter text embeddings use OpenClaw's existing OpenAI-compatible embedding
bridge, not a separate ClawRouter embedding adapter. Your key must grant the
embedding model and your ClawRouter deployment must serve `POST /v1/embeddings`.
An embedding-only model does not need to appear in the conversational model list.
OpenClaw does not currently have an embedding model-picker catalog kind, so
`models list` is not an embedding inventory or a grant check.

Merge these settings into your existing configuration; keep your conversational
models, auth bindings, and primary/fallback model settings. Use the API base ending
in `/v1` (the conversational ClawRouter plugin accepts this form too):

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

The bridge requires an explicit configured API key (including a SecretRef or an
existing saved-profile binding in `models.providers.clawrouter.apiKey`); it does
not automatically select a conversational auth profile. Preserve an existing
managed binding instead of replacing it with the example SecretRef. Do not use
an upstream OpenAI key. The bridge sends `openai/text-embedding-3-large` unchanged
to the configured router, not `text-embedding-3-large` to OpenAI.

Verify the configured route with the registered CLI:

```bash
openclaw infer embedding create --agent <id> \
  --model clawrouter/openai/text-embedding-3-large \
  --text "A short memory note" --json
openclaw memory status --agent <id> --deep
```

The CLI reference includes the outer provider prefix `clawrouter/`; the memory
`model` setting contains only the router's qualified model id `openai/...`.
The JSON result reports the bridge provider `openai-compatible`. This is still
ClawRouter routing; no upstream credential or alternate provider is selected.

Requests use inline `/embeddings` calls, including multiple text inputs; they do
not require ClawRouter to implement the asynchronous OpenAI `/files` or `/batches`
APIs. Leave batch API indexing disabled. If you set
`memory.search.outputDimensionality`, the bridge sends `dimensions` and rejects
vectors of any other size. Omit it for the model's native size. A forbidden or
unknown model fails with the router's HTTP error; `fallback: "none"` prevents
cross-provider recovery. These settings do not add image or audio embeddings.

For native Bedrock text embeddings, select the exact `bedrock/<upstream-model>`
catalog identity, such as `bedrock/amazon.titan-embed-text-v2:0`. The bridge
requires a recent proxy-key catalog with the `aws-bedrock` provider, `embed_text`
endpoint, POST `/model/${model}/invoke` route and matching `aws_bedrock.invoke`
formats. The selected model must have only the embedding capability and match
its declared upstream identity. Native and manifest calls use that same model;
manifest calls include it as `pathParams.model`.

Only the nine qualified Titan text, Cohere, Nova and Marengo identities are
accepted. Profile prefixes are exact: the qualified Marengo 2.7 identity includes
`us.`, while an undeclared regional profile, custom alias or Titan image model
does not inherit permission. A simultaneous OpenAI-format offer cannot replace
the Bedrock contract. These restrictions apply to routed memory embeddings;
direct Amazon Bedrock configuration keeps its existing behavior.

The router key remains the only credential sent. Missing keys do not fall back
to AWS credentials or signing. The bridge rejects stale or foreign catalog scope,
oversized requests, malformed vectors and partial batches without replaying a
paid request. It forwards observed usage without inventing token counts or prices.

See [Memory search](/concepts/memory-search) and
[embedding dimensions](/reference/memory-config#provider-specific-config).

## Managed non-interactive deployment

Keep the ClawRouter key in the workload's secret injection and store only a
SecretRef in `openclaw.json`. The managed fields are:

| Purpose       | Config or environment field                                              |
| ------------- | ------------------------------------------------------------------------ |
| Router origin | `models.providers.clawrouter.baseUrl`                                    |
| Credential    | `models.providers.clawrouter.apiKey` -> env SecretRef                    |
| Secret value  | `CLAWROUTER_API_KEY` in the gateway process environment                  |
| Default model | `agents.defaults.model.primary` -> `clawrouter/<provider>/<model>`       |
| Workload tag  | `models.providers.clawrouter.headers.X-ClawRouter-Project-Id` (optional) |

For example, a deployment controller can own this JSON5 patch:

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

If the deployment sets `plugins.allow`, preserve its existing entries and add
`clawrouter`. Validate and apply without an interactive wizard:

```bash
openclaw config patch --file ./clawrouter.patch.json5 --dry-run --json
openclaw config patch --file ./clawrouter.patch.json5
```

The dry run resolves the SecretRef but never prints its value. To rotate the
ClawRouter key, update the external Secret that supplies `CLAWROUTER_API_KEY` and
restart the gateway workload so the new process environment is loaded. The
config file and model reference do not change.

For a source-built standalone Docker gateway, ClawRouter is already included in
the root runtime. Select only the channel plugin that needs separate packaging,
such as `OPENCLAW_EXTENSIONS=clickclack`, `slack`, or `msteams`; see
[source-built images with selected plugins](/install/docker#source-built-images-with-selected-plugins).
Archive/appliance deployments must package the same landed source through their
own artifact pipeline rather than consuming the OCI image.

## Readiness and live proof

These checks prove different boundaries; do not substitute one for another:

```bash
# ClawRouter process health only; no credential or upstream model is exercised.
curl -fsS https://clawrouter.internal.example/v1/health

# OpenClaw gateway startup readiness only; no model call is made.
curl -fsS http://127.0.0.1:18789/readyz

# Credential-scoped catalog discovery.
openclaw models list --all --provider clawrouter --json

# Minimal real inference test through the configured ClawRouter provider.
openclaw models status --probe --probe-provider clawrouter --probe-max-tokens 8 --json

# Workload canary using an exact granted model ref.
openclaw agent --agent main \
  --model clawrouter/openai/gpt-5.5 \
  --message "Reply exactly: CLAWROUTER_CANARY_OK" \
  --json
```

Use a model returned by the scoped catalog instead of copying the example
model blindly. A successful `/readyz` response means the gateway can serve
requests; it does not claim that ClawRouter, the ClawRouter key, or an
upstream provider is ready. The model check and agent canary are the inference proofs.

For live diagnosis, enable `OPENCLAW_DEBUG_MODEL_TRANSPORT=1` in the gateway
process, issue the canary, and inspect the gateway's logs. The metadata-only
model transport diagnostics emit lines shaped like:

```text
[model-fetch] start provider=clawrouter api=openai-responses model=openai/gpt-5.5 method=POST url=https://clawrouter.internal.example/v1/responses
[model-fetch] response provider=clawrouter api=openai-responses model=openai/gpt-5.5 status=200
```

Without targeted debug flags, start and fast successful response records use
`debug`; non-2xx responses and responses taking at least one second stay at
`info`. See [model transport diagnostics](/logging#targeted-model-transport-diagnostics).

The plugin sends bounded `X-ClawRouter-Client`, `X-ClawRouter-Agent-Id`, and
`X-ClawRouter-Session-Id` headers when those identifiers are available. It also
maps the model call's diagnostic `callId` (`<run-id>:model:<n>`) to
`X-Request-ID`, so an OpenClaw model-call event can be joined to ClawRouter's
metadata-only audit trail. Values within the 128-character request-id budget are
identical. Longer values retain the `:model:<n>` suffix and a stable
hash so distinct calls remain bounded and joinable. Static deployment metadata
such as `X-ClawRouter-Project-Id` can be set in the provider `headers` map.
Agent and session attribution headers retain their separate 256-character
limit. Automatic request ids containing characters outside ClawRouter's ASCII
identifier set use the same size-limited hash format.
Explicit configured headers, including any case variant of `X-Request-ID`, win
over automatic values. The transport diagnostic records routing and response
metadata; it does not log credentials, request ids, prompts, or completions.
ClawRouter's own audit event provides the selected upstream provider and
content-retention state.

## Model discovery

`GET /v1/catalog` returns `{ providers: [...] }`, where each provider entry
lists its own `models[]` (with upstream id, capabilities, and pricing) and its
supported request routes. Conversational inventory stays credential-scoped rather
than using a shipped fixed model list. The static Luna decision declaration above
describes protocol support only. A catalog model is advertised for chat when:

- the ClawRouter key's policy grants its provider;
- the catalog model advertises a supported LLM capability (`llm.responses`,
  `llm.chat`, `llm.messages`, or `llm.stream` with a matching streaming
  route); and
- the provider exposes a matching route for one of the transports below.

For [dictation with audio](/nodes/talk/client-ui#include-dictation-audio-in-chat),
OpenClaw reads `nativeCapabilities.endpoints.<endpoint>.input` (version
`clawrouter.native-capabilities.v1`). The selected `responses`, `chat_completions`,
or `stream_generate_content` endpoint must list both `text` and `audio`.
Model-wide declarations and other endpoints do not grant this capability.
This does not enable general audio attachments.

A model can declare optional `input` modalities (`["text"]` or `["text", "image"]`).
A valid declaration takes precedence over built-in modality inference: explicit
text-only models never gain image support from their names. Malformed declarations
are treated as text-only. When `input` is absent, the row takes `input` and
reasoning from the bundled first-party catalog row with the same upstream model id
and API. A model with no such row is text-only and non-reasoning unless the router
lists its reasoning efforts; OpenClaw never infers capabilities from model names.

OpenAI Responses and Anthropic Messages rows also receive the model facts that
the bundled OpenAI and Anthropic catalogs declare for the same upstream model id
and API: the Code Mode tier (so the default `tools.codeMode: "auto"` engages for
the same models), whether the model accepts `temperature` (GPT-6 and GPT-5.6
requests drop it instead of failing upstream), and image size limits (for
example 2576 px for current Claude models). This works without enabling those
plugins. Matching is exact; unknown, renamed, or future models inherit nothing.
Reasoning efforts still come from the ClawRouter catalog. Requests to Claude with
extended thinking drop a trailing assistant prefill, as the native Anthropic
provider does.

Adding a model to a supported ClawRouter provider needs no OpenClaw release.
Successful catalog responses, including an empty granted-model list, are reused
for one hour per endpoint and resolved credential. Ordinary model-list reads
serve retained inventory while expired data refreshes in the background. Use
**Refresh** in Models to discover changes immediately; explicit refresh bypasses
the response cache. The next turn rechecks the refreshed offer for the same
endpoint and credential. A model that needs a new wire protocol requires plugin
support first. Cached inventory is not authorization: ClawRouter checks current
grants and budgets when a model request is dispatched.

A model's optional `displayName` is its picker label; without it, OpenClaw uses
the provider display name and catalog `id`, omitting a repeated `<provider>/`
prefix from the label (for example, `Anthropic · claude-sonnet-4-6`). The label never changes model
identity. For conversational requests, Responses and Chat Completions send the
catalog `id` unchanged; native Anthropic and Gemini routes use `upstream` at dispatch. A facade
that exposes an alias must return only safe catalog metadata, including that
alias in the required `upstream` field, and keep its private target mapping
inside the facade.

## Protocol and provider plugins

ClawRouter owns upstream credentials; its catalog tells OpenClaw which
transport to use, so you never install every upstream company's auth plugin.

| Catalog capability / route                               | OpenClaw transport     |
| -------------------------------------------------------- | ---------------------- |
| `llm.responses` (OpenAI-compatible provider)             | `openai-responses`     |
| `llm.chat` (OpenAI-compatible provider)                  | `openai-completions`   |
| `llm.messages` + `anthropic.messages` route              | `anthropic-messages`   |
| `llm.stream` + streaming `google.generate_content` route | `google-generative-ai` |

The plugin also applies the matching replay and tool-schema policies for those
families (OpenAI/DeepSeek/Gemini/Perplexity tool-schema compat; native
Anthropic and Google Gemini replay policies). Perplexity models get a strict
schema rewrite: `patternProperties` and `additionalProperties` are removed and
every object schema declares `properties`, because Perplexity rejects tool
schemas without them. A catalog provider exposing only an
unsupported request format is intentionally not advertised as an OpenClaw
text model. Normalize those providers to one of the supported contracts in
ClawRouter rather than sending an incompatible payload.

## Hosted web search

OpenClaw can use OpenAI's hosted `web_search` on a ClawRouter Responses route
only when the credential-scoped catalog explicitly advertises both support
and admission for that offer. Model names never enable hosted search.

The versioned catalog contract is:

- The OpenAI model has `nativeCapabilities.version` equal to
  `clawrouter.native-capabilities.v1`, with `web_search` in
  `nativeCapabilities.endpoints.responses.hostedTools`.
- Its eligible HTTP unified `/v1/responses` offer has
  `hostedToolAdmission.version` equal to `clawrouter.hosted-tool-admission.v1`
  and `hostedToolAdmission.web_search` equal to `admitted`.

Missing, unknown-version, or unadmitted facts keep managed search unchanged.
Disabling web search, denying `web_search` in tool policy, or selecting another
search provider also prevents hosted replacement. An admitted route declares
`{ type: "web_search" }` instead of the managed search function; returned URL
citations are visible as clickable source links.

Admission is not a guarantee that every future request fits a budget. ClawRouter
still validates current grants and pricing at dispatch. In particular, this
contract does not qualify arbitrary reasoning requests under hard-reserve
budgets, and OpenClaw does not invent a hosted-tool call cap. A deployment that
does not yet produce the versioned facts remains on managed search. If a route
rejects hosted search, OpenClaw surfaces that error rather than retrying with a
different key or silently replacing the configured search provider.

## Image generation

The bundled plugin also registers ClawRouter with the native image runtime,
`image_generate` tool, and `openclaw infer image generate` CLI. OpenAI text-only requests
use `/v1/images/generations`; requests with reference images use the JSON
`/v1/images/edits` route without changing the selected model. The ClawRouter
deployment must support the requested route. Masks, variations, and streaming
are not supported; plugin readiness alone does not establish key access.

Supported wire-model IDs are `openai/gpt-image-2.5-flare`,
`openai/gpt-image-2.5-sunburst`, and their `-2026-09-08` snapshots. These IDs are
protocol support, not grants. Text-only generation is advertised only when the
same key's live `/v1/catalog` contains its `image.generation` capability and an
eligible HTTP offer for the unified `/v1/images/generations` route. Editing
requires its own `image.edit` capability and eligible `/v1/images/edits` offer.
Each mode is listed independently; a generation grant does not enable edits.
Request-dependent affordability remains selectable; the service decides the
actual request's grant and budget. Unbounded reference-input tokens fail closed
under hard budgets unless an existing fixed tariff applies; existing soft/unmetered
policies can settle measured usage. The plugin changes neither policies nor keys. Missing, unknown, empty, or failed catalogs
never fall back to a static list or a previous successful image lookup.

There is no implicit ClawRouter image default. Select an entitled image model
explicitly; do not substitute the direct OpenAI provider's default. For example,
only if your key's image catalog grants this model:

```bash
openclaw infer image generate \
  --model clawrouter/openai/gpt-image-2.5-flare \
  --prompt "A blue square on a white background" \
  --size 1024x1024 --output-format png --output ./square.png
```

The tool sends authorized reference bytes as inline PNG, JPEG, or WebP—not file
paths, remote URLs, or file IDs. Before purchase, it enforces at most 16 references,
4 MiB decoded per image, and 8 MiB for the entire JSON request, including base64 encoding.

Generation/editing and the immediately preceding catalog check use the same resolved
ClawRouter credential, including a configured auth-profile binding. A missing
or rejected bound profile does not switch to another profile or an upstream
OpenAI key. HTTP failures preserve their status and do not retry a paid image
request. Result URLs are fetched without provider credentials, with bounded
downloads and private-network checks. Cancellation and the request deadline
cover catalog lookup, generation, and result downloads. Prompt, image-count, and
explicit size bounds come from that model’s current catalog generation limits;
unknown limits do not authorize generation.

### Native Google images

The exact `google/gemini-3.1-flash-image` and `google/gemini-3-pro-image`
identities require a fresh, same-key catalog offer from `google-gemini` with
`image.generate`, request `google.image_generate` and response `google.image`.
Native offers call `/v1/native/google-gemini/v1beta/models/{upstream}:generateContent`.
Manifest offers call the advertised `image_generate` endpoint with
`{ body, pathParams: { model: selectedUpstream } }`. No generic Chat route or
unqualified Interactions operation substitutes for this contract.

The actual image runtime shares Google's native request and image decoder with
the direct provider. It accepts a prompt and at most five inline PNG/JPEG/WebP
references, the frozen aspect ratios, and `1K`/`2K`/`4K` geometry.
One call performs one generation; a four-image output bound is not a request for
four images. Count overrides above one, HEIC/HEIF, provider-specific options,
file references and remote assets are not supported by this qualified wrapper.

Request and response JSON are each bounded to 8 MiB. Complete STOP output,
explicit supported MIME types and valid image siblings are required; up to four
outputs share a 4 MiB decoded limit. Cancellation remains active through EOF.
The client neither follows generation redirects nor repeats a paid POST.
Only the selected ClawRouter key is sent; native Google credentials and
credential-header overrides are rejected.

Catalog eligibility is required for every request; stale, foreign, revoked or
unsupported offers fail before generation. Missing pricing stays unknown.
ClawRouter's upstream-dollar hard-budget guard and explicit policy-fixed billing
remain distinct. Client support does not activate the source-owned declaration
or certify Worker integration; those require the matching runtime and snapshot.

### Native MiniMax H3 images

The exact `minimax/MiniMax-H3-Image` and `minimax/MiniMax-H3-Image-Highspeed`
identities require a fresh, same-key catalog offer from `minimax` with
`image.generate`, response `minimax.h3_images`, and a matching POST route:

- Generation uses `images_generations` at `/v1/images/generations` with request
  `minimax.h3_images_generations` (native
  `/v1/native/minimax/v1/images/generations` or manifest
  `/v1/proxy/minimax/images_generations` with `{ body }`).
- Editing uses `images_edits` at `/v1/images/edits` with request
  `minimax.h3_images_edits` (native `/v1/native/minimax/v1/images/edits` or
  manifest `/v1/proxy/minimax/images_edits` with `{ body }`).

Generation and editing are advertised independently from the live catalog; a
generation offer does not enable editing. Requests support 1 to 10 images,
`png`/`jpeg`/`webp` output formats, `1K`/`2K`/`4K` resolution (`area`),
bounded `X:Y` aspect ratios (1..300, up to 3:1), or explicit `WxH` sizes
(655,360 to 20,000,000 pixels, up to 3:1, mutually exclusive with aspect ratio
and resolution). Editing accepts up to 16 inline PNG, JPEG, or WebP references
(4 MiB decoded each, 8 MiB total edit JSON) and defaults to a 610 s timeout for
high-resolution renders.

Only inline `b64_json` image responses are accepted; remote result `url`
entries, redirects, non-200 responses, and non-zero `base_resp.status_code`
values fail closed without retrying. Only the selected ClawRouter key is used;
upstream `MINIMAX_API_KEY` or `minimax-portal` credentials and credential-header
overrides are never used.

## Native Gradium speech

ClawRouter speech can consume a qualified, model-less Gradium offer for
`gradium.speech` → `audio.binary` at `POST /api/post/speech/tts`. This requires an
active Worker implementation and an eligible offer in the selected proxy key's
current catalog. Client support alone does not activate the route.

Select Gradium in the ClawRouter speech settings, rather than inventing a model
ID or configuring a direct Gradium key:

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

Keep `models.providers.clawrouter` configured with the router base URL and proxy
credential. An explicit speech `profileId` remains bound to a ClawRouter profile.
Missing or rejected proxy credentials never fall back to `GRADIUM_API_KEY`.
Do not set a speech `model`/`modelId` or an agent `voiceModel` for this model-less
route. Speed and instruction overrides are unsupported and rejected.

Audio files use WAV and voice notes use Opus. Proxy telephony is not qualified
and fails before submission; direct Gradium telephony behavior is unchanged.
Talk voice overrides select native `voice_id`; unary requests retain
`only_audio: true` and `json_config: '{"padding_bonus":0}'`. Native and manifest
offers are supported. Each synthesis refreshes the credential-scoped catalog;
stale observations, foreign routes, unknown formats, and revoked offers fail
closed. Only HTTP 200 with WAV/`audio/wav` or Opus/`audio/ogg` is accepted.
Synthesis redirects are rejected, and complete binary reads retain the caller's
deadline and the smaller of its configured audio cap and 16 MiB. No streaming, WebSocket, or live billing
qualification is implied.

## Explicit Google continuation

For a qualified native Google stream, a completed `CONTINUATION` response can
return an opaque `providerReplay` receipt. Typed transport callers can pass it as
`GoogleContinuationOptions.googleContinuation` on a separate call with the
original input and generation settings. The client checks the model, endpoint,
session, profile and dispatched credential before sending the token. It does not
start a continuation automatically or retry with an upstream key.

The receipt is available only after the complete HTTP body, including when an
SSE `DONE` marker arrives earlier. Interrupted, malformed or canceled responses
do not supply replay evidence. The router must independently verify the original
principal and grant and admit and settle each hop. This client support does not
activate an unavailable model or supply a tariff. Direct Google behavior is
unchanged.

## Quotas and usage

ClawRouter's `/v1/usage` response feeds the normal OpenClaw provider-usage
surfaces: request, token, and spend totals, plus a monthly budget window when
the key has a limit. Unmetered keys still show aggregate usage without a
percentage window.

Quota lookup uses the same ClawRouter key as model discovery. A failed quota
lookup does not block model execution.

Check the live snapshot with:

```bash
openclaw status --usage
openclaw models status
```

The same provider snapshot is available to `/status` in chat and OpenClaw's
usage UI. The budget is policy-wide, so requests made by another client using
the same ClawRouter policy can change the remaining percentage.

## Pool dashboard

Open **ClawRouter** in the Control UI sidebar to inspect the subscription pool
behind your configured key. The bundled plugin loads at Gateway startup when
`models.providers.clawrouter` is configured, subject to the normal plugin
allowlist and enablement settings. Apply the configuration and restart the
Gateway if the entry is not yet available. No Custom plugin UI lab setting is
needed for the bundled copy.

The read-only page shows the policy's allowed models, subscriptions with
headroom per model, account and plan details, credential status, quota windows
(including model-specific windows), reset times, extra-usage spend and limits,
and request, token, and API-equivalent usage. API-equivalent value describes
metered model usage; it is not necessarily the subscription's actual bill.
The paid-fallback summary aggregates the API-key and environment usage lanes;
these totals can include direct paid routing as well as fallback requests.
Select **Refresh** to request a fresh snapshot; the page does not poll.
Missing upstream measurements appear as **Not reported**.

The page calls the plugin-owned `clawrouter.pool.get` Gateway method, which
requires `operator.read`. The Gateway requests `/v1/pool` from the configured
ClawRouter origin with the same credential that model requests use, so the page
shows the pool of the policy your agents route through. The key stays on the
Gateway and is never included in the page response.

Pool visibility is opt-in on the ClawRouter policy. If it is hidden, ask your
ClawRouter admin to enable pool status for that policy. A deployment without
`/v1/pool` reports that it does not provide pool status. The pool page distinguishes a
rejected key from other load failures. These states do not prevent model calls
or the existing `/v1/usage` snapshot.

## Troubleshooting

An upstream Anthropic `400` reporting `credit balance is too low` is a
ClawRouter upstream-service failure, not a rejected ClawRouter key. OpenClaw
keeps that key available to other requests and immediately tries the next configured
fallback model without retrying the depleted route. Ask the ClawRouter operator to repair the upstream account, or retry
with another available model. An explicit chat model pin still prevents silent
model switching; a cron job's own model and fallback list remain independent of
that pin. Router-key authentication failures and router budget denials retain
their normal credential cooldown behavior.

ClawRouter owns account rotation and per-model capacity, so a ClawRouter failure
classified as a rate limit or overload never puts the ClawRouter key into a local
cooldown, even with a day-long `Retry-After`. Other ClawRouter models stay
selectable, and the limited model stays eligible: a later request for it asks
ClawRouter again. A `429` that reports a billing or budget denial still cools
down the key. A rate-limit cooldown that an earlier release stored for the key
stops blocking requests after the update.

`invalid_request_error` alone does not identify the cause: Anthropic also uses it
for exhausted upstream credits. Check the bounded, credential-redacted
`providerError` in the HTTP `400` `[model-fetch]` log. Request-format failures
surface the provider's message instead of switching models; the credit-balance
exception above applies only to that specific upstream message.

| Symptom                                  | Check                                                                                                                                              |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| No ClawRouter models                     | Confirm the plugin is enabled and allowed by `plugins.allow`, then check that the ClawRouter key is active and grants at least one ready provider. |
| A configured ClawRouter model is missing | Inspect its `/v1/catalog` capability and route support. Unsupported transport contracts are intentionally filtered.                                |
| Model override rejected by policy        | Add the exact catalog ref or `clawrouter/*` to `agents.defaults.modelPolicy.allow`.                                                                |
| `401` or `403` from catalog or usage     | Reissue or re-scope the ClawRouter key; OpenClaw does not fall back to upstream provider keys.                                                     |
| Model call fails after discovery         | Check the provider connection and upstream health in ClawRouter, then retry after its readiness state recovers.                                    |
| Usage has totals but no percentage       | The policy is unmetered; add a monthly budget in ClawRouter to expose a percentage window.                                                         |

## Security behavior

- Catalog discovery is scoped to the configured ClawRouter key. Conversational inventory responses are cached by endpoint and resolved credential; changing either does not reuse the previous response. Prepared inventory and dynamic model lookup retain their own agent, workspace, and auth scopes. Decisions check the selected key’s catalog on every call.
- The ClawRouter key is attached only at request dispatch; it is not stored in model metadata.
- Automatic attribution and request-correlation values are trimmed and control-character rejected before dispatch. Attribution values are bounded to 256 characters; request ids are bounded to 128.
- Model transport diagnostics contain metadata and bounded, credential-redacted HTTP `400` error details, never the ClawRouter key or model request content.
- Native Anthropic and Gemini model ids are rewritten to their upstream ids only at dispatch.
- Unsupported or ungranted catalog rows are not advertised for chat. Static decision support never grants a key permission to execute.

## Related

<CardGroup cols={2}>
  <Card title="Model providers" href="/concepts/model-providers" icon="layers">
    Provider configuration and model selection.
  </Card>
  <Card title="Usage tracking" href="/concepts/usage-tracking" icon="chart-line">
    OpenClaw usage and status surfaces.
  </Card>
</CardGroup>

## OpenCode proxy session identity

For OpenCode Console and Go, the current key's catalog must grant an exact
HTTP POST offer for the selected model and paired Chat, Responses, or Messages
format. Provider-wide compatibility flags or a route declaration alone do not
make a model executable. The selected native or unified URL stays bound to its
model and proxy origin; unsupported or ambiguous offers remain unavailable.

OpenClaw carries conversation identity in `x-clawrouter-session-id`. An explicit
`x-opencode-session` overrides the automatic conversation ID. Header names are
case-insensitive; conflicting caller, model, router, or legacy session values
fail before dispatch. Explicit identities must contain 1–256 characters from
`A-Z`, `a-z`, digits, `. _ ~ : / + @ = -`. Automatic conversation IDs outside
that format use a stable, bounded hash, preserving distinct identities.

Native session overrides are removed from both SDK header carriers. Static
router and legacy session headers cannot create a shared standalone identity.
Console calls without an identity leave it absent; the Worker creates a distinct
standalone nonce. Go retains the native hook's host-provided turn ID fallback
when that hook runs. Conversations never receive a random per-turn replacement.

This header is attribution, not authorization. The Worker derives the upstream
session handle from the authenticated caller, selected provider, original grant
and credential lineage. Reusing the conversation identity with another caller
or grant cannot authorize that grant or reuse its upstream session. The client
continues to send only its selected proxy credential, without borrowing an
OpenCode or Anthropic key or impersonating the OpenCode client.

The bridge uses the existing transport-turn and streaming hooks, including
simple completions. Qualified Console Responses routes use the native tool-schema
and `web_search` alias policy, restoring tool names and dynamic-record arguments
in stream events, final results, and replay. Qualified Go Chat routes for
`kimi-k2.5`, `kimi-k2.6`, and `kimi-k2.7-code` remove unsupported reasoning
from outbound replay using the native Go policy. K3 retains its reasoning replay.
Stored messages are unchanged. Qualified Go Chat routes for
`deepseek-v4-pro` use the native thinking and replay policy: per-call reasoning
overrides the configured level, off/none disables thinking, and xhigh/max uses
max effort while other enabled levels use high effort. The two Flash IDs,
`deepseek-v4-flash` and `deepseek-v4.1-flash`, share their native policy: low maps
to low, max to max, and other enabled levels to high. Off/none disables thinking.
Other Go models and APIs keep their existing behavior; the bridge does not copy
native Messages headers or first-event timers.

Assistant history from the exact selected catalog model is projected to its wire
model for that request only. Stored messages, opaque reasoning signatures, and
foreign provider/API/model history are unchanged. Native transcript checks still
own replay admission. After a valid offer is selected, an exact bundled model's
reasoning boolean supplies missing reasoning support, including Qwen's Messages
route. Explicit catalog effort metadata wins; a native false remains false.
Unknown IDs and different APIs inherit no such fact.

It adds no model families, prices, limits, or provider
activation. Google/Gemini and WebSocket OpenCode session transports remain
unqualified. Actual client-plus-Worker qualification is required before enabling
new native offers; SDK fixtures alone do not establish grant binding.
