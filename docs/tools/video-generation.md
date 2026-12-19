---
summary: "Generate videos via video_generate from text, image, or video references across 18 provider backends"
read_when:
  - Generating videos via the agent
  - Configuring video-generation providers and models
  - Understanding the video_generate tool parameters
title: "Video generation"
sidebarTitle: "Video generation"
---

OpenClaw agents generate videos from text prompts, reference images, or
existing videos through `video_generate`. Eighteen provider backends are
supported; the agent picks the right one automatically based on config and
available API keys. The 18 provider IDs span 17 plugins; MiniMax registers
separate API-key (`minimax`) and OAuth (`minimax-portal`) backends.

<Note>
`video_generate` only appears when at least one video-generation provider is
available. If it is missing from your agent tools, set a provider API key or
configure `agents.defaults.mediaModels.video`.
</Note>

A key in `models.providers.<provider>.apiKey` also makes the tool available,
including an env-backed SecretRef. Inline keys in an auth or billing cooldown
remain unavailable.

`video_generate` has three runtime modes, resolved from the reference inputs
in the call:

- `generate` - no reference media (text-to-video).
- `imageToVideo` - one or more reference images.
- `videoToVideo` - one or more reference videos.

Providers can support any subset of those modes. The tool validates the
active mode before submission and reports supported modes in `action=list`.

## Quick start

<Steps>
  <Step title="Configure auth">
    For Google's Gemini Omni, set a Gemini API key:

    ```bash
    export GEMINI_API_KEY="your-key"
    ```

  </Step>
  <Step title="Select Gemini Omni">
    Google requires explicit selection. Set the default below or name
    `google/gemini-omni-1.2-flash` in each request.

    ```bash
    openclaw config set agents.defaults.mediaModels.video.primary "google/gemini-omni-1.2-flash"
    ```

  </Step>
  <Step title="Ask the agent">
    > Generate a 5-second cinematic video of a friendly lobster surfing at sunset.

    The agent calls `video_generate` automatically. No tool allowlisting
    is needed.

  </Step>
</Steps>

## How async generation works

Video generation is asynchronous:

1. OpenClaw submits the request to the provider and immediately returns a task id.
2. The provider processes the job in the background (typically 30 seconds to several minutes depending on the provider and resolution; slow queue-backed providers can run up to the configured timeout).
3. When the video is ready, OpenClaw wakes the same session with an internal completion event.
4. The agent reports it through the session's normal visible-reply mode:
   automatic final reply, or `message(action="send")` when the session requires
   the message tool. If the requester session is inactive, or its wake fails and
   generated media is still missing from the completion reply, OpenClaw sends
   a direct fallback with the media, without duplicate sends on retries.

While a job is in flight, duplicate `video_generate` calls in the same
chat return the current task status instead of starting another
generation. Use `action: "status"` to check without triggering a new
generation. Direct chats keep separate tasks even when they share the main
session transcript; completion returns to the requesting peer.

Status initially names the selected provider. Once generation succeeds, it names
the provider that produced the video, including after fallback to another provider.

Outside of session-backed agent runs (for example, direct tool invocations),
the tool falls back to inline generation and returns the final media path
in the same turn.

Generated video files save under OpenClaw-managed media storage when the
provider returns bytes. The default cap is 16MB (the shared video media
limit); `agents.defaults.mediaMaxMb` raises it for larger renders. When a
provider also returns a hosted output URL, OpenClaw delivers that URL instead
of failing the task if local persistence rejects an oversized file.

### Task lifecycle

| State       | Meaning                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------ |
| `queued`    | Task created, waiting for the provider to accept it.                                                   |
| `running`   | Provider is processing (typically 30 seconds to several minutes depending on provider and resolution). |
| `succeeded` | Video ready; the agent wakes and posts it to the conversation.                                         |
| `failed`    | Provider error or timeout; the agent wakes with error details.                                         |

## Supported providers

<!-- openclaw-plugin-inventory:video-start -->

