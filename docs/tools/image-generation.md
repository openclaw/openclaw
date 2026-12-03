---
summary: "Generate and edit images via image_generate across OpenAI, Google, fal, Microsoft Foundry, MiniMax, ComfyUI, DeepInfra, OpenRouter, LiteLLM, xAI, Vydra"
read_when:
  - Generating or editing images via the agent
  - Configuring image-generation providers and models
  - Understanding the image_generate tool parameters
title: "Image generation"
sidebarTitle: "Image generation"
---

The `image_generate` tool creates and edits images through your configured
providers. In chat sessions it runs asynchronously: the native media-generation
owner tracks the operation, returns the task id immediately, and wakes the agent
when the provider finishes. The completion agent follows the session's current
visible-reply contract with a short
user-facing caption and every structured generated attachment. If generation
fails, the agent returns a concise visible failure instead. If the requester
session is inactive or its active wake fails, OpenClaw sends a
direct fallback with the generated images so the result is not lost. Retries do
not post the same images again.

Cron runs are already background work, so there the tool waits for the provider
and returns the generated images as its result. The cron run then uses or sends
them itself before it finishes.

You can send a follow-up while the completion agent is still working. The new
turn waits for the completion and its delivery to settle before starting.
On an external channel, the generated files are sent once the turn that
requested them has finished, even while later turns in that chat are still
running.

In WebChat and the macOS app, generated attachments stay on the completion
reply instead of appearing again in a separate image-only message. An interactive
WebChat request keeps its completion in that session even when a previous channel
conversation left an external delivery route there. Replaying a completed delivery
keeps the same message and attachment identities.

<Note>
The tool only appears when at least one image-generation provider is
available. If you do not see `image_generate` in your agent's tools,
configure `agents.defaults.mediaModels.image`, set up a provider API key,
or sign in with OpenAI ChatGPT/Codex OAuth.
</Note>

A key in `models.providers.<provider>.apiKey` also makes the tool available,
including an env-backed SecretRef. Inline keys in an auth or billing cooldown
remain unavailable.

## Review before delivery

Automatic preview delivery remains the default. For creative work that needs a
quality check before the user sees an image, the agent can opt in per request:

```text
action=generate deliveryMode=review prompt="..."
```

The tool returns a task ID immediately. Once generation finishes, OpenClaw saves
the candidate and its held disposition in the existing durable delivery queue
**before** waiting for the originating turn or waking the agent to review it.
The review completion provides private file references, not a visible image send.
The agent inspects the candidate against the request and reference images, then
chooses an exact-task action:

- `action=review` lists at most eight saved candidate summaries in stable task
  order in the current original session, including after a restart. Continue with
  `cursor=nextCursor` until `nextCursor` is null; omit the cursor to refresh this
  live list. Add `taskId` to prepare private `inspectionFiles` for one
  candidate without widening filesystem access; original sandbox references
  remain available in its `inspectionContext`.
- `action=deliver taskId="<task-id>"` approves only that candidate for the existing
  delivery queue. Approval is not delivery confirmation; the agent must not send
  the same files independently.
- `action=supersede taskId="<task-id>"` suppresses only that older task's automatic
  delivery. Accepted generation continues and its paid output is retained. Other
  concurrent jobs are unaffected. Generate a corrected candidate separately with
  `deliveryMode=review`.

Review mode requires a durable chat session. Cancelling the requesting turn does
not cancel already accepted generation. A failed reviewer wake or Gateway restart
leaves the candidate held; startup does not start a review or provider inference.
Use `action=review` in a later turn to resume the decision. Files whose delivery has
already started cannot be retracted. Ambiguous send evidence is reconciled from
its original receipt, never by blindly sending again.

Held candidates use an inert queue payload kind and candidate-specific names in
the existing durable media spool. Rolling back does not approve a held candidate,
but older releases may refuse state written with a newer database schema. Do not
assume downgrade compatibility; keep a verified backup before changing versions.
Return to a version supporting review mode to make a decision. This feature adds
no database schema migration, configuration change, or global media-retention
extension.

## Creative projects

The bundled `creative-project` skill guides branding, posters, illustrations,
and related visual assets. With bundled skills enabled for the agent, ordinary
requests such as “redesign these social assets using the posters in this repo”
can select it through normal [skill discovery](/tools/skills). No special command
or provider-specific generation script is required.

