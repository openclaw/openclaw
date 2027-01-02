---
summary: "Make the bot join, move between, and leave Discord voice channels with selected users"
read_when:
  - Configuring voice.followUsers so the bot follows people between voice channels
  - Debugging follow-mode joins, barge-in, or echo handling
title: "Follow users in Discord voice"
sidebarTitle: "Follow users in voice"
---

How to make the bot follow people between Discord voice channels, plus voice configuration examples and log-based debugging. For setup and all settings, see [Discord voice channels](/channels/discord/voice-channels).

## Follow users in voice

```json5
{
  channels: {
    discord: {
      voice: {
        enabled: true,
        followUsersEnabled: true,
        followUsers: ["discord:123456789012345678"],
        allowedChannels: [
          {
            guildId: "123456789012345678",
            channelId: "234567890123456789",
          },
        ],
      },
    },
  },
}
```

- `followUsers` accepts raw Discord user IDs and `discord:<id>` values.
- `followUsersEnabled` defaults to `true` when `followUsers` is configured. Set it to `false` to keep the list but stop following.
- `followUsers` does not grant speaker access or owner authority; configure `commands.ownerAllowFrom` and guild or channel users and roles separately.
- The bot joins, moves, and leaves with the followed user. If that user leaves, it moves to another followed user in the guild before leaving. If several move at once, the latest event wins.
- `allowedChannels` still applies: a followed user in a disallowed channel is ignored.

| Join mode     | Use for                                                                     |
| ------------- | --------------------------------------------------------------------------- |
| `followUsers` | Personal or operator setups where the bot should be in voice when you are   |
| `autoJoin`    | Fixed rooms. Add `whenOccupied: true` to stay only while humans are present |
| `/vc join`    | One-off joins, or rooms where automatic voice presence would be surprising  |

## Configuration examples

With no `voice.agentSession` block, each voice channel gets its own OpenClaw session. This is the default `agent-proxy` mode:

