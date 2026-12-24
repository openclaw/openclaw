---
summary: "The tts agent tool and the Gateway TTS RPC methods"
title: "Text-to-speech agent tool and Gateway RPC"
read_when:
  - You are calling TTS from an agent tool call
  - You need the Gateway tts.* RPC method list
---

## Agent tool

The `tts` tool converts text to speech and attaches the audio to the reply. Feishu,
Matrix, Telegram, and WhatsApp receive it as a voice message. On WhatsApp, visible text
is sent separately from the voice message.

Optional fields are `channel` and `timeoutMs`, the provider request timeout for this
call. It overrides `tts.timeoutMs`.

- **Stop:** stopping the agent also stops the wait for speech. Late audio is discarded.
- **Busy error:** a Gateway runs at most eight generations from this tool at once. Further calls fail as busy; try again later. A stopped call can hold its slot until the provider finishes.
- **Fallbacks:** if a provider fails, OpenClaw tries the models in `agents.defaults.voiceModel.fallbacks` when fallback is enabled.

### Tool profiles

The `minimal`, `coding`, and `messaging`
[tool profiles](/gateway/config-tools/tool-policy#tool-profiles) do not include `tts`.
Add it explicitly:

```json5
{
  tools: {
    profile: "messaging",
    alsoAllow: ["tts"],
  },
}
```

The `full` profile and an unset profile include `tts`. Other allow and deny rules can
still remove it.

Tool profiles do not affect [automatic TTS](/tools/tts/output#auto-tts-behavior).

## Gateway RPC

| Method            | Purpose                                      |
| ----------------- | -------------------------------------------- |
| `tts.status`      | Read current TTS state and last attempt.     |
| `tts.enable`      | Set local auto preference to `always`.       |
| `tts.disable`     | Set local auto preference to `off`.          |
| `tts.convert`     | One-off text → audio.                        |
| `tts.speak`       | Return one audio clip inline as base64.      |
| `tts.setProvider` | Set local provider preference.               |
| `tts.personas`    | List configured personas and the active one. |
| `tts.setPersona`  | Set local persona preference.                |
| `tts.providers`   | List configured providers and status.        |
