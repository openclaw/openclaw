---
summary: "Realtime Discord voice channels, auto-join, realtime modes, and voice message attachments"
read_when:
  - Setting up a realtime voice conversation in a Discord voice channel
  - Handling inbound Discord voice message attachments
title: "Discord voice channels"
sidebarTitle: "Voice channels"
---

<a id="voice" />

Discord has two voice surfaces: realtime **voice channels** (continuous conversations) and **voice message attachments** (the waveform preview format).

## Voice channels

1. Enable Message Content Intent in the Discord Developer Portal.
2. Enable Server Members Intent when role/user allowlists are used.
3. Invite the bot with `bot` and `applications.commands` scopes.
4. Grant Connect, Speak, Send Messages, and Read Message History in the target voice channel.
5. Enable native commands (`commands.native` or `channels.discord.commands.native`).
6. Configure `channels.discord.voice`.

Control sessions with slash commands in Discord. They use the account default agent and the normal Discord allowlist and group policy rules:

```text
/vc join channel:<voice-channel-id>
/vc status
/vc leave
```

To inspect the bot's effective permissions before joining:

```bash
openclaw channels capabilities --channel discord --target channel:<voice-channel-id>
```

Auto-join example:

```json5
{
  channels: {
    discord: {
      voice: {
        enabled: true,
        model: "openai/gpt-6-astra",
        autoJoin: [
          {
            guildId: "123456789012345678",
            channelId: "234567890123456789",
            whenOccupied: true,
          },
        ],
        allowedChannels: [
          {
            guildId: "123456789012345678",
            channelId: "234567890123456789",
          },
        ],
        daveEncryption: true,
        decryptionFailureTolerance: 24,
        connectTimeoutMs: 30000,
        reconnectGraceMs: 15000,
        realtime: {
          provider: "openai",
          model: "gpt-realtime-2.1",
          speakerVoice: "cedar",
        },
      },
    },
  },
}
```

### Conversation modes

