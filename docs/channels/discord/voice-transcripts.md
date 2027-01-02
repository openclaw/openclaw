---
summary: "Continuous voice capture, transcript storage, and automatic meeting notes"
read_when:
  - Capturing transcripts from a Discord voice channel
  - Configuring a listen-only bot that writes meeting notes
title: "Discord voice transcripts and meeting notes"
sidebarTitle: "Voice transcripts"
---

Record what is said in a Discord voice channel and turn it into transcripts and meeting notes.

## Capture voice transcripts

Tell participants before you record them. OpenClaw captures and stores transcripts.

`voice.autoJoin` starts conversation, not recording. Start recording with the
`transcripts` agent tool or a `transcripts.autoStart` source. See
[Transcripts CLI](/cli/transcripts#configuration) for configuration and inspection commands.

An authorized agent can start capture with:

```json
{
  "action": "start",
  "providerId": "discord-voice",
  "accountId": "work",
  "guildId": "123456789012345678",
  "channelId": "234567890123456789"
}
```

- If the bot is not in voice, it joins silently and only records. A later `/vc join` enables conversation.
- If the bot is already in that channel, recording starts without interrupting the conversation.
- Capture never moves the bot out of another channel.
- Capture continues through reconnects and empty rooms until you stop it. For one session per meeting, use [`transcripts.autoStart[].whenOccupied`](#meeting-notes).
- Stop with the tool's `stop` action and the returned `sessionId`. This does not end an active conversation.
- Summaries are not posted to Discord.

### Who is recorded

Capture records everyone in the room, including people who cannot command the bot.
Being recorded does not grant access to conversation, agent tools, or run controls.
Discord identifies speakers by account, so two people on one microphone share a name.

### Assistant replies

An **Assistant** entry records the final text received from the realtime voice model.
It does not confirm that everyone in the room heard the reply.

- If playback stops early, the transcript can include words that nobody heard.
- If Discord accepts the final text while audio is queued, the entry stays even if playback never starts.
- If Discord discards an unheard reply before its final text arrives, the reply is not saved.
- If the provider marks a final as incomplete, the reply is not saved. Google Live does this when the model is interrupted before sending audio, and for text still pending when the session closes.
- Replies from GPT-Live models are not saved.

### Transcription

Recording the full room requires a configured [speech-to-text provider](/nodes/audio).
Realtime conversation is also transcribed by that provider, at additional cost.

Without one, only people talking to the realtime model are recorded, and
`/vc status` shows a coverage warning. If `tools.media.audio.enabled` is `false`
and no realtime conversation is active, starting capture returns an error.

If transcription of an utterance fails or is incomplete, the saved text remains,
but the agent does not reply or act on that utterance. Speak again.

### Capture limits

| Limit                                    | Value                      | When reached                                                 |
| ---------------------------------------- | -------------------------- | ------------------------------------------------------------ |
| Unfinished voice requests per connection | 8                          | The request is dropped; recording continues                  |
| Audio waiting per request                | 1 MiB                      | The request is dropped; recording continues                  |
| Transcript text per request              | 1 MiB or 1,000 segments    | The request is dropped; recording continues                  |
| Recording backlog for the whole Gateway  | 128 chunks or 64 MiB (WAV) | That speaker's stream stops; speak again after it catches up |

## Meeting notes

Use the `discord-voice` transcripts provider to keep a listen-only, note-taking bot
in a voice channel while humans are present. Enable Discord voice, configure a
[speech-to-text provider](/nodes/audio), and add a transcript source:

```json5
{
  channels: {
    discord: {
      voice: { enabled: true },
    },
  },
  tools: {
    media: {
      models: [{ provider: "openai", model: "gpt-transcribe", capabilities: ["audio"] }],
      audio: { enabled: true },
    },
  },
  transcripts: {
    autoStart: [
      {
        providerId: "discord-voice",
        guildId: "123456789012345678",
        channelId: "234567890123456789",
        whenOccupied: true,
      },
    ],
  },
}
```

Requirements:

- The bot needs Connect permission in the target channel.
- `channels.discord.intents.voiceStates` must not be disabled. `voice.enabled: true` turns it on.
- The channel must be in `voice.allowedChannels` if you set that list.
- Use `transcripts.autoStart`, not `voice.autoJoin`.
- With multiple Discord accounts, add `accountId` to select the bot.
- Configure at most one `whenOccupied` entry per account and guild. Later entries are skipped with a warning.

The bot joins when a human arrives, or at startup if the channel is occupied. It
leaves and writes notes 30 seconds after the last human leaves. A session stopped
less than 10 minutes ago can continue after a Gateway restart or short gap. Session
IDs are generated; a configured `sessionId` is ignored.

Changes to the transcription model or language apply to the next clip without a
Gateway restart.

Notes include participants, an overview, decisions, action items, and risks.
They update about every five minutes while people speak, and once more when capture stops.
They use the agent's utility model, then its primary model, then rule-based notes. Read stored notes with
the `transcripts` tool, the [CLI](/cli/transcripts), or the Control UI Meetings
page. The tool's `summarize` action regenerates notes from the stored transcript.
