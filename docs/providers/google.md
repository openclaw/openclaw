---
summary: "Google Gemini setup (Gemini API key, Vertex AI, optional CLI runtime, and multimodal tools)"
title: "Google (Gemini)"
read_when:
  - You want to use Google Gemini models with OpenClaw
  - You need Google AI Studio, Vertex AI, or Gemini CLI runtime guidance
---

The Google plugin provides access to Gemini models through Google AI Studio, plus image generation, media understanding (image/audio/video), text-to-speech, and web search via Gemini Grounding.

- Provider: `google`
- Auth: Google AI Ultra plan sign-in, or `GEMINI_API_KEY` / `GOOGLE_API_KEY`
- API: Google Gemini API
- Default model: `google/gemini-4-carbon`
- Managed-cloud provider: `google-vertex` with Google Cloud Application Default Credentials
- Optional runtime: `agentRuntime.id: "google-gemini-cli"` runs an explicitly configured model through the local Gemini CLI
- Default utility model: `google/gemini-3.5-flash-lite` for both plan sign-in and API keys, unless you set [`utilityModel`](/concepts/models).

## Getting started

For most installations, use a Gemini API key. Use `google-vertex` when
the Gateway already runs inside a managed Google Cloud environment.

<Tabs>
  <Tab title="Gemini API key">
    **Recommended for:** standard Gemini API access.

    <Steps>
      <Step title="Get an API key">
        Create a key in [Google AI Studio](https://aistudio.google.com/apikey). Carbon requires a paid API project.
      </Step>
      <Step title="Run onboarding">
        ```bash
        openclaw onboard --auth-choice gemini-api-key
        ```

        Or pass the key directly:

        ```bash
        openclaw onboard --non-interactive --accept-risk --skip-health \
          --mode local \
          --auth-choice gemini-api-key \
          --gemini-api-key "$GEMINI_API_KEY"
        ```
      </Step>
      <Step title="Set a default model">
        ```json5
        {
          agents: {
            defaults: {
              model: { primary: "google/gemini-4-carbon" },
            },
          },
        }
        ```
      </Step>
      <Step title="Verify the model is available">
        ```bash
        openclaw models list --provider google
        ```
      </Step>
    </Steps>

    <Tip>
    `GEMINI_API_KEY` and `GOOGLE_API_KEY` are both accepted. Use whichever you already have configured.
    </Tip>

    With a configured API key, OpenClaw refreshes Google AI Studio's text-model
    catalog from the Gemini `models.list` API. Supported Gemini text models therefore appear in
    `openclaw models list --provider google` without waiting for an OpenClaw
    release. Failed refreshes report the failure and retain the last successful
    inventory, or bundled models before the first success. A successful empty
    response clears discovered models. Vertex uses its separate static catalog.

  </Tab>

  <Tab title="Vertex AI (ADC)">
    Use `google-vertex` for Gemini with Google Cloud project billing and
    Application Default Credentials. Follow the [Google (Vertex AI)
    setup guide](/providers/google-vertex) for gcloud user ADC, service account
    keys, metadata-server credentials, and Gateway environment configuration.
  </Tab>

  <Tab title="Gemini CLI runtime">
    **Advanced use only:** run a standard `google/*` model through an installed
    Gemini CLI while keeping authentication on the supported Gemini API key
    path.

    OpenClaw does not offer new Gemini CLI OAuth or Antigravity OAuth setup.
    [Google ended consumer Gemini CLI Login with Google access on June 18, 2026](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals),
    and the [Antigravity terms](https://antigravity.google/terms) prohibit
    third-party tools from accessing the service through Antigravity OAuth. Use
    a Gemini API key or Vertex AI instead.

    <Steps>
      <Step title="Configure a Gemini API key">
        Complete the API-key setup in the first tab. OpenClaw must have a usable
        `google` API-key profile before the CLI runtime can be selected.
      </Step>
      <Step title="Install Gemini CLI">
        The local `gemini` command must be available on `PATH`.

        ```bash
        # Homebrew
        brew install gemini-cli

        # or npm
        npm install -g @google/gemini-cli
        ```

        OpenClaw supports both Homebrew installs and global npm installs, including
        common Windows/npm layouts.
      </Step>
      <Step title="Select the CLI runtime">
        Keep the standard Google model ref and opt that model into the CLI
        runtime:

        ```json5
        {
          agents: {
            defaults: {
              model: { primary: "google/gemini-3.1-pro-preview" },
              models: {
                "google/gemini-3.1-pro-preview": {
                  agentRuntime: { id: "google-gemini-cli" },
                },
              },
            },
          },
        }
        ```
      </Step>
    </Steps>

    - Runtime: `google-gemini-cli`
    - Auth: selected Gemini API key profile
    - Model refs: `google/*`

    `google-gemini-cli` is the CLI backend the bundled Google plugin registers.
    See [CLI backends](/gateway/cli-backends) for its argv, JSONL dialect, and
    session and compaction behavior, and for the settings shared by every
    registered backend.

    Existing valid Gemini CLI OAuth profiles remain executable for compatibility,
    but OpenClaw cannot create or repair them. If one breaks, replace it with a
    Gemini API key profile.

    `google-gemini-cli/*` refs remain legacy compatibility aliases. New configs
    should use `google/*` model refs plus the explicit runtime selection above.

  </Tab>
</Tabs>

<Note>
`google/gemini-3-pro-preview` was retired on 2026-03-09; use `google/gemini-4-carbon` instead. Re-running Gemini API key setup (`openclaw onboard --auth-choice gemini-api-key` or `openclaw models auth login --provider google --method api-key`) updates the configured primary model to `google/gemini-4-carbon`.
</Note>

## Google AI Ultra plan

You can sign in with your Google Account to use Gemini through your Google AI Ultra plan at no extra cost.
All plan models share one monthly token allowance, with a discount for cache hits.
This allowance is separate from your limits in AI Studio and Antigravity.
The plan and a Gemini API key use the same `google/<model>` refs.

Run `openclaw models auth login --provider google` to sign in.
OpenClaw prefers the plan when both methods are configured.
It doesn't silently switch a plan turn to API-key billing.
To allow crossing billing routes, configure an explicit auth order that includes both accounts.
Image, video, and music generation are not part of the plan: they need a Gemini API key and are billed to it.
Memory embeddings, audio transcription, and video understanding also need a Gemini API key.
OpenClaw selects a compatible key for these operations instead of the plan sign-in.
Image understanding works with a plan model.
Gemini web search and text-to-speech use configured or environment API keys, not saved plan sign-ins.

Monthly allowance exhaustion stops burst retries. Per-minute request limits keep their normal short backoff.
Switching plan models doesn't give you another allowance.
Gemini API-key rate-limit handling is unchanged.

- <a id="sign-in-again-every-week"></a>**Staying signed in:** see [Staying signed in](/providers/google-ai-ultra-plan#staying-signed-in).
- <a id="sign-in-from-another-computer"></a>**Another computer:** see [Signing in from another computer](/providers/google-ai-ultra-plan#signing-in-from-another-computer).
- <a id="sign-out-and-disconnect"></a>**Sign out and disconnect:** see [Sign out or disconnect](/providers/google-ai-ultra-plan#sign-out-or-disconnect).

See the [Google AI Ultra plan guide](/providers/google-ai-ultra-plan) for setup, supported models, and troubleshooting.
Google's guide is at [ai.dev/connect](https://ai.dev/connect).

## Gemini models

Google names current models without the generation number, for example
Gemini Carbon and Gemini Helium. Existing model ids such as
`google/gemini-4-carbon` do not change.

<a id="gemini-4-argon"></a>
<a id="gemini-4-carbon"></a>

### Gemini Carbon

Gemini API key setup selects `google/gemini-4-carbon`. The built-in `gemini` alias
and `google/gemini-4` shorthand also select Carbon. On Vertex AI, use
`google-vertex/gemini-4-carbon` or `google-vertex/gemini-4`.

[Google deprecated Argon](https://ai.google.dev/gemini-api/docs/changelog#12-15-2026)
on December 15, 2026. New Gemini API projects cannot call Argon. Google routes
existing projects' Argon requests to Carbon at Carbon rates. If you pinned
`google/gemini-4-argon`, select Carbon explicitly to match the model serving
your requests.

### Gemini Helium

Select `google/gemini-helium` with an API key or the Google AI Ultra plan.
`google/gemini-4-helium` resolves to the same model. Helium has a 1,048,576-token
context window and up to 65,536 output tokens. It supports implicit caching only.
The catalog lists $1.50 input, $7.50 output, and $0.075 cached input per million tokens.

Helium supports `minimal`, `low`, `medium`, `high` (Google's default), and `xhigh`.
`off` sends `minimal`. Interactions sends `xhigh` directly; GenerateContent and
Vertex AI send `XHIGH` for Gemini thinking-level rows with `thinkingLevelMap: { xhigh: "xhigh" }`, including Helium.

<a id="gemini-4-hydrogen"></a>

### Gemini Hydrogen

`google/gemini-4-hydrogen` has a 1,048,576-token context window shared by input
and output, and up to 65,536 output tokens by default. Google accepts text,
image, video, audio, and PDF input. Thinking levels are low, medium, and high;
The bundled row sends `xhigh` as `high` unless you opt in with `thinkingLevelMap: { xhigh: "xhigh" }`. It supports implicit context caching only.
The catalog prices it at Google's paid-tier rates per million tokens: $1.50 input,
$7.50 output (thinking tokens included), and $0.075 cached input. See
[Google's model documentation](https://ai.google.dev/gemini-api/docs/models/gemini-4-hydrogen)
and [pricing](https://ai.google.dev/gemini-api/docs/pricing#gemini-4-hydrogen).

With a Gemini API key, the catalog prices `google/gemini-4-neon` at $3 input,
$15 output, and $0.15 cached input per million tokens, and
`google/gemini-4-carbon` at $4 input, $20 output, and $0.20 cached input
([pricing](https://ai.google.dev/gemini-api/docs/pricing#gemini-4-neon)).

The bundled catalog also includes the stable `google/gemini-3.8-flash`, with a
1,048,576-token context window and up to 65,536 output tokens. The built-in
`gemini-flash` alias selects this model; `gemini-flash-lite` selects
`google/gemini-3.5-flash-lite`.

From December 1, 2026, Google serves `gemini-2.5-pro` requests with
`gemini-3.8-flash` and `gemini-2.5-flash` requests with `gemini-3.5-flash-lite`,
billed at the new model's rate ([Gemini API changelog](https://ai.google.dev/gemini-api/docs/changelog)).
OpenClaw marks `google/gemini-2.5-pro` and `google/gemini-2.5-flash` as deprecated
but keeps configured refs unchanged; choose a replacement model yourself.

<a id="mid-conversation-instructions" />

## Runtime context

OpenClaw sends runtime context as user-side content on both Interactions and
GenerateContent. Each later request preserves the same content and position,
including tool-result continuations, retries, and later turns.

Interactions keeps `store: false` full-history replay without chaining interaction
IDs. OpenClaw does not promote runtime context to a position-dependent
`system_input` step.

## Capabilities

| Capability             | Supported                     |
| ---------------------- | ----------------------------- |
| Chat completions       | Yes                           |
| Decision models        | Yes (Gemini Decision)         |
| Image generation       | Yes                           |
| Music generation       | Yes                           |
| Text-to-speech         | Yes                           |
| Realtime voice         | Yes (Google Live API)         |
| Image understanding    | Yes                           |
| Audio transcription    | Yes (batch and streaming)     |
| Video understanding    | Yes                           |
| Web search (Grounding) | Yes                           |
| Thinking/reasoning     | Yes (Gemini 2.5+ / Gemini 3+) |
| Gemma 4 models         | Yes                           |

Responses marked `MAX_TOKENS` or `CONTINUATION` reached a generation limit.
OpenClaw preserves their partial content and reports a length-limited result.
Function calls in that partial response remain incomplete instead of becoming
an executable tool-use turn.

The managed Gemini and Vertex transports stop reading when a compatible proxy
sends `data: [DONE]`, release the response body, and ignore later frames. A valid
candidate finish reason is still required for a successful result. First-frame
quota errors participate in API-key rotation. For Gemini's first-response retry,
usage metadata, response IDs, and empty or unspecified finish states do not count
as generated output or disable the existing retry deadline.

## Decision models

With a Gemini API key, choose Gemini Decision 1 or 2 in the
[Decision picker](/concepts/decision-models) or set `decisionModel`:

```json5
{
  agents: { defaults: { decisionModel: "google/gemini-decision-2" } },
}
```

Switching from `google/gemini-decision-1`? [Recheck thresholds](https://ai.google.dev/gemini-api/docs/decisions-api#calibration-migration)
on representative batches. Decision 2 uses the full 0–1 Boolean probability
range and accounts for the spread of ratings in Score confidence.

Both models use the Gemini Developer API only and stay out of chat pickers.
Send text, JSON (as text), or one inline PNG, JPEG, or WebP up to 4 MiB.
Boolean questions need instructions or true/false criteria. Choice and Score
accept 2–255 options and default to asking which fits best. Question keys
must match `[A-Za-z0-9_-]{1,64}`. HTTP 400 limit and safety rejections return
`unsupported-input`. Input costs $0.10 per million tokens. Output is free.

Decision 2 also accepts one inline audio clip, video clip, or PDF up to 4 MiB decoded.
Pass `contractVersion: 2` with state type `audio`, `video`, or `document`.
Use a matching base64 data URI, such as `data:audio/wav;base64,...`,
`data:video/mp4;base64,...`, or `data:application/pdf;base64,...`.
[Supported audio and video formats](https://aistudio.google.com/docs/decisions-api#input)

## Web search

The bundled `gemini` web-search provider uses Gemini Google Search grounding.
Configure a dedicated search key under `plugins.entries.google.config.webSearch`,
or let it reuse `models.providers.google.apiKey` after `GEMINI_API_KEY`:

```json5
{
  plugins: {
    entries: {
      google: {
        config: {
          webSearch: {
            apiKey: "AIza...", // optional if GEMINI_API_KEY or models.providers.google.apiKey is set
            baseUrl: "https://generativelanguage.googleapis.com/v1beta", // falls back to models.providers.google.baseUrl
            model: "gemini-3.6-flash",
          },
        },
      },
    },
  },
}
```

Credential precedence is dedicated `webSearch.apiKey`, then `GEMINI_API_KEY`,
then `models.providers.google.apiKey`. `webSearch.baseUrl` is optional and
exists for operator proxies or compatible Gemini API endpoints; when omitted,
Gemini web search reuses `models.providers.google.baseUrl`. See
[Gemini search](/tools/gemini-search) for the provider-specific tool behavior.

<Tip>
Gemini 3, Gemini 4, and Gemini Helium models use `thinkingLevel` rather than `thinkingBudget`.
OpenClaw maps these models and `gemini-*-latest` alias reasoning controls to
`thinkingLevel` so default/low-latency runs do not send disabled
`thinkingBudget` values.

`/think adaptive` is supported only on Gemini 2.5 (`thinkingBudget: -1`).
Gemini 3, Gemini 4, Gemini Helium, and Gemma 4 use discrete `thinkingLevel`
values and do not offer `adaptive`; `openclaw doctor --fix`
and upgrade/startup migrations rewrite saved `adaptive` settings for those
models to the fixed level they previously ran (`high` on the official AI
Studio Interactions route, or Google's server default on Vertex, Gemini CLI,
and explicit `google-generative-ai` routes: `high` for Neon, Hydrogen,
Helium, Gemini 3 Pro/Flash previews, `gemini-pro-latest`/`gemini-flash-latest`,
and Gemma 4; `minimal` for Gemini 3.1/3.5 Flash-Lite and
`gemini-flash-lite-latest`; `medium` for Carbon, Argon, and Gemini 3.5-3.8
Flash) while keeping `adaptive` intact for Gemini 2.5 and non-Google models.

Gemini Hydrogen and Helium default to `high` across `google`, `google-vertex`,
and `google-gemini-cli`. Gemini Neon, Carbon, and Gemini 3 default to `medium`.
Use `/think medium` or `/think low` to reduce reasoning effort.

Gemini 4 Carbon supports `low`, `medium`, and `high`. OpenClaw maps `minimal` and
`off` to `low`, because thinking cannot be fully disabled on this model.

Gemma 4 models (for example `gemma-4-26b-a4b-it`) support thinking mode. OpenClaw
rewrites `thinkingBudget` to a supported Google `thinkingLevel` for Gemma 4.
Setting thinking to `off` preserves thinking disabled instead of mapping to
`MINIMAL`.

Gemini 2.5 Pro only works in thinking mode and rejects an explicit
`thinkingBudget: 0`. With an explicit `maxTokens`, OpenClaw uses its minimum
thinking budget of 128 when thinking is off. Without an explicit cap, OpenClaw
continues to omit the rejected zero budget.

Google counts thinking inside its output-token limit. For Gemini API and Vertex
requests with a fixed numeric thinking budget, OpenClaw adds that budget to the caller's
`maxTokens`, capped at the model's output limit. Flash with thinking off keeps
the caller's cap unchanged. Thinking levels, adaptive/automatic thinking, and
Interactions requests keep the caller's `maxTokens` cap unchanged. Omitted caps
remain omitted.
</Tip>

## Image generation

The bundled `google` image-generation provider defaults to
`google/gemini-nano-banana-2.1`.

- Also supports `google/gemini-nano-banana-3`, `google/gemini-3.1-flash-image` and `google/gemini-3-pro-image`
- Generate: up to 4 images per request
- Edit mode: enabled, up to 5 input images (up to 14 reference images on Nano Banana 2.1 and 3)
- Geometry controls: `size`, `aspectRatio` (including `1:4`, `4:1`, `1:8`, and `8:1` on Nano Banana 2.1 and 3), and `resolution` (`1K`, `2K`, `4K`)

To use Google as the default image provider:

```json5
{
  agents: {
    defaults: {
      mediaModels: {
        image: {
          primary: "google/gemini-nano-banana-2.1",
        },
      },
    },
  },
}
```

<Note>
See [Image Generation](/tools/image-generation) for shared tool parameters, provider selection, and failover behavior.
</Note>

## Video generation

Select `google/gemini-omni-1.2-flash` for a single request or configure it as a primary model or fallback. A Gemini API key alone never selects Google for video.

| Setting    | Value                                                                                                                                                             |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Access     | Paid Gemini API project ([pricing](https://aistudio.google.com/docs/pricing#gemini-omni-1.2-flash))                                                               |
| Inputs     | Text and optionally one local image. Remote image URLs and video inputs are unsupported.                                                                          |
| Image role | `first_frame` (default) asks Omni to start with the image, without guaranteeing a match. `reference_image` guides style and subject. `last_frame` is unsupported. |
| Options    | `aspectRatio` (`16:9`, `9:16`), `resolution` (`360P`, `720P`, `1080P`, `4K`)                                                                                      |
| Duration   | 3 to 15 seconds, rounded to the nearest supported value. Omni defaults to 10 seconds.                                                                             |
| Audio      | Always generated. OpenClaw reports the `audio` option as ignored.                                                                                                 |

Google stores the prompt and any reference image because URI delivery requires a stored interaction. Review [Google's retention policy](https://aistudio.google.com/docs/interactions-overview#data-storage-retention) before sending private material.

Replace retired `google/veo-*` selections with Omni. OpenClaw rejects them before sending a request. If you set `models.providers.google.baseUrl`, the endpoint must support both Interactions and Files for creation, status checks, and download. Veo-only proxies cannot serve Omni.

To make Omni the primary video model, use this configuration.

```json5
{
  agents: {
    defaults: {
      mediaModels: {
        video: {
          primary: "google/gemini-omni-1.2-flash",
        },
      },
    },
  },
}
```

<Note>
See [Video Generation](/tools/video-generation) for shared tool parameters, provider selection, and failover behavior.
</Note>

## Music generation

The bundled `google` plugin also registers music generation through the shared
`music_generate` tool.

- Default music model: `google/lyria-3-clip-preview`
- Also supports `google/lyria-3-pro-preview` and `google/lyria-4`
- Prompt controls: `lyrics` and `instrumental`
- Output format: `mp3` by default, plus `wav` on `google/lyria-3-pro-preview`
- Reference inputs: up to 10 images for Lyria 3. Use a text prompt for Lyria 4.
- Session-backed runs detach through the shared task/status flow, including `action: "status"`

To use Google as the default music provider:

```json5
{
  agents: {
    defaults: {
      mediaModels: {
        music: {
          primary: "google/lyria-3-clip-preview",
        },
      },
    },
  },
}
```

<Note>
See [Music Generation](/tools/music-generation) for shared tool parameters, provider selection, and failover behavior.
</Note>

## Text-to-speech

The bundled `google` speech provider uses Gemini API TTS. The default model
stays `gemini-3.1-flash-tts-preview`. Set `model` to `gemini-3.8-flash-tts` to
opt in to Gemini 3.8, or `gemini-3.8-flash-lite-tts` for the faster, lower-cost
variant. `gemini-2.5-flash-preview-tts` and `gemini-2.5-pro-preview-tts` remain
available.

- Default voice: `Kore`
- Auth: `tts.providers.google.apiKey`, `models.providers.google.apiKey`, `GEMINI_API_KEY`, or `GOOGLE_API_KEY`
- Output: WAV for regular TTS attachments, Opus for voice-note targets, PCM for Talk/telephony
- Voice-note output: Google PCM is wrapped as WAV and transcoded to 48 kHz Opus with `ffmpeg`

Malformed or oversized successful TTS responses are reported without automatically
submitting another Google synthesis request. Transient network failures, HTTP 5xx
responses, and responses with no audio retain one automatic retry.

OpenClaw sends Gemini 3.8 TTS through the Interactions API
(`POST /v1beta/interactions`) with `store: false`. Google also documents 3.8 on
`generateContent`; Interactions is OpenClaw's routing choice, not a model
requirement. OpenClaw asks for headerless 24 kHz PCM (`audio/l16`) and still
wraps that PCM locally. `audioProfile` and `personaPrompt` are sent as
`speech_metadata.style`, `speakerName` as the structured `speaker` label, and
none of them are spoken as part of the transcript. Momentary 3.8 vocal tags use
angle brackets, such as `<laugh>` or `<short pause>`; sustained delivery such as
whispering belongs in `audioProfile`.

Set `speakers` to exactly two `{ speaker, voice, style? }` entries to cast a
dialogue. Only lines that start with one of those two names followed by a colon
begin a turn (`Puck: Hello` and `Puck:Hello` both count), and the name is not
spoken. Every other line is spoken as part of
the current turn, including ordinary colon-prefixed prose such as
`Budget: 10 dollars` and any unconfigured label such as `Alice: Hi`. Words
before the first label are spoken by that first speaker, not dropped. A
transcript with no configured labels stays on the single-voice path.
Multi-speaker dialogue requires `gemini-3.8-flash-tts` or
`gemini-3.8-flash-lite-tts`.

```text
Puck: Headphones on. <laugh> We opened it.
Kore: It is waiting at the maintainer gate.
```

Gemini 3.1 and 2.5 preview TTS still use `generateContent`. Those models keep
the older behavior: `audioProfile` is prepended to the transcript, and
expressive tags use square brackets such as `[whispers]`. An unknown
`gemini-3.8-*-tts` id is rejected instead of being sent to `generateContent`.

For lowest-latency spoken conversations, use the Google realtime voice provider
backed by the Gemini Live API instead of batch TTS.

To use Google as the default TTS provider:

```json5
{
  tts: {
    auto: "always",
    provider: "google",
    providers: {
      google: {
        model: "gemini-3.8-flash-tts",
        speakerVoice: "Kore",
        audioProfile: "Speak professionally with a calm tone.",
        speakers: [
          { speaker: "Puck", voice: "Puck", style: "bright" },
          { speaker: "Kore", voice: "Kore", style: "whispered" },
        ],
      },
    },
  },
}
```

Gemini API TTS uses natural-language prompting for style control. Set
`audioProfile` for a reusable delivery style. On Gemini 3.8 that style is
`speech_metadata.style` and is not read aloud. On Gemini 3.1 and 2.5 preview
models it is still prepended to the spoken text. Set `speakerName` when the
performance needs a named speaker; 3.8 sends it as the structured
`speech_metadata.speaker` label, never as style text, and the selected voice
stays the single configured voice.

Gemini 3.1 and 2.5 preview TTS accept expressive square-bracket audio tags in
the text, such as `[whispers]` or `[laughs]`. Gemini 3.8 uses angle-bracket
vocal tags such as `<laugh>` instead. To keep tags out of the visible chat reply
while sending them to TTS, put them inside a `[[tts:text]]...[[/tts:text]]`
block:

```text
Here is the clean reply text.

[[tts:text]]<laugh> Here is the spoken version. <short pause> Enjoy.[[/tts:text]]
```

<Note>
A Google Cloud Console API key restricted to the Gemini API is valid for this
provider. This is not the separate Cloud Text-to-Speech API path.
</Note>

## Speech-to-text

For batch transcription, add `{ provider: "google", model: "gemini-transcribe-1", capabilities: ["audio"] }`
to `tools.media.models`. Set `tools.media.audio.language` for language hints.
Keep the default for custom prompts.

[Voice Call streaming](/plugins/voice-call/realtime-and-streaming#streaming-provider-examples)
and Talk use `gemini-transcribe-live-1`. Only confirmed transcripts trigger replies.

## Realtime voice

The bundled `google` plugin registers a realtime voice provider backed by the
Gemini Live API for backend audio bridges such as Voice Call and Google Meet.

Talk and Discord expose Google's prebuilt voices in their voice catalogs. During
an active Talk or Discord call, use `talk_voice` to select a new voice. OpenClaw
reconnects with that voice while preserving the conversation and unfinished agent
work; saved voice defaults stay unchanged. See [Discord voice changes](/channels/discord/voice-follow).

| Setting               | Config path                                                         | Default                                                                               |
| --------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Model                 | `plugins.entries.voice-call.config.realtime.providers.google.model` | `gemini-3.1-flash-live-preview`                                                       |
| Voice                 | `...google.voice`                                                   | `Kore`                                                                                |
| Temperature           | `...google.temperature`                                             | (unset)                                                                               |
| VAD start sensitivity | `...google.startSensitivity`                                        | (unset)                                                                               |
| VAD end sensitivity   | `...google.endSensitivity`                                          | (unset)                                                                               |
| Silence duration      | `...google.silenceDurationMs`                                       | (unset)                                                                               |
| Activity handling     | `...google.activityHandling`                                        | Google default, `start-of-activity-interrupts`                                        |
| Turn coverage         | `...google.turnCoverage`                                            | Google default, `audio-activity-and-all-video`                                        |
| Disable auto VAD      | `...google.automaticActivityDetectionDisabled`                      | `false`                                                                               |
| Session resumption    | `...google.sessionResumption`                                       | `true`                                                                                |
| Context compression   | `...google.contextWindowCompression`                                | `true`                                                                                |
| API key               | `...google.apiKey`                                                  | Falls back to `models.providers.google.apiKey`, `GEMINI_API_KEY`, or `GOOGLE_API_KEY` |

Example Voice Call realtime config:

```json5
{
  plugins: {
    entries: {
      "voice-call": {
        enabled: true,
        config: {
          realtime: {
            enabled: true,
            provider: "google",
            providers: {
              google: {
                model: "gemini-3.1-flash-live-preview",
                speakerVoice: "Kore",
                activityHandling: "start-of-activity-interrupts",
                turnCoverage: "audio-activity-and-all-video",
              },
            },
          },
        },
      },
    },
  },
}
```

<Note>
Google Live API uses bidirectional audio and function calling over a WebSocket.
OpenClaw adapts telephony/Meet bridge audio to Gemini's PCM Live API stream and
keeps tool calls on the shared realtime voice contract. Leave `temperature`
unset unless you need sampling changes; OpenClaw omits non-positive values
because Google Live can return transcripts without audio for `temperature: 0`.
Gemini API transcription is enabled without `languageCodes`; the current Google
SDK rejects language-code hints on this API path.
</Note>

<Note>
Gemini 3.1 Live accepts conversational text through realtime input and uses
sequential function calling. OpenClaw omits the older `NON_BLOCKING`, function
response scheduling, and affective-dialog fields for this model. Prefer
`thinkingLevel`; configured positive `thinkingBudget` values are mapped to the
nearest supported level, while `-1` leaves Google's default in place. See the
[Gemini Live capability comparison](https://ai.google.dev/gemini-api/docs/live-api/capabilities).
</Note>

<Note>
Gemini 3.8 Live (`gemini-3.8-live`) keeps the async function-calling contract and
rejects any thinking config, so OpenClaw sends none for it. Gemini 3.8 Live Extended
Thinking (`gemini-3.8-live-extended-thinking`) requires `NON_BLOCKING` tools, rejects
function response scheduling, and abandons a call after an interim response, so OpenClaw
sends one final result per agent consult without a "working" interim. Configure its
reasoning depth with `thinkingLevel` (`low`, `medium`, or `high`; `minimal` maps to
`low`), or a positive `thinkingBudget` mapped to the nearest level. Spoken filler has its
own utterance boundary while the interaction remains in progress; OpenClaw finalizes that
transcript and audio but keeps the response active until Google reports the interaction
as idle. On this model an explicit stop or barge-in interrupts generation through a short
client-content turn that
tells the model it was interrupted (an empty turn makes it resume). Cancelling the current
generation is reliable, but the silence that follows is best effort: the model may still
resume or start another response, so treat a stop as "stop this reply", not a guarantee of
silence. Other Gemini Live models interrupt only through server-side voice activity
detection. See the
[Gemini 3.8 Live thinking guide](https://ai.google.dev/gemini-api/docs/live-api/thinking).
</Note>

<Note>
Control UI Talk supports Google Live browser sessions with constrained one-use
tokens. In Video Talk, the browser sends bounded JPEG frames directly to
Google Live at the provider's maximum of one frame per second. The
`describe_view` function reports whether that camera stream is active.
Camera frames do not pass through the Gateway. Backend-only realtime voice
providers can also run through the generic Gateway relay transport, which
keeps provider credentials on the Gateway.
</Note>

### Gemini 4 Live: optional proactive video

With a Google API key configured for [Talk](/nodes/talk), select
`gemini-live-1` or `gemini-4-live` for a conversation. To let Gemini speak when it
sees a change, opt in with
`proactiveVideo`:

```json5
{
  talk: {
    realtime: {
      provider: "google",
      model: "gemini-4-live",
      transport: "provider-websocket",
      providers: { google: { proactiveVideo: true } },
    },
  },
}
```

Start Video Talk and enable the camera. The setting does **not** open a camera,
start screen sharing, or override browser permission. Only the existing camera
stream can supply frames; turn the camera off to stop sending them. Gateway
relay, Phone and Meet audio bridges do not send camera frames. Without
`proactiveVideo`, video remains available on demand. Proactive video can increase
usage and requires `turnCoverage` to include all video (the default or
`all-input`). See [Google's proactive video guide](https://aistudio.google.com/docs/live-api/capabilities#proactive-video).

For fast replies, leave `thinkingLevel` unset or use `minimal`. With `low`,
`medium` or `high`, tools are non-blocking and OpenClaw sends one final result
without scheduling or interim consult responses. Spoken progress does not end the
interaction. Both models ignore `thinkingBudget`. The default Google Talk
model remains `gemini-3.1-flash-live-preview`.

### Gemini 4 Live Translate: audio interpreter

To interpret incoming speech into Spanish rather than have an assistant answer
it, select the translation model and start an **audio** Talk session:

```json5
{
  talk: {
    realtime: {
      provider: "google",
      model: "gemini-4-live-translate",
      providers: {
        google: {
          targetLanguageCode: "es",
          echoTargetLanguage: false,
          translationInstruction: "Keep product names untranslated.",
        },
      },
    },
  },
}
```

Use a [supported BCP-47 target language](https://aistudio.google.com/docs/live-api/live-translate#supported-languages).
The default is English (`en`); by default speech already in the target language
produces no audio. Set `echoTargetLanguage: true` to repeat it instead. Leave
`speakerVoice` unset to mirror each speaker, or set a Google preset such as
`Kore` for one voice throughout. Custom voice IDs are not supported. Get each
speaker's consent before streaming their speech or using voice replication.

Translate takes audio only: no camera frames, text, greetings, agent persona or
function calls. `translationInstruction` is optional and applies only at session
setup; use it for a glossary or register, not assistant tasks. Start a new
session to change the target, instruction or voice. On the direct browser path,
the Gateway locks the setup into a single-use v1beta token; the Google key stays
on the Gateway. The audio relay uses the same translation settings.

For maintainer live verification, run
`OPENAI_API_KEY=... GEMINI_API_KEY=... node --import tsx scripts/dev/realtime-talk-live-smoke.ts`.
The smoke also covers OpenAI backend/WebRTC paths; the Google leg mints the same
constrained Live API token shape used by Control UI Talk, opens the browser
WebSocket endpoint, sends the initial setup payload plus a JPEG frame, and
verifies a text response and `describe_view` function roundtrip.
The OpenAI path also performs a synthesized PCM24 speech-to-response audio
roundtrip; pass `--openai-audio-cycles 3` for a short repeated lifecycle soak.

## Advanced configuration

<AccordionGroup>
  <Accordion title="Gemini text interactions (stateless)">
    Gemini text models use the Interactions API by default on the API-key
    `google` provider when the effective base URL is the official Google AI Studio
    endpoint. This covers Flash, Flash-Lite, Pro, the default `google/gemini-4-carbon`,
    `-latest` aliases, and forward-compatible Gemini model IDs. Gemma models keep
    `google-generative-ai` (GenerateContent). Custom proxy URLs default to
    `google-generative-ai`, even when the model comes from the catalog rather than
    a configured model row. Vertex AI, Gemini CLI, image generation, speech, Live,
    embeddings, media understanding, web search, and PDF processing keep their
    existing routes.

    GenerateContent, music, and video SDK clients explicitly use `v1beta` unless
    a configured base URL already includes an API version. Vertex AI keeps `v1`;
    Live and browser-token routes keep their existing versions.

    OpenClaw sends text interactions with `store: false` and relies on implicit caching.
    To force GenerateContent for a Gemini model, for example to keep explicit
    `cachedContent` handles, set its existing `api` override:

    ```json5
    {
      models: {
        mode: "merge",
        providers: {
          google: {
            baseUrl: "https://generativelanguage.googleapis.com/v1beta",
            api: "google-generative-ai",
            models: [
              {
                id: "gemini-3.8-flash",
                name: "Gemini Flash",
                api: "google-generative-ai",
                reasoning: true,
                input: ["text", "image"],
                contextWindow: 1048576,
                maxTokens: 65536,
              },
            ],
          },
        },
      },
      agents: {
        defaults: { model: { primary: "google/gemini-3.8-flash" } },
      },
    }
    ```

    A model-level `api` overrides the provider-level value; either explicit
    setting wins over the endpoint and catalog defaults. To use Interactions on
    another Gemini text model, set `api: "google-interactions"` on that model's
    entry. A compatible proxy can also set it provider-wide.

    Interactions honors the Google provider's managed `request.proxy`,
    `request.tls`, and local-service settings. Requests to the official AI Studio
    endpoint also use the same Gemini API-key rotation as GenerateContent when
    rate limited before streaming starts. Custom endpoints, OAuth credentials,
    and explicit authentication headers do not receive additional Gemini keys.

    Interactions supports tool calling, thinking levels, image and native video
    inputs, and streamed replies. Native video remains available on supported
    Gemini models using the official AI Studio endpoint. Inline video uses
    base64 data; clipping offsets and frame sampling map to Google's
    [video processing settings](https://ai.google.dev/gemini-api/docs/video-understanding#customize-video-processing).
    This transport is stateless: OpenClaw sends `store: false`,
    does not retain a server-side interaction ID, and replays the needed
    conversation context on each request. It relies on implicit caching:
    OpenClaw skips explicit cache creation and ignores configured `cachedContent`
    handles on this route, keeping instructions and tools inline. Select
    `google-generative-ai` when you need explicit Gemini cache handles.

    Interrupted text replies use the normal transient-error retry and failover
    policy. Malformed streaming JSON fails the request instead of silently
    dropping content. Malformed completed tool-call arguments remain rejected.

  </Accordion>

  <Accordion title="Direct Gemini cache reuse">
    For direct Gemini API runs (`api: "google-generative-ai"`), OpenClaw
    passes a configured `cachedContent` handle through to supported Gemini models.
    Gemini 4 Argon supports implicit caching only; do not configure an explicit
    cache handle for it.

    - Configure per-model or global params with either
      `cachedContent` or legacy `cached_content`
    - Params from a more specific scope (model-level over global) always win.
      Within the same scope, if both keys are set, `cached_content` wins.
      Use only one key per scope to avoid surprises.
    - Example value: `cachedContents/prebuilt-context`
    - Gemini cache-hit usage is normalized into OpenClaw `cacheRead` from
      upstream `cachedContentTokenCount`

    ```json5
    {
      agents: {
        defaults: {
          models: {
            "google/gemini-3.8-flash": {
              params: {
                cachedContent: "cachedContents/prebuilt-context",
              },
            },
          },
        },
      },
    }
    ```

  </Accordion>

  <Accordion title="Gemini CLI usage notes">
    The optional `google-gemini-cli` runtime uses Gemini CLI `stream-json`
    output by default and normalizes usage from the final `stats` payload.
    Legacy `--output-format json` overrides still use the JSON parser.

    - Streamed reply text comes from assistant `message` events.
    - For legacy JSON output, reply text comes from the CLI JSON `response` field.
    - Usage falls back to `stats` when the CLI leaves `usage` empty.
    - `stats.cached` is normalized into OpenClaw `cacheRead`.
    - If `stats.input` is missing, OpenClaw derives input tokens from
      `stats.input_tokens - stats.cached`.

  </Accordion>

  <Accordion title="Environment and daemon setup">
    If the Gateway runs as a daemon (launchd/systemd), make sure `GEMINI_API_KEY`
    is available to that process (for example, in `~/.openclaw/.env` or via
    `env.shellEnv`).
  </Accordion>
</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="Model selection" href="/concepts/model-providers" icon="layers">
    Choosing providers, model refs, and failover behavior.
  </Card>
  <Card title="Image generation" href="/tools/image-generation" icon="image">
    Shared image tool parameters and provider selection.
  </Card>
  <Card title="Video generation" href="/tools/video-generation" icon="video">
    Shared video tool parameters and provider selection.
  </Card>
  <Card title="Music generation" href="/tools/music-generation" icon="music">
    Shared music tool parameters and provider selection.
  </Card>
  <Card title="CLI backends" href="/gateway/cli-backends" icon="terminal">
    Gemini CLI backend setup and runtime details.
  </Card>
  <Card title="Voice call plugin" href="/plugins/voice-call" icon="phone">
    Audio bridge that consumes the Gemini Live realtime voice provider.
  </Card>
</CardGroup>