| `voice.mode`            | Behavior                                                                                                                                                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-proxy` (default) | A realtime voice model handles timing and playback and delegates substantive work to the routed OpenClaw agent, as if the speaker had typed the request.                                     |
| `bidi`                  | The realtime model converses directly and can call the agent through `openclaw_agent_consult`. Direct history stays with each speaker's connection; use the consult for shared room history. |
| `stt-tts`               | Batch speech-to-text, then an agent reply, then text-to-speech. New conversational turns are not admitted while a reply plays.                                                               |

All speakers share one agent conversation and one playback queue, but each has a separate provider connection (at most eight per room). More speakers use more provider connections, and account limits apply. For example configs, see [Voice configuration examples](/channels/discord/voice-follow#configuration-examples).

### Voice settings

Keys are under `channels.discord.voice`.

| Key                          | Default                     | Behavior                                                                                                                                                                                                                                             |
| ---------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                    | off without a `voice` block | Enables `/vc`, the voice runtime, and the `GuildVoiceStates` intent. `channels.discord.intents.voiceStates` can override the intent.                                                                                                                 |
| `model`                      | routed agent model          | Model for the OpenClaw agent's voice replies and consults. Separate from `realtime.model`.                                                                                                                                                           |
| `agentSession`               | the voice channel's session | `{ mode: "target", target: "channel:<text-channel-id>" }` uses an existing Discord text session.                                                                                                                                                     |
| `autoJoin`                   | none                        | Channels to join at startup. With several entries for one guild, the last wins.                                                                                                                                                                      |
| `autoJoin[].whenOccupied`    | `false`                     | `true` joins when the first human arrives and leaves after the last one departs. Bots do not count. Manual, follow-user, and transcript-only sessions are not disconnected.                                                                          |
| `allowedChannels`            | any authorized channel      | Restricts `/vc join`, auto-join, and bot moves to the listed `{ guildId, channelId }` entries. An empty array denies all joins. If Discord moves the bot elsewhere, it leaves and rejoins the auto-join target.                                      |
| `followUsers`                | none                        | Follow selected users. See [Follow users in voice](/channels/discord/voice-follow#follow-users-in-voice).                                                                                                                                            |
| `tts`                        | `tts`                       | Overrides `tts` for `stt-tts` playback only, for example `tts.provider: "openai"` with `tts.providers.openai.speakerVoice`.                                                                                                                          |
| `captureSilenceGraceMs`      | `2000`                      | Silence before a speech segment is finalized for STT. Raise it if normal pauses split transcripts.                                                                                                                                                   |
| `connectTimeoutMs`           | `30000`                     | Wait for the initial voice connection.                                                                                                                                                                                                               |
| `reconnectGraceMs`           | `15000`                     | Wait for a disconnected session to begin reconnecting. After that OpenClaw logs `discord voice: session ended` and rejoins if the channel is the guild's auto-join target, even after a moderator disconnect. `/vc leave` does not trigger a rejoin. |
| `daveEncryption`             | `true`                      | Passed to `@discordjs/voice`.                                                                                                                                                                                                                        |
| `decryptionFailureTolerance` | `24`                        | Passed to `@discordjs/voice`. OpenClaw also leaves and rejoins after repeated decrypt failures.                                                                                                                                                      |

In `stt-tts` mode, STT uses `tools.media.audio`.

Realtime settings, under `channels.discord.voice.realtime`:

| Key                                 | Default                                            | Behavior                                                                                                                                                                                                  |
| ----------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`, `model`, `speakerVoice` | provider default                                   | The realtime audio session, for example `gpt-realtime-2.1` with `cedar`.                                                                                                                                  |
| `toolPolicy`                        | `"owner"` in `agent-proxy`                         | Consult tool access. `owner` gives owner speakers full owner-equivalent access.                                                                                                                           |
| `consultPolicy`                     | `"always"` in `agent-proxy`; `"auto"` for GPT-Live | `always` strongly prefers the OpenClaw agent before substantive answers.                                                                                                                                  |
| `requireWakeName`                   | adaptive                                           | OpenAI `agent-proxy` only. By default one human can talk freely; two or more must start or end a turn with a wake name. `true` always requires one, `false` never does.                                   |
| `wakeNames`                         | agent `name` (or id) plus `OpenClaw`               | Wake names of one or two words.                                                                                                                                                                           |
| `bargeIn`                           | provider setting                                   | Whether audible microphone input interrupts playback.                                                                                                                                                     |
| `minBargeInAudioEndMs`              | `250`                                              | Minimum playback before a GA OpenAI Realtime barge-in truncates audio. Use `0` in low-echo rooms; raise it for echo. See [Echo and interruptions](/channels/discord/voice-follow#echo-and-interruptions). |
| `bootstrapContextFiles`             | `IDENTITY.md`, `USER.md`, `SOUL.md`                | Profile files given to the realtime model. Use a subset, or `[]` for none. No other files are supported.                                                                                                  |

### Access and session behavior

- `/vc` and voice turns use Discord entries in `commands.ownerAllowFrom` for owner status. If none is configured, the account's `allowFrom` (or legacy `dm.allowFrom`) can authorize voice access without granting owner status. Agent tools follow the routed session's tool policy.
- Per-channel Discord `systemPrompt` overrides apply to voice turns in that channel.
- The agent receives the participant roster on join and silent updates as people come and go.
- If a call closes while an agent reply is running, the reply goes to that voice channel's built-in text chat, regardless of `agentSession.target`. If the bot cannot post there, OpenClaw logs a warning and drops the reply.
- Authorized speakers can ask the agent to [change the call's voice](/channels/discord/voice-follow#change-the-voice-during-a-call).
- Steering a running agent by voice requires a backend with [guarded input](/plugins/sdk-agent-harness/attempt-runtime#guarded-active-run-injection). Copilot lacks it; status, cancellation, and new requests still work.
- If one speaker's realtime connection fails, others stay connected: check the `realtime speaker failed` log and speak again. If `/vc join` fails, check the `realtime session failed terminally` log and retry.
- In `agent-proxy` mode, incomplete fragments and closings such as "bye" are not sent to the agent. Logs show `forced agent consult skipped reason=...`.
- If logs repeatedly show `DecryptionFailed(UnencryptedWhenPassthroughDisabled)` after updating, collect a dependency report and logs. `The operation was aborted` receive events are expected.
- DAVE encryption starts one native thread per CPU. To limit it, set `RAYON_NUM_THREADS` in the Gateway service environment; child processes inherit the limit.

### GPT-Live in Discord

GPT-Live must be selected explicitly. For GPT-Live 1.2 with `cove`, sign in with a ChatGPT account that has access using
`openclaw models auth login --provider openai`, then configure:

```json5
{
  channels: {
    discord: {
      voice: {
        enabled: true,
        realtime: {
          provider: "openai",
          model: "gpt-live-1.2-codex",
          speakerVoice: "cove",
        },
      },
    },
  },
}
```

| Model                | Authentication                             | Voice                                                       |
| -------------------- | ------------------------------------------ | ----------------------------------------------------------- |
| `gpt-live-1-codex`   | ChatGPT OAuth first, then Platform API key | Codex GPT-Live voices such as `cove`                        |
| `gpt-live-1.1-codex` | ChatGPT sign-in only                       | Codex GPT-Live voices                                       |
| `gpt-live-1.2-codex` | ChatGPT sign-in only                       | Codex GPT-Live voices                                       |
| `gpt-live-1`         | Platform API key                           | Public voices such as `marin`; `cove` falls back to `marin` |

See [OpenAI voice and speech](/providers/openai/voice-and-speech).

GPT-Live controls response timing and interruption itself, so `bargeIn`,
`minBargeInAudioEndMs`, and the OpenAI echo settings do not apply. Delegated tasks
use the routed OpenClaw agent with the speaker's Discord identity and tool
permissions.

GPT-Live does not support wake-name gating or a forced consult. Explicit
`requireWakeName: true` or `consultPolicy: "always"` fails at startup with a
configuration error. Remove those settings, or choose `gpt-realtime-2.1` for
host-controlled turns in a shared meeting.

## Voice messages

Discord voice messages show a waveform preview and require OGG/Opus audio. OpenClaw converts any audio format and generates the waveform, but needs `ffmpeg` and `ffprobe` on the gateway host.

- Provide a **local file path** (URLs are rejected).
- Omit text content (Discord rejects text + voice message in the same payload).

The agent sends a voice message with the `message` tool, not from a shell:

```text
message(action="send", channel="discord", target="channel:123", path="/path/to/audio.mp3", asVoice=true)
```