```json5
{
  channels: {
    discord: {
      voice: {
        enabled: true,
        model: "openai/gpt-6-astra",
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

STT plus TTS:

```json5
{
  channels: {
    discord: {
      voice: {
        enabled: true,
        mode: "stt-tts",
        model: "openai/gpt-5.4-mini",
        tts: {
          provider: "openai",
          providers: {
            openai: {
              model: "gpt-4o-mini-tts",
              speakerVoice: "cedar",
            },
          },
        },
      },
    },
  },
}
```

`tools.media.audio` handles STT, for example `openai/gpt-4o-mini-transcribe`. Captures over the [audio input limit](/nodes/audio) stop with a warning to speak a shorter segment; partial audio is not transcribed.

Realtime `bidi`, tuned for an echo-heavy room:

```json5
{
  channels: {
    discord: {
      voice: {
        enabled: true,
        mode: "bidi",
        model: "openai/gpt-6-astra",
        realtime: {
          provider: "openai",
          model: "gpt-realtime-2.1",
          speakerVoice: "cedar",
          toolPolicy: "safe-read-only",
          consultPolicy: "always",
          bargeIn: true,
          minBargeInAudioEndMs: 500,
          providers: {
            openai: {
              interruptResponseOnInputAudio: false,
            },
          },
        },
      },
    },
  },
}
```

### Extend an existing channel session

```json5
{
  channels: {
    discord: {
      voice: {
        enabled: true,
        mode: "agent-proxy",
        model: "openai/gpt-6-astra",
        agentSession: {
          mode: "target",
          target: "channel:123456789012345678",
        },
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

Agent turns use the target's normal session and agent, and the result is spoken in the voice channel. Target forms:

- `channel:123456789012345678`, or a bare ID: a Discord text channel session.
- `dm:123456789012345678` or `user:123456789012345678`: that direct-message session.

Each turn goes to the target only if the speaker can see the channel and read its history in Discord and is on its `users` or `roles` list, if it has one; a direct message target is only for its own person. Otherwise the turn uses the voice channel's own session. Changes to a member's roles or thread membership can take up to 30 seconds to apply. Turns use the target's guild and channel tool policy plus the speaking user's sender policy. If Discord cannot establish the destination or speaker identity, the join or turn fails.

## Control a call by voice

While an agent run is active, phrases such as "status", "cancel that", "use the smaller fix", or "when you're done also check tests" from a command-authorized speaker are treated as status, cancel, steering, or follow-up input. The outcome is spoken in the voice channel.

### Change the voice during a call

Ask the agent to list available voices or switch to one. The `talk_voice` tool changes the voice for everyone in the room until it disconnects; `voice.realtime.speakerVoice` stays the default for future calls. It needs an authorized voice turn, access to `talk_voice`, and a provider voice catalog (Google Live is supported). If the switch fails, the previous voice is kept; if that also fails, join voice again.

## Echo and interruptions

If the model hears its own playback through an open mic, use headphones, lower speaker volume, or apply these GA OpenAI Realtime settings:

- `voice.realtime.providers.openai.interruptResponseOnInputAudio: false` stops OpenAI from interrupting on raw input audio.
- `voice.realtime.bargeIn: true` still lets people interrupt by speaking.
- Raise `voice.realtime.minBargeInAudioEndMs` to ignore very early barge-in as echo.

They do not apply to GPT-Live.

## Debug voice logs

Voice log lines start with `discord voice:`. Read them as a timeline:

| Log line                                          | Meaning                                                                                                                                                           |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `joining ...`                                     | Shows the session, agent session mode, voice model, and realtime model in use                                                                                     |
| `realtime bridge starting ...`                    | Shows the active `autoRespond`, `interruptResponse`, `bargeIn`, and `minBargeInAudioEndMs` values                                                                 |
| `realtime audio playback started`                 | Discord began playing assistant audio                                                                                                                             |
| `realtime speaker turn opened`                    | A speaker became active                                                                                                                                           |
| `realtime input audio started`                    | First audio frame for that turn. `outputActive=true` means the mic is live during playback                                                                        |
| `realtime consult requested`, `agent turn answer` | The agent was asked, then answered                                                                                                                                |
| `realtime exact speech queued` / `dequeued`       | An answer waited for playback to finish                                                                                                                           |
| `realtime barge-in detected source=...`           | `speaker-start` is a Discord event; `active-speaker-audio` is real audio during playback                                                                          |
| `realtime barge-in requested`                     | OpenClaw asked the provider to cancel or truncate the response                                                                                                    |
| `realtime model interrupt ignored ...`            | Barge-in came before `minBargeInAudioEndMs` and was treated as echo                                                                                               |
| `realtime audio playback stopped reason=...`      | Playback ended: `player-idle` (finished), `barge-in`, `provider-clear-audio`, `forced-agent-consult`, `stream-close`, `output-audio-overflow`, or `session-close` |
| `realtime speaker turn closed`                    | `chunks=0` or `hasAudio=false` means no usable audio arrived; `interruptedPlayback=true` means the turn interrupted playback                                      |

Useful fields: `outputAudioMs` (audio generated so far), `audioMs` (audio counted before playback stopped), `elapsedMs` (wall-clock duration), and `sinceLastAudioMs` (gap before the speaker turn closed).

| Symptom                                                                                                    | Cause and action                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Immediate cut-off with `source=active-speaker-audio` and small `outputAudioMs`                             | Likely speaker echo. See [Echo and interruptions](#echo-and-interruptions).                                                              |
| `source=speaker-start`, then `speaker turn closed ... hasAudio=false`                                      | A transient Discord event, noise gate, or brief mic keying.                                                                              |
| `reason=output-audio-overflow`                                                                             | Sustained delivery problems. Check the `Discord realtime audio playback overflow` error and earlier provider or Discord connection logs. |
| `Discord voice receive backlog exceeded`                                                                   | Decoding or disk could not keep up. Speak again after the bottleneck clears.                                                             |
| `conversation audio backlog exceeded`, `conversation is busy`, or `conversation transcript limit exceeded` | A conversation limit was reached; recording continues. Wait for pending requests, or repeat a shorter request.                           |
| `Discord voice recording backlog exceeded`                                                                 | The affected utterance stops; capture resumes after pending audio catches up.                                                            |
| `reason=stream-close` without a nearby barge-in or `provider-clear-audio`                                  | Playback ended unexpectedly. Check the preceding provider and Discord player logs.                                                       |
| `capture ignored: ... reason=protected playback`                                                           | Input was withheld while the assistant spoke. Enable `voice.realtime.bargeIn` to allow interruptions.                                    |
| `barge-in ignored ... outputActive=false`                                                                  | Speech arrived with nothing playing. This does not cut off audio.                                                                        |

Credentials resolve per component: LLM route auth for `voice.model`, STT auth for `tools.media.audio`, TTS auth for `tts`/`voice.tts`, and realtime provider auth for `voice.realtime.providers` or the provider's normal auth config.
