---
summary: "Generate videos via video_generate from text, image, or video references across 18 provider backends"
read_when:
  - Generating videos via the agent
  - Configuring video-generation providers and models
  - Understanding the video_generate tool parameters
title: "Video generation"
sidebarTitle: "Video generation"
---

OpenClaw agents generate videos from text prompts, reference images, or existing
videos through `video_generate`.

<Note>
`video_generate` only appears when at least one video-generation provider is
available. If it is missing, set a provider API key (an env var or
`models.providers.<provider>.apiKey`) or configure `agents.defaults.mediaModels.video`.
</Note>

The reference inputs in the call select the mode:

| Mode           | Inputs                       |
| -------------- | ---------------------------- |
| `generate`     | No reference media           |
| `imageToVideo` | One or more reference images |
| `videoToVideo` | One or more reference videos |

Reference audio does not change the mode and works only with providers that
declare `maxInputAudios`. Use one reference type per request; mixing images and
videos is not supported consistently. `video_generate action=list` shows the modes
each provider supports.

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

`video_generate` returns a task id immediately. Generation typically takes 30 seconds
to several minutes. When the video is ready, OpenClaw wakes the same session and the
agent posts it. If the session is inactive or the reply omits the media, OpenClaw sends
the media directly.

While a job is in flight, another `video_generate` call in the same chat returns the
current task status instead of starting a second generation. Outside session-backed agent
runs, the tool generates inline and returns the media path in the same turn.

Videos are saved in OpenClaw-managed media storage. The default cap is 16MB;
`agents.defaults.mediaMaxMb` raises it. If a file is too large to save but the provider also
returned a hosted URL, OpenClaw delivers that URL.

### Task lifecycle

| State       | Meaning                                                        |
| ----------- | -------------------------------------------------------------- |
| `queued`    | Task created, waiting for the provider to accept it.           |
| `running`   | Provider is processing.                                        |
| `succeeded` | Video ready; the agent wakes and posts it to the conversation. |
| `failed`    | Provider error or timeout; the agent wakes with error details. |

Status names the selected provider first, then the one that produced the video.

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

