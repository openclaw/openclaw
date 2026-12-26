---
summary: "messages.* delivery, prefixes, ack reactions, queueing, TTS, and talk.* defaults"
read_when:
  - Tuning reply prefixes, ack reactions, or the message queue
  - Configuring text-to-speech output
  - Setting Talk mode defaults
title: "Configuration — messages and talk"
---

Settings for message delivery (`messages.*`), text-to-speech (`tts.*`), and Talk mode (`talk.*`).

## Messages

```json5
{
  messages: {
    responsePrefix: "🦞", // or "auto"
    ackReaction: "👀",
    ackReactionScope: "group-mentions", // group-mentions | group-all | direct | all | off | none
    queue: {
      mode: "steer", // steer (default) | followup | collect | interrupt
      allowCollaborativeSteering: true, // default; set false to separate participants’ turns
      cap: 20,
      drop: "summarize", // old | new | summarize (default)
      byChannel: {
        whatsapp: "followup",
        telegram: "followup",
      },
    },
    inbound: {
      debounceMs: 2000, // 0 disables ordinary burst batching
      byChannel: {
        whatsapp: 5000,
        slack: 1500,
      },
    },
  },
}
```

### Conversation notice language

Set `messages.locale` to `"de"` or `"en"` (default) for host-generated model failure
notices, including provider limits, overload, billing, authentication, and timeouts.
This setting does not translate model answers, tool output, commands, or logs.
Other system and command messages may still be in English.

For direct messages, resolution order is:

1. The authenticated person's `messages.locale` profile preference.
2. The requesting Gateway client's locale, when supplied by a real client.
3. The WhatsApp account/channel `messageLocale` setting.
4. Global `messages.locale`.
5. English.

Groups use the channel/account setting, then the global setting, then English.
They do not inherit an individual sender's language. Locale hints such as `de-DE`
use German; an explicitly unsupported client locale uses English. Missing values
inherit the next setting. Message contents and phone-number prefixes are not used
for language detection.

```json5
{
  messages: { locale: "en" },
  channels: {
    whatsapp: {
      messageLocale: "de",
      accounts: {
        work: { messageLocale: "en" },
      },
    },
  },
}
```

A signed-in client can save its own personal choice through the existing Gateway
RPC `users.prefs.set` with `{"entries":{"messages.locale":"de"}}` (or `"en"`).
Use `{"entries":{"messages.locale":null}}` to remove the choice and inherit defaults.
The preference belongs to the authenticated user profile; WhatsApp uses it only
when the inbound sender is linked to that same profile. Anonymous senders use the
channel and global defaults.

OpenClaw captures the language for each admitted request. Changing a preference
applies to subsequent requests; queued followups keep their captured language.
Gateway transcript metadata also carries that language for queued-input recovery.

### Response prefix

Set it globally, per channel (`channels.<channel>.responsePrefix`), or per account (`channels.<channel>.accounts.<id>.responsePrefix`). The most specific value wins. `""` disables it. `"auto"` uses `[{identity.name}]`.

**Template variables:**

| Variable          | Description            | Example                     |
| ----------------- | ---------------------- | --------------------------- |
| `{model}`         | Short model name       | `claude-opus-4-6`           |
| `{modelFull}`     | Full model identifier  | `anthropic/claude-opus-4-6` |
| `{provider}`      | Provider name          | `anthropic`                 |
| `{thinkingLevel}` | Current thinking level | `high`, `low`, `off`        |
| `{identity.name}` | Agent identity name    | (same as `"auto"`)          |

Variables are case-insensitive. `{think}` is an alias for `{thinkingLevel}`.

### Ack reaction

