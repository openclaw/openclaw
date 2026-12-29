---
summary: "Persona definitions, provider bindings, resolution order, and fallback policy"
title: "Text-to-speech personas"
read_when:
  - You want one stable spoken identity across providers
  - You need the persona and provider resolution order
  - You are choosing a persona fallback policy
---

## Personas

A **persona** is one spoken identity that you can use with several providers. It
names a preferred provider and holds the voice, model, and other settings for each
one.

### Minimal persona

```json5
{
  tts: {
    auto: "always",
    persona: "narrator",
    personas: {
      narrator: {
        label: "Narrator",
        provider: "elevenlabs",
        providers: {
          elevenlabs: {
            speakerVoiceId: "EXAVITQu4vr4xnSDxMaL",
            modelId: "eleven_multilingual_v2",
          },
        },
      },
    },
  },
}
```

### Full persona (provider-specific shaping)

```json5
{
  tts: {
    auto: "always",
    persona: "alfred",
    personas: {
      alfred: {
        label: "Alfred",
        description: "Dry, warm British butler narrator.",
        provider: "google",
        fallbackPolicy: "preserve-persona",
        providers: {
          google: {
            model: "gemini-3.8-flash-tts",
            speakerVoice: "Algieba",
            promptTemplate: "audio-profile-v1",
          },
          openai: { model: "gpt-4o-mini-tts", speakerVoice: "cedar" },
          elevenlabs: {
            speakerVoiceId: "voice_id",
            modelId: "eleven_multilingual_v2",
            seed: 42,
            voiceSettings: {
              stability: 0.65,
              similarityBoost: 0.8,
              style: 0.25,
              useSpeakerBoost: true,
              speed: 0.95,
            },
          },
        },
      },
    },
  },
}
```

### Persona resolution

The active persona is selected in this order:

1. `/tts persona <id>` local preference, if set.
2. `tts.persona`, if set.
3. No persona.

Provider selection runs explicit-first:

1. Direct overrides (CLI, gateway, Talk, allowed TTS directives).
2. `/tts provider <id>` local preference.
3. Active persona's `provider`.
4. `tts.provider`.
5. Registry auto-select.

For each provider attempt, OpenClaw merges configs in this order:

1. `tts.providers.<id>`
2. `tts.personas.<persona>.providers.<id>`
3. Trusted request overrides
4. Allowed model-emitted TTS directive overrides

### Custom persona shaping

Put provider settings under `personas.<id>.providers.<provider>`, for example Google
`personaPrompt` or OpenAI `instructions`. `personas.<id>.prompt.*` is retired;
`openclaw doctor --fix` removes it.

For custom shaping, write a speech provider plugin with `prepareSynthesis(ctx)`. It can
change the text, provider config, or overrides before `synthesize()` runs.

### Fallback policy

`fallbackPolicy` controls behavior when a persona has **no binding** for the
attempted provider:

| Policy              | Behavior                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------ |
| `preserve-persona`  | **Default.** The provider still receives the persona, and may use or ignore it.                        |
| `provider-defaults` | The provider speaks with its own defaults, without the persona.                                        |
| `fail`              | Skip that provider (`reasonCode: "not_configured"`, `personaBinding: "missing"`) and try the next one. |

The request fails only when **every** provider is skipped or fails.
