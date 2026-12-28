---
summary: "Transcribe inbound voice notes: automatic selection, provider and CLI setup, limits, and group mentions"
read_when:
  - Changing audio transcription or media handling
title: "Audio and voice notes"
---

This page covers transcription of inbound voice notes. For audio and video players in chat clients, see [Media playback](/nodes/media-playback).

## What it does

When audio understanding is on, OpenClaw transcribes the first audio attachment. It tries the configured models in order until one works. The agent then receives an `[Audio]` block with the transcript, and `{{Transcript}}` is set. You can speak slash commands such as `/help` in a voice note.

**Type session reset commands.** If you say `/new`, `/reset`, or `/reset soft` in a voice note, OpenClaw treats the words as speech and keeps the current session.

For plugin callers, file transcription returns `decision.attachmentProcessing`, keyed by attachment index. The value is `"completed"`, even when the transcript is empty, or `"omitted"`.

## Send the original Ogg voice note

A transcript loses tone and background sound. If your `openai-responses` endpoint accepts Ogg data URLs, you can let a reply model hear channel voice notes. Include `audio` in that model's `input`, run it on the built-in runtime, and set `mediaInput.audio.ogg`:

```json5
{
  models: {
    providers: {
      myprovider: {
        baseUrl: "https://api.example.com/v1",
        api: "openai-responses",
        agentRuntime: { id: "openclaw" },
        models: [
          {
            id: "my-model",
            name: "My model",
            input: ["text", "audio"],
            mediaInput: { audio: { ogg: "original" } },
          },
        ],
      },
    },
  },
}
```

| `mediaInput.audio.ogg` | The reply model gets                |
| ---------------------- | ----------------------------------- |
| not set (default)      | The transcript, as before           |
| `"original"`           | The recording, without a transcript |
| `"with-transcript"`    | The recording and the transcript    |

With `"original"`, OpenClaw skips automatic transcription for an eligible turn. Spoken commands and transcript echo do not work on that turn, and later turns have neither the recording nor its text.

For `"original"`, set `agentRuntime.id` to `"openclaw"` as shown above. If the runtime cannot be confirmed before transcription, OpenClaw keeps the normal transcription path. If the channel already transcribed the note, the reply model receives only that text. For example, Telegram can transcribe an uncaptioned private voice note before selecting the reply model.

It also transcribes as usual when the session is busy, has a model or runtime override, `channels.modelByChannel` is set, a plugin has a `before_model_resolve` hook, the message contains a `/` command, a clip is over the size limit, or the model or a fallback does not use the `openclaw` runtime. If that transcription yields no text, the recording can still be sent.

In both modes:

