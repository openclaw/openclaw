---
summary: "Generate and edit images via image_generate across OpenAI, Google, fal, Microsoft Foundry, MiniMax, ComfyUI, DeepInfra, OpenRouter, LiteLLM, xAI, Vydra"
read_when:
  - Generating or editing images via the agent
  - Configuring image-generation providers and models
  - Understanding the image_generate tool parameters
title: "Image generation"
sidebarTitle: "Image generation"
---

The `image_generate` tool creates and edits images through your configured providers.

In chat sessions it runs in the background: the tool returns a task id, and the agent
replies with a caption and the images, or a failure message, when the provider finishes. If
the session cannot be woken, OpenClaw sends the images directly. In cron runs, the tool waits
and returns the images as its result.

<Note>
The tool only appears when at least one image-generation provider is available. If you do not
see `image_generate` in your agent's tools, configure `agents.defaults.mediaModels.image`, set
up a provider API key (an environment variable or `models.providers.<provider>.apiKey`), or
sign in with OpenAI ChatGPT/Codex OAuth.
</Note>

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

  </Step>
  <Step title="Ask the agent">
    _"Generate an image of a friendly robot mascot."_
  </Step>
</Steps>

<Warning>
For OpenAI-compatible LAN endpoints such as LocalAI, keep the custom
`models.providers.openai.baseUrl` and explicitly opt in with
`browser.ssrfPolicy.dangerouslyAllowPrivateNetwork: true`. Private and internal image endpoints
are blocked by default.
</Warning>

OpenAI-compatible endpoints, including LiteLLM, can return `b64_json` or `data[].url`. Image
downloads obey the `agents.defaults.mediaMaxMb` size cap, and the server must return an image
`Content-Type`. Provider credentials are not forwarded to image URLs.

## Review before delivery

By default, images are delivered as soon as they are ready. To check quality first, the agent can
ask for review per request:

```text
action=generate deliveryMode=review prompt="..."
```

OpenClaw holds the images and gives the agent private file references. The agent then chooses an
action for that task:

| Action                                | Effect                                                                                                                                                                                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `action=review`                       | List up to eight held candidates, also after a restart. Continue with `cursor=nextCursor` until `nextCursor` is null. Add `taskId` to get `inspectionFiles` for one candidate; original sandbox references are in its `inspectionContext`. |
| `action=deliver taskId="<task-id>"`   | Approve delivery. This is not a delivery confirmation, and the agent must not send the files itself.                                                                                                                                       |
| `action=supersede taskId="<task-id>"` | Do not deliver this task's images. The files are kept. Generate a corrected version separately.                                                                                                                                            |

Review mode needs a durable chat session. Cancelling the turn does not cancel an accepted
generation. If the wake fails or the Gateway restarts, candidates stay held until a later
`action=review`. Images whose delivery has started cannot be retracted. Keep a verified backup
before you downgrade OpenClaw, because older releases may refuse newer state.

## Creative projects

The bundled `creative-project` skill guides branding, posters, illustrations, and related assets,
for requests such as "redesign these social assets using the posters in this repo". See
[Skills](/tools/skills). A reference image is sent to the generator only when the request includes
it.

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
| Google Gemini image generation                   | `google/gemini-nano-banana-2.1` (default), `google/gemini-nano-banana-3`                            | `GEMINI_API_KEY` or `GOOGLE_API_KEY`           |

Use `image` for one reference or `images` for several. Krea 2 models on fal use them as style
references instead of edit inputs.

OpenAI supports `low` and `auto` moderation. On the CLI, pass `--openai-moderation low|auto` to
`openclaw infer image generate` or `edit`.

## Supported providers

<!-- openclaw-plugin-inventory:image-start -->

<!-- Generated from plugin manifests. Run `pnpm plugins:inventory:gen` to rebuild. -->

These repository plugins serve image generation, and availability on your host depends on installation, configuration, and credentials.
Run `openclaw infer image providers` to see providers on this host.

