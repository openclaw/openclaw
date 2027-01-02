---
summary: "Inbound image/audio/video understanding (optional) with provider + CLI fallbacks"
read_when:
  - Designing or refactoring media understanding
  - Tuning inbound audio/video/image preprocessing
title: "Media understanding"
sidebarTitle: "Media understanding"
---

OpenClaw can turn inbound images, audio, and video into text before the agent replies. It auto-detects local tools or provider keys, or you can configure models.

## How it works

1. For each capability (image, audio, video), OpenClaw selects attachments per the `attachments` policy. The default is the first one only.
2. It tries the eligible models in order. If one errors, times out, or the media exceeds `maxBytes`, it tries the next.
3. On success, the message body becomes an `[Image]`, `[Audio]`, or `[Video]` block, with any caption kept as `User text:`. Audio also sets `{{Transcript}}`, which is used for command parsing when there is no caption.

A described image reaches the reply model as text instead of pixels. Failed, disabled, or unselected images are still delivered natively. Errors never block the reply.

## Config

`tools.media` holds one capability-tagged model list plus per-capability controls:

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

| Key              | Type      | Default                                | Notes                                                                                               |
| ---------------- | --------- | -------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `enabled`        | `boolean` | auto                                   | `false` turns off understanding for this capability                                                 |
| `preferredModel` | `string`  | first compatible entry                 | Prefer `provider/model`, model id, `provider:<id>`, or `cli:command`                                |
| `prompt`         | `string`  | capability default                     | Default prompt                                                                                      |
| `maxChars`       | `number`  | `500` image/video, unset audio         | Output limit                                                                                        |
| `maxBytes`       | `number`  | 10MB image, 20MB audio, 50MB video     | Input limit                                                                                         |
| `timeoutSeconds` | `number`  | `60` image/audio, `120` video          | Request timeout                                                                                     |
| `language`       | `string`  | unset                                  | Audio transcription hint                                                                            |
| `scope`          | object    | unset                                  | Limit by channel, chat type, or source key (for example, only DMs)                                  |
| `attachments`    | object    | `{ mode: "first", maxAttachments: 1 }` | See [Attachment policy](#attachment-policy)                                                         |
| `echoTranscript` | `boolean` | `false`                                | Audio only: send the transcript to the chat before the agent runs; WebChat adds it to the user turn |
| `echoFormat`     | `string`  | `'📝 "{transcript}"'`                  | Audio only: format for the echoed transcript                                                        |

Individual `tools.media.models[]` entries can override prompts, limits, language hints, request settings, and provider options. Capability defaults also apply to auto-detected providers.

For native Ollama image descriptions, including a text-only agent's `view_image` calls, point `tools.media.image.baseUrl` at the server that has the vision model; a `baseUrl` on the exact model entry wins. When the image server differs from the chat server, OpenClaw does not send the chat server's API key or headers. Set headers or `request.auth` alongside the URL: use `mode: "authorization-bearer"` with `token`, or `mode: "header"` with `headerName`, `value`, and an optional `prefix`. Credential values accept a [SecretRef](/gateway/secrets). Named auth on the exact model entry takes precedence and is sent only to vision inference; managed-service readiness keeps its existing bearer and plain headers. Redirects to a different scheme, host, or port do not receive the named credential.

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
  </Tab>
</Tabs>

CLI entries need a nonblank `command`, a nonempty `args` list, and explicit `capabilities`. Attachments are not sent to stdin, so pass them through a template. `openclaw doctor` reports missing commands or args. An incomplete entry is skipped at runtime.

CLI templates:

- `{{AttachmentPath}}`, `{{AttachmentUrl}}`, `{{AttachmentContentType}}`, `{{AttachmentDir}}`, `{{AttachmentIndex}}`
- `{{OutputDir}}` (scratch directory for this run) and `{{OutputBase}}` (scratch file path without extension)
- `{{Prompt}}` (falls back to the built-in prompt), `{{MaxChars}}`, and `{{Language}}` (audio only)
- Deprecated aliases: `{{MediaPath}}`, `{{MediaUrl}}`, `{{MediaType}}`, `{{MediaDir}}`; see [Media legacy projection](/plugins/sdk-migration/compatibility-policy#media-legacy-projection)

An unset placeholder becomes an **empty argument**, not a dropped one. With no language set, `["--language", "{{Language}}"]` runs as `--language ""`, so omit both for transcribers that reject an empty language.

### Provider credentials

Media providers use the same auth as normal model calls: auth profiles, environment variables, then `models.providers.<providerId>.apiKey`. `tools.media.models[]` entries do not accept an inline `apiKey`. See [Tools and custom providers](/gateway/config-tools).

## Rules and behavior

- Audio files under 1024 bytes are skipped as empty or corrupt; the agent gets a placeholder transcript.
- If the primary model supports vision, it receives the original image and no `[Image]` block. The exception is `minimax`, `minimax-cn`, `minimax-portal`, and `minimax-portal-cn`, which always use the `MiniMax-VL-01` media provider.
- Chat Completions models configured with `input: ["text", "image", "video"]` can receive local videos directly when the server supports `video_url` content parts and no separate video model is selected.
- If a Gateway/WebChat primary model is text-only, images are kept as `media://inbound/*` refs that image/PDF tools or an image model can inspect.
- `openclaw infer image describe --file <path> --model <provider/model>` (alias: `openclaw capability image describe`) runs that model directly. Ollama refs such as `ollama/qwen2.5vl:7b` need a matching image-capable entry in `models.providers.ollama.models[]`.

### Auto-detect (default)

When `tools.media.<capability>.enabled` is not `false` and no models are configured, OpenClaw uses the first working option:

1. **Image only:** `agents.defaults.imageModel` primary and fallback refs, unless the reply model supports vision. Prefer `provider/model` refs; a bare ref works only when it matches one configured model.
2. The active reply model, when its provider supports the capability.
3. **Audio only:** audio providers with auth, then local CLIs (`whisper-cli`, `sherpa-onnx-offline`, `parakeet-mlx`, and Python `whisper`, which defaults to the `turbo` model). See [Audio auto-detection](/nodes/audio#auto-detection-default).
4. **Image and video:** providers with auth.

Providers listed under `models.providers` come first, in config order. The rest follow their plugin's declared priority, lowest number first, then alphabetical order. `openclaw capability audio providers` and `openclaw capability video providers` list the providers on this host.

Local CLIs must be on `PATH`; otherwise configure a CLI entry with the full command path. To turn off auto-detection for a capability, set `tools.media.<capability>.enabled: false`.

### Proxy support (audio/video provider calls)

Provider-based **audio** and **video** understanding honors `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, their lowercase forms (which take precedence), and `NO_PROXY`/`no_proxy`. A malformed proxy value logs a warning and falls back to a direct connection. Image understanding does not use these.

## Capabilities

`capabilities` restricts a `models[]` entry to specific media types. A CLI entry without valid tags is skipped; a provider entry without them uses the provider's registered capabilities. Image-capable models in `models.providers.<id>.models[]` can also provide image understanding without a vendor plugin.

## Provider support matrix

Order in these tables is not selection order.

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
| `google-vertex`     | [google](/plugins/reference/google)                       | Included in OpenClaw                                                    | `gemini-2.5-flash`              |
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
| `anthropic`      | [anthropic](/plugins/reference/anthropic)     | Included in OpenClaw                                            | `claude-opus-5-6`        |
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

- Prefer the strongest current-generation model for each capability. Avoid older or weaker media models for tool-enabled agents that handle untrusted input.
- Keep at least one fallback per capability. A local audio CLI helps when provider APIs are unavailable.
- Gemini CLI and Antigravity are not auto-detected. For CLI output handling, see [Audio gotchas](/nodes/audio#gotchas).

## Attachment policy

Per-capability `attachments` controls which attachments are processed:

| Key              | Values                                 | Default   | Effect                                                                                   |
| ---------------- | -------------------------------------- | --------- | ---------------------------------------------------------------------------------------- |
| `mode`           | `"first"`, `"all"`                     | `"first"` | Process one attachment or all; `"all"` labels outputs `[Image 1/2]`, `[Audio 2/2]`, etc. |
| `maxAttachments` | number                                 | `1`       | Maximum number processed                                                                 |
| `prefer`         | `"first"`, `"last"`, `"path"`, `"url"` | unset     | Which candidates to pick first                                                           |

Local attachments must stay within the session's allowed media roots.

### File-attachment extraction

Other inbound documents become a `<file>` block with their extracted text. Markers explain anything missing:

| Marker                                                                               | Meaning                                                                                                                           |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `[Unsupported document format: <mime>. PDF and plain-text attachments can be read.]` | The type cannot be extracted. Non-sandboxed embedded sessions get the local file path and a hint to use the agent's tools instead |
| `[Attachment type not allowed: <mime>]`                                              | Rejected by your `allowedMimes` list                                                                                              |
| `[Attachment could not be read]`                                                     | Read failure                                                                                                                      |
| `[Attachment skipped: URL file sources are disabled]`                                | URL attachment while URL sources are off                                                                                          |
| `[No extractable text]`                                                              | Empty file or no text found                                                                                                       |
| `[PDF content rendered to images]`                                                   | PDF pages were sent as images to a vision-capable reply model                                                                     |
| `[Partial document: ...]`                                                            | A page, text, or image limit cut the document short                                                                               |
| `[<n> more attachments skipped]`                                                     | More than five skip markers in one message                                                                                        |

Images, audio, and video that were not processed also get a marker, except images sent to native vision. With a native harness, only audio gets one. Markers are not saved in the chat history.

## Vision models and image replay cost

Images kept in later requests to a vision-capable model can add input cost; see [Session pruning](/concepts/session-pruning#legacy-image-cleanup). For identification or extraction tasks, replace images with descriptions by adding an image-capable entry, even when the reply model supports vision:

```json5
{
  tools: {
    media: {
      models: [{ provider: "google", model: "gemini-3-flash-preview", capabilities: ["image"] }],
    },
  },
}
```

- Avoid this when the reply model must inspect pixels, such as screenshots, UI review, or visual debugging.
- Only the first image is described unless you raise `tools.media.image.attachments`.
- `tools.media.image.preferredModel` alone does not turn this on. `tools.media.image.enabled: false` disables understanding, not native image delivery.
- A native harness that handles images itself has its own rules.

## Config examples

Model entries are tried in order, so a provider entry can be followed by a CLI fallback:

```json5
{
  tools: {
    media: {
      models: [
        { provider: "openai", model: "gpt-6-astra", capabilities: ["image"] },
        { provider: "openai", model: "gpt-4o-mini-transcribe", capabilities: ["audio"] },
        {
          type: "cli",
          command: "whisper",
          args: ["--model", "base", "{{AttachmentPath}}"],
          capabilities: ["audio"],
        },
        {
          provider: "google",
          model: "gemini-3.1-pro-preview",
          capabilities: ["image", "video", "audio"],
        },
      ],
      audio: { attachments: { mode: "all", maxAttachments: 2 } },
      video: { maxChars: 500 },
    },
  },
}
```

## Status output

When media understanding runs, `/status` includes a summary line:

```
📎 Media: image ok (openai/gpt-6-astra) · audio ok (whisper-cli observed=metal)
```

To inspect local audio selection without transcribing, run:

```bash
openclaw doctor --lint --only core/doctor/local-audio-acceleration --severity-min info
```

<a id="notes" />

## Related

- [Configuration](/gateway/configuration)
- [Image & media support](/nodes/images)
- [Audio and voice notes](/nodes/audio)
- [Camera capture](/nodes/camera)
- [Media playback](/nodes/media-playback)
- [Talk mode](/nodes/talk)
- [Voice wake](/nodes/voicewake)
- [Mistral](/providers/mistral)
- [Media overview](/tools/media-overview)
