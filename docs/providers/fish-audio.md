---
summary: "Use Fish Audio Drama 3 or S2.1 hosted TTS, or local S2 Pro on Apple silicon"
read_when:
  - You want Fish Audio text-to-speech in OpenClaw
  - You want expressive or cloned voices with Fish Audio
  - You want local Fish S2 Pro speech in macOS Talk mode
title: "Fish Audio"
---

OpenClaw supports Fish Audio in two distinct ways:

- **Hosted S2.1 and Drama 3** use the `fish-audio` speech provider and work across channels, voice notes, Talk, and telephony.
- **Local S2 Pro** runs inside the native macOS app for Talk mode. It stays on the Mac and needs no Fish API key.

<Warning>
The downloadable S2 Pro weights use the Fish Audio Research License. Personal,
research, and non-commercial evaluation are allowed; commercial use requires a
separate Fish Audio license. Hosted API use follows Fish Audio's service terms.
</Warning>

## Hosted S2.1

Install the `fish-audio-speech` plugin:

```bash
openclaw plugins install @openclaw/fish-audio-speech
```

The plugin id is `fish-audio-speech`, but the provider id in config is `fish-audio`.

Set an API key from the [Fish Audio API Keys](https://fish.audio/app/api-keys) page:

```bash
export FISH_API_KEY="..."
```

Then configure the provider:

```json5
{
  tts: {
    auto: "tagged",
    provider: "fish-audio",
    providers: {
      "fish-audio": {
        apiKey: "${FISH_API_KEY}",
        model: "s2.1-pro",
        // Optional saved or public Fish Audio voice model id:
        speakerVoiceId: "802e3bc2b27e49c2995d23ef70e6ac89",
        latency: "balanced",
      },
    },
  },
}
```

Without `speakerVoiceId`, Fish Audio uses its default voice.
`FISH_AUDIO_API_KEY` also works.

### Hosted models

| Model             | Use                                                                   |
| ----------------- | --------------------------------------------------------------------- |
| `s2.1-pro`        | Default. Production S2.1 service with your plan's service guarantees. |
| `drama-3`         | Natural-language voice direction and word-level delivery tags.        |
| `drama-3-preview` | Preview of Drama 3. Behavior and availability may change.             |
| `s3-pro`          | S3 Pro, Fish Audio's current recommended model. Billed to API credit. |
| `s3-pro-free`     | S3 Pro under Fish Audio's free fair-use limits.                       |
| `s2-pro`          | Previous S2 generation.                                               |
| `s1`              | Previous generation with parenthesized emotion controls.              |
| `s2.1-pro-free`   | Promotional access ended on August 31, 2026.                          |

### Expressive speech

S2 and S2.1 accept inline natural-language tags. Put them in the spoken text:

```text
[whisper] Keep this between us. [pause] [excited] We shipped it!
```

Common tags include `[whisper]`, `[laughing]`, `[excited]`, `[sad]`, `[pause]`,
and free-form instructions such as `[professional broadcast tone]`.

### Drama 3

Set `tts.providers.fish-audio.model` to `"drama-3"`. For Talk only, use
`talk.providers.fish-audio.modelId: "drama-3"`.

Drama 3 uses the same API key and voice ids. It accepts
plain-language directions in square brackets, sounds and pauses, and paired
tags that affect only the enclosed words:

```text
[calm, reassuring] We have time. [short pause] <whisper>One step at a time.</whisper>
```

Supported delivery tags include `<whisper>`, `<emphasis>`, `<soft>`, `<fast>`,
`<slow>`, `<stress>`, and `<forceful>`. See
[Fish Audio Drama 3](https://docs.fish.audio/features/text-to-speech/drama-3)
for examples and limitations. OpenClaw uses one voice per request.

### Voice selection and cloning

Use `/tts status` to see the active provider and `/tts audio <text>` for a
one-off clip. Voice ids can come from your own trained voices or the public
Fish voice library.

OpenClaw does not upload recordings or create voices. Create them in the Fish Audio app or API.

## Local S2 Pro on macOS

On Apple silicon, set the `mlx` Talk provider to the 8-bit Fish model:

```json5
{
  talk: {
    provider: "mlx",
    providers: {
      mlx: {
        modelId: "mlx-community/fish-audio-s2-pro-8bit",
      },
    },
  },
}
```

The first use downloads about 6.8 GB. The model unloads after five idle minutes.

### Local reference voice

When the Gateway and macOS app share the same filesystem, configure a clean
10–30 second reference recording and its exact transcript:

```json5
{
  talk: {
    provider: "mlx",
    providers: {
      mlx: {
        modelId: "mlx-community/fish-audio-s2-pro-8bit",
        referenceAudioPath: "/Users/example/Voices/reference.wav",
        referenceText: "The exact words spoken in the reference recording.",
      },
    },
  },
}
```

The path is on the Mac that runs the app, not on a remote Gateway. The recording stays on that Mac.

<Note>
Local MLX works only in native macOS Talk. Other channels and
clients use the hosted speech provider.
</Note>

## Troubleshooting

- **`Fish Audio API key missing`**: set `FISH_API_KEY` or `tts.providers.fish-audio.apiKey`.
- **HTTP 401**: verify the API key at Fish Audio.
- **HTTP 402**: the selected hosted model requires available credits or plan access.
- **Local model falls back to the system voice**: confirm Apple silicon, free disk space, and the exact Hugging Face model id.
- **Local clone does not match**: use clean single-speaker audio and make `referenceText` match it exactly.

See the [Fish Audio TTS API](https://docs.fish.audio/features/text-to-speech)
and [Fish Audio Research License](https://huggingface.co/fishaudio/s2-pro/blob/main/LICENSE.md).