The workflow inspects existing compositions before choosing a direction, selects
references by purpose, and preserves the current candidate and revision
constraints. It uses editable project sources for precise vector or typographic
work and the available image tool for raster generation or editing. Looking at a
reference does not automatically pass it to the generator: the generation request
must include the selected inputs.

The skill does not add providers or bypass file access. It can select a supported
review-before-delivery mode for the current chat; otherwise background results
follow the tool’s automatic delivery contract. Inspection after completion does
not retract an attachment already sent.

## Quick start

<Steps>
  <Step title="Configure auth">
    Set an API key for at least one provider (for example `OPENAI_API_KEY`,
    `GEMINI_API_KEY`, `OPENROUTER_API_KEY`) or sign in with OpenAI ChatGPT/Codex OAuth.
  </Step>
  <Step title="Pick a default model (optional)">
    ```json5
    {
      agents: {
        defaults: {
          mediaModels: {
            image: {
              primary: "openai/gpt-image-2",
              timeoutMs: 180000,
            },
          },
        },
      },
    }
    ```

    ChatGPT/Codex OAuth uses the same `openai/gpt-image-2` model ref. When an
    `openai` OAuth profile is configured, OpenClaw routes image requests
    through that OAuth profile instead of first trying `OPENAI_API_KEY`.
    Explicit `models.providers.openai` config (API key, custom/Azure base URL)
    opts back into the direct OpenAI Images API route.

  </Step>
  <Step title="Ask the agent">
    _"Generate an image of a friendly robot mascot."_

    The agent calls `image_generate` automatically. No tool allow-listing
    needed - it is enabled by default when a provider is available. The tool
    returns a background task id, then the completion agent replies with every
    generated attachment when it is ready.

  </Step>
</Steps>

<Warning>
For OpenAI-compatible LAN endpoints such as LocalAI, keep the custom
`models.providers.openai.baseUrl` and explicitly opt in with
`browser.ssrfPolicy.dangerouslyAllowPrivateNetwork: true`. Private and
internal image endpoints remain blocked by default.
</Warning>

OpenAI-compatible image endpoints, including LiteLLM and custom endpoints under
`models.providers.openai`, can return either `b64_json` or `data[].url`.
OpenClaw automatically trusts image URLs at the configured provider origin.
Other private destinations require an explicit private-network opt-in; a local
provider does not authorize arbitrary LAN or loopback image hosts. Every redirect
is checked, and downloads obey the operation deadline and image size cap from
`agents.defaults.mediaMaxMb`.
The image server must return an image `Content-Type`. Provider HTTP credentials are
not forwarded to image URLs; provider TLS credentials stay on the provider's
origin, including across redirects. GPT Image models return base64 directly; OpenClaw
does not force the legacy `response_format` parameter on custom endpoints.

## Common routes

| Goal                                             | Model ref                                                                                           | Auth                                           |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| OpenAI image generation with API billing         | `openai/gpt-image-2`                                                                                | `OPENAI_API_KEY`                               |
| OpenAI GPT Image 2.5                             | `openai/gpt-image-2.5-flare` or `openai/gpt-image-2.5-sunburst`                                     | Explicit OpenAI API-key route                  |
| OpenAI GPT Image 2.6                             | `openai/gpt-image-2.6-flare` or `openai/gpt-image-2.6-sunburst`                                     | Explicit OpenAI API-key route                  |
| OpenAI image generation with ChatGPT/Codex OAuth | `openai/gpt-image-2`                                                                                | OpenAI ChatGPT/Codex OAuth                     |
| OpenAI transparent-background PNG/WebP           | `openai/gpt-image-1.5`                                                                              | `OPENAI_API_KEY` or OpenAI ChatGPT/Codex OAuth |
| DeepInfra image generation                       | `deepinfra/black-forest-labs/FLUX-1-schnell`                                                        | `DEEPINFRA_API_KEY`                            |
| fal Krea 2 expressive/style-directed generation  | `fal/krea/v2/medium/text-to-image`                                                                  | `FAL_KEY`                                      |
| fal GPT Image 2.5                                | `fal/openai/gpt-image-2.5/flare/text-to-image` or `fal/openai/gpt-image-2.5/sunburst/text-to-image` | `FAL_KEY`                                      |
| OpenRouter image generation                      | `openrouter/google/gemini-3.1-flash-image-preview`                                                  | `OPENROUTER_API_KEY`                           |
| LiteLLM image generation                         | `litellm/gpt-image-2`                                                                               | `LITELLM_API_KEY`                              |
| Microsoft Foundry MAI image generation           | `microsoft-foundry/<deployment-name>`                                                               | `AZURE_OPENAI_API_KEY` or Entra ID             |
| Google Gemini image generation                   | `google/gemini-nano-banana-2.1`                                                                     | `GEMINI_API_KEY` or `GOOGLE_API_KEY`           |

