---
summary: "Inbound image/audio/video understanding (optional) with provider + CLI fallbacks"
read_when:
  - Designing or refactoring media understanding
  - Tuning inbound audio/video/image preprocessing
title: "Media understanding"
sidebarTitle: "Media understanding"
---

OpenClaw can summarize inbound media (image/audio/video) before the reply pipeline runs, so command parsing and routing work off short text instead of raw bytes. Understanding auto-detects local tools or provider keys, or you can configure explicit models. Successfully described images are passed to the reply as text instead of native images; failed, disabled, or unselected images are still delivered natively, and understanding errors do not block the reply.

## How it works

<Steps>
  <Step title="Collect attachments">
    Collect ordered inbound media facts (`path`, `url`, `contentType`, and `kind`).
  </Step>
  <Step title="Select per capability">
    For each enabled capability (image/audio/video), select attachments per the `attachments` policy (default: first attachment only).
  </Step>
  <Step title="Choose a model">
    Pick the first eligible model entry (size + capability + auth available).
  </Step>
  <Step title="Fall back on failure">
    If a model errors, times out, or the media exceeds `maxBytes`, try the next entry.
  </Step>
  <Step title="Apply on success">
    `Body` becomes an `[Image]`, `[Audio]`, or `[Video]` block. Audio also sets `{{Transcript}}`; command parsing uses caption text when present, otherwise the transcript. Captions are preserved as `User text:` inside the block.
  </Step>
</Steps>

## Config

`tools.media` holds one capability-tagged model list plus small per-capability controls:

```json5
{
  tools: {
    media: {
      concurrency: 2, // max concurrent capability runs (default)
      models: [
        { provider: "openai", model: "gpt-4o-mini-transcribe", capabilities: ["audio"] },
        { provider: "google", model: "gemini-3-flash-preview", capabilities: ["image", "video"] },
      ],
      image: { preferredModel: "google/gemini-3-flash-preview" },
      audio: { enabled: true },
      video: { enabled: true },
    },
  },
}
```

Per-capability (`image`/`audio`/`video`) keys:

