---
summary: "Groq setup (auth + model selection + Whisper transcription)"
title: "Groq"
read_when:
  - You want to use Groq with OpenClaw
  - You need the API key env var or CLI auth choice
  - You are configuring Whisper audio transcription on Groq
---

[Groq](https://groq.com) runs open-weight models on custom LPU hardware. The
plugin registers an OpenAI-compatible chat provider and an audio transcription
provider. Follow [OpenAI-compatible providers](/providers/openai-compatible)
for install, auth, and config; Groq-specific values are below.

| Property               | Value                                                       |
| ---------------------- | ----------------------------------------------------------- |
| Provider id            | `groq`                                                      |
| Package                | `@openclaw/groq-provider`                                   |
| Auth env var           | `GROQ_API_KEY` ([get a key](https://console.groq.com/keys)) |
| API                    | OpenAI-compatible (`openai-completions`)                    |
| Base URL               | `https://api.groq.com/openai/v1`                            |
| Suggested chat default | `groq/openai/gpt-oss-120b`                                  |
| Audio transcription    | `whisper-large-v3-turbo` (default)                          |

## Models

Built-in catalog (text input, 131,072-token context, all reasoning):
`groq/openai/gpt-oss-120b`, `groq/openai/gpt-oss-20b`,
`groq/openai/gpt-oss-safeguard-20b`, `groq/qwen/qwen3.6-27b`. Any other Groq
model id works with the `groq/` prefix. See
[Groq models](https://console.groq.com/docs/models) for the current list.

## Reasoning

- GPT OSS: `/think` levels map to `reasoning_effort` `low`, `medium`, or
  `high`. `/think off` or `/think none` omits `reasoning_effort`.
- Qwen 3.6 27B: `/think off` or `/think none` sends `reasoning_effort: "none"`;
  every enabled level sends `"default"`. With reasoning enabled, OpenClaw
  requests `reasoning_format: "parsed"` so reasoning stays in thinking blocks.

See [Thinking modes](/tools/thinking).

## Audio transcription

Groq transcribes voice messages through the OpenAI-compatible
`/audio/transcriptions` endpoint on the same base URL, with auto priority 20.
To make it the default audio backend:

```json5
{
  tools: {
    media: {
      models: [{ provider: "groq", capabilities: ["audio"] }],
    },
  },
}
```