- A note carrying original audio waits for its own turn instead of joining an active turn as text.
- Only your model config grants it. Catalog or plugin model metadata does not.
- The permission covers Ogg files only. OpenClaw checks the file bytes, so a file labelled Ogg that holds another format, such as WAV, is transcribed and its original is not sent.
- Only the turn that carried the voice note sends it. Later turns do not send it again.
- Only the reply model and account that started the turn receive it. A fallback model or account gets a transcript instead when `"original"` skipped one.
- The audio [attachment policy](/nodes/media-understanding#attachment-policy) chooses which clips are sent.
- Quoted voice notes, `tools.media.audio.enabled: false`, and a denying `scope` send nothing.
- The recording goes only to the configured `baseUrl`, account, and key that were current when the note was accepted. It is not sent if any of them or a configured auth header changes before the request, such as a replaced key under the same provider or profile name. The key must be a static API key: the provider's `apiKey` or a selected `api_key` auth profile. OAuth and token sign-ins never send the original, and accepting a note never refreshes them. Without a configured `baseUrl` and static key, `"original"` keeps the normal transcription path. It does the same when no profile is selected and a stored profile or different environment key could win, unless the provider sets `auth: "api-key"`.
- If a queued note moves to a CLI or plugin runtime and `"original"` skipped its transcript, that runtime receives the transcript.
- When a queued turn starts, OpenClaw checks forwarding permission again. It can withdraw permission, not grant it retroactively. Changing modes does not rerun preprocessing. A note queued as `"original"` can still arrive without a transcript after a switch to `"with-transcript"`.

The original shares the 16 MiB native audio limit of the request with other recordings. It takes its share before older recordings, and a clip that does not fit is not sent.

## Auto-detection (default)

If you have not configured models and `tools.media.audio.enabled` is not `false`, OpenClaw uses the first option that works:

1. **The active reply model**, when its provider supports audio.
2. **A provider with credentials.** Providers listed under `models.providers` come first, in config order. A configured provider always wins over a local CLI.
3. **A local CLI** on `PATH`, in this order. `whisper-cli` moves to the top after it has run on a GPU (Metal or CUDA):
   - `sherpa-onnx-offline`, which needs `SHERPA_ONNX_MODEL_DIR` with `tokens.txt`, `encoder.onnx`, `decoder.onnx`, and `joiner.onnx`
   - `whisper-cli`
   - `parakeet-mlx`, on Apple Silicon
   - `whisper`, the Python CLI, which downloads models automatically

ClawRouter is used only when it is listed under `models.providers` or `tools.media.models`. [Google Vertex AI](/providers/google-vertex#audio-transcription) is never picked automatically; it needs an entry in `tools.media.models` with `capabilities: ["audio"]`. Gemini CLI and Antigravity are not auto-detected.

To choose a provider or CLI yourself, add an entry to `tools.media.models`. To turn off auto-detection, set `tools.media.audio.enabled: false`.

### Audio transcription providers

<!-- openclaw-plugin-inventory:audio-start -->

<!-- Generated from plugin manifests. Run `pnpm plugins:inventory:gen` to rebuild. -->

These repository plugins serve audio transcription, and availability on your host depends on installation, configuration, and credentials.
Run `openclaw infer audio providers` to see providers on this host.

| Provider id     | Plugin                                      | Availability                                                    | Manifest default model          |
| --------------- | ------------------------------------------- | --------------------------------------------------------------- | ------------------------------- |
| `clawrouter`    | [clawrouter](/plugins/reference/clawrouter) | Included in OpenClaw                                            | `gpt-4o-transcribe`             |
| `deepgram`      | [deepgram](/plugins/reference/deepgram)     | Included in OpenClaw                                            | `nova-3`                        |
| `deepinfra`     | [deepinfra](/plugins/reference/deepinfra)   | [Install separately](/plugins/reference/deepinfra#distribution) | `openai/whisper-large-v3-turbo` |
| `elevenlabs`    | [elevenlabs](/plugins/reference/elevenlabs) | Included in OpenClaw                                            | `scribe_v2`                     |
| `google`        | [google](/plugins/reference/google)         | Included in OpenClaw                                            | `gemini-3-flash-preview`        |
| `google-vertex` | [google](/plugins/reference/google)         | Included in OpenClaw                                            | `gemini-2.5-flash`              |
| `groq`          | [groq](/plugins/reference/groq)             | [Install separately](/plugins/reference/groq#distribution)      | `whisper-large-v3-turbo`        |
| `mistral`       | [mistral](/plugins/reference/mistral)       | [Install separately](/plugins/reference/mistral#distribution)   | `voxtral-mini-latest`           |
| `openai`        | [openai](/plugins/reference/openai)         | Included in OpenClaw                                            | `gpt-transcribe`                |
| `openrouter`    | [openrouter](/plugins/reference/openrouter) | Included in OpenClaw                                            | `openai/whisper-large-v3-turbo` |
| `xai`           | [xai](/plugins/reference/xai)               | Included in OpenClaw                                            | Not declared                    |

<!-- openclaw-plugin-inventory:audio-end -->

See which local CLI would be used, without transcribing:

```bash
openclaw capability audio providers
openclaw doctor --lint --only core/doctor/local-audio-acceleration --severity-min info
```

After a transcription, `/status` shows the backend that ran. For a CLI entry in `tools.media.models`, set the backend with its own flags, such as sherpa `--provider=cuda` or whisper.cpp `--no-gpu`.

## OpenAI transcription alongside ChatGPT/Codex OAuth

OpenAI transcription works with an API key or a ChatGPT/Codex login, if the account allows it. Quota and billing depend on the account. The default model is `gpt-transcribe`. Custom endpoints and request overrides need an API key.

To transcribe with GPT-6.3 Astra, name the model. This needs an OpenAI Platform API key:

```bash
openclaw infer audio transcribe --file ./memo.ogg --model openai/gpt-6.3-astra
```

Use WAV, MP3, M4A, OGG, or audio WebM of at most 20 minutes. The encoded recording must fit in 50 MiB. Choosing Astra as the chat model does not change transcription.

If OpenAI rejects the credentials before the audio is uploaded, OpenClaw tries the next provider. After an upload, it reports the failure and does not send the recording to another provider.

An OpenAI key set in config is used for audio before a ChatGPT/Codex login, unless you select a profile. To bill audio to an API key but keep your login for chat, create a separate API-key profile as shown below. In **Settings → Models**, that profile shows **Not checked**, which is normal.

Repeat these steps for every agent that receives audio.

1. List the agent's OpenAI profiles and copy the OAuth profile ID:

   ```bash
   openclaw models auth list --agent AGENT_NAME_HERE --provider openai
   ```

2. Create an API-key profile. Paste the key into the prompt, not on the command line:

   ```bash
   openclaw models auth paste-api-key --agent AGENT_NAME_HERE --provider openai --profile-id openai:CUSTOM_PROFILE_NAME_HERE
   ```

3. Keep only the chat profiles in the agent's OpenAI auth order. Use the OAuth profile ID from step 1:

   ```bash
   openclaw models auth order set --agent AGENT_NAME_HERE --provider openai openai:YOUR_OPENAI_ACCOUNT_EMAIL_ADDRESS
   ```

   If you include the audio profile here, chat can also use it.

4. Select the API-key profile for transcription:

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

   Use your own profile ID in `profile`. If this key reaches its rate limit, OpenClaw reports the limit and does not try another key.

<Warning>
Do not set `models.providers.openai.apiKey` only for transcription if you use ChatGPT/Codex OAuth for chat. That setting applies to the whole provider.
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

## Notes and limits

| Limit or setting               | Default                                       |
| ------------------------------ | --------------------------------------------- |
| Maximum file size (`maxBytes`) | 20MB; a larger file is skipped for that model |
| Minimum file size              | 1024 bytes; smaller files are skipped         |
| `maxChars`                     | Unset (full transcript)                       |
| `timeoutSeconds`               | 60                                            |
| CLI output                     | 5MB                                           |

- **Defaults and overrides:** set defaults under `tools.media.audio`. An entry in `tools.media.models[]` can override `baseUrl`, `headers`, `providerOptions`, and limits.
- **Credentials:** providers use the [normal model credentials](/nodes/media-understanding#provider-credentials). For setup, see [Deepgram](/providers/deepgram), [Groq](/providers/groq), [Mistral](/providers/mistral), and [SenseAudio](/providers/senseaudio).
- **Language:** leave `tools.media.audio.language` unset to detect the language, with two exceptions:
  - Auto-detected whisper.cpp transcribes as English. Set `language: "auto"` to detect it.
  - Deepgram batch models default to English. Set `providerOptions.deepgram.detect_language: true`.
- **Prompt:** use it for context or spelling, in the language of the audio. It is not an instruction to the agent.
- **Echo:** `echoTranscript` is off by default. `echoFormat` needs the `{transcript}` placeholder, or nothing is echoed. Chat apps get the echo as a separate message. WebChat and the mobile apps add it to your own message.
- **CLI file path:** use `{{AttachmentPath}}` in `args`. `{{MediaPath}}` is a deprecated alias. `openclaw doctor --fix` converts old `audio.transcription` settings and `{input}` placeholders.
- **Cheaper OpenAI model:** set `model: "gpt-4o-mini-transcribe"`.

### Proxy environment support

Provider-based transcription uses `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, and `NO_PROXY`. See [Proxy support](/nodes/media-understanding#proxy-support-audio%2Fvideo-provider-calls).

## Mention detection in groups

In a group that requires a mention, OpenClaw transcribes a voice note that has no text before it checks for the mention. Saying "Hey @Claude, what's the weather?" then works, if the transcript matches a configured mention pattern. Only the first audio attachment is checked. Some channels need a typed mention instead; see the channel's page.

To turn this off in Telegram:

- For a group: set `channels.telegram.groups.<chatId>.disableAudioPreflight: true` (default `false`).
- For a topic: set `channels.telegram.groups.<chatId>.topics.<threadId>.disableAudioPreflight`. It overrides the group.

## Gotchas

- In `scope`, the first matching rule wins. `chatType` is `direct`, `group`, or `channel`.
- Your CLI must exit with 0 and print plain text. Convert JSON output, for example with `jq -r .text`.
- If a CLI writes its transcript to a file and that file is empty or missing, there is no transcript. OpenClaw does not use the CLI's progress output instead.
- For `parakeet-mlx`, use `--output-format txt` (or `all`) with `--output-dir` and the default `{filename}` template. `PARAKEET_OUTPUT_FORMAT` and `PARAKEET_OUTPUT_TEMPLATE` also work.
- A long `timeoutSeconds` can delay replies.

## Related

- [Media playback](/nodes/media-playback)
- [Media understanding](/nodes/media-understanding)
- [Talk mode](/nodes/talk)
- [Voice wake](/nodes/voicewake)
- [Media overview](/tools/media-overview) — how the media tools fit together