| Key              | Type      | Default                                | Notes                                                                                                                                                 |
| ---------------- | --------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`        | `boolean` | auto (`false` disables)                | Set `false` to turn off auto-detect for this capability                                                                                               |
| `preferredModel` | `string`  | first compatible entry                 | Prefer `provider/model`, model id, `provider:<id>`, or `cli:command`                                                                                  |
| `prompt`         | `string`  | capability default                     | Default prompt when an entry does not override it                                                                                                     |
| `maxChars`       | `number`  | `500` image/video, unset audio         | Default output limit                                                                                                                                  |
| `maxBytes`       | `number`  | 10MB image, 20MB audio, 50MB video     | Default input limit                                                                                                                                   |
| `timeoutSeconds` | `number`  | `60` image/audio, `120` video          | Default request timeout                                                                                                                               |
| `language`       | `string`  | unset                                  | Audio transcription hint                                                                                                                              |
| `scope`          | object    | unset                                  | Gate by channel/chat type/source key                                                                                                                  |
| `attachments`    | object    | `{ mode: "first", maxAttachments: 1 }` | Select which matching attachments are processed                                                                                                       |
| `echoTranscript` | `boolean` | `false`                                | Audio only: echo the transcript before agent processing (outbound on deliverable channels; persisted into the WebChat user turn for internal clients) |
| `echoFormat`     | `string`  | `'📝 "{transcript}"'`                  | Audio only: format for the echoed transcript                                                                                                          |

Prompts, limits, language hints, request overrides, and provider options can be set as capability defaults or overridden on individual `tools.media.models[]` entries. Capability defaults also apply to auto-detected providers.

For native Ollama image descriptions, including a text-only agent's `view_image` calls, point `tools.media.image.baseUrl` at the server that has the vision model; a `baseUrl` on the exact vision model entry takes precedence. When the image server differs from the chat server, OpenClaw does not send the chat server's API key or headers. Set headers or `request.auth` with `mode: "authorization-bearer"` for the image server alongside its URL, in the image defaults or on the model entry; model-entry auth overrides image-default auth.

### Model entries

Each `models[]` entry is a **provider** entry (default) or a **CLI** entry:

<Tabs>
  <Tab title="Provider entry">
    ```json5
    {
      type: "provider", // default if omitted
      provider: "openai",
      model: "gpt-6-astra",
      prompt: "Describe the image in <= 500 chars.",
      maxChars: 500,
      maxBytes: 10485760,
      timeoutSeconds: 60,
      capabilities: ["image"],
      profile: "vision-profile",
      preferredProfile: "vision-fallback",
    }
    ```
  </Tab>
  <Tab title="CLI entry">
    ```json5
    {
      type: "cli",
      command: "gemini",
      args: [
        "-m",
        "gemini-3-flash",
        "--allowed-tools",
        "read_file",
        "Read the media at {{AttachmentPath}} and describe it in <= {{MaxChars}} characters.",
      ],
      maxChars: 500,
      maxBytes: 52428800,
      timeoutSeconds: 120,
      capabilities: ["video", "image"],
    }
    ```

    An unset placeholder becomes an **empty argument**, not a dropped one. `{{Language}}` is only set for audio, from the request, the entry's `language`, or `tools.media.audio.language`; with none set, `["--language", "{{Language}}"]` runs as `--language ""`, so omit both for transcribers that reject an empty language. `{{Prompt}}` falls back to the built-in default prompt.

    CLI templates can also use `{{AttachmentUrl}}`, `{{AttachmentContentType}}`, `{{AttachmentDir}}`, `{{AttachmentIndex}}`, `{{OutputDir}}` (scratch dir created for this run), and `{{OutputBase}}` (scratch file base path, no extension). `{{MediaPath}}`, `{{MediaUrl}}`, `{{MediaType}}`, and `{{MediaDir}}` are deprecated aliases; see [Media legacy projection](/plugins/sdk-migration/compatibility-policy#media-legacy-projection).

  </Tab>
</Tabs>

CLI entries need a nonblank `command` and a nonempty `args` list. Pass the attachment through a template such as `{{AttachmentPath}}`; OpenClaw does not feed attachments to CLI stdin. `openclaw doctor` reports missing commands or args with the exact config path. At runtime, an incomplete entry fails without launching and the next model is tried.

Remote attachments are downloaded to temporary files only when a CLI needs a file path, and removed after processing along with CLI scratch directories. If removal fails, a warning names the leftover path. Local attachments are read in place.

### Provider credentials

Provider media understanding uses the same auth resolution as normal model calls: auth profiles, environment variables, then `models.providers.<providerId>.apiKey`. `tools.media.models[]` entries do not accept an inline `apiKey` field.

```json5
{
  models: {
    providers: {
      openai: { apiKey: "<OPENAI_API_KEY>" },
      moonshot: { apiKey: "<MOONSHOT_API_KEY>" },
    },
  },
}
```

See [Tools and custom providers](/gateway/config-tools) for profiles, env vars, and custom base URLs.

## Rules and behavior

- Media exceeding `maxBytes` skips that model and tries the next one.
- Audio files under 1024 bytes are treated as empty/corrupt and skipped before transcription; the agent gets a fixed placeholder transcript instead.
- If the active primary image model already supports vision natively, OpenClaw skips the `[Image]` summary block and passes the original image into the model directly. MiniMax is an exception: `minimax`, `minimax-cn`, `minimax-portal`, and `minimax-portal-cn` always route image understanding through the plugin-owned `MiniMax-VL-01` media provider, even if legacy MiniMax M2.x chat metadata claims image input (only `MiniMax-M3` and later are treated as natively vision-capable).
- Chat Completions models configured with `input: ["text", "image", "video"]` can receive local video attachments directly when the server supports `video_url` content parts. If no separate video-understanding model is selected, OpenClaw hands the clip to that reply model. History replay keeps each clip on its original user turn, and preflight estimates video separately from its base64 text.
- If a Gateway/WebChat primary model is text-only, image attachments are preserved as offloaded `media://inbound/*` refs so image/PDF tools or a configured image model can still inspect them instead of losing the attachment.
- Explicit `openclaw infer image describe --file <path> --model <provider/model>` (alias: `openclaw capability image describe`) runs that image-capable provider/model directly, including Ollama refs such as `ollama/qwen2.5vl:7b` when a matching image-capable model is configured under `models.providers.ollama.models[]`.
- If `<capability>.enabled` is not `false` but no models are configured, OpenClaw tries the active reply model when its provider supports the capability.