The same tool handles text-to-image and reference-image editing. Use `image`
for one reference or `images` for multiple. For Krea 2 models on fal, those
references are sent as style references instead of edit inputs.
Provider-supported output hints such as `quality`, `outputFormat`, and
`background` are forwarded when available and reported as ignored when a
provider does not declare support. OpenAI GPT Image 2.5 and 2.6 and fal GPT
Image 2.5 declare transparent-background support. Other providers may still preserve PNG alpha if their
backend emits it.

OpenAI supports `low` and `auto` moderation for both text-to-image generation
and reference-image edits through the direct Images API or the Codex Responses
backend. For CLI requests, pass `--openai-moderation low|auto` to either
`openclaw infer image generate` or `openclaw infer image edit`.

## Supported providers

| Provider          | Default model                           | Edit support                       | Auth                                                  |
| ----------------- | --------------------------------------- | ---------------------------------- | ----------------------------------------------------- |
| ComfyUI           | `workflow`                              | Yes (1 image, workflow-configured) | `COMFY_API_KEY` or `COMFY_CLOUD_API_KEY` for cloud    |
| DeepInfra         | `black-forest-labs/FLUX-1-schnell`      | Yes (1 image)                      | `DEEPINFRA_API_KEY`                                   |
| fal               | `fal-ai/flux/dev`                       | Yes (model-specific limits)        | `FAL_KEY`                                             |
| Google            | `gemini-nano-banana-2.1`                | Yes (up to 14 images)              | `GEMINI_API_KEY` or `GOOGLE_API_KEY`                  |
| LiteLLM           | `gpt-image-2`                           | Yes (up to 5 input images)         | `LITELLM_API_KEY`                                     |
| Microsoft Foundry | `<deployment-name>`                     | Yes (MAI-Image-2.5 models only)    | `AZURE_OPENAI_API_KEY` or Entra ID (`az login`)       |
| MiniMax           | `image-01`                              | Yes (subject reference)            | `MINIMAX_API_KEY` or MiniMax OAuth (`minimax-portal`) |
| OpenAI            | `gpt-image-2`                           | Yes (up to 5 images)               | `OPENAI_API_KEY` or OpenAI ChatGPT/Codex OAuth        |
| OpenRouter        | `google/gemini-3.1-flash-image-preview` | Yes (up to 5 input images)         | `OPENROUTER_API_KEY`                                  |
| Vydra             | `grok-imagine`                          | No                                 | `VYDRA_API_KEY`                                       |
| xAI               | `grok-imagine-image`                    | Yes (up to 3 images)               | `XAI_API_KEY`                                         |

The table lists bundled plugins. Installed plugins can add providers;
`openclaw capability image providers` lists the providers on this host.

Use `action: "list"` to inspect available providers and models at runtime. The
models it prints are examples, not the provider's full catalog: any model id the
provider serves is accepted as `<provider>/<model id>`, and the provider's own
error is final:

```text
/tool image_generate action=list
```

Use `action: "status"` to inspect the active image-generation task for the
current session:

```text
/tool image_generate action=status
```

Task status and duplicate detection are scoped to the requesting chat, even
when direct chats share the main session transcript. Completion returns to
the peer who requested the image.
Exact retries reuse active or recently completed tasks. Keeping the same prompt while changing
references, model, delivery mode, or options starts different work; image references are loaded
before duplicate detection, so replacing a file at the same path also counts.
Started and completed receipts include ordered `referenceInputs` facts (SHA-256,
byte count, and MIME type) for the bytes loaded, not proof of what the provider
visually preserved. Inline image payloads are omitted from printable receipts.

## Provider capabilities