Some providers accept other API key env vars. See the [provider pages](#related).

<a id="capability-matrix" />

Run `video_generate action=list` for available providers, models, and modes. The models it
prints are examples: pass any model id the provider serves as `<provider>/<model id>`.

## Tool parameters

### Required

<ParamField path="prompt" type="string" required>
  Text description of the video to generate. Required for `action: "generate"`.
</ParamField>

### Content inputs

<ParamField path="image" type="string">Single reference image (path or URL).</ParamField>
<ParamField path="images" type="string[]">Multiple reference images (up to 9).</ParamField>
<ParamField path="imageRoles" type="string[]">
Role per position in the combined image list: `first_frame`, `last_frame`, `reference_image`.
</ParamField>
<ParamField path="video" type="string">Single reference video (path or URL).</ParamField>
<ParamField path="videos" type="string[]">Multiple reference videos (up to 4).</ParamField>
<ParamField path="videoRoles" type="string[]">
Role per position in the combined video list: `reference_video`.
</ParamField>
<ParamField path="audioRef" type="string">
Single reference audio (path or URL), for background music or voice reference when the
provider supports it.
</ParamField>
<ParamField path="audioRefs" type="string[]">Multiple reference audios (up to 3).</ParamField>
<ParamField path="audioRoles" type="string[]">
Role per position in the combined audio list: `reference_audio`.
</ParamField>

<Note>
A `*Roles` array must not have more entries than its reference list. Use an empty string to
leave a slot unset. Providers that do not support an image role are skipped, and generation
fails if none support it. Repeat an image to use it as both `first_frame` and `last_frame` for a
looping clip.
</Note>

### Style controls

<ParamField path="aspectRatio" type="string">
  Aspect-ratio hint such as `1:1`, `16:9`, `9:16`, `adaptive`, or a provider-specific value.
  `adaptive` works only with providers that declare it; BytePlus Seedance uses it to match the
  input image.
</ParamField>
<ParamField path="resolution" type="string">Resolution hint such as `360P`, `480P`, `540P`, `720P`, `768P`, `1080P`, `4K`, or a provider-specific value.</ParamField>
<ParamField path="durationSeconds" type="number">
  Target duration in seconds, rounded to the nearest provider-supported value. Must round to a
  positive integer. Omit it for the provider default.
</ParamField>
<ParamField path="size" type="string">Size hint when the provider supports it.</ParamField>
<ParamField path="audio" type="boolean">
  Enable generated audio in the output when supported. Distinct from `audioRef*` (inputs).
</ParamField>
<ParamField path="watermark" type="boolean">Toggle provider watermarking when supported.</ParamField>

### Advanced

<ParamField path="action" type='"generate" | "status" | "list"' default="generate">
  See [Actions](#actions).
</ParamField>
<ParamField path="model" type="string">Provider/model override (e.g. `runway/gen4.5`).</ParamField>
<ParamField path="filename" type="string">Output filename hint.</ParamField>
<ParamField path="timeoutMs" type="number">
  Provider operation timeout in milliseconds. Defaults to
  `agents.defaults.mediaModels.video.timeoutMs`, then the provider default. For Runway and
  Together, an explicit timeout covers submission, polling, and download together; by default,
  polling allows 120 seconds for Runway and 20 minutes for Together.
</ParamField>
<ParamField path="providerOptions" type="object">
  Provider-specific options as a JSON object (e.g. `{"seed": 42, "draft": true}`).
  Run `video_generate action=list` to see what each provider accepts.
</ParamField>

Unsupported settings are normalized where possible, otherwise ignored and reported as warnings
(`details.ignoredOverrides`). `details.normalization` shows requested and applied values. Hard
limits, such as too many reference inputs, fail before submission.

Generated-video downloads block private-network URLs, including redirects. MiniMax
video and music result downloads follow the same rule, with one exception:
`request.allowPrivateNetwork` also allows results served from the configured MiniMax
endpoint's own origin (same scheme, host and port). If your media server uses another private
host or port, serve its files through that endpoint. When a proxy carries the download, the proxy
decides which address a hostname connects to, so block private destinations in the proxy too.

#### Fallback and typed options

A candidate is skipped, and the next one tried, when:

- the request has more reference images, videos, or audio files than its `maxInputImages`, `maxInputVideos`, or `maxInputAudios` allows
- `durationSeconds` exceeds its `maxDurationSeconds` and it declares no `supportedDurationSeconds`
- `providerOptions` has keys or value types outside its declared schema. Providers without a schema receive the options as-is; an empty schema (`capabilities.providerOptions: {}`) opts out of all options

The first skip logs at `warn`. If every candidate is skipped, the error lists each reason.

## Actions

| Action     | What it does                                                                  |
| ---------- | ----------------------------------------------------------------------------- |
| `generate` | Default. Create a video from the prompt and optional reference inputs.        |
| `status`   | Check the session's in-flight video task without starting another generation. |
| `list`     | Show available providers, models, and their capabilities.                     |

An exact retry reuses an active or recently completed task. Replacing a local reference file at the
same path starts new work; changed content behind a remote URL does not.

## Model selection

OpenClaw resolves the model in this order:

1. **`model` tool parameter** - when set, only this model is tried.
2. **`agents.defaults.mediaModels.video.primary`** from config.
3. **`agents.defaults.mediaModels.video.fallbacks`** in order.
4. **Auto-detection** - only when neither a primary nor fallback model is
   configured. The current default provider comes first, then the others
   alphabetically.

If a provider fails, the next candidate is tried. If all fail, the error includes details from
each attempt.

<a id="configuration" />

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
  <Accordion title="Alibaba and Qwen">
    Both use DashScope. Image-to-video and Wan 2.7 reference images accept
    local files (up to 20 MB before encoding) or remote URLs. Reference videos
    and Wan 2.6 reference-to-video images require remote `http(s)` URLs.
    With exactly one image and no video, `wan2.6-t2v` uses `wan2.6-i2v` and the
    result reports that model.
  </Accordion>
  <Accordion title="BytePlus plugin">
    Requires `@openclaw/byteplus-provider`. Provider id: `byteplus`.
    Models: `seedance-1-0-pro-250528` (default), `seedance-1-5-pro-251215`.

    Supports up to 2 input images (`first_frame` + `last_frame`), positional or
    by role. `providerOptions`: `seed` (number), `draft` (boolean, forces 480p),
    `camera_fixed` (boolean).

  </Accordion>
  <Accordion title="BytePlus Seedance 1.5 and 2.0">
    Requires the external [`@openclaw/byteplus-modelark`](https://www.npmjs.com/package/@openclaw/byteplus-modelark)
    plugin. All inputs must be remote `https://` URLs. `audio: true` enables
    generated audio, and `providerOptions.seed` (number) is forwarded.

    - `byteplus-seedance15`, model `seedance-1-5-pro-251215`: up to 2 input images (`first_frame` + `last_frame`).
    - `byteplus-seedance2`, models `dreamina-seedance-2-0-260128` and `dreamina-seedance-2-0-fast-260128`: up to 9 reference images, 3 reference videos, and 3 reference audios. Set a role on each.

  </Accordion>
  <Accordion title="ComfyUI">
    Local or cloud workflows. Supports text-to-video and image-to-video through
    the configured graph.
  </Accordion>
  <Accordion title="fal">
    The queue timeout defaults to 20 minutes. Choose a [fal endpoint](/providers/fal#video-generation)
    for your input. Seedance reference-to-video accepts up to 9 images,
    3 videos, and 3 audio references, with 12 files total.
  </Accordion>
  <Accordion title="Google (Gemini Omni Flash)">
    Needs a Gemini API key on a paid-tier project and explicit selection of
    `google/gemini-omni-1.2-flash`. Durations run from 3 to 15 seconds, and audio
    is always generated.

    Supports one local image: `first_frame` (default) asks Omni to start from it,
    and `reference_image` sends it as a guide. Other image roles, remote image
    URLs, and video inputs are rejected. Retired `google/veo-*` models fail before
    any request is sent. A custom Google base URL must serve both the Interactions
    API and the Files API.

    Google stores each request, including the prompt and any reference image, for
    its [retention period](https://aistudio.google.com/docs/interactions-overview#data-storage-retention).

  </Accordion>
  <Accordion title="Kie AI">
    Kling, Grok Imagine, Wan, Hailuo, and Seedance. A single reference image
    selects the family's image-to-video variant. The provider waits up to ten
    minutes by default. See [Kie AI](/providers/kie) for model limits.
  </Accordion>
  <Accordion title="MiniMax">
    Single image reference only. Other resolutions are normalized to `768P` or
    `1080P`. `minimax` uses an API key; `minimax-portal` uses OAuth.
  </Accordion>
  <Accordion title="Novita">
    Wan 2.6 and Hailuo 2.3. One image with a `-t2v` model selects that family's
    `-i2v` route. Wan output is silent unless `audio: true`. Hailuo supports 1080P
    only at 6 seconds. See [NovitaAI](/providers/novita).
  </Accordion>
  <Accordion title="OpenRouter">
    The default `google/veo-3.1-fast` supports 4/6/8 second durations,
    `720P`/`1080P` resolutions, and `16:9`/`9:16` aspect ratios.
  </Accordion>
  <Accordion title="Runway">
    Sends small files inline and uses [temporary uploads](/providers/runway#supported-modes-and-models)
    for larger files. Video-to-video requires `runway/aleph2`. Text-only runs
    support `16:9` and `9:16` aspect ratios.
  </Accordion>
  <Accordion title="Together">
    Single first-frame image only with `Wan-AI/wan2.7-i2v`. Wan 2.7 requests
    use 2-10 seconds. See [Together AI](/providers/together).
  </Accordion>
  <Accordion title="Vydra">
    `veo3` is text-to-video only; `kling` requires a remote image URL.
  </Accordion>
  <Accordion title="xAI">
    Both models default to `480P`.

    - `grok-imagine-video` (default): text-to-video, one first-frame image, up to 7 images when every role is `reference_image`, and remote video edit/extend. Edit and extend keep the input geometry and reject aspect-ratio and resolution overrides. Extension accepts 2-10 seconds.
    - `grok-imagine-video-1.5`: text-to-video or one first-frame image, 1-15 seconds, `480P`, `720P`, or `1080P`. A first-frame image fixes the output aspect ratio. See the [xAI generation guide](https://docs.grok.com/developers/model-capabilities/video/generation).

  </Accordion>
  <Accordion title="Z.AI">
    CogVideoX-3 supports text or one PNG/JPEG image (local files up to 5 MB).
    Durations normalize to 5 or 10 seconds; `audio: true` enables sound. Video uses
    the general API endpoint, even when chat uses a Coding Plan endpoint. See
    [Z.AI](/providers/zai).
  </Accordion>
</AccordionGroup>

## Provider capability modes

Provider plugins must declare `generate`, `imageToVideo`, and `videoToVideo` explicitly. Flat fields
such as `maxInputImages` alone do not advertise transform support:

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

When one model accepts more reference inputs than the rest, use `maxInputImagesByModel`,
`maxInputVideosByModel`, or `maxInputAudiosByModel`. See
[provider role capabilities](/plugins/sdk-provider-plugins/media-and-search).

## Live tests

```bash
OPENCLAW_LIVE_TEST=1 pnpm test:live -- extensions/video-generation-providers.live.test.ts
pnpm test:live:media video # repo wrapper
pnpm test:live:media video --video-providers fal # fal is opt-in because its queue is slow
```

By default the tests run one `generate` smoke per provider except fal, and provider env vars take
precedence over stored auth profiles. `OPENCLAW_LIVE_VIDEO_GENERATION_TIMEOUT_MS` sets the
per-provider cap (`180000` by default). `OPENCLAW_LIVE_VIDEO_GENERATION_FULL_MODES=1` also runs
declared `imageToVideo` and `videoToVideo` modes that work with local media.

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