| Provider id         | Plugin                                                    | Availability                                                    |
| ------------------- | --------------------------------------------------------- | --------------------------------------------------------------- |
| `clawrouter`        | [clawrouter](/plugins/reference/clawrouter)               | Included in OpenClaw                                            |
| `comfy`             | [comfy](/plugins/reference/comfy)                         | [Install separately](/plugins/reference/comfy#distribution)     |
| `deepinfra`         | [deepinfra](/plugins/reference/deepinfra)                 | [Install separately](/plugins/reference/deepinfra#distribution) |
| `fal`               | [fal](/plugins/reference/fal)                             | Included in OpenClaw                                            |
| `google`            | [google](/plugins/reference/google)                       | Included in OpenClaw                                            |
| `litellm`           | [litellm](/plugins/reference/litellm)                     | Included in OpenClaw                                            |
| `microsoft-foundry` | [microsoft-foundry](/plugins/reference/microsoft-foundry) | Included in OpenClaw                                            |
| `minimax`           | [minimax](/plugins/reference/minimax)                     | Included in OpenClaw                                            |
| `minimax-portal`    | [minimax](/plugins/reference/minimax)                     | Included in OpenClaw                                            |
| `openai`            | [openai](/plugins/reference/openai)                       | Included in OpenClaw                                            |
| `openrouter`        | [openrouter](/plugins/reference/openrouter)               | Included in OpenClaw                                            |
| `vydra`             | [vydra](/plugins/reference/vydra)                         | [Install separately](/plugins/reference/vydra#distribution)     |
| `xai`               | [xai](/plugins/reference/xai)                             | Included in OpenClaw                                            |

<!-- openclaw-plugin-inventory:image-end -->

Check `configured` before choosing a provider. The tool lists live models when available and examples
otherwise. You can request any model the provider serves as `<provider>/<model id>`.

```text
/tool image_generate action=list
/tool image_generate action=status
```

`status` shows the current session's active image task. Exact retries reuse an active or recently
completed task. Changing references, model, delivery mode, or options starts new work. Task results list
`referenceInputs` (SHA-256, byte count, and MIME type).

If Google shows `configured: no` with a [Google AI Ultra plan](/providers/google#google-ai-ultra-plan),
image generation needs a separately billed Gemini API key.

## Tool parameters

<ParamField path="prompt" type="string" required>
  Image generation prompt. Required for `action: "generate"`.
</ParamField>
<ParamField path="action" type='"generate" | "status" | "list" | "review" | "deliver" | "supersede"' default="generate">
  For the last three, see [Review before delivery](#review-before-delivery).
</ParamField>
<ParamField path="model" type="string">
  Provider/model override (e.g. `openai/gpt-image-2`). Only this model is tried.
</ParamField>
<ParamField path="image" type="string">
  Single reference image path or URL.
</ParamField>
<ParamField path="images" type="string[]">
  Multiple reference images, up to 16. Provider limits still apply.
</ParamField>
<ParamField path="size" type="string">
  Size hint: `1024x1024`, `1536x1024`, `1024x1536`, `2048x2048`, `3840x2160`.
</ParamField>
<ParamField path="aspectRatio" type="string">
  Aspect ratio: `1:1`, `2:1`, `20:9`, `19.5:9`, `2:3`, `3:2`, `2.35:1`, `3:4`,
  `4:3`, `4:5`, `5:4`, `9:16`, `9:19.5`, `9:20`, `16:9`, `21:9`, `1:2`, `4:1`,
  `1:4`, `8:1`, `1:8`. Providers support a model-specific subset.
</ParamField>
<ParamField path="resolution" type='"1K" | "2K" | "4K"'>Resolution hint.</ParamField>
<ParamField path="quality" type='"low" | "medium" | "high" | "xhigh" | "max" | "auto"'>
  Quality hint. GPT Image 2.5 supports `xhigh` and `max` through OpenAI and fal; GPT Image 2.6
  supports them through OpenAI.
</ParamField>
<ParamField path="outputFormat" type='"png" | "jpeg" | "webp"'>Output format hint.</ParamField>
<ParamField path="background" type='"transparent" | "opaque" | "auto"'>
  Background hint. Use `transparent` with `outputFormat: "png"` or `"webp"`.
</ParamField>
<ParamField path="count" type="number">Number of images to generate (1-4).</ParamField>
<ParamField path="timeoutMs" type="number">
  Provider request timeout in milliseconds. Capped at 600000 ms for Codex dynamic-tool calls.
</ParamField>
<ParamField path="filename" type="string">Output filename hint.</ParamField>
<ParamField path="openai" type="object">
  OpenAI-only hints: `background`, `moderation`, `outputCompression`, and `user`.
</ParamField>
<ParamField path="fal.creativity" type='"raw" | "low" | "medium" | "high"'>
  fal Krea 2 creativity control. Defaults to `medium`.
</ParamField>

<Note>
OpenClaw maps size, aspect ratio, and resolution to the closest value a provider supports. It drops
unsupported output hints and reports them in `ignoredOverrides`. Results show the request in
`details.requested`, each saved image in `details.outputs`, and adjustments in
`details.normalization`.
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

1. **`model` parameter** from the tool call. When set, only this model is tried.
2. **`agents.defaults.mediaModels.image.primary`** from config.
3. **`agents.defaults.mediaModels.image.fallbacks`** in order.
4. **Auto-detection**, only when no primary or fallback model is configured: the current default
   provider first, then other configured providers in provider-id order.

If a provider fails, the next candidate is tried. If all fail, the error includes details from each
attempt. Candidates that cannot accept the supplied reference images are skipped.

**Timeouts:** a per-call `timeoutMs` overrides `agents.defaults.mediaModels.image.timeoutMs`, which
overrides provider defaults: 180 seconds for Google and OpenRouter, and 600 seconds for Microsoft Foundry
MAI, xAI, and Azure OpenAI. Codex dynamic-tool calls default to 120 seconds.

### Image editing

| Provider                            | Maximum reference images                                                                                     |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| OpenAI, OpenRouter, Google          | 5                                                                                                            |
| xAI                                 | 3                                                                                                            |
| fal                                 | Flux 1; GPT Image 2.5 edits 16; older GPT Image edits 10; Krea 2 style references 10; Nano Banana 2 edits 14 |
| Microsoft Foundry, MiniMax, ComfyUI | 1                                                                                                            |

DeepInfra also supports editing.

## Provider deep dives

<AccordionGroup>
  <Accordion title="GPT Image 2.5 through OpenAI or fal">
    - OpenAI: `openai/gpt-image-2.5-flare` or `openai/gpt-image-2.5-sunburst`
    - fal: `fal/openai/gpt-image-2.5/flare/text-to-image` or
      `fal/openai/gpt-image-2.5/sunburst/text-to-image`. With reference images, fal uses `/edit`
      instead of `/text-to-image`.

    Both variants support generation, edits, `xhigh` and `max` quality, PNG/JPEG/WebP output, and
    transparent backgrounds with PNG or WebP.

    Direct OpenAI requests need the
    [explicit OpenAI API-key route](/providers/openai/image-and-video#gpt-image-2.5). Exporting
    `OPENAI_API_KEY` alone does not override an existing OAuth profile.

    Use `size: "auto"` or `WIDTHxHEIGHT`. Both dimensions must be divisible by 16 with no edge above
    3840 pixels, 655,360-8,294,400 total pixels, and an aspect ratio from 1:3 to 3:1. Invalid sizes fail.
    fal does not accept `resolution` for these models.

  </Accordion>
  <Accordion title="GPT Image 2.6 through OpenAI">
    Use `openai/gpt-image-2.6-sunburst` for dense text and complex layouts, or
    `openai/gpt-image-2.6-flare` for fast iteration. The GPT Image 2.5 OpenAI rules above apply,
    including the API-key route. OpenClaw does not yet expose 2.6 `complexity`, markup-guided edits,
    SVG output, or animated GIF output.

  </Accordion>
  <Accordion title="OpenAI gpt-image-2 (and gpt-image-1.5)">
    **Auth:** if an `openai` OAuth profile is configured, OpenClaw uses it and does **not** fall back to
    `OPENAI_API_KEY`. To use the OpenAI Images API directly, configure `models.providers.openai` with an API
    key, custom base URL, or Azure endpoint. See
    [Azure OpenAI endpoints](/providers/openai/azure#azure-openai-endpoints).

    **Old models:** if your config still names `openai/gpt-image-1` or `openai/gpt-image-1-mini`, run
    `openclaw doctor --fix` to switch it to `openai/gpt-image-2`.

    **Size:** OpenClaw maps `aspectRatio` and `resolution` to a supported `size` when possible. Direct API
    requests to `gpt-image-2` and `gpt-image-2-2026-04-21` keep explicit `WIDTHxHEIGHT` sizes that meet the
    GPT Image 2.5 size rules above. If the returned image has a different size, `size` is listed in
    `ignoredOverrides`; `--json` can show the mapping in `normalization.size`.

    **OpenAI options** go under the `openai` object:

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

    Transparent output requires `png` or `webp`. OpenClaw sends default `gpt-image-2` transparent requests to
    `gpt-image-1.5`. `openai.background` accepts `transparent`, `opaque`, or `auto`.
    `openai.outputCompression` applies to JPEG/WebP only.

  </Accordion>
  <Accordion title="Microsoft Foundry MAI image models">
    Use your deployment name. There is no default model:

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

    - Auth: `AZURE_OPENAI_API_KEY` / provider API key, or Entra ID through `az login`
    - API: `/mai/v1/images/generations` and `/mai/v1/images/edits`, not the OpenAI Images API
    - Output: one PNG image
    - Size: default `1024x1024`. Each side at least 768 px, at most 1,048,576 total pixels
    - Edits: one PNG or JPEG reference image, only for `MAI-Image-2.5-Flash` and `MAI-Image-2.5`
      deployments. Custom deployment names need onboarding/model metadata for edits
    - Models: `MAI-Image-2.5-Flash`, `MAI-Image-2.5`, `MAI-Image-2e`, and `MAI-Image-2`

  </Accordion>
  <Accordion title="OpenRouter image models">
    Use the `openrouter/` prefix, for example `openrouter/google/gemini-3.1-flash-image-preview`. Built-in
    shortcuts include `google/gemini-3.1-flash-image`, `google/gemini-3-pro-image`, and
    `openai/gpt-5.4-image-2`.

    OpenClaw forwards `prompt`, `count`, reference images, and Gemini-compatible `aspectRatio` /
    `resolution` hints to `/api/v1/images`. Custom OpenRouter base URLs use the chat-completions route.

  </Accordion>
  <Accordion title="fal Krea 2">
    Use `fal/krea/v2/medium/text-to-image` for faster expressive illustration, or Krea 2 Large for slower,
    more detailed photoreal and textured looks. Krea 2 returns one image per request. Prefer `aspectRatio`;
    `resolution` is rejected. Reference images are sent as style references:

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
    Use `minimax/image-01` with an API key or `minimax-portal/image-01` with OAuth.
  </Accordion>
  <Accordion title="xAI grok-imagine-image">
    - Models: `xai/grok-imagine-image` (default), `xai/grok-imagine-image-2.0`,
      `xai/grok-imagine-image-quality`
    - Count: up to 4
    - Aspect ratios: `1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `3:2`, `2:3`, `2:1`,
      `1:2`, `19.5:9`, `9:19.5`, `20:9`, `9:20`
    - Resolutions: `1K`, `2K`
    - Not available: xAI-native `quality`, `mask`, `user`, and the `auto` aspect ratio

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
  <Tab title="Edit (multiple references)">
```text
/tool image_generate action=generate model=openai/gpt-image-2 prompt="Combine the character identity from the first image with the color palette from the second" images='["/path/to/character.png","/path/to/palette.jpg"]' size=1536x1024
```
  </Tab>
</Tabs>

`openclaw infer image generate` and `edit` both take `--output-format`, `--background`, `--quality`, and
`--openai-moderation low|auto`. `--openai-background` is an OpenAI-specific alias.

## Related

- [Media overview](/tools/media-overview) - how the media tools fit together
- [Models](/concepts/models) - model configuration and failover
- [Configuration reference](/gateway/config-agents#agent-defaults) - `agents.defaults.mediaModels.image` config
- Provider setup: [ComfyUI](/providers/comfy), [fal](/providers/fal), [Google (Gemini)](/providers/google),
  [Microsoft Foundry](/plugins/reference/microsoft-foundry), [MiniMax](/providers/minimax),
  [OpenAI](/providers/openai), [OpenRouter](/providers/openrouter), [Vydra](/providers/vydra), [xAI](/providers/xai)
- [Tools overview](/tools)