| Capability            | ComfyUI            | DeepInfra | fal                                                         | Google         | Microsoft Foundry | MiniMax               | OpenAI         | Vydra | xAI            |
| --------------------- | ------------------ | --------- | ----------------------------------------------------------- | -------------- | ----------------- | --------------------- | -------------- | ----- | -------------- |
| Generate (max count)  | 1                  | 4         | 4                                                           | 4              | 1                 | 9                     | 4              | 1     | 4              |
| Edit / reference      | 1 image (workflow) | 1 image   | Flux: 1; GPT: 10; GPT 2.5: 16; Krea style refs: 10; NB2: 14 | Up to 5 images | 1 image           | 1 image (subject ref) | Up to 5 images | -     | Up to 3 images |
| Size control          | -                  | ✓         | ✓                                                           | ✓              | ✓                 | -                     | Up to 4K       | -     | -              |
| Aspect ratio          | -                  | -         | ✓                                                           | ✓              | -                 | ✓                     | -              | -     | ✓              |
| Resolution (1K/2K/4K) | -                  | -         | ✓                                                           | ✓              | -                 | -                     | -              | -     | 1K, 2K         |

## Tool parameters

<ParamField path="prompt" type="string" required>
  Image generation prompt. Required for `action: "generate"`.
</ParamField>
<ParamField path="action" type='"generate" | "status" | "list"' default="generate">
  Use `"status"` to inspect the active session task or `"list"` to inspect
  available providers and models at runtime.
</ParamField>
<ParamField path="model" type="string">
  Provider/model override (e.g. `openai/gpt-image-2`). Use
  `openai/gpt-image-1.5` for transparent OpenAI backgrounds.
</ParamField>
<ParamField path="image" type="string">
  Single reference image path or URL for edit mode.
</ParamField>
<ParamField path="images" type="string[]">
  Multiple reference images for edit mode or style-reference models (up to 16
  through the shared tool. Provider-specific limits still apply).
</ParamField>
<ParamField path="size" type="string">
  Size hint: `1024x1024`, `1536x1024`, `1024x1536`, `2048x2048`, `3840x2160`.
</ParamField>
<ParamField path="aspectRatio" type="string">
  Aspect ratio: `1:1`, `2:1`, `20:9`, `19.5:9`, `2:3`, `3:2`, `2.35:1`, `3:4`,
  `4:3`, `4:5`, `5:4`, `9:16`, `9:19.5`, `9:20`, `16:9`, `21:9`, `1:2`, `4:1`,
  `1:4`, `8:1`, `1:8`. Providers validate their model-specific subset.
</ParamField>
<ParamField path="resolution" type='"1K" | "2K" | "4K"'>Resolution hint.</ParamField>
<ParamField path="quality" type='"low" | "medium" | "high" | "xhigh" | "max" | "auto"'>
  Quality hint when the model supports it. GPT Image 2.5 supports `xhigh`
  and `max` through OpenAI and fal; GPT Image 2.6 supports them through OpenAI.
</ParamField>
<ParamField path="outputFormat" type='"png" | "jpeg" | "webp"'>
  Output format hint when the provider supports it.
</ParamField>
<ParamField path="background" type='"transparent" | "opaque" | "auto"'>
  Background hint when the provider supports it. Use `transparent` with
  `outputFormat: "png"` or `"webp"` for transparency-capable providers.
</ParamField>
<ParamField path="count" type="number">Number of images to generate (1-4).</ParamField>
<ParamField path="timeoutMs" type="number">
  Optional provider request timeout in milliseconds. When Codex calls
  `image_generate` through dynamic tools, this per-call value still overrides
  the configured default and is capped at 600000 ms.
</ParamField>
<ParamField path="filename" type="string">Output filename hint.</ParamField>
<ParamField path="openai" type="object">
  OpenAI-only hints: `background`, `moderation`, `outputCompression`, and `user`.
</ParamField>
<ParamField path="fal.creativity" type='"raw" | "low" | "medium" | "high"'>
  fal Krea 2 creativity control. Defaults to `medium`.
</ParamField>

<Note>
Not all providers support all parameters. When a fallback provider supports a
nearby geometry option instead of the exact requested one, OpenClaw remaps to
the closest supported size, aspect ratio, or resolution before submission.
Unsupported output hints are dropped for providers that do not declare
support and reported in the tool result. Completed results keep request hints in
`details.requested` and report each saved image in `details.outputs`. Dimensions
and format come from the image bytes; quality is included only when the provider
reports a concrete value. Missing output settings remain unknown.
`details.normalization` describes adjustments before submission, not proof that
the provider applied them. Completion messages include the observed output settings.
</Note>

## Configuration

### Model selection