- Defaults to active agent's `identity.emoji`, otherwise `"👀"`. Set `""` to disable.
- Per-channel overrides are supported by Discord, Matrix, Slack, and Telegram: `channels.<channel>.ackReaction`, `channels.<channel>.accounts.<id>.ackReaction`. For other channels that support acknowledgment reactions, use `messages.ackReaction` instead.
- Resolution order: account → channel → `messages.ackReaction` → identity fallback.
- WhatsApp uses only `messages.ackReaction` and `messages.ackReactionScope`, and sends no reaction when `messages.ackReaction` is unset. `channels.whatsapp.reactionLevel: "off"` turns off every automatic reaction. See [WhatsApp acknowledgment reactions](/channels/whatsapp#acknowledgment-reactions).
- Scope: `group-mentions` (default), `group-all`, `direct`, `all`, or `off`/`none` (disables ack reactions entirely).
- `group-mentions` acks group messages that mention the agent, including in groups with `requireMention: false`. Use `group-all` to ack every group message.
- `messages.statusReactions.enabled`: show progress as changing reactions on Slack, Discord, Signal, Telegram, and WhatsApp.
  On Discord, this is on when ack reactions are active. On the other channels, set it to `true`. By default, Slack shows progress in its assistant thread status instead.

### Queue

`messages.queue` decides what happens to a message that arrives while the agent is working.

| Key                             | Default       | Effect                                                                                                                                                              |
| ------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`                          | `"steer"`     | See the modes below.                                                                                                                                                |
| `byChannel`                     | -             | `mode` per channel.                                                                                                                                                 |
| `cap`                           | `20`          | Most messages that can wait.                                                                                                                                        |
| `drop`                          | `"summarize"` | When the queue is full: `"summarize"` runs the oldest messages together as one turn and keeps each one whole, `"old"` drops the oldest, `"new"` rejects the newest. |
| `debounceMsByChannel`           | `500` ms      | How long to wait for more messages before a batch runs, per channel.                                                                                                |
| `allowCollaborativeSteering`    | `true`        | Let other people in the conversation steer the active turn.                                                                                                         |
| `collaborativeSteeringFallback` | `"queue"`     | What happens when another person's steering is blocked: `"queue"` runs it as their own turn, `"reject"` refuses it.                                                 |

| Mode        | Behavior                                                                                   |
| ----------- | ------------------------------------------------------------------------------------------ |
| `steer`     | Add the message to the active run.                                                         |
| `followup`  | Run it after the active run finishes.                                                      |
| `collect`   | Combine waiting messages into one later turn. Discord and Telegram messages stay separate. |
| `interrupt` | Stop the active run and start the newest message.                                          |

<Warning>
A steered message runs with the permissions of the person who started the turn, even if its author has fewer. Set `allowCollaborativeSteering: false` to give each person their own turn with their own permissions.
</Warning>

See [Queue modes](/concepts/queue#queue-modes) and [Steering scope](/concepts/queue-steering#scope).

### Inbound debounce

Combines quick text messages from one sender into a single turn. Attachments and commands are not delayed.

- `messages.inbound.byChannel.<channel>` overrides `messages.inbound.debounceMs`.
- With neither set, Telegram waits `300` milliseconds and other channels do not wait.
- `0` turns it off. Telegram still joins the parts of a long pasted message.

See [Inbound debouncing](/concepts/messages#inbound-debouncing) and [Telegram inbound text batching](/channels/telegram/messaging#inbound-text-batching).

### Other message keys

- `channels.whatsapp.responsePrefix`: prefix for WhatsApp replies. Run `openclaw doctor --fix` if your config still has the retired `messagePrefix`.
- `messages.visibleReplies`: `"automatic"` posts normal replies. With `"message_tool"`, only `message(action=send)` posts to the chat.
- `messages.usageTemplate` / `messages.responseUsage`: custom `/usage` footer template and default per-reply usage mode (`off | tokens | full`, plus legacy `on` alias for `tokens`).
- `messages.groupChat.mentionPatterns` / `historyLimit`: words that count as a mention, and how much group history is sent.

### TTS (text-to-speech)

```json5
{
  tts: {
    auto: "off", // off (default) | always | inbound | tagged
    mode: "final", // final | all
    provider: "elevenlabs",
    summaryModel: "openai/gpt-5.4-mini",
    modelOverrides: { enabled: true },
    maxTextLength: 4000,
    timeoutMs: 30000,
    providers: {
      elevenlabs: {
        apiKey: "example-elevenlabs-api-key",
        baseUrl: "https://api.elevenlabs.io",
        speakerVoiceId: "voice_id",
        modelId: "eleven_multilingual_v2",
        seed: 42,
        applyTextNormalization: "auto",
        languageCode: "en",
        voiceSettings: {
          stability: 0.5,
          similarityBoost: 0.75,
          style: 0.0,
          useSpeakerBoost: true,
          speed: 1.0,
        },
      },
      microsoft: {
        speakerVoice: "en-US-MichelleNeural",
        lang: "en-US",
        outputFormat: "audio-24khz-48kbitrate-mono-mp3",
      },
      openai: {
        apiKey: "example-openai-api-key",
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4o-mini-tts",
        speakerVoice: "coral",
      },
    },
  },
}
```

- `auto` controls the default auto-TTS mode: `off`, `always`, `inbound`, or `tagged`. `/tts on|off` can override local prefs, and `/tts status` shows the effective state.
- `summaryModel` overrides `agents.defaults.model.primary` for auto-summary.
- `modelOverrides` is on by default; `modelOverrides.allowProvider` is off.
- Preferences set with `/tts` are stored in `~/.openclaw/settings/tts.json`. Override the path with `OPENCLAW_TTS_PREFS`, or per agent with `agents.entries.<id>.tts.prefsPath`.
- API keys fall back to `ELEVENLABS_API_KEY`/`XI_API_KEY` and `OPENAI_API_KEY`.
- If you set `plugins.allow`, include each TTS provider plugin, for example `microsoft` for Edge TTS. The old `edge` provider id still works as an alias.
- `providers.openai.baseUrl` sets the OpenAI TTS endpoint, then `OPENAI_TTS_BASE_URL`, then `https://api.openai.com/v1`. With another endpoint, any model and voice name is accepted.

---

## Talk

Defaults for Talk mode (macOS/iOS/Android and the browser Control UI).

```json5
{
  talk: {
    agentId: "ops",
    provider: "elevenlabs",
    providers: {
      elevenlabs: {
        speakerVoiceId: "elevenlabs_voice_id",
        voiceAliases: {
          Clawd: "EXAVITQu4vr4xnSDxMaL",
          Roger: "CwhRBWXzGAHq8TQ4Fs17",
        },
        modelId: "eleven_multilingual_v2",
        outputFormat: "mp3_44100_128",
        apiKey: "elevenlabs_api_key",
      },
      mlx: {
        modelId: "mlx-community/Soprano-80M-bf16",
      },
      system: {},
    },
    consultThinkingLevel: "low",
    consultFastMode: true,
    speechLocale: "ru-RU",
    silenceTimeoutMs: 1500,
    interruptOnSpeech: true,
    realtime: {
      provider: "openai",
      providers: {
        openai: {
          model: "gpt-realtime-2.1",
          speakerVoice: "cedar",
        },
      },
      instructions: "Speak warmly and keep answers brief.",
      mode: "realtime", // realtime | stt-tts | transcription
      transport: "webrtc", // webrtc | provider-websocket | gateway-relay | managed-room
      vadThreshold: 0.5,
      silenceDurationMs: 500,
      prefixPaddingMs: 300,
      reasoningEffort: "medium",
      brain: "agent-consult", // agent-consult | direct-tools | none
    },
  },
}
```

| Key                          | Effect                                                                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `agentId`                    | Agent that owns Talk sessions started without one.                                                                                         |
| `provider`                   | Must match a key in `talk.providers` when you configure several.                                                                           |
| `providers.*.apiKey`         | Plain text or a SecretRef. Falls back to `ELEVENLABS_API_KEY` when no Talk key is set.                                                     |
| `providers.*.speakerVoiceId` | On macOS, falls back to `ELEVENLABS_VOICE_ID` or `SAG_VOICE_ID`.                                                                           |
| `providers.*.voiceAliases`   | Friendly names for voices.                                                                                                                 |
| `providers.mlx.modelId`      | Hugging Face repo for local speech on macOS. Default `mlx-community/Soprano-80M-bf16`.                                                     |
| `consultThinkingLevel`       | Thinking level when browser Talk asks the full agent. Unset uses the session's level.                                                      |
| `consultFastMode`            | Fast mode for those requests only.                                                                                                         |
| `speechLocale`               | BCP 47 locale for speech recognition on Android, iOS, and macOS. Unset uses the device default.                                            |
| `silenceTimeoutMs`           | How long Talk waits after you stop speaking. Unset keeps the platform default pause window (`700 ms on macOS and Android, 900 ms on iOS`). |
| `realtime.instructions`      | Extra instructions, such as voice style. Added to the built-in prompt.                                                                     |
| `realtime.vadThreshold`      | Voice detection from `0` (most sensitive) to `1` (least).                                                                                  |
| `realtime.silenceDurationMs` | Silence before the provider ends your turn. Positive whole number.                                                                         |
| `realtime.prefixPaddingMs`   | Audio kept from before you start speaking. Whole number, `0` or more.                                                                      |
| `realtime.reasoningEffort`   | Reasoning level for realtime sessions. Depends on the provider.                                                                            |
| `realtime.consultRouting`    | `"provider-direct"` (default) lets the voice model answer directly. `"force-agent-consult"` sends every request through OpenClaw.          |

Unset `realtime.*` values use the provider's defaults.

`OPENCLAW_MLX_TTS_BIN` sets a custom path to the macOS MLX helper.

If your config still has `talk.voiceId`, `talk.voiceAliases`, `talk.modelId`, `talk.outputFormat`, or `talk.apiKey`, run `openclaw doctor --fix` to move them under `talk.providers`.

## Related

- [Configuration — agents](/gateway/config-agents)
- [Talk mode](/nodes/talk)
- [Text-to-speech](/tools/tts)
- [Message queue](/concepts/queue)
