---
summary: "How inbound audio/voice notes are downloaded, transcribed, and injected into replies"
read_when:
  - Changing audio transcription or media handling
title: "Audio and voice notes"
---

This page covers inbound transcription and voice-note handling. For inline
audio and video players in OpenClaw chat clients, see
[Media playback](/nodes/media-playback).

## What it does

When audio understanding is enabled (or auto-detected), OpenClaw:

1. Locates the first audio attachment (local path or URL) and downloads it if needed.
2. Enforces `maxBytes` before sending to each model entry.
3. Runs the first eligible model entry in order (provider or CLI); if an entry fails or skips (size/timeout), the next entry is tried. An empty transcript for audio without detected speech counts as silence, not a failure.
4. On success, replaces `Body` with an `[Audio]` block and sets `{{Transcript}}`.

When transcription succeeds, `CommandBody`/`RawBody` are also set to the transcript so slash commands still work. With `--verbose`, logs show when transcription runs and when it replaces the body.

For plugin callers, file transcription returns `decision.attachmentProcessing`,
keyed by attachment index: `"completed"` (a CLI or provider completed processing,
including empty output) or `"omitted"` (none completed). Standalone transcription
artifacts such as `context:`, `###`, and `Transcribe the audio.` are treated as
audio without speech.

## Auto-detection (default)

If you have not configured models and `tools.media.audio.enabled` is not `false`, OpenClaw auto-detects in this order and stops at the first working option:

