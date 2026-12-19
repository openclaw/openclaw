---
summary: "The tts agent tool and the Gateway TTS RPC methods"
title: "Text-to-speech agent tool and Gateway RPC"
read_when:
  - You are calling TTS from an agent tool call
  - You need the Gateway tts.* RPC method list
---

## Agent tool

The `tts` tool converts text to speech and returns audio for reply delivery.
Voice-message presentation depends on the channel and audio format. See
[Channel delivery](/tools/tts/output#channel-delivery) for supported formats,
conversion requirements, and channels that cannot deliver generated local audio.

WhatsApp sends audio through Baileys as a PTT voice note (`audio` with
`ptt: true`) and sends visible text **separately** from PTT audio because
clients do not consistently render captions on voice notes.

The tool accepts optional `channel` and `timeoutMs` fields; `timeoutMs` is a
per-call provider request timeout in milliseconds. Per-call values override
`tts.timeoutMs`; configured TTS timeouts override any plugin-authored
provider default.

Stopping an agent turn ends its wait for speech immediately, even when a provider
ignores cancellation. Core rejects late results before fallback, conversion, or
audio publication. Providers can honor the optional speech-request signal to
stop their own work sooner, but the turn/output guarantee does not depend on it.
Microsoft may finish its active request internally; its cancelled output is
discarded. Provider timeouts still apply independently.

A Gateway process admits at most eight unfinished generations from the `tts`
tool, including cancelled jobs whose work or cleanup has not settled. There is no waiting queue:
when all slots are occupied, a new speech call fails as busy rather than starting
more work. A slot returns only after its producer and tracked cleanup settle.
A provider that never settles keeps its slot; Stop does not forcibly terminate it.

A conversion keeps its prepared provider selection while trying fallbacks.
When fallback is enabled, configured `agents.defaults.voiceModel.fallbacks`
remain available after a provider or persona model fails, including when
`voiceModel.primary` is unset. A fallback that supplies the unpinned first
attempt is not repeated merely because it supplied that default. A separate model
pin and configured fallback remain separate attempts, even when a provider maps
them to the same model.
Configuration changes are picked up when the next conversion is prepared.

### Tool profiles

`tts` is not part of the `minimal`, `coding`, or `messaging`
[tool profiles](/gateway/config-tools/tool-policy#tool-profiles). Agents on
those profiles cannot call it until you grant it explicitly:

```json5
{
  tools: {
    profile: "messaging",
    alsoAllow: ["tts"],
  },
}
```

The `full` profile and an unset profile include `tts` without extra
configuration. Other allow/deny layers can still remove it.

Tool profiles do not affect [automatic TTS](/tools/tts/output#auto-tts-behavior):
`tts.auto` still speaks replies when the agent cannot call the `tts` tool.

## Gateway RPC

| Method            | Purpose                                      |
| ----------------- | -------------------------------------------- |
| `tts.status`      | Read current TTS state and last attempt.     |
| `tts.enable`      | Set local auto preference to `always`.       |
| `tts.disable`     | Set local auto preference to `off`.          |
| `tts.convert`     | One-off text → audio.                        |
| `tts.setProvider` | Set local provider preference.               |
| `tts.personas`    | List configured personas and the active one. |
| `tts.setPersona`  | Set local persona preference.                |
| `tts.providers`   | List configured providers and status.        |