```json5
{
  agents: {
    defaults: {
      mediaModels: {
        image: {
          primary: "openai/gpt-image-2",
          timeoutMs: 180000,
          fallbacks: [
            "openrouter/google/gemini-3.1-flash-image-preview",
            "google/gemini-3.1-flash-image",
            "fal/fal-ai/flux/dev",
          ],
        },
      },
    },
  },
}
```

### Provider selection order

For `image_generate`, OpenClaw tries providers in this order:

1. **`model` parameter** from the tool call. When set, only this model is tried.
2. **`agents.defaults.mediaModels.image.primary`** from config.
3. **`agents.defaults.mediaModels.image.fallbacks`** in order.
4. **Auto-detection** - only when neither a primary nor fallback model is
   configured, using configured provider defaults:
   - current default provider first.
   - remaining registered image-generation providers in provider-id order.

If a provider fails (auth error, rate limit, etc.), the next configured
candidate is tried automatically. If all fail, the error includes details
from each attempt.
For reference-image requests, candidates that cannot edit images or accept
the supplied reference count are skipped.

<AccordionGroup>
  <Accordion title="Per-call model overrides are exact">
    A per-call `model` override tries only that provider/model and does
    not continue to configured primary/fallback or auto-detected providers.
  </Accordion>
  <Accordion title="Auto-detection uses configured providers">
    Auto-detection considers provider defaults whose readiness or auth checks pass.
    Explicit image model configuration limits fallback to the configured list.
    OpenClaw does not append auto-detected providers.
  </Accordion>
  <Accordion title="Timeouts">
    Set `agents.defaults.mediaModels.image.timeoutMs` for slow image
    backends. A per-call `timeoutMs` tool parameter overrides the configured
    default, and configured defaults override plugin-authored provider
    defaults. Google and OpenRouter hosted image providers use 180 second
    defaults. Microsoft Foundry MAI, xAI, and Azure OpenAI image generation use
    600 seconds. Codex dynamic-tool calls use a 120 second `image_generate`
    bridge default and honor the same timeout budget when configured, bounded
    by OpenClaw's 600000 ms dynamic-tool bridge maximum.
  </Accordion>
  <Accordion title="Inspect at runtime">
    Use `action: "list"` to inspect the currently registered providers,
    their default models, and auth env-var hints.
  </Accordion>
</AccordionGroup>

### Image editing

OpenAI, OpenRouter, Google, DeepInfra, fal, Microsoft Foundry, MiniMax,
ComfyUI, and xAI support editing reference images. Krea 2 models on fal use
the same `image` / `images` fields as style references instead of edit
inputs. Pass a reference image path or URL:

```text
"Generate a watercolor version of this photo" + image: "/path/to/photo.jpg"
```

OpenAI, OpenRouter, and Google support up to 5 reference images via the
`images` parameter. xAI supports up to 3. fal supports 1 reference image for
Flux image-to-image, up to 16 for GPT Image 2.5 edits, up to 10 for older GPT Image edits, up to 10 style references
for Krea 2, and up to 14 for Nano Banana 2 edits. Microsoft Foundry, MiniMax,
and ComfyUI support 1.

## Provider deep dives