<!-- Generated from plugin manifests. Run `pnpm plugins:inventory:gen` to rebuild. -->

These repository plugins serve video generation, and availability on your host depends on installation, configuration, and credentials.
Run `openclaw infer video providers` to see providers on this host.

| Provider id      | Plugin                                      | Availability                                                    |
| ---------------- | ------------------------------------------- | --------------------------------------------------------------- |
| `alibaba`        | [alibaba](/plugins/reference/alibaba)       | Included in OpenClaw                                            |
| `byteplus`       | [byteplus](/plugins/reference/byteplus)     | [Install separately](/plugins/reference/byteplus#distribution)  |
| `comfy`          | [comfy](/plugins/reference/comfy)           | [Install separately](/plugins/reference/comfy#distribution)     |
| `deepinfra`      | [deepinfra](/plugins/reference/deepinfra)   | [Install separately](/plugins/reference/deepinfra#distribution) |
| `fal`            | [fal](/plugins/reference/fal)               | Included in OpenClaw                                            |
| `google`         | [google](/plugins/reference/google)         | Included in OpenClaw                                            |
| `kie`            | [kie](/plugins/reference/kie)               | Included in OpenClaw                                            |
| `minimax`        | [minimax](/plugins/reference/minimax)       | Included in OpenClaw                                            |
| `minimax-portal` | [minimax](/plugins/reference/minimax)       | Included in OpenClaw                                            |
| `novita`         | [novita](/plugins/reference/novita)         | [Install separately](/plugins/reference/novita#distribution)    |
| `openrouter`     | [openrouter](/plugins/reference/openrouter) | Included in OpenClaw                                            |
| `pixverse`       | [pixverse](/plugins/reference/pixverse)     | [Install separately](/plugins/reference/pixverse#distribution)  |
| `qwen`           | [qwen](/plugins/reference/qwen)             | [Install separately](/plugins/reference/qwen#distribution)      |
| `runway`         | [runway](/plugins/reference/runway)         | Included in OpenClaw                                            |
| `together`       | [together](/plugins/reference/together)     | Included in OpenClaw                                            |
| `vydra`          | [vydra](/plugins/reference/vydra)           | [Install separately](/plugins/reference/vydra#distribution)     |
| `xai`            | [xai](/plugins/reference/xai)               | Included in OpenClaw                                            |
| `zai`            | [zai](/plugins/reference/zai)               | [Install separately](/plugins/reference/zai#distribution)       |

<!-- openclaw-plugin-inventory:video-end -->

Some providers accept additional or alternate API key env vars. See
individual [provider pages](#related) for details.

Run `video_generate action=list` to inspect available providers, models, and
runtime modes at runtime. The models it prints are examples, not the provider's
full catalog: pass any model id the provider serves as `<provider>/<model id>`.

### Capability matrix

Modes depend on the selected provider and model. Inspect `video_generate action=list`
for runtime capabilities rather than treating example models as the full catalog.

## Tool parameters

### Required

<ParamField path="prompt" type="string" required>
  Text description of the video to generate. Required for `action: "generate"`.
</ParamField>

### Content inputs

<ParamField path="image" type="string">Single reference image (path or URL).</ParamField>
<ParamField path="images" type="string[]">Multiple reference images (up to 9).</ParamField>
<ParamField path="imageRoles" type="string[]">
Optional per-position role hints parallel to the combined image list.
Standard values: `first_frame`, `last_frame`, `reference_image`.
</ParamField>
<ParamField path="video" type="string">Single reference video (path or URL).</ParamField>
<ParamField path="videos" type="string[]">Multiple reference videos (up to 4).</ParamField>
<ParamField path="videoRoles" type="string[]">
Optional per-position role hints parallel to the combined video list.
Standard value: `reference_video`.
</ParamField>
<ParamField path="audioRef" type="string">
Single reference audio (path or URL). Used for background music or voice
reference when the provider supports audio inputs.
</ParamField>
<ParamField path="audioRefs" type="string[]">Multiple reference audios (up to 3).</ParamField>
<ParamField path="audioRoles" type="string[]">
Optional per-position role hints parallel to the combined audio list.
Standard value: `reference_audio`.
</ParamField>

<Note>
Unsupported image roles skip incompatible providers before submission; generation
fails if none support the role. Unlabeled inputs and third-party providers without
role declarations keep existing behavior. For declared providers, standard image
roles are trimmed and lowercased; custom image roles and video/audio roles pass
through unchanged. `*Roles` arrays must not have more entries than the
corresponding reference list; off-by-one mistakes fail with a clear error.
Use an empty string to leave a slot unset. For xAI, set every image role to
`reference_image` to use its `reference_images` generation mode; omit the
role or use `first_frame` for single-image image-to-video.
Repeated references keep their positions, so the same image can supply both
`first_frame` and `last_frame` for a looping clip.
</Note>

### Style controls

<ParamField path="aspectRatio" type="string">
  Aspect-ratio hint such as `1:1`, `16:9`, `9:16`, `adaptive`, or a provider-specific value. OpenClaw normalizes or ignores unsupported values per provider.
</ParamField>
<ParamField path="resolution" type="string">Resolution hint such as `360P`, `480P`, `540P`, `720P`, `768P`, `1080P`, `4K`, or a provider-specific value. OpenClaw normalizes or ignores unsupported values per provider.</ParamField>
<ParamField path="durationSeconds" type="number">
  Target duration in seconds (rounded to nearest provider-supported value).
  Explicit values must round to a positive safe integer (1–9007199254740991 seconds);
  invalid values fail instead of being clamped to one second. Omission preserves
  the provider default.
</ParamField>
<ParamField path="size" type="string">Size hint when the provider supports it.</ParamField>
<ParamField path="audio" type="boolean">
  Enable generated audio in the output when supported. Distinct from `audioRef*` (inputs).
</ParamField>
<ParamField path="watermark" type="boolean">Toggle provider watermarking when supported.</ParamField>

`adaptive` is a provider-specific sentinel: it is forwarded as-is to
providers that declare `adaptive` in their capabilities (e.g. BytePlus
Seedance uses it to auto-detect the ratio from the input image
dimensions). Providers that do not declare it surface the value via
`details.ignoredOverrides` in the tool result so the drop is visible.

### Advanced

<ParamField path="action" type='"generate" | "status" | "list"' default="generate">
  `"status"` returns the current session task; `"list"` inspects providers.
</ParamField>
<ParamField path="model" type="string">Provider/model override (e.g. `runway/gen4.5`).</ParamField>
<ParamField path="filename" type="string">Output filename hint.</ParamField>
<ParamField path="timeoutMs" type="number">Optional provider operation timeout in milliseconds. When omitted, OpenClaw uses `agents.defaults.mediaModels.video.timeoutMs` if configured, otherwise the plugin-authored provider default when one exists.</ParamField>

For Runway and Together, an explicit timeout covers submission, polling, and
downloading together. Individual HTTP requests retain a 120-second limit.
Without an explicit timeout, the polling budget starts after submission:
20 minutes for Together and 120 seconds for Runway. Request and download
limits remain separate.

Default generated-video downloads block private-network URLs, including redirects.
This covers BytePlus, Runway, Together, Novita, Z.AI, and Kie AI. BytePlus and
Runway also use the configured proxy without forwarding task credentials or
granting task-specific private-network access to result URLs. MiniMax video and
music result downloads follow the same rule: `request.allowPrivateNetwork` trusts
the configured MiniMax endpoint, not the URLs its responses return.

<ParamField path="providerOptions" type="object">
  Provider-specific options as a JSON object (e.g. `{"seed": 42, "draft": true}`).
  Providers that declare a typed schema validate the keys and types; unknown
  keys or mismatches skip the candidate during fallback. Providers without a
  declared schema receive the options as-is. Run `video_generate action=list`
  to see what each provider accepts.
</ParamField>

<Note>
Not all providers support all parameters. OpenClaw normalizes duration to
the closest provider-supported value, and remaps translated geometry hints
such as size-to-aspect-ratio when a fallback provider exposes a different
control surface. Truly unsupported overrides are ignored on a best-effort
basis and reported as warnings in the tool result. Hard capability limits
(such as too many reference inputs) fail before submission. Tool results
report applied settings. If OpenClaw uses a different aspect ratio than you
requested, the result names both ratios. `details.normalization` captures any
requested-to-applied translation.
</Note>

Reference inputs select the runtime mode:

- No reference media -> `generate`
- Any image reference -> `imageToVideo`
- Any video reference -> `videoToVideo`
- Reference audio inputs **do not** change the resolved mode; they apply on
  top of whatever mode the image/video references select, and only work
  with providers that declare `maxInputAudios`.

Mixed image and video references are not a stable shared capability surface.
Prefer one reference type per request.

#### Fallback and typed options

Some capability checks apply at the fallback layer rather than the tool
boundary, so a request that exceeds the primary provider's limits can still
run on a capable fallback:

- Active candidate declaring no `maxInputAudios` (or `0`) is skipped when
  the request contains audio references; next candidate is tried. The same
  guard applies to image and video reference counts against
  `maxInputImages`/`maxInputVideos`.
- Active candidate's `maxDurationSeconds` below the requested `durationSeconds`
  with no declared `supportedDurationSeconds` list -> skipped.
- Request contains `providerOptions` and the active candidate explicitly
  declares a typed `providerOptions` schema -> skipped if supplied keys are
  not in the schema or value types do not match. Providers without a
  declared schema receive options as-is (backward-compatible
  pass-through). A provider can opt out of all provider options by
  declaring an empty schema (`capabilities.providerOptions: {}`), which
  causes the same skip as a type mismatch.

The first skip reason in a request logs at `warn` so operators see when
their primary provider was passed over; subsequent skips log at `debug` to
keep long fallback chains quiet. If every candidate is skipped, the
aggregated error includes the skip reason for each.
If a candidate fails during generation, its provider, model, and error log at
`warn` before the next candidate is tried.

## Actions

| Action     | What it does                                                                                             |
| ---------- | -------------------------------------------------------------------------------------------------------- |
| `generate` | Default. Create a video from the given prompt and optional reference inputs.                             |
| `status`   | Check the state of the in-flight video task for the current session without starting another generation. |
| `list`     | Show available providers, models, and their capabilities.                                                |

Exact retries reuse active or recently completed tasks. Local image, video, and
audio references are loaded before duplicate detection, so replacing a file at
the same path starts new work. Remote reference URLs are passed to the provider
and remain URL-based identities; OpenClaw does not download them to detect changes.

## Model selection

For `video_generate`, OpenClaw resolves the model in this order:

1. **`model` tool parameter** - when set, only this model is tried.
2. **`agents.defaults.mediaModels.video.primary`** from config.
3. **`agents.defaults.mediaModels.video.fallbacks`** in order.
4. **Auto-detection** - only when neither a primary nor fallback model is
   configured, using configured provider defaults. The current default provider
   comes first, then remaining providers in alphabetical order.

If a provider fails, the next candidate is tried automatically. If all
candidates fail, the error includes details from each attempt.

Explicit video model configuration limits fallback to the configured list;
OpenClaw does not append auto-detected providers.

```json5
{
  agents: {
    defaults: {
      mediaModels: {
        video: {
          primary: "google/gemini-omni-1.2-flash",
          fallbacks: ["runway/gen4.5", "qwen/wan2.6-t2v"],
          timeoutMs: 600000, // optional per-tool provider request timeout override
        },
      },
    },
  },
}
```

## Provider notes

<AccordionGroup>
  <Accordion title="Alibaba">
    Uses the DashScope / Model Studio async endpoint. Image-to-video and
    Wan 2.7 reference images accept local files or remote URLs; local images
    are sent as data URIs, up to 20 MB per image before encoding.
    A text-to-video model with exactly one image and no video uses its
    same-generation image-to-video sibling when that model is in the known
    catalog, such as `wan2.6-t2v` to `wan2.6-i2v`. The result reports the
    resolved model. Reference videos and Wan 2.6 reference-to-video images
    still require remote `http(s)` URLs.
  </Accordion>
  <Accordion title="BytePlus plugin">
    Requires the official `@openclaw/byteplus-provider` plugin.
    Provider id: `byteplus`.

    Models: `seedance-1-0-pro-250528` (default),
    `seedance-1-5-pro-251215`.

    Uses the unified `content[]` API. Supports up to 2 input images
    (`first_frame` + `last_frame`). Pass images positionally or set each
    image's `role` explicitly.

    Supported `providerOptions` keys: `seed` (number), `draft` (boolean -
    forces 480p), `camera_fixed` (boolean).

  </Accordion>
  <Accordion title="BytePlus Seedance 1.5 plugin">
    Requires the [`@openclaw/byteplus-modelark`](https://www.npmjs.com/package/@openclaw/byteplus-modelark)
    plugin (external, not bundled). Provider id: `byteplus-seedance15`. Model:
    `seedance-1-5-pro-251215`.

    Uses the unified `content[]` API. Supports at most 2 input images
    (`first_frame` + `last_frame`). All inputs must be remote `https://`
    URLs. Set `role: "first_frame"` / `"last_frame"` on each image, or
    pass images positionally.

    `aspectRatio: "adaptive"` auto-detects ratio from the input image.
    `audio: true` maps to `generate_audio`. `providerOptions.seed`
    (number) is forwarded.

  </Accordion>
  <Accordion title="BytePlus Seedance 2.0">
    Requires the [`@openclaw/byteplus-modelark`](https://www.npmjs.com/package/@openclaw/byteplus-modelark)
    plugin (external, not bundled). Provider id: `byteplus-seedance2`. Models:
    `dreamina-seedance-2-0-260128`,
    `dreamina-seedance-2-0-fast-260128`.

    Uses the unified `content[]` API. Supports up to 9 reference images,
    3 reference videos, and 3 reference audios. All inputs must be remote
    `https://` URLs. Set `role` on each asset - supported values:
    `"first_frame"`, `"last_frame"`, `"reference_image"`,
    `"reference_video"`, `"reference_audio"`.

    `aspectRatio: "adaptive"` auto-detects ratio from the input image.
    `audio: true` maps to `generate_audio`. `providerOptions.seed`
    (number) is forwarded.

  </Accordion>
  <Accordion title="ComfyUI">
    Workflow-driven local or cloud execution. Supports text-to-video and
    image-to-video through the configured graph.
  </Accordion>
  <Accordion title="fal">
    The queue timeout defaults to 20 minutes. Choose a [fal endpoint](/providers/fal#video-generation)
    for your input. Seedance reference-to-video accepts up to 9 images,
    3 videos, and 3 audio references, with 12 files total.
  </Accordion>
  <Accordion title="Google (Gemini Omni Flash)">
    Uses Gemini Omni Flash through the Interactions API and needs a Gemini API
    key on a paid-tier project. Supports one local image. With the default
    `first_frame` role, OpenClaw asks Omni to start from the image, but the
    model decides how to use it; `reference_image` sends it as a guide. Other image roles such as `last_frame`,
    remote image URLs, and video inputs are rejected. Durations run from 3 to 15 seconds. Omni always
    generates audio, so the `audio` toggle is reported as ignored. Retired
    `google/veo-*` models fail before any request is sent. Google stores each
    request, including the prompt and any reference image, as an interaction
    for its [retention period](https://aistudio.google.com/docs/interactions-overview#data-storage-retention).
    Choose `google/gemini-omni-1.2-flash` explicitly per request or in
    `agents.defaults.mediaModels.video`. A Gemini API key alone leaves
    Google out of automatic video selection.
    A custom Google base URL must serve both the Interactions API and the
    Files API; Veo-only endpoints don't work.
  </Accordion>
  <Accordion title="Kie AI">
    Uses Kie's market task API for Kling, Grok Imagine, Wan, Hailuo, and
    Seedance. A single reference image automatically selects the family's
    image-to-video variant. Local images are uploaded through Kie's
    documented base64 upload API. Generation can take several minutes;
    the provider waits up to ten minutes by default. See [Kie AI](/providers/kie)
    for model-specific limits.
  </Accordion>
  <Accordion title="MiniMax">
    Single image reference only. MiniMax accepts `768P` and `1080P`
    resolutions; requests such as `720P` are normalized to the closest
    supported value before submission.
  </Accordion>
  <Accordion title="Novita">
    Uses native Wan 2.6 and Hailuo 2.3 asynchronous routes. One image with a
    `-t2v` model selects that family's `-i2v` route. Both families accept
    local images as data URIs. Wan defaults to silent output; set
    `audio: true` for generated audio. Hailuo supports 1080P only at 6 seconds.
    See [NovitaAI](/providers/novita) for model IDs and provider options.
  </Accordion>
  <Accordion title="OpenRouter">
    Uses OpenRouter's asynchronous `/videos` API. OpenClaw submits the
    job, polls `polling_url`, and downloads either `unsigned_urls` or the
    documented job content endpoint. The bundled `google/veo-3.1-fast` default
    advertises 4/6/8 second durations, `720P`/`1080P` resolutions, and
    `16:9`/`9:16` aspect ratios.
  </Accordion>
  <Accordion title="Qwen">
    Same DashScope backend as Alibaba. Image-to-video and Wan 2.7 image
    references accept local files up to 20 MB before encoding or remote URLs.
    With exactly one image and no video, `wan2.6-t2v` automatically uses
    `wan2.6-i2v` and reports that model in the result. Reference videos and
    Wan 2.6 reference-to-video images require remote `http(s)` URLs.
  </Accordion>
  <Accordion title="Runway">
    Sends small files inline and uses [temporary uploads](/providers/runway#supported-modes-and-models)
    for larger files. Video-to-video requires `runway/aleph2`. Text-only runs
    support `16:9` and `9:16` aspect ratios.
  </Accordion>
  <Accordion title="Together">
    Single first-frame image only with `Wan-AI/wan2.7-i2v`. Wan 2.7 requests
    use 2-10 seconds in OpenClaw. See [Together AI](/providers/together) for
    supported sizes and request parameters.
  </Accordion>
  <Accordion title="Vydra">
    Uses `https://www.vydra.ai/api/v1` directly to avoid auth-dropping
    redirects. `veo3` is text-to-video only; `kling` requires
    a remote image URL.
  </Accordion>
  <Accordion title="xAI">
    The default `grok-imagine-video` model supports text-to-video, single
    first-frame image-to-video, up to 7 `reference_image` inputs through xAI
    `reference_images`, and remote video edit/extend flows. Generation defaults
    to `480P`; single-image image-to-video inherits the source ratio when
    `aspectRatio` is omitted. Video edit/extend inherit the input geometry and
    do not accept aspect-ratio or resolution overrides. Extension accepts 2-10
    seconds.

    `grok-imagine-video-1.5` supports text-to-video or one first-frame image.
    It supports 1-15 seconds and `480P`, `720P`, or `1080P`, defaulting to
    `480P`; a first-frame image fixes the output aspect ratio. The preview
    and dated 1.5 identifiers receive the same validation and are forwarded
    unchanged. Prompt-only generation supports native `1080P`, as documented in
    the [xAI generation guide](https://docs.grok.com/developers/model-capabilities/video/generation)
    (checked December 7, 2026).

  </Accordion>
  <Accordion title="Z.AI">
    CogVideoX-3 supports text or one PNG/JPEG image, including local files up
    to 5 MB sent as data URIs. Durations normalize to 5 or 10 seconds;
    `audio: true` enables sound. Video uses the general API endpoint in the
    configured global or China region, including when chat uses a Coding
    Plan endpoint. See [Z.AI](/providers/zai) for sizes and provider options.
  </Accordion>
</AccordionGroup>

## Provider capability modes

The shared video-generation contract supports mode-specific capabilities
instead of only flat aggregate limits. New provider implementations
should prefer explicit mode blocks:

```typescript
capabilities: {
  generate: {
    maxVideos: 1,
    maxDurationSeconds: 10,
    supportsResolution: true,
  },
  imageToVideo: {
    enabled: true,
    maxVideos: 1,
    maxInputImages: 1,
    supportedImageRoles: ["first_frame"],
    maxInputImagesByModel: { "provider/reference-to-video": 9 },
    maxDurationSeconds: 5,
  },
  videoToVideo: {
    enabled: true,
    maxVideos: 1,
    maxInputVideos: 1,
    maxDurationSeconds: 5,
  },
}
```

Flat aggregate fields such as `maxInputImages` and `maxInputVideos` are
**not** enough to advertise transform-mode support. Providers should
declare `generate`, `imageToVideo`, and `videoToVideo` explicitly so live
tests, contract tests, and the shared `video_generate` tool can validate
mode support from those declarations.

When one model in a provider has wider reference-input support than the
rest, use `maxInputImagesByModel`, `maxInputVideosByModel`, or
`maxInputAudiosByModel` instead of raising the mode-wide limit.

See [provider role capabilities](/plugins/sdk-provider-plugins/media-and-search)
for declarations and adapter-owned combination checks.

## Live tests

Opt-in live coverage for the shared bundled providers:

```bash
OPENCLAW_LIVE_TEST=1 pnpm test:live -- extensions/video-generation-providers.live.test.ts
```

Repo wrapper:

```bash
pnpm test:live:media video
```

This live file uses already-exported provider env vars ahead of stored auth
profiles by default, and runs a release-safe smoke by default:

- `generate` for every non-FAL provider in the sweep.
- One-second lobster prompt.
- Per-provider operation cap from
  `OPENCLAW_LIVE_VIDEO_GENERATION_TIMEOUT_MS` (`180000` by default).

FAL is opt-in because provider-side queue latency can dominate release
time:

```bash
pnpm test:live:media video --video-providers fal
```

Set `OPENCLAW_LIVE_VIDEO_GENERATION_FULL_MODES=1` to also run declared
transform modes the shared sweep can exercise safely with local media:

- `imageToVideo` when `capabilities.imageToVideo.enabled`.
- `videoToVideo` when `capabilities.videoToVideo.enabled` and the
  provider/model accepts buffer-backed local video input in the shared
  sweep.

In the shared sweep, buffer-backed `videoToVideo` runs for `runway` only with
`runway/aleph2`, and for `fal` only with a `reference-to-video` model.

## Configuration

Set the default video-generation model in your OpenClaw config:

```json5
{
  agents: {
    defaults: {
      mediaModels: {
        video: {
          primary: "qwen/wan2.6-t2v",
          fallbacks: ["qwen/wan2.6-r2v-flash"],
        },
      },
    },
  },
}
```

Or via the CLI:

```bash
openclaw config set agents.defaults.mediaModels.video.primary "qwen/wan2.6-t2v"
```

## Related

- [Alibaba Model Studio](/providers/alibaba)
- [BytePlus](/concepts/model-providers#byteplus-international)
- [ComfyUI](/providers/comfy)
- [Configuration reference](/gateway/config-agents#agent-defaults)
- [fal](/providers/fal)
- [Google (Gemini)](/providers/google)
- [Kie AI](/providers/kie)
- [MiniMax](/providers/minimax)
- [Models](/concepts/models)
- [NovitaAI](/providers/novita)
- [OpenRouter](/providers/openrouter)
- [PixVerse](/providers/pixverse)
- [Qwen](/providers/qwen)
- [Runway](/providers/runway)
- [Together AI](/providers/together)
- [Tools overview](/tools)
- [Vydra](/providers/vydra)
- [xAI](/providers/xai)
- [Z.AI](/providers/zai)
- [Media overview](/tools/media-overview) - how the media tools fit together