1. **Active reply model**, when its provider supports audio understanding.
2. **Configured provider auth** — any provider with auth available (a `models.providers.*` entry, an auth profile, or an environment key) whose plugin supports audio transcription. Bundled and installed plugins both count. This is checked before local CLIs, so a configured API key always wins over a local binary on `PATH`.
   The [provider support matrix](/nodes/media-understanding#provider-support-matrix) lists repository plugins, and `openclaw infer audio providers` lists the audio providers configured on this host.
   Order: providers listed under `models.providers` come first, in config order. Other audio providers with auth available follow when their plugin declares an audio auto-detection priority, lowest priority first; ties break alphabetically by provider id. A provider without one, such as ClawRouter, runs only when it is listed under `models.providers` or in `tools.media.models`. To pick a provider yourself, add an audio entry to `tools.media.models`.
3. **Local CLIs** (only if no provider auth resolved). OpenClaw builds an ordered fallback list:
   - `whisper-cli`, before CPU defaults only when an earlier model invocation in the current process observed Metal or CUDA
   - `sherpa-onnx-offline` on its default CPU provider (requires `SHERPA_ONNX_MODEL_DIR` with `tokens.txt`, `encoder.onnx`, `decoder.onnx`, and `joiner.onnx`)
   - `whisper-cli` when Metal/CUDA is only build-capable or the selected backend is otherwise unobserved
   - `parakeet-mlx` on Apple Silicon (MLX-capable; device use remains unobserved)
   - `whisper` (Python CLI; downloads models automatically)

Gemini CLI and Antigravity are not auto-detected for media understanding.

To disable auto-detection, set `tools.media.audio.enabled: false`. To customize, add capability-tagged entries to `tools.media.models`.

<Note>
Binary detection is best-effort across macOS/Linux/Windows. Make sure the CLI is on `PATH` (`~` is expanded), or set an explicit CLI model with a full command path.
</Note>

### Audio transcription providers

<!-- openclaw-plugin-inventory:audio-start -->

<!-- Generated from plugin manifests. Run `pnpm plugins:inventory:gen` to rebuild. -->

These repository plugins serve audio transcription, and availability on your host depends on installation, configuration, and credentials.
Run `openclaw infer audio providers` to see providers on this host.

| Provider id  | Plugin                                      | Availability                                                    | Manifest default model          |
| ------------ | ------------------------------------------- | --------------------------------------------------------------- | ------------------------------- |
| `clawrouter` | [clawrouter](/plugins/reference/clawrouter) | Included in OpenClaw                                            | `gpt-4o-transcribe`             |
| `deepgram`   | [deepgram](/plugins/reference/deepgram)     | Included in OpenClaw                                            | `nova-3`                        |
| `deepinfra`  | [deepinfra](/plugins/reference/deepinfra)   | [Install separately](/plugins/reference/deepinfra#distribution) | `openai/whisper-large-v3-turbo` |
| `elevenlabs` | [elevenlabs](/plugins/reference/elevenlabs) | Included in OpenClaw                                            | `scribe_v2`                     |
| `google`     | [google](/plugins/reference/google)         | Included in OpenClaw                                            | `gemini-3-flash-preview`        |
| `groq`       | [groq](/plugins/reference/groq)             | [Install separately](/plugins/reference/groq#distribution)      | `whisper-large-v3-turbo`        |
| `mistral`    | [mistral](/plugins/reference/mistral)       | [Install separately](/plugins/reference/mistral#distribution)   | `voxtral-mini-latest`           |
| `openai`     | [openai](/plugins/reference/openai)         | Included in OpenClaw                                            | `gpt-transcribe`                |
| `openrouter` | [openrouter](/plugins/reference/openrouter) | Included in OpenClaw                                            | `openai/whisper-large-v3-turbo` |
| `xai`        | [xai](/plugins/reference/xai)               | Included in OpenClaw                                            | Not declared                    |

<!-- openclaw-plugin-inventory:audio-end -->

Inspect the local selection without transcribing audio:

```bash
openclaw capability audio providers
openclaw doctor --lint --only core/doctor/local-audio-acceleration --severity-min info
```

The inventory shows the local fallback winner and its capable, requested, and observed backends. After transcription runs, `/status` reports the backend in the media line. Explicit CLI entries in `tools.media.models` bypass auto-selection; use backend flags such as sherpa `--provider=cuda` or whisper.cpp `--no-gpu`/`--device`.

## OpenAI transcription alongside ChatGPT/Codex OAuth

OpenAI transcription uses `/v1/audio/transcriptions` with the selected API-key
or ChatGPT/Codex OAuth profile. An OAuth login can transcribe when the account
permits it; quota and billing are account-specific. The default model is
`gpt-transcribe`. Custom endpoints and request overrides require an API-key
profile.

To ask GPT-6.3 Astra for a transcript, explicitly choose `openai/gpt-6.3-astra`
with an OpenAI Platform API key, for example:

```bash
openclaw infer audio transcribe --file ./memo.ogg --model openai/gpt-6.3-astra
```

OpenClaw sends the recording inline to `/v1/responses` with `store: false`.
Use WAV, MP3, M4A, OGG, or audio WebM clips of at most 20 minutes. The encoded
data URL must fit in 50 MiB, and your configured audio limits still apply.
Choosing Astra as the chat model alone does not change transcription.

Automatic selection tries the next provider when OpenAI rejects authentication
or configuration before uploading audio. Once a provider has uploaded audio,
upload or HTTP failures are reported without sending the recording to another
provider.

Unless a profile or OAuth auth mode is explicitly selected, an authored OpenAI
provider key takes precedence over ambient OAuth for audio.
To bill audio to an API key while keeping OAuth first for text, create a
dedicated API-key profile and select it only on the audio model entry. This is
optional.

Repeat these steps for every agent that can receive audio. For a single-agent
installation, run them once for that agent.

1. List the agent's OpenAI profiles so you can copy the exact OAuth profile ID:

   ```bash
   openclaw models auth list --agent AGENT_NAME_HERE --provider openai
   ```

2. Create a dedicated API-key profile. This command prompts for the key; paste it
   into the prompt rather than putting it in the command line:

   ```bash
   openclaw models auth paste-api-key --agent AGENT_NAME_HERE --provider openai --profile-id openai:CUSTOM_PROFILE_NAME_HERE
   ```

   Example:

   ```bash
   openclaw models auth paste-api-key --agent smith --provider openai --profile-id openai:audio
   ```

3. Put the OAuth profile first and the audio API-key profile second in the agent's
   OpenAI auth order. Replace the first profile ID with the exact OAuth profile ID
   reported by the list command:

   ```bash
   openclaw models auth order set --agent AGENT_NAME_HERE --provider openai openai:YOUR_OPENAI_ACCOUNT_EMAIL_ADDRESS openai:CUSTOM_PROFILE_NAME_HERE
   ```

   Example:

   ```bash
   openclaw models auth order set --agent smith --provider openai openai:youremailaddress@email.com openai:audio
   ```

4. Configure the OpenAI transcription model and explicitly select the API-key
   profile:

   ```json5
   {
     tools: {
       media: {
         models: [
           {
             provider: "openai",
             model: "gpt-transcribe",
             profile: "openai:audio",
             baseUrl: "https://api.openai.com/v1",
             capabilities: ["audio"],
           },
         ],
         audio: { enabled: true },
       },
     },
   }
   ```

   If you chose a different custom profile name, use that exact profile ID in
   `profile`. You can also substitute `gpt-4o-mini-transcribe` for the model.

`profile` is optional when OpenClaw can select a single compatible API-key
profile, but recommended: it keeps audio routing fixed if another OpenAI API-key
profile is added later. A rate-limited pinned key reports the rate limit instead
of retrying with an environment key.

<Warning>
Do not set `models.providers.openai.apiKey` merely to enable transcription on an
installation that uses ChatGPT/Codex OAuth for normal inference. That setting is
provider-wide rather than scoped to the audio model entry.
</Warning>

## Config examples

### Provider + CLI fallback (OpenAI + Whisper CLI)

```json5
{
  tools: {
    media: {
      models: [
        { provider: "openai", model: "gpt-transcribe", capabilities: ["audio"] },
        {
          type: "cli",
          command: "whisper",
          args: ["--model", "base", "{{AttachmentPath}}"],
          timeoutSeconds: 45,
          capabilities: ["audio"],
        },
      ],
      audio: { enabled: true, preferredModel: "openai/gpt-transcribe" },
    },
  },
}
```

### Provider-only (Deepgram)

```json5
{
  tools: {
    media: {
      models: [{ provider: "deepgram", model: "nova-3", capabilities: ["audio"] }],
      audio: { enabled: true },
    },
  },
}
```

### Provider-only (Mistral Voxtral)

```json5
{
  tools: {
    media: {
      models: [{ provider: "mistral", model: "voxtral-mini-latest", capabilities: ["audio"] }],
      audio: { enabled: true },
    },
  },
}
```

### Provider-only (SenseAudio)

```json5
{
  tools: {
    media: {
      models: [
        {
          provider: "senseaudio",
          model: "senseaudio-asr-pro-1.5-260319",
          capabilities: ["audio"],
        },
      ],
      audio: { enabled: true },
    },
  },
}
```

### Echo transcript to chat (opt-in)

```json5
{
  tools: {
    media: {
      audio: {
        enabled: true,
        echoTranscript: true,
        echoFormat: '📝 "{transcript}"',
      },
    },
  },
}
```

### Google thinking level

Google audio transcription passes these `providerOptions.google` keys to Gemini as `generationConfig.thinkingConfig`. Set them under `tools.media.audio` or on a `tools.media.models[]` entry.

| Key              | Type   | Default       | Notes                                                       |
| ---------------- | ------ | ------------- | ----------------------------------------------------------- |
| `thinkingLevel`  | string | model default | Thinking level, for example `"low"` for faster transcripts. |
| `thinkingBudget` | number | model default | Thinking token budget, for example `0`.                     |

Set one or the other, not both. Gemini rejects a request with both, so OpenClaw refuses that combination, including one key from `tools.media.audio` defaults and the other from the model entry.

```json5
{
  tools: {
    media: {
      models: [
        {
          provider: "google",
          model: "gemini-3-flash-preview",
          capabilities: ["audio"],
          providerOptions: { google: { thinkingLevel: "low" } },
        },
      ],
      audio: { enabled: true },
    },
  },
}
```

## Notes and limits

- Provider auth follows the standard model auth order (auth profiles, env vars, `models.providers.*.apiKey`).
- Groq setup details: [Groq](/providers/groq).
- Deepgram picks up `DEEPGRAM_API_KEY` when `provider: "deepgram"` is used. Setup details: [Deepgram](/providers/deepgram).
- Mistral setup details: [Mistral](/providers/mistral).
- SenseAudio picks up `SENSEAUDIO_API_KEY` when `provider: "senseaudio"` is used. Setup details: [SenseAudio](/providers/senseaudio).
- Audio providers can use defaults under `tools.media.audio` or override `baseUrl`, `headers`, `providerOptions`, and limits on their `tools.media.models[]` entry.
- Leave `tools.media.audio.language` unset for language autodetection. Auto-detected whisper.cpp transcribes as English unless a language is set; set `language: "auto"` to detect the spoken language (English-only `*.en` models stay English). Deepgram batch models default to English; set `providerOptions.deepgram.detect_language: true` to autodetect. Use transcription prompts for context or spelling in the audio's language, not instructions to the agent.
- The built-in audio size cap is 20MB. An entry-level `maxBytes` override can change it; oversize audio is skipped for that model and the next entry is tried.
- Audio files below 1024 bytes are skipped before provider/CLI transcription.
- Default `maxChars` for audio is **unset** (full transcript). Set `tools.media.audio.maxChars` or per-entry `maxChars` to trim output.
- OpenAI auto-detect default is `gpt-transcribe`; set `model: "gpt-4o-mini-transcribe"` for a cheaper/faster option.
- Transcript is available to templates as `{{Transcript}}`.
- `tools.media.audio.echoTranscript` is off by default; `echoFormat` accepts a `{transcript}` placeholder.
- Telegram suppresses duplicate echoes for the same source message for 24 hours.
- For deliverable channels (Telegram, Discord, WhatsApp, …) the echo is sent as an outbound message before agent processing. In WebChat/Control UI and the mobile apps, the formatted transcript is saved as part of the user's own turn, so it stays visible in `chat.history` after reload. An empty `echoFormat` or one without `{transcript}` adds no transcript text.
- CLI stdout is capped at 5MB; keep CLI output concise.
- CLI `args` should use `{{AttachmentPath}}` for the local audio file path. Run `openclaw doctor --fix` to migrate deprecated `{input}` placeholders from older `audio.transcription.command` configs (retired key: `audio.transcription`, replaced by `tools.media.models`). `{{MediaPath}}` remains a deprecated compatibility alias.
- `tools.media.concurrency` bounds media tasks; it is not a GPU scheduler.

Local STT runs one process per request; OpenClaw does not manage a resident whisper.cpp server.

### Proxy environment support

Provider-based audio transcription honors standard outbound proxy env vars:

- `HTTPS_PROXY` / `https_proxy`
- `HTTP_PROXY` / `http_proxy`
- `ALL_PROXY` / `all_proxy`

Lowercase variables take precedence over uppercase; `NO_PROXY`/`no_proxy` entries (hostnames, `*.suffix`, or `host:port`) bypass the proxy. If no proxy env vars are set, direct egress is used. If proxy setup fails (malformed URL), OpenClaw logs a warning and falls back to direct fetch.

## Mention detection in groups

On channels that support audio preflight, OpenClaw transcribes audio **before** checking for mentions when `requireMention: true` is set for a group chat. This lets a captionless voice note pass the mention gate when its transcript contains a configured mention pattern. Channel-specific docs describe transports that require a typed mention instead.

**How it works:**

1. If a voice message has no text body and the group requires mentions, OpenClaw performs a preflight transcription of the first audio attachment.
2. The transcript is checked for mention patterns (for example `@BotName`, emoji triggers).
3. If a mention is found, the message proceeds through the full reply pipeline.

**Fallback behavior:** if preflight transcription fails (timeout, API error, etc.), the message falls back to text-only mention detection so mixed messages (text + audio) are never dropped.

**Opt-out per Telegram group/topic:**

- Set `channels.telegram.groups.<chatId>.disableAudioPreflight: true` to skip preflight transcript mention checks for that group.
- Set `channels.telegram.groups.<chatId>.topics.<threadId>.disableAudioPreflight` to override per-topic (`true` to skip, `false` to force-enable).
- Default is `false` (preflight enabled when mention-gated conditions match).

**Example:** a user sends a voice note saying "Hey @Claude, what's the weather?" in a Telegram group with `requireMention: true`. The voice note is transcribed, the mention is detected, and the agent replies.

## Gotchas

- Scope rules use first-match-wins; `chatType` is normalized to `direct`, `group`, or `channel`.
- Check that your CLI exits 0 and prints plain text; JSON output needs to be massaged via `jq -r .text`.
- Known file-output modes are authoritative: an empty or missing inferred transcript file produces no transcript instead of falling back to CLI progress output.
- For `parakeet-mlx`, use `--output-format txt` (or `all`) with `--output-dir` and the default `{filename}` output template. The upstream `PARAKEET_OUTPUT_FORMAT` and `PARAKEET_OUTPUT_TEMPLATE` environment variables are also honored. OpenClaw reads `<output-dir>/<media-basename>.txt`; the default `srt` format, other formats, and custom output templates continue to use stdout.
- Keep timeouts reasonable (`timeoutSeconds`, default 60s) to avoid blocking the reply queue.
- Preflight transcription only processes the **first** untranscribed audio attachment for mention detection. Other audio attachments follow the configured `attachments` policy in the main media-understanding phase.

## Related

- [Media playback](/nodes/media-playback)
- [Media understanding](/nodes/media-understanding)
- [Talk mode](/nodes/talk)
- [Voice wake](/nodes/voicewake)
- [Media overview](/tools/media-overview) — how the media tools fit together