### Auto-detect (default)

When `tools.media.<capability>.enabled` is not `false` and no models are configured, OpenClaw tries these in order and stops at the first working option:

<Steps>
  <Step title="Configured image model (image only)">
    `agents.defaults.imageModel` primary/fallback refs, unless the active reply model already supports vision natively. Prefer `provider/model` refs; bare refs are qualified from configured image-capable provider model entries only when the match is unique.
  </Step>
  <Step title="Active reply model">
    The active reply model, when its provider supports the capability.
  </Step>
  <Step title="Provider auth (audio only, before local CLIs)">
    Audio providers with auth available are tried before local CLIs. Providers listed under `models.providers` come first, in config order. Other providers whose plugin declares an audio auto-detection priority follow, lowest priority first; ties break alphabetically by provider id. Bundled and installed plugins both count. `openclaw capability audio providers` lists the audio providers on this host; the [provider support matrix](#provider-support-matrix) lists the bundled ones.
  </Step>
  <Step title="Local CLIs (audio only)">
    Ready local binaries (`whisper-cli`, `sherpa-onnx-offline`, `parakeet-mlx`, and the Python `whisper` CLI, which defaults to the `turbo` model) become an ordered fallback list. See [Audio auto-detection](/nodes/audio#auto-detection-default) for the order and requirements. Explicit CLI entries keep their configured order and flags.

  </Step>
  <Step title="Provider auth (image/video)">
    Providers listed under `models.providers` that support the capability come first, in config order. Other providers whose plugin declares an auto-detection priority for that capability follow, lowest priority first; ties break alphabetically by provider id. Config providers with an image-capable model also qualify. `openclaw capability video providers` lists the video description providers on this host; the [provider support matrix](#provider-support-matrix) lists the bundled image and video providers.

  </Step>
</Steps>

To disable auto-detection for a capability:

```json5
{
  tools: {
    media: {
      audio: {
        enabled: false,
      },
    },
  },
}
```

<Note>
Binary detection is best-effort across macOS/Linux/Windows; put the CLI on `PATH` (`~` is expanded), or set an explicit CLI model entry with a full command path.
</Note>

### Proxy support (audio/video provider calls)

Provider-based **audio** and **video** understanding honors `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, their lowercase forms (which take precedence), and `NO_PROXY`/`no_proxy`. A malformed proxy value logs a warning and falls back to direct fetch. Image understanding does not use this proxy path.

## Capabilities

Set `capabilities` on a `models[]` entry to restrict it to specific media types.
Image-capable models in `models.providers.<id>.models[]` can also register image understanding without a dedicated vendor plugin.

CLI entries require explicit `capabilities`; entries without valid capability tags are skipped. Provider entries without valid explicit tags use their registered capability metadata.

## Provider support matrix

Membership and media types below come from plugin manifests, not automatic selection order.
Plugins whose manifests don't declare media types appear separately.

### Audio

<!-- openclaw-plugin-inventory:audio-start -->

<!-- Generated from plugin manifests. Run `pnpm plugins:inventory:gen` to rebuild. -->

These repository plugins serve audio transcription, and availability on your host depends on installation, configuration, and credentials.
Run `openclaw infer audio providers` to see providers on this host.

| Provider id         | Plugin                                                    | Availability                                                            | Manifest default model          |
| ------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------- |
| `clawrouter`        | [clawrouter](/plugins/reference/clawrouter)               | Included in OpenClaw                                                    | `gpt-4o-transcribe`             |
| `deepgram`          | [deepgram](/plugins/reference/deepgram)                   | Included in OpenClaw                                                    | `nova-3`                        |
| `deepinfra`         | [deepinfra](/plugins/reference/deepinfra)                 | [Install separately](/plugins/reference/deepinfra#distribution)         | `openai/whisper-large-v3-turbo` |
| `elevenlabs`        | [elevenlabs](/plugins/reference/elevenlabs)               | Included in OpenClaw                                                    | `scribe_v2`                     |
| `google`            | [google](/plugins/reference/google)                       | Included in OpenClaw                                                    | `gemini-3-flash-preview`        |
| `groq`              | [groq](/plugins/reference/groq)                           | [Install separately](/plugins/reference/groq#distribution)              | `whisper-large-v3-turbo`        |
| `mistral`           | [mistral](/plugins/reference/mistral)                     | [Install separately](/plugins/reference/mistral#distribution)           | `voxtral-mini-latest`           |
| `openai`            | [openai](/plugins/reference/openai)                       | Included in OpenClaw                                                    | `gpt-transcribe`                |
| `openrouter`        | [openrouter](/plugins/reference/openrouter)               | Included in OpenClaw                                                    | `openai/whisper-large-v3-turbo` |
| `vercel-ai-gateway` | [vercel-ai-gateway](/plugins/reference/vercel-ai-gateway) | [Install separately](/plugins/reference/vercel-ai-gateway#distribution) | `openai/gpt-transcribe`         |
| `xai`               | [xai](/plugins/reference/xai)                             | Included in OpenClaw                                                    | Not declared                    |

<!-- openclaw-plugin-inventory:audio-end -->

### Image

<!-- openclaw-plugin-inventory:image-understanding-start -->

<!-- Generated from plugin manifests. Run `pnpm plugins:inventory:gen` to rebuild. -->

These repository plugins serve image understanding, and availability on your host depends on installation, configuration, and credentials.

| Provider id      | Plugin                                        | Availability                                                    | Manifest default model   |
| ---------------- | --------------------------------------------- | --------------------------------------------------------------- | ------------------------ |
| `anthropic`      | [anthropic](/plugins/reference/anthropic)     | Included in OpenClaw                                            | `claude-opus-5-5`        |
| `codex`          | [codex](/plugins/reference/codex)             | [Install separately](/plugins/reference/codex#distribution)     | `gpt-6-astra`            |
| `deepinfra`      | [deepinfra](/plugins/reference/deepinfra)     | [Install separately](/plugins/reference/deepinfra#distribution) | `moonshotai/Kimi-K2.6`   |
| `google`         | [google](/plugins/reference/google)           | Included in OpenClaw                                            | `gemini-3-flash-preview` |
| `minimax`        | [minimax](/plugins/reference/minimax)         | Included in OpenClaw                                            | `MiniMax-VL-01`          |
| `minimax-portal` | [minimax](/plugins/reference/minimax)         | Included in OpenClaw                                            | `MiniMax-VL-01`          |
| `moonshot`       | [moonshot](/plugins/reference/moonshot)       | [Install separately](/plugins/reference/moonshot#distribution)  | `kimi-k2.6`              |
| `openai`         | [openai](/plugins/reference/openai)           | Included in OpenClaw                                            | `gpt-6-astra`            |
| `opencode`       | [opencode](/plugins/reference/opencode)       | [Install separately](/plugins/reference/opencode#distribution)  | `minimax-m3`             |
| `opencode-go`    | [opencode-go](/plugins/reference/opencode-go) | Included in OpenClaw                                            | `kimi-k2.7-code`         |
| `openrouter`     | [openrouter](/plugins/reference/openrouter)   | Included in OpenClaw                                            | `auto`                   |
| `qwen`           | [qwen](/plugins/reference/qwen)               | [Install separately](/plugins/reference/qwen#distribution)      | `qwen3.6-plus`           |
| `zai`            | [zai](/plugins/reference/zai)                 | [Install separately](/plugins/reference/zai#distribution)       | `glm-4.6v`               |

<!-- openclaw-plugin-inventory:image-understanding-end -->

`openclaw infer image providers` lists image-generation providers, not image-understanding providers.

### Video

<!-- openclaw-plugin-inventory:video-understanding-start -->

<!-- Generated from plugin manifests. Run `pnpm plugins:inventory:gen` to rebuild. -->

These repository plugins serve video understanding, and availability on your host depends on installation, configuration, and credentials.
Run `openclaw infer video providers` to see providers on this host.

| Provider id | Plugin                                  | Availability                                                   | Manifest default model   |
| ----------- | --------------------------------------- | -------------------------------------------------------------- | ------------------------ |
| `google`    | [google](/plugins/reference/google)     | Included in OpenClaw                                           | `gemini-3-flash-preview` |
| `moonshot`  | [moonshot](/plugins/reference/moonshot) | [Install separately](/plugins/reference/moonshot#distribution) | `kimi-k2.6`              |
| `qwen`      | [qwen](/plugins/reference/qwen)         | [Install separately](/plugins/reference/qwen#distribution)     | `qwen3.6-plus`           |

<!-- openclaw-plugin-inventory:video-understanding-end -->

### Media types not declared

<!-- openclaw-plugin-inventory:unspecified-understanding-start -->

<!-- Generated from plugin manifests. Run `pnpm plugins:inventory:gen` to rebuild. -->

These repository plugins serve media understanding without manifest-declared media types, and availability on your host depends on installation, configuration, and credentials.

| Provider id  | Plugin                                      | Availability         |
| ------------ | ------------------------------------------- | -------------------- |
| `llama-cpp`  | [llama-cpp](/plugins/llama-cpp)             | Included in OpenClaw |
| `senseaudio` | [senseaudio](/plugins/reference/senseaudio) | Included in OpenClaw |

<!-- openclaw-plugin-inventory:unspecified-understanding-end -->

## Model selection guidance

- Prefer the strongest current-generation model for each media capability when quality and safety matter.
- For tool-enabled agents handling untrusted inputs, avoid older/weaker media models.
- Keep at least one fallback per capability for availability (quality model + faster/cheaper model).
- Local audio CLI fallbacks help when provider APIs are unavailable. Gemini CLI and Antigravity are not auto-detected. For CLI output handling, see [Audio gotchas](/nodes/audio#gotchas).

## Attachment policy

Per-capability `attachments` controls which attachments are processed:

<ParamField path="mode" type='"first" | "all"' default="first">
  Process only the first selected attachment, or all of them.
</ParamField>
<ParamField path="maxAttachments" type="number" default="1">
  Cap the number processed.
</ParamField>
<ParamField path="prefer" type='"first" | "last" | "path" | "url"'>
  Selection preference among candidate attachments.
</ParamField>

When `mode: "all"`, outputs are labeled `[Image 1/2]`, `[Audio 2/2]`, etc.

Local attachments must stay within the session's allowed media roots. Aliases such as macOS `/tmp` and `/private/tmp` are accepted when the file stays inside those roots.

### File-attachment extraction

- Every inbound document attachment (not routed to image, audio, or video understanding) becomes a model-visible file block. Extracted text goes inside the `<file>` block with `<file>` tags escaped.
- Unsupported files on local disk include the file path and a hint to extract it with the agent's own tools, but only in non-sandboxed embedded sessions. ACP backends, URL-only attachments, and sandboxed sessions get `[Unsupported document format: <mime>. PDF and plain-text attachments can be read.]`.
- Files rejected by an operator-configured `allowedMimes` list get `[Attachment type not allowed: <mime>]` and never include the file path.
- Read failures get `[Attachment could not be read]`.
- URL attachments get `[Attachment skipped: URL file sources are disabled]` when URL file sources are disabled.
- A file with no extractable text, including an empty local text file, gets `[No extractable text]` and does not consume the skip-marker budget.
- At most five skip markers render per message (shared across file and media markers); the rest collapse into `[<n> more attachments skipped]`.
- If a PDF falls back to rendered page images, OpenClaw forwards those images to vision-capable reply models and keeps the placeholder `[PDF content rendered to images]` in the file block.
- If page, text, or image limits make document extraction partial, the file block starts with a `[Partial document: ...]` marker.
- Unhandled image, audio, or video attachments (not selected, disabled, no model, denied by scope, or failed) get a model-visible marker; images handed to native vision do not. With a native harness, only audio markers are added. Markers are not saved in the chat history.

## Vision models and image replay cost

A vision-capable reply model normally receives native images without a separate description pass. Images kept in later requests can add input cost; see [Session pruning](/concepts/session-pruning#legacy-image-cleanup).

For identification or extraction tasks that do not need continued pixel access, an image-capable entry in `tools.media.models[]` opts into image understanding even when the reply model supports vision. Each successfully described image is replaced by its description.

```json5
{
  tools: {
    media: {
      models: [{ provider: "google", model: "gemini-3-flash-preview", capabilities: ["image"] }],
    },
  },
}
```

Tradeoffs and boundaries:

- Selection defaults to the first matching image only. Use the existing `tools.media.image.attachments` policy to select more, with an explicit `maxAttachments` cap. Failed or unselected images can still be delivered natively.
- A successful description replaces that image's pixels on the current reply turn. Avoid this when the reply model needs to inspect pixels directly, such as screenshots, UI review, or visual debugging.
- An explicit image-capable `tools.media.models[]` entry overrides the native-vision skip, subject to the existing enablement, scope, size, and attachment limits. `tools.media.image.preferredModel` alone does not override that skip.
- `tools.media.image.enabled: false` disables image understanding; it does not disable native image delivery.
- A native harness that owns image handling has its own rules; this setting does not control its image replay or billing.

## Config examples

<Tabs>
  <Tab title="Shared models + overrides">
    ```json5
    {
      tools: {
        media: {
          models: [
            { provider: "openai", model: "gpt-6-astra", capabilities: ["image"] },
            {
              provider: "google",
              model: "gemini-3-flash-preview",
              capabilities: ["image", "audio", "video"],
            },
            {
              type: "cli",
              command: "gemini",
              args: [
                "-m",
                "gemini-3-flash",
                "--allowed-tools",
                "read_file",
                "Read the media at {{AttachmentPath}} and describe it in <= {{MaxChars}} characters.",
              ],
              capabilities: ["image", "video"],
            },
          ],
          audio: {
            attachments: { mode: "all", maxAttachments: 2 },
          },
          video: {
            maxChars: 500,
          },
        },
      },
    }
    ```
  </Tab>
  <Tab title="Audio + video only">
    ```json5
    {
      tools: {
        media: {
          models: [
            {
              provider: "openai",
              model: "gpt-4o-mini-transcribe",
              capabilities: ["audio"],
            },
            {
              type: "cli",
              command: "whisper",
              args: ["--model", "base", "{{AttachmentPath}}"],
              capabilities: ["audio"],
            },
            {
              provider: "google",
              model: "gemini-3-flash-preview",
              capabilities: ["video"],
            },
            {
              type: "cli",
              command: "gemini",
              args: [
                "-m",
                "gemini-3-flash",
                "--allowed-tools",
                "read_file",
                "Read the media at {{AttachmentPath}} and describe it in <= {{MaxChars}} characters.",
              ],
              capabilities: ["video"],
            },
          ],
          audio: {
            enabled: true,
          },
          video: {
            enabled: true,
            maxChars: 500,
          },
        },
      },
    }
    ```
  </Tab>
  <Tab title="Image only">
    ```json5
    {
      tools: {
        media: {
          models: [
            { provider: "openai", model: "gpt-6-astra", capabilities: ["image"] },
            { provider: "anthropic", model: "claude-opus-5", capabilities: ["image"] },
            {
              type: "cli",
              command: "gemini",
              args: [
                "-m",
                "gemini-3-flash",
                "--allowed-tools",
                "read_file",
                "Read the media at {{AttachmentPath}} and describe it in <= {{MaxChars}} characters.",
              ],
              capabilities: ["image"],
            },
          ],
          image: {
            enabled: true,
            maxBytes: 10485760,
            maxChars: 500,
          },
        },
      },
    }
    ```
  </Tab>
  <Tab title="Multi-modal single entry">
    ```json5
    {
      tools: {
        media: {
          models: [
            {
              provider: "google",
              model: "gemini-3.1-pro-preview",
              capabilities: ["image", "video", "audio"],
            },
          ],
        },
      },
    }
    ```
  </Tab>
</Tabs>

## Status output

When media understanding runs, `/status` includes a per-capability summary line:

```
📎 Media: image ok (openai/gpt-6-astra) · audio ok (whisper-cli observed=metal)
```

Auto-detected local audio tools report their resolved executable path as the `model`. To inspect audio selection without transcribing, run `openclaw capability audio providers` or:

```bash
openclaw doctor --lint --only core/doctor/local-audio-acceleration --severity-min info
```

## Notes

- Understanding is best-effort. Errors do not block replies.
- Attachments are still passed to models even when understanding is disabled.
- Use `scope` to limit where understanding runs (for example, only DMs).

## Related

- [Configuration](/gateway/configuration)
- [Image & media support](/nodes/images)
- [Audio and voice notes](/nodes/audio)
- [Camera capture](/nodes/camera)
- [Media playback](/nodes/media-playback)
- [Talk mode](/nodes/talk)
- [Voice wake](/nodes/voicewake)
- [Mistral](/providers/mistral) — Voxtral audio transcription, one of the audio-capable providers above
- [Media overview](/tools/media-overview) — how the media tools fit together