<AccordionGroup>
  <Accordion title="GPT Image 2.5 through OpenAI or fal">
    Select either variant explicitly. Existing provider defaults do not change:

    - OpenAI: `openai/gpt-image-2.5-flare` or `openai/gpt-image-2.5-sunburst`
    - fal: `fal/openai/gpt-image-2.5/flare/text-to-image` or
      `fal/openai/gpt-image-2.5/sunburst/text-to-image`

    Both variants support generation, edits, `xhigh` and `max` quality,
    PNG/JPEG/WebP output, and transparent backgrounds with PNG or WebP.
    OpenAI accepts up to 5 reference images through OpenClaw. fal accepts 16.
    With reference images, fal replaces `/text-to-image` with `/edit`.
    Explicit fal `/edit` paths remain unchanged.

    Use the [explicit OpenAI API-key route](/providers/openai/image-and-video#gpt-image-2.5)
    for direct GPT Image 2.5 requests. Exporting `OPENAI_API_KEY` alone does not
    override an existing OAuth profile. These examples do not establish
    GPT Image 2.5 subscription access.

    Use `size: "auto"` or valid `WIDTHxHEIGHT` dimensions. Both dimensions
    must be divisible by 16, with no edge above 3840 pixels.
    Total pixels must be 655,360-8,294,400, with an aspect ratio from 1:3 to 3:1.
    fal converts aspect-ratio hints to valid dimensions, such as `3:2` to
    `1536x1024`. Invalid explicit sizes fail with a size error. fal does not accept
    `resolution` overrides for these models or infer resolution from edit inputs.

  </Accordion>
  <Accordion title="GPT Image 2.6 through OpenAI">
    Select `openai/gpt-image-2.6-sunburst` for detailed work such as dense text
    and complex layouts, or `openai/gpt-image-2.6-flare` for fast iteration.
    The default stays `openai/gpt-image-2`.

    Both models use the GPT Image 2.5 OpenAI rules above: generation and edits,
    up to 5 reference images, `xhigh` and `max` quality, `auto` or flexible
    `WIDTHxHEIGHT` sizes, and transparent PNG or WebP backgrounds through the
    [explicit OpenAI API-key route](/providers/openai/image-and-video#gpt-image-2.5).
    OpenClaw does not yet expose 2.6 `complexity`, markup-guided edits, SVG
    output, or animated GIF output.

  </Accordion>
  <Accordion title="OpenAI gpt-image-2 (and gpt-image-1.5)">
    OpenAI image generation defaults to `openai/gpt-image-2`. If an
    `openai` OAuth profile is configured, OpenClaw reuses the same
    OAuth profile used by Codex subscription chat models and sends the
    image request through the Codex Responses backend. Legacy Codex base
    URLs such as `https://chatgpt.com/backend-api` are converted to
    `https://chatgpt.com/backend-api/codex` for image requests. OpenClaw
    does **not** silently fall back to `OPENAI_API_KEY` for that request -
    to force direct OpenAI Images API routing, configure
    `models.providers.openai` explicitly with an API key, custom base URL,
    or Azure endpoint.

    The `openai/gpt-image-1.5`, `openai/gpt-image-1`, and
    `openai/gpt-image-1-mini` models can still be selected explicitly. Use
    `gpt-image-1.5` for transparent-background PNG/WebP output. The current
    `gpt-image-2` API rejects `background: "transparent"`.

    `gpt-image-2` supports both text-to-image generation and
    reference-image editing through the same `image_generate` tool.
    OpenClaw forwards `prompt`, `count`, `size`, `quality`, `outputFormat`,
    and reference images to OpenAI. OpenAI does **not** receive
    `aspectRatio` or `resolution` directly. When possible OpenClaw maps
    those into a supported `size`, otherwise the tool reports them as
    ignored overrides.

    OpenClaw also reports `size` in `ignoredOverrides` when it can read a
    returned image's dimensions and they differ from the size sent to the provider.
    If the subscription route maps a requested size to a preset, the image CLI reports
    the requested and applied sizes in `normalization.size` with `--json`. An image
    matching that preset is not an ignored override. An image with different
    dimensions is still returned.

    For direct OpenAI Images API requests, `gpt-image-2` and its
    `gpt-image-2-2026-04-21` snapshot preserve valid explicit
    `WIDTHxHEIGHT` sizes instead of snapping them to presets. Both
    dimensions must be multiples of 16, neither may exceed 3840 pixels,
    the aspect ratio cannot exceed 3:1, and the image must contain
    between 655,360 and 8,294,400 pixels. For example, `1024x640` is
    valid. When only `aspectRatio` is specified, OpenClaw still selects
    the closest supported size.

    OpenAI-specific options live under the `openai` object:

    ```json
    {
      "quality": "low",
      "outputFormat": "jpeg",
      "openai": {
        "background": "opaque",
        "moderation": "low",
        "outputCompression": 60,
        "user": "end-user-42"
      }
    }
    ```

    `openai.background` accepts `transparent`, `opaque`, or `auto`.
    Transparent outputs require `outputFormat` `png` or `webp` and a
    transparency-capable OpenAI image model. OpenClaw routes default
    `gpt-image-2` transparent-background requests to `gpt-image-1.5`.
    `openai.outputCompression` applies to JPEG/WebP outputs and is ignored
    for PNG outputs.

    The top-level `background` hint is provider-neutral and maps
    to the same OpenAI `background` request field when the OpenAI provider
    is selected. Providers that do not declare background support return
    it in `ignoredOverrides` instead of receiving the unsupported parameter.

    To route OpenAI image generation through an Azure OpenAI deployment
    instead of `api.openai.com`, see
    [Azure OpenAI endpoints](/providers/openai/azure#azure-openai-endpoints).

  </Accordion>
  <Accordion title="Microsoft Foundry MAI image models">
    Microsoft Foundry image generation uses deployed MAI image deployment names
    under the `microsoft-foundry/` provider prefix. There is no provider-level
    default model because the MAI API expects your deployment name in the
    `model` field:

    ```json5
    {
      agents: {
        defaults: {
          mediaModels: {
            image: {
              primary: "microsoft-foundry/<deployment-name>",
              timeoutMs: 600000,
            },
          },
        },
      },
    }
    ```

    The provider uses Microsoft Foundry's MAI API, not the OpenAI Images API:

    - Generation endpoint: `/mai/v1/images/generations`
    - Edit endpoint: `/mai/v1/images/edits`
    - Auth: `AZURE_OPENAI_API_KEY` / provider API key, or Entra ID through `az login`
    - Output: one PNG image
    - Size: default `1024x1024`. Width and height must each be at least 768 px,
      and total pixels must be at most 1,048,576
    - Edits: one PNG or JPEG reference image, supported only by
      `MAI-Image-2.5-Flash` and `MAI-Image-2.5` deployments

    Prompt-only generation can use a custom deployment name with just the
    Foundry endpoint configured. Edits with custom deployment names need
    onboarding/model metadata so OpenClaw can verify that the deployment is
    backed by `MAI-Image-2.5-Flash` or `MAI-Image-2.5`.

    Current MAI image models are `MAI-Image-2.5-Flash`, `MAI-Image-2.5`,
    `MAI-Image-2e`, and `MAI-Image-2`. See
    [Microsoft Foundry plugin](/plugins/reference/microsoft-foundry) for setup
    and chat-model behavior.

  </Accordion>
  <Accordion title="OpenRouter image models">
    OpenRouter image generation uses the same `OPENROUTER_API_KEY` and
    routes standard requests through OpenRouter's dedicated `/api/v1/images`
    endpoint. Configured custom OpenRouter base URLs retain the existing
    chat-completions image route for proxy compatibility. Select OpenRouter
    image models with the `openrouter/` prefix:

    ```json5
    {
      agents: {
        defaults: {
          mediaModels: {
            image: {
              primary: "openrouter/google/gemini-3.1-flash-image-preview",
            },
          },
        },
      },
    }
    ```

    OpenClaw forwards `prompt`, `count`, reference images, and
    Gemini-compatible `aspectRatio` / `resolution` hints to OpenRouter.
    Current built-in OpenRouter image model shortcuts include
    `google/gemini-3.1-flash-image`,
    `google/gemini-3-pro-image`, and `openai/gpt-5.4-image-2`. Use
    `action: "list"` to see what your configured plugin exposes.

  </Accordion>
  <Accordion title="fal Krea 2">
    Krea 2 models on fal use fal's native Krea schema instead of the generic
    `image_size` schema used by Flux. OpenClaw sends:

    - `aspect_ratio` for aspect-ratio hints
    - `creativity`, defaulting to `medium`
    - `image_style_references` when `image` or `images` are supplied

    Select Krea 2 Medium for faster expressive illustration and Krea 2 Large
    for slower, more detailed photoreal and textured looks:

    ```json5
    {
      agents: {
        defaults: {
          mediaModels: {
            image: {
              primary: "fal/krea/v2/medium/text-to-image",
            },
          },
        },
      },
    }
    ```

    Krea 2 returns one image per request. Prefer `aspectRatio` for
    Krea. OpenClaw maps `size` to the closest supported Krea aspect ratio and
    rejects `resolution` for Krea rather than dropping it. Use `fal.creativity`
    when you want a native Krea creativity level:

    ```json
    {
      "model": "fal/krea/v2/medium/text-to-image",
      "prompt": "A cyber zine portrait with risograph texture",
      "aspectRatio": "9:16",
      "fal": {
        "creativity": "high"
      }
    }
    ```

  </Accordion>
  <Accordion title="MiniMax dual-auth">
    MiniMax image generation is available through both bundled MiniMax
    auth paths:

    - `minimax/image-01` for API-key setups
    - `minimax-portal/image-01` for OAuth setups

  </Accordion>
  <Accordion title="xAI grok-imagine-image">
    The bundled xAI provider uses `/v1/images/generations` for prompt-only
    requests and `/v1/images/edits` when `image` or `images` is present.

    - Models: `xai/grok-imagine-image` (default), `xai/grok-imagine-image-2.0`,
      `xai/grok-imagine-image-quality`
    - Count: up to 4
    - References: one `image` or up to three `images`
    - Aspect ratios: `1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `3:2`, `2:3`, `2:1`,
      `1:2`, `19.5:9`, `9:19.5`, `20:9`, `9:20`
    - Resolutions: `1K`, `2K`
    - Outputs: returned as OpenClaw-managed image attachments

    OpenClaw intentionally does not expose xAI-native `quality`, `mask`,
    `user`, or the `auto` aspect ratio until those controls exist in the shared
    cross-provider `image_generate` contract.

  </Accordion>
</AccordionGroup>

## Examples

<Tabs>
  <Tab title="Generate (4K landscape)">
```text
/tool image_generate action=generate model=openai/gpt-image-2 prompt="A clean editorial poster for OpenClaw image generation" size=3840x2160 count=1
```
  </Tab>
  <Tab title="Generate (transparent PNG)">
```text
/tool image_generate action=generate model=openai/gpt-image-1.5 prompt="A simple red circle sticker on a transparent background" outputFormat=png background=transparent
```

Equivalent CLI:

```bash
openclaw infer image generate \
  --model openai/gpt-image-1.5 \
  --output-format png \
  --background transparent \
  --prompt "A simple red circle sticker on a transparent background" \
  --json
```

  </Tab>
  <Tab title="Generate (OpenAI low quality)">
```text
/tool image_generate action=generate model=openai/gpt-image-2 prompt="Low-cost draft poster for a quiet productivity app" quality=low openai='{"moderation":"low"}'
```

Equivalent CLI:

```bash
openclaw infer image generate \
  --model openai/gpt-image-2 \
  --quality low \
  --openai-moderation low \
  --prompt "Low-cost draft poster for a quiet productivity app" \
  --json
```

  </Tab>
  <Tab title="Generate (two square)">
```text
/tool image_generate action=generate model=openai/gpt-image-2 prompt="Two visual directions for a calm productivity app icon" size=1024x1024 count=2
```
  </Tab>
  <Tab title="Edit (one reference)">
```text
/tool image_generate action=generate model=openai/gpt-image-2 prompt="Keep the subject, replace the background with a bright studio setup" image=/path/to/reference.png size=1024x1536
```
  </Tab>
  <Tab title="Edit (multiple references)">
```text
/tool image_generate action=generate model=openai/gpt-image-2 prompt="Combine the character identity from the first image with the color palette from the second" images='["/path/to/character.png","/path/to/palette.jpg"]' size=1536x1024
```
  </Tab>
  <Tab title="Krea style references">
```text
/tool image_generate action=generate model=fal/krea/v2/medium/text-to-image prompt="An expressive editorial portrait using this color palette and print texture" images='["/path/to/palette.png","/path/to/texture.jpg"]' aspectRatio=9:16 fal='{"creativity":"high"}'
```
  </Tab>
</Tabs>

The same `--output-format`, `--background`, and `--quality` flags are available
on `openclaw infer image edit`. `--openai-background` remains as an
OpenAI-specific alias. Use `--openai-moderation low|auto` with both OpenAI image
generation and reference-image edits. The direct OpenAI Images API and the
ChatGPT/Codex OAuth Responses backend both support the moderation hint.
OpenAI and fal GPT Image 2.5 models support explicit background control.
Other bundled providers report `background: "transparent"` as ignored.

## Related

- [Tools overview](/tools) - all available agent tools
- [ComfyUI](/providers/comfy) - local ComfyUI and Comfy Cloud workflow setup
- [fal](/providers/fal) - fal image and video provider setup
- [Google (Gemini)](/providers/google) - Gemini image provider setup
- [Microsoft Foundry plugin](/plugins/reference/microsoft-foundry) - Microsoft Foundry chat and MAI image setup
- [MiniMax](/providers/minimax) - MiniMax image provider setup
- [OpenAI](/providers/openai) - OpenAI Images provider setup
- [OpenRouter](/providers/openrouter) - OpenRouter image provider setup
- [Vydra](/providers/vydra) - Vydra image, video, and speech setup
- [xAI](/providers/xai) - Grok image, video, search, code execution, and TTS setup
- [Configuration reference](/gateway/config-agents#agent-defaults) - `agents.defaults.mediaModels.image` config
- [Models](/concepts/models) - model configuration and failover
- [Media overview](/tools/media-overview) - how the media tools fit together
