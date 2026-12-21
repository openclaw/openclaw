---
summary: "Google Gemini setup (Gemini API key, Vertex AI, optional CLI runtime, and multimodal tools)"
title: "Google (Gemini)"
read_when:
  - You want to use Google Gemini models with OpenClaw
  - You need Google AI Studio, Vertex AI, or Gemini CLI runtime guidance
---

The Google plugin provides Gemini models through Google AI Studio, plus image,
video, and music generation, media understanding, text-to-speech, realtime voice,
and web search via Gemini Grounding.

| Property         | Value                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------- |
| Provider         | `google`                                                                                    |
| Auth             | Google AI Ultra plan sign-in, or `GEMINI_API_KEY` / `GOOGLE_API_KEY`                        |
| API              | Google Gemini API                                                                           |
| Default model    | `google/gemini-4-carbon`                                                                    |
| Utility model    | `google/gemini-3.5-flash-lite` unless you set [`utilityModel`](/concepts/models)            |
| Managed cloud    | `google-vertex` with Application Default Credentials ([setup](/providers/google-vertex))    |
| Optional runtime | `agentRuntime.id: "google-gemini-cli"` runs a configured model through the local Gemini CLI |

## Getting started

<Tabs>
  <Tab title="Gemini API key">
    <Steps>
      <Step title="Get an API key">
        Create a key in [Google AI Studio](https://aistudio.google.com/apikey). Carbon requires a paid API project.
      </Step>
      <Step title="Run onboarding">
        ```bash
        openclaw onboard --auth-choice gemini-api-key
        ```

        Or non-interactively:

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

    `GEMINI_API_KEY` and `GOOGLE_API_KEY` are both accepted. If the Gateway runs as a daemon, make the key available to that process (for example in `~/.openclaw/.env` or via `env.shellEnv`).

    With an API key, OpenClaw refreshes the text-model catalog from Gemini's `models.list` API, so new Gemini models appear without an OpenClaw release. A failed refresh keeps the last successful list.

  </Tab>

  <Tab title="Vertex AI (ADC)">
    Use `google-vertex` for Google Cloud project billing and Application Default Credentials. See [Google (Vertex AI)](/providers/google-vertex).
  </Tab>

  <Tab title="Gemini CLI runtime">
    **Advanced:** run a `google/*` model through an installed Gemini CLI using your Gemini API key profile.

    OpenClaw does not offer Gemini CLI OAuth or Antigravity OAuth setup: [Google ended consumer Gemini CLI Login with Google access](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals), and the [Antigravity terms](https://antigravity.google/terms) prohibit third-party access.

    <Steps>
      <Step title="Configure a Gemini API key">
        Complete the API-key setup first.
      </Step>
      <Step title="Install Gemini CLI">
        ```bash
        brew install gemini-cli
        # or
        npm install -g @google/gemini-cli
        ```

        The `gemini` command must be on `PATH`.
      </Step>
      <Step title="Select the CLI runtime">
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

    See [CLI backends](/gateway/cli-backends) for argv, output parsing, session, and compaction behavior. Existing Gemini CLI OAuth profiles still run but cannot be created or repaired; replace a broken one with an API key profile. `google-gemini-cli/*` refs are legacy aliases; use `google/*` refs with the runtime selection above.

  </Tab>
</Tabs>

`google/gemini-3-pro-preview` is retired; use `google/gemini-4-carbon`. Re-running
API key setup (`openclaw onboard --auth-choice gemini-api-key` or
`openclaw models auth login --provider google --method api-key`) sets the
primary model to `google/gemini-4-carbon`.

## Google AI Ultra plan

You can sign in with your Google Account to use Gemini through your Google AI
Ultra plan, within one monthly token allowance shared by all plan models. The
plan and a Gemini API key use the same `google/<model>` refs. Run
`openclaw models auth login --provider google` to sign in.

OpenClaw prefers the plan when both methods are configured and never moves a
plan request to API-key billing unless your auth order lists both. Image, video,
and music generation, memory embeddings, audio transcription, video
understanding, and text-to-speech need a Gemini API key.

- <a id="sign-in-again-every-week"></a>**Staying signed in:** see [Staying signed in](/providers/google-ai-ultra-plan#staying-signed-in).
- <a id="sign-in-from-another-computer"></a>**Another computer:** see [Signing in from another computer](/providers/google-ai-ultra-plan#signing-in-from-another-computer).
- <a id="sign-out-and-disconnect"></a>**Sign out and disconnect:** see [Sign out or disconnect](/providers/google-ai-ultra-plan#sign-out-or-disconnect).

See the [Google AI Ultra plan guide](/providers/google-ai-ultra-plan) for setup,
models, allowance, and troubleshooting.

## Models

Google names current models without the generation number, for example
Gemini Carbon and Gemini Helium. Existing model ids such as
`google/gemini-4-carbon` do not change.

<a id="gemini-4-argon"></a>
<a id="gemini-4-carbon"></a>

### Gemini Carbon

`google/gemini-4-carbon` is the default. API key setup, the `gemini` alias, and
the `google/gemini-4` shorthand select it; on Vertex AI use
`google-vertex/gemini-4-carbon` or `google-vertex/gemini-4`. It costs $4 input,
$20 output, and $0.20 cached per million tokens.

[Google deprecated Argon](https://ai.google.dev/gemini-api/docs/changelog#12-15-2026)
on December 15, 2026. New projects cannot call it, and Google serves existing
projects' Argon requests with Carbon at Carbon rates. If you pinned
`google/gemini-4-argon`, switch to Carbon.

### Other models

| Model                                              | Notes                                                                                                                                                                                                                                                        |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `google/gemini-helium`                             | Gemini Helium. 1,048,576-token context, 65,536 output tokens; thinking minimal/low/medium/high/xhigh; implicit caching only; $1.50 input, $7.50 output, $0.075 cached per million tokens. `google/gemini-4-helium` selects it                                |
| `google/gemini-4-hydrogen`                         | 1,048,576-token context, 65,536 output tokens; thinking low/medium/high (bundled row sends `xhigh` as high unless opting in with `thinkingLevelMap: { xhigh: "xhigh" }`); implicit caching only; $1.50 input, $7.50 output, $0.075 cached per million tokens |
| `google/gemini-4-neon`                             | $3 input, $15 output, $0.15 cached per million tokens                                                                                                                                                                                                        |
| `google/gemini-3.8-flash`                          | 1,048,576-token context, 65,536 output tokens; alias `gemini-flash`                                                                                                                                                                                          |
| `google/gemini-3.5-flash-lite`                     | Alias `gemini-flash-lite`                                                                                                                                                                                                                                    |
| `google/gemini-2.5-pro`, `google/gemini-2.5-flash` | Deprecated. Google serves them with `gemini-3.8-flash` and `gemini-3.5-flash-lite`, billed at the new rate. Configured refs are not changed                                                                                                                  |

See [Gemini pricing](https://ai.google.dev/gemini-api/docs/pricing).

## Capabilities

| Capability             | Supported                     |
| ---------------------- | ----------------------------- |
| Chat completions       | Yes                           |
| Decision models        | Yes (Gemini Decision)         |
| Image generation       | Yes                           |
| Video generation       | Yes                           |
| Music generation       | Yes                           |
| Text-to-speech         | Yes                           |
| Realtime voice         | Yes (Google Live API)         |
| Image understanding    | Yes                           |
| Audio transcription    | Yes (batch and streaming)     |
| Video understanding    | Yes                           |
| Web search (Grounding) | Yes                           |
| Thinking/reasoning     | Yes (Gemini 2.5+ / Gemini 3+) |
| Gemma 4 models         | Yes                           |

Responses that stop with `MAX_TOKENS` or `CONTINUATION` keep their partial
content and report a length-limited result; incomplete function calls are not run.

<a id="mid-conversation-instructions" />

OpenClaw sends runtime context as user-side content and keeps it in the same
position on later requests.

## Thinking

- Gemini 3, Gemini 4, and Gemini Helium (including `gemini-*-latest` aliases)
  use `thinkingLevel`; Gemini 2.5 uses `thinkingBudget`.
- `/think adaptive` is supported on Gemini 2.5 (`thinkingBudget: -1`, Google's
  dynamic thinking budget). Gemini 3, Gemini 4, Gemini Helium, and Gemma 4 use
  discrete `thinkingLevel` values and do not offer `adaptive`; `openclaw doctor --fix`
  and upgrade/startup migrations rewrite saved `adaptive` settings for those
  models to the fixed level they previously ran (`high` on the official AI
  Studio Interactions route, or Google's server default on Vertex, Gemini CLI,
  and explicit `google-generative-ai` routes: `high` for Neon, Hydrogen,
  Helium, Gemini 3 Pro/Flash previews, `gemini-pro-latest`/`gemini-flash-latest`,
  and Gemma 4; `minimal` for Gemini 3.1/3.5 Flash-Lite and
  `gemini-flash-lite-latest`; `medium` for Carbon, Argon, and Gemini 3.5-3.8
  Flash) while keeping `adaptive` intact for Gemini 2.5 and non-Google models.
- Gemini Hydrogen and Gemini Helium default to `high` across Google providers
  (`google`, `google-vertex`, `google-gemini-cli`); Gemini Neon and Carbon
  default to `medium`. Use `/think medium` or `/think low` to reduce reasoning
  effort.
- Gemini Helium supports `minimal`, `low`, `medium`, `high` (Google's default),
  and `xhigh`; `off` sends `minimal`.
- Only model rows with `thinkingLevelMap: { xhigh: "xhigh" }` (included on the
  bundled `gemini-helium` row; add it to custom `models.providers.*.models` rows
  such as a Vertex `gemini-4-hydrogen` row to opt in) offer `/think xhigh` and
  send `thinkingLevel: XHIGH`; other rows send `HIGH`.
- Gemini Carbon supports `low`, `medium`, and `high`; `minimal` and `off` map
  to `low` because thinking cannot be disabled.
- Gemma 4 models (for example `gemma-4-26b-a4b-it`) map budgets to a supported
  `thinkingLevel`; `off` keeps thinking disabled.
- Gemini 2.5 Pro rejects `thinkingBudget: 0`. With an explicit `maxTokens` and
  thinking off, OpenClaw sends the minimum budget of 128.
- On GenerateContent and Vertex requests with a fixed numeric thinking budget,
  OpenClaw adds the budget to `maxTokens`, capped at the model's output limit,
  because Google counts thinking as output. Thinking levels, adaptive thinking,
  and Interactions requests keep your `maxTokens` unchanged.

See [Thinking](/tools/thinking).

## Decision models

With a Gemini API key, choose Gemini Decision 1 or 2 in the
[Decision picker](/concepts/decision-models) or set `decisionModel`:

```json5
{
  agents: { defaults: { decisionModel: "google/gemini-decision-2" } },
}
```

Switching from `google/gemini-decision-1`? [Recheck thresholds](https://ai.google.dev/gemini-api/docs/decisions-api#calibration-migration)
on representative batches: Decision 2 uses the full 0–1 Boolean probability
range and accounts for rating spread in Score confidence.

Both models stay out of chat model pickers and run only on the Gemini Developer
API, not Vertex AI.

| Rule          | Value                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------ |
| Input         | Text, JSON (sent as text), or one inline PNG, JPEG, or WebP image up to 4 MiB                                |
| Questions     | Boolean, Choice, and Score with 2 to 255 options                                                             |
| Question keys | `[A-Za-z0-9_-]`, up to 64 characters                                                                         |
| Instructions  | Boolean needs instructions or true/false criteria; Choice and Score default to asking which option fits best |
| Rejections    | HTTP 400 limit and safety rejections return `unsupported-input`                                              |
| Price         | $0.10 per million input tokens; no output charge                                                             |

Decision 2 also accepts one inline audio clip, video clip, or PDF up to 4 MiB decoded.
Pass `contractVersion: 2` with state type `audio`, `video`, or `document`.
Use a matching base64 data URI, such as `data:audio/wav;base64,...`,
`data:video/mp4;base64,...`, or `data:application/pdf;base64,...`.
[Supported audio and video formats](https://aistudio.google.com/docs/decisions-api#input)

## Web search

The bundled `gemini` web-search provider uses Google Search grounding:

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

Key precedence: `webSearch.apiKey`, then `GEMINI_API_KEY`, then
`models.providers.google.apiKey`. See [Gemini search](/tools/gemini-search).

## Image generation

| Setting  | Value                                                                                                             |
| -------- | ----------------------------------------------------------------------------------------------------------------- |
| Default  | `google/gemini-nano-banana-2.1`                                                                                   |
| Also     | `google/gemini-nano-banana-3`, `google/gemini-3.1-flash-image`, `google/gemini-3-pro-image`                       |
| Generate | Up to 4 images per request                                                                                        |
| Edit     | Up to 5 input images (14 on Nano Banana 2.1 and 3)                                                                |
| Geometry | `size`, `aspectRatio` (plus `1:4`, `4:1`, `1:8`, `8:1` on Nano Banana 2.1 and 3), `resolution` (`1K`, `2K`, `4K`) |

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

See [Image generation](/tools/image-generation).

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

See [Video generation](/tools/video-generation).

## Music generation

| Setting    | Value                                                    |
| ---------- | -------------------------------------------------------- |
| Default    | `google/lyria-3-clip-preview`                            |
| Also       | `google/lyria-3-pro-preview`, `google/lyria-4`           |
| Prompt     | `lyrics`, `instrumental`                                 |
| Format     | `mp3` by default; `wav` on `google/lyria-3-pro-preview`  |
| References | Up to 10 images on Lyria 3; Lyria 4 takes a text prompt  |
| Status     | Session-backed runs detach; poll with `action: "status"` |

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

See [Music generation](/tools/music-generation).

## Text-to-speech

| Setting       | Value                                                                                                             |
| ------------- | ----------------------------------------------------------------------------------------------------------------- |
| Default model | `gemini-3.1-flash-tts-preview`                                                                                    |
| Other models  | `gemini-3.8-flash-tts`, `gemini-3.8-flash-lite-tts`, `gemini-2.5-flash-preview-tts`, `gemini-2.5-pro-preview-tts` |
| Default voice | `Kore`                                                                                                            |
| Auth          | `tts.providers.google.apiKey`, `models.providers.google.apiKey`, `GEMINI_API_KEY`, or `GOOGLE_API_KEY`            |
| Output        | WAV attachments, 48 kHz Opus voice notes (via `ffmpeg`), PCM for Talk and telephony                               |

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

| Behavior             | Gemini 3.8                                                       | Gemini 3.1 and 2.5 preview            |
| -------------------- | ---------------------------------------------------------------- | ------------------------------------- |
| `audioProfile`       | Style metadata, not spoken                                       | Prepended to the spoken text          |
| `speakerName`        | Structured speaker label, not spoken                             | Prepended to the prompt text          |
| Audio tags           | Angle brackets, such as `<laugh>` or `<short pause>`             | Square brackets, such as `[whispers]` |
| Two-speaker dialogue | `speakers` with exactly two `{ speaker, voice, style? }` entries | Not supported                         |

In a dialogue, only lines starting with a configured name and a colon
(`Puck: Hello` or `Puck:Hello`) begin a turn; other lines belong to the current
speaker, and text before the first label goes to the first speaker:

```text
Puck: Headphones on. <laugh> We opened it.
Kore: It is waiting at the maintainer gate.
```

To keep tags out of the visible reply, put them in a `[[tts:text]]` block:

```text
Here is the clean reply text.

[[tts:text]]<laugh> Here is the spoken version. <short pause> Enjoy.[[/tts:text]]
```

A Google Cloud API key restricted to the Gemini API works; this is not the Cloud
Text-to-Speech API. For low-latency conversations, use realtime voice instead.

## Speech-to-text

For batch transcription, add `{ provider: "google", model: "gemini-transcribe-1", capabilities: ["audio"] }`
to `tools.media.models`. Set `tools.media.audio.language` for language hints.
Keep the default for custom prompts.

[Voice Call streaming](/plugins/voice-call/realtime-and-streaming#streaming-provider-examples)
and Talk use `gemini-transcribe-live-1`. Only confirmed transcripts trigger replies.

## Realtime voice

The Gemini Live API backs realtime voice for Voice Call, Google Meet, Talk, and
Discord. During a Talk or Discord call, `talk_voice` switches to another
prebuilt voice without losing the conversation; see
[Discord voice changes](/channels/discord/voice-follow).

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

Leave `temperature` unset unless you need it; non-positive values are omitted
because Google Live can return transcripts without audio at `0`. Prefer
`thinkingLevel`; a positive `thinkingBudget` maps to the nearest level and `-1`
keeps Google's default.

| Model                               | Notes                                                                                                                                            |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `gemini-3.1-flash-live-preview`     | Default. Sequential function calling                                                                                                             |
| `gemini-3.8-live`                   | Rejects thinking config, so none is sent                                                                                                         |
| `gemini-3.8-live-extended-thinking` | `thinkingLevel` `low`, `medium`, or `high` (`minimal` → `low`). Stop or barge-in interrupts the current reply, but the model may resume speaking |
| `gemini-live-1`, `gemini-4-live`    | Optional proactive video; for fast replies leave `thinkingLevel` unset or `minimal`. Both ignore `thinkingBudget`                                |
| `gemini-live-duplex-1`              | [Browser voice and camera, audio relay calls](/nodes/talk#gemini-live-duplex-1)                                                                  |
| `gemini-4-live-translate`           | Audio interpreter                                                                                                                                |

In Control UI Video Talk, the browser sends up to one JPEG frame per second
directly to Google Live with a single-use token; frames do not pass through the
Gateway, and the `describe_view` function reports whether the camera is active.
Backend-only providers can use the Gateway relay, which keeps credentials on
the Gateway. Maintainers can run the
[Talk live smoke test](/web/control-ui/development#talk-live-smoke-test).

### Gemini 4 Live: optional proactive video

With a Google API key configured for [Talk](/nodes/talk), set `proactiveVideo`
to let Gemini speak when it sees a change:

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

This does not open the camera or override browser permission; it uses the
existing Video Talk camera stream. Gateway relay, Phone, and Meet bridges do not
send camera frames. Proactive video can increase usage and requires
`turnCoverage` to include all video (the default or `all-input`). See
[Google's proactive video guide](https://aistudio.google.com/docs/live-api/capabilities#proactive-video).

### Gemini 4 Live Translate: audio interpreter

Select the translation model and start an **audio** Talk session:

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

| Setting                  | Default                      | Meaning                                                                                                 |
| ------------------------ | ---------------------------- | ------------------------------------------------------------------------------------------------------- |
| `targetLanguageCode`     | `en`                         | [Supported BCP-47 target](https://aistudio.google.com/docs/live-api/live-translate#supported-languages) |
| `echoTargetLanguage`     | `false`                      | Repeat speech already in the target language                                                            |
| `translationInstruction` | (unset)                      | Glossary or register guidance, applied at session setup                                                 |
| `speakerVoice`           | (unset: mirror each speaker) | A Google preset such as `Kore`; custom voice IDs are not supported                                      |

Translate takes audio only: no camera frames, text, greetings, persona, or
function calls. Start a new session to change settings. Get each speaker's
consent before streaming their speech or replicating their voice.

## Advanced configuration

<AccordionGroup>
  <Accordion title="Gemini text interactions (stateless)">
    Gemini text models use the Interactions API by default when the `google` provider points at the official AI Studio endpoint. Gemma models and custom proxy URLs use `google-generative-ai` (GenerateContent). Vertex AI, Gemini CLI, media, speech, Live, embeddings, and web search keep their own routes. GenerateContent, music, and video clients use `v1beta` unless the base URL includes a version; Vertex uses `v1`.

    OpenClaw sends text interactions with `store: false` and relies on implicit caching, so it ignores `cachedContent` handles. To use explicit cache handles, force GenerateContent with `api`:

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

    A model-level `api` overrides the provider-level value, and either wins over defaults. Set `api: "google-interactions"` to use Interactions on another model or provider-wide through a compatible proxy. Interactions honors `request.proxy`, `request.tls`, and local-service settings, and supports tools, thinking levels, image and native video input (with [video processing settings](https://ai.google.dev/gemini-api/docs/video-understanding#customize-video-processing)), and streaming. API-key rotation on rate limits applies only to the official endpoint.

  </Accordion>

  <Accordion title="Direct Gemini cache reuse">
    With `api: "google-generative-ai"`, OpenClaw passes a configured `cachedContent` handle (or legacy `cached_content`) to supported models. Model-level params win over global; within one scope, `cached_content` wins, so set only one. Cache hits are reported as `cacheRead`. Gemini 4 Argon supports implicit caching only.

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
    The `google-gemini-cli` runtime uses Gemini CLI `stream-json` output; a legacy `--output-format json` override uses the JSON `response` field instead. Usage comes from the final `stats` payload: `stats.cached` becomes `cacheRead`, and a missing `stats.input` is derived from `stats.input_tokens - stats.cached`.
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
  <Card title="CLI backends" href="/gateway/cli-backends" icon="terminal">
    Gemini CLI backend setup and runtime details.
  </Card>
  <Card title="Voice call plugin" href="/plugins/voice-call" icon="phone">
    Audio bridge that consumes the Gemini Live realtime voice provider.
  </Card>
</CardGroup>
