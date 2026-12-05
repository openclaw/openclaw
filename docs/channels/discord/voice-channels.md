---
summary: "Realtime Discord voice channels, auto-join, realtime modes, and voice message attachments"
read_when:
  - Setting up a realtime voice conversation in a Discord voice channel
  - Handling inbound Discord voice message attachments
title: "Discord voice channels"
sidebarTitle: "Voice channels"
---

Realtime voice conversations in Discord voice channels, plus the separate voice message attachment format.

## Voice

Discord has two distinct voice surfaces: realtime **voice channels** (continuous conversations) and **voice message attachments** (the waveform preview format). The gateway supports both.

## Voice channels

Setup checklist:

1. Enable Message Content Intent in the Discord Developer Portal.
2. Enable Server Members Intent when role/user allowlists are used.
3. Invite the bot with `bot` and `applications.commands` scopes.
4. Grant Connect, Speak, Send Messages, and Read Message History in the target voice channel.
5. Enable native commands (`commands.native` or `channels.discord.commands.native`).
6. Configure `channels.discord.voice`.

Use `/vc join|leave|status` to control sessions. The command uses the account default agent and follows the same allowlist and group policy rules as other Discord commands. Type these as slash commands in a Discord message box, not in a shell:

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

### GPT-Live in Discord

Discord can use the same GPT-Live model and voice as Talk,
[Google Meet](/plugins/google-meet), and [Voice Call](/plugins/voice-call).
These surfaces share provider resolution, native delegation, and interruption
policy while retaining their own audio transports. Unpinned Discord
configurations keep the provider's existing default; select GPT-Live explicitly.
For the Codex
GPT-Live route with `cove`, sign in with
`openclaw models auth login --provider openai`, then configure:

```json5
{
  channels: {
    discord: {
      voice: {
        enabled: true,
        realtime: {
          provider: "openai",
          model: "gpt-live-1-codex",
          speakerVoice: "cove",
        },
      },
    },
  },
}
```

This route reuses Talk's Gateway-owned WebRTC bridge, with ChatGPT OAuth first
and Platform API-key fallback. For the public API, select `gpt-live-1` and a
supported public voice such as `marin`; Discord uses the Gateway's direct
Platform-key WebSocket bridge. The model and voice must belong to the same
route: `cove` is a Codex GPT-Live voice, and selecting it with `gpt-live-1`
falls back to `marin`. See [OpenAI voice and speech](/providers/openai/voice-and-speech).

Set `channels.discord.voice.realtime.model` to `gpt-live-1.1-codex` to
request GPT-Live 1.1 with ChatGPT sign-in. Unlike `gpt-live-1-codex`,
this selector does not fall back to a Platform API key.

GPT-Live owns response timing and interruption. Discord plays its continuous
audio without waiting for a completed-response event, and does not add local
speaker-start interruption. Microphone audio remains admitted during playback
so GPT-Live can hear and handle interruptions itself. Delegated tasks use the routed OpenClaw agent with
the originating speaker's Discord identity and tool permissions. Room controls
clear buffered local playback before requesting their spoken result; they keep
the continuous provider stream open so it can deliver that result.
The Gateway paces microphone input continuously, including silence between
speaker captures. Playback preserves quiet PCM within an active stream, including
pauses delivered after earlier speech has already played. When no unheard speech
remains for the player's two-second idle grace, accepted audio drains before the
room player is released. Speech arriving during that retirement queues under a
fresh resource so it is not discarded with the old stream.
Continuous playback builds a 120 ms startup buffer to absorb brief delivery
gaps. A 120 ms startup deadline keeps short replies from waiting for a completed
response event.

GPT-Live does not support host-enforced wake-name gating or a forced consult
before every reply. Its defaults leave those policies off. Explicit
`requireWakeName: true` or `consultPolicy: "always"` fails at startup with a
configuration error; remove those settings or choose `gpt-realtime-2.1` when
you need host-controlled turns in a shared meeting. Each speaker still has a
separate voice-model connection; the OpenClaw agent conversation provides
shared room context.

Notes:

- The OpenAI `agent-proxy` response and wake-name policies below require a GA realtime model, such as `gpt-realtime-2.1`. GPT-Live follows its provider-owned response and delegation flow described above.
- Discord voice is opt-in for text-only configs; set `channels.discord.voice.enabled=true` (or keep an existing `channels.discord.voice` block) to enable `/vc` commands, the voice runtime, and the `GuildVoiceStates` gateway intent. `channels.discord.intents.voiceStates` can explicitly override the intent subscription; leave it unset to follow effective voice enablement.
- `voice.mode` controls the conversation path. The default is `agent-proxy`: a realtime voice front end handles turn timing, interruption, and playback, delegates substantive work to the routed OpenClaw agent through `openclaw_agent_consult`, and treats the result like a typed Discord prompt from that speaker. `stt-tts` keeps the older batch STT plus TTS flow. `bidi` lets the realtime model converse directly while exposing `openclaw_agent_consult` for the OpenClaw brain.
- Realtime voice keeps each speaker's audio in a separate provider connection, so delayed transcripts and tool calls retain that speaker's Discord identity. Everyone still uses the same routed OpenClaw agent conversation and one room playback queue. Direct `bidi` conversation history belongs to each speaker's realtime connection; use the OpenClaw agent consult for shared room history. Multiple speakers can consume more provider connections, and provider account limits still apply. The room retains at most eight speaker connections and reclaims idle connections once their captures, requests, and playback have finished.
- `voice.agentSession` controls which OpenClaw conversation receives voice turns. Leave it unset for the voice channel's own session, or set `{ mode: "target", target: "channel:<text-channel-id>" }` to make the voice channel act as the microphone/speaker extension of an existing Discord text channel session such as `#maintainers`.
- When a realtime voice call closes with an agent reply still running, the reply finishes in that voice channel's built-in text chat. `voice.agentSession.target` does not change this destination. Explicit task cancellation delivers nothing. If text-in-voice is unavailable or the bot lacks permission to post, OpenClaw logs a warning and drops the reply; it never redirects it to another channel.
- Steering a running agent from Discord voice requires a backend that can recheck the speaker's permissions at dispatch. Copilot currently lacks this [guarded input capability](/plugins/sdk-agent-harness/attempt-runtime#guarded-active-run-injection); status and cancellation remain available, and you can start a new request.
- `voice.model` overrides the OpenClaw agent brain for Discord voice responses and realtime consults. Leave it unset to inherit the routed agent model. It is separate from `voice.realtime.model`.
- `voice.followUsers` lets the bot join, move, and leave Discord voice with selected users. See [Follow users in voice](/channels/discord/voice-follow#follow-users-in-voice).
- `agent-proxy` routes speech through `discord-voice`, which preserves normal owner/tool authorization for the speaker and target session but hides the agent `tts` tool because Discord voice owns playback. By default, `agent-proxy` gives the consult full owner-equivalent tool access for owner speakers (`voice.realtime.toolPolicy: "owner"`). Models with host-controlled turns strongly prefer consulting the OpenClaw agent before substantive answers (`voice.realtime.consultPolicy: "always"`); GPT-Live uses provider-owned delegation with `consultPolicy: "auto"`. In `always` mode, the realtime layer does not auto-speak filler before the consult answer; it captures and transcribes speech, then speaks the routed OpenClaw answer. If multiple forced consult answers finish while Discord is still playing the first answer, later exact-speech answers are queued until playback idles instead of replacing speech mid-sentence.
- Realtime voice buffers generated audio when Discord playback temporarily falls behind and tolerates brief provider or network gaps. Each provider response keeps its own buffered audio, including native tool continuations. Normal backpressure does not cancel the response, and queued answers wait until Discord finishes playing the previous answer, even if its provider response or audio encoder has already finished.
- GA OpenAI Realtime and xAI interruptions truncate each retained native audio item at the amount Discord consumed. Queued items are discarded at zero, and completed replies that have finished playing are left intact. Playback progress survives temporary gaps in the same response; GA OpenAI Realtime's echo guard uses the combined consumed duration of retained items. GPT-Live handles interruption natively and does not use item truncation.
- If a speaker's realtime connection fails, other speakers stay connected. Check the `realtime speaker failed` log and try speaking again to open a new connection. If the initial provider connection fails during `/vc join`, joining fails while an already-connected recorder keeps recording; check the `realtime session failed terminally` log and retry `/vc join`. Temporary provider reconnects do not end the Discord voice session.
- In `stt-tts` mode, STT uses `tools.media.audio`; `voice.model` does not affect transcription.
- `stt-tts` replies remain active until Discord finishes playing them; long responses are not cut off by a fixed one-minute playback deadline. While one reply is playing, OpenClaw prepares the next reply as a bounded audio file so it can play as soon as the player is free. With an idle player, streaming providers still start playback before the whole clip arrives.
- In realtime modes, `voice.realtime.provider`, `voice.realtime.model`, and `voice.realtime.speakerVoice` configure the realtime audio session. For OpenAI Realtime 2.1 plus the Codex brain, use `voice.realtime.model: "gpt-realtime-2.1"` and `voice.model: "openai/gpt-6-astra"`.
- Realtime voice modes use the host's shared agent-context resolver when available. It tells the model that it speaks for an OpenClaw agent with multiple sessions and includes small `IDENTITY.md`, `USER.md`, and `SOUL.md` profile files by default so fast direct turns keep the same identity, user grounding, and persona as the routed agent. Set `voice.realtime.bootstrapContextFiles` to a subset to customize the profile files, or `[]` to omit them while keeping the agent-context paragraph. On OpenClaw 2026.9.6, the plugin retains that host's profile-only context behavior; `[]` omits the context, and the newer multi-session paragraph is unavailable. Both paths use the host's bootstrap hooks and workspace access. Only those profile files are supported by this setting; `AGENTS.md` stays in the normal agent context. The injected profile context does not replace `openclaw_agent_consult` for workspace work, current facts, memory lookup, or tool-backed actions.
- In OpenAI `agent-proxy` realtime mode, wake-name gating adapts to the room by default: one human can talk naturally without a wake name, while two or more humans must start or end a turn with one. Other bots do not count as people. Set `voice.realtime.requireWakeName: true` to always require a wake name or `false` to never require one. Configured wake names must be one or two words. If `voice.realtime.wakeNames` is unset, OpenClaw uses the routed agent `name` plus `OpenClaw`, falling back to the agent id plus `OpenClaw`. An active wake-name gate disables realtime provider auto-response, routes accepted turns through the OpenClaw agent consult path, and gives a short spoken acknowledgement when an exact leading wake name is recognized from partial transcription before the final transcript arrives. Fuzzy name matching waits for the final transcript, so an unfinished ordinary word does not trigger an acknowledgement. The policy follows live joins and leaves without reconnecting voice.
- The OpenAI realtime provider accepts current Realtime 2 event names and legacy Codex-compatible aliases for output audio and transcript events, so compatible provider snapshots can drift without dropping assistant audio.
- For response-based models, `voice.realtime.bargeIn` controls whether audible microphone input interrupts active realtime playback. Silent packets and speaker-start notifications alone do not interrupt it. If unset, it follows the realtime provider's input-audio interruption setting. GPT-Live ignores this setting because it owns interruption.
- `voice.realtime.minBargeInAudioEndMs` controls the minimum assistant playback duration before a GA OpenAI Realtime barge-in truncates audio. Default: `250`. Set `0` for immediate interruption in low-echo rooms, or raise it for echo-heavy speaker setups. It does not apply to GPT-Live.
- `voice.tts` overrides `tts` for `stt-tts` voice playback only; realtime modes use `voice.realtime.speakerVoice` instead. For an OpenAI voice on Discord playback, set `voice.tts.provider: "openai"` and choose a Text-to-speech voice under `voice.tts.providers.openai.speakerVoice`. `cedar` is a good masculine-sounding choice on the current OpenAI TTS model.
- Per-channel Discord `systemPrompt` overrides apply to voice transcript turns for that voice channel.
- When OpenClaw joins a voice channel, the routed agent session receives a silent system event with the current participant roster. Later participant joins and leaves update that session without triggering an unsolicited spoken reply; Discord display names are treated as untrusted labels. Authorized voice turns also receive a fresh roster snapshot.
- Voice transcript turns and `/vc` commands use Discord entries in `commands.ownerAllowFrom` for owner status. When no Discord command owner is configured, the selected Discord account's `allowFrom` (or legacy `dm.allowFrom`) can still authorize voice access without granting owner status. Agent tool visibility follows the configured tool policy for the routed session.
- Authorized speakers can ask the agent to list or change the current realtime call's voice with `talk_voice`, without command-owner configuration. The change applies to the shared room and keeps saved voice defaults unchanged. Voice control remains bound to the admitted turn and stops when the call ends, the turn finishes or is canceled, or its access policy changes; other owner-only tools retain their usual permissions.
- Canceled or revoked voice turns are not retried as new agent requests. Leaving prevents pending batch turns from starting agent work or speech synthesis. Work already running can finish; transcript recording is managed separately.
- If `voice.autoJoin` has multiple entries for the same guild, OpenClaw joins the last configured channel for that guild.
- Other members' voice-state updates do not overwrite the bot's voice channel, mute, or deaf settings. Those updates still drive participant rosters, occupancy-based auto-join, and follow-user behavior.
- `voice.autoJoin[].whenOccupied` defaults to `false`. Set it to `true` for an auto-managed room that should contain the bot only while at least one human is present. OpenClaw joins on the first human arrival and leaves after the last human departs; the OpenClaw bot and other bots do not count. Startup, fresh gateway sessions, and resumed gateway sessions reconcile from Discord's voice-state roster.
- When an auto-join attempt fails, OpenClaw logs `autoJoin failed` and waits before trying that channel again: 5 seconds after the first failure, doubling up to 10 minutes. Voice-state changes during the wait, including the bot's own leave after a failed start, do not retry early. Credential errors and Discord access errors such as `Missing Access` stop auto-join for that channel and log `autoJoin suppressed` once; fix the credentials or the bot's View Channel and Connect permissions, then run `/vc join` or reload the config. A successful `/vc join` clears the wait.
- Occupancy management owns only sessions that it joined. A manual `/vc join`, standalone transcript-only session, follow-user session, active session in another channel, or other ad-hoc join is not moved or disconnected when the configured room empties. Attaching transcript capture to an occupancy-managed session preserves that ownership.
- `voice.allowedChannels` is an optional residency allowlist. Leave it unset to allow `/vc join` into any authorized Discord voice channel. When set, `/vc join`, startup auto-join, and bot voice-state moves are restricted to the listed `{ guildId, channelId }` entries. Set it to an empty array to deny all Discord voice joins. If Discord moves the bot outside the allowlist, OpenClaw leaves that channel and rejoins the configured auto-join target when one is available.
- `voice.daveEncryption` and `voice.decryptionFailureTolerance` pass through to `@discordjs/voice` join options; the upstream defaults are `daveEncryption=true` and `decryptionFailureTolerance=24`.
- OpenClaw uses the bundled `libopus-wasm` codec for Discord voice receive and realtime raw PCM playback. It ships a pinned libopus WebAssembly build and does not require native opus addons. Discord voice sockets, codecs, playback conversion, and packet pacing run in a worker thread. GPT-Live continuous output travels directly from its media worker to the Discord playback worker rather than relaying every audio chunk through the Gateway event loop. Speaker admission, agent work, and transcripts remain on the Gateway; a busy Gateway can still delay those control operations.
- DAVE's native encryption pool initializes one Rayon thread per CPU on the first membership rekey and is outside JavaScript Worker counts. Operators can bound it by setting `RAYON_NUM_THREADS` in the Gateway service environment; OpenClaw does not set this variable. The limit also applies to child processes that inherit that environment.
- `voice.connectTimeoutMs` controls the initial `@discordjs/voice` Ready wait for `/vc join` and auto-join attempts. Default: `30000`.
- `voice.reconnectGraceMs` controls how long OpenClaw waits for a disconnected voice session to begin reconnecting before destroying it. Default: `15000`.
- In `stt-tts` mode, voice playback does not stop just because another user starts speaking. To avoid feedback loops, OpenClaw does not admit new conversational turns while TTS is playing; an explicitly started capture still records that speech. Speak after playback finishes for the next conversational turn. Response-based realtime models receive audible authorized microphone input as barge-in signals when interruption is enabled; GPT-Live handles incoming audio itself.
- In GA OpenAI Realtime, echo from speakers into an open mic can look like barge-in and interrupt playback. For echo-heavy Discord rooms, set `voice.realtime.providers.openai.interruptResponseOnInputAudio: false` to keep the provider from auto-interrupting on input audio. Add `voice.realtime.bargeIn: true` if you still want audible Discord microphone input to interrupt active playback. The GA OpenAI realtime bridge ignores playback truncations shorter than `voice.realtime.minBargeInAudioEndMs` as likely echo/noise and logs them as skipped instead of clearing Discord playback. These controls do not override GPT-Live's native interruption.
- `voice.captureSilenceGraceMs` controls how long OpenClaw waits after Discord reports a speaker has stopped before finalizing that audio segment for STT. Default: `2000`; raise it if Discord splits normal pauses into choppy partial transcripts.
- When ElevenLabs is the selected TTS provider, Discord voice playback uses streaming TTS and starts from the provider response stream. Providers without streaming support fall back to the synthesized temp-file path.
- OpenClaw watches receive decrypt failures and auto-recovers by leaving/rejoining the voice channel after repeated failures in a short window.
- If receive logs repeatedly show `DecryptionFailed(UnencryptedWhenPassthroughDisabled)` after updating, collect a dependency report and logs. The bundled `@discordjs/voice` line includes the upstream padding fix.
- `The operation was aborted` receive events are expected when OpenClaw finalizes a captured speaker segment; they are verbose diagnostics, not warnings.
- Verbose Discord voice logs include a bounded one-line STT transcript preview for each accepted speaker segment, so debugging shows both the user side and the agent reply side without dumping unbounded transcript text.
- In `agent-proxy` mode, forced consult fallback skips likely incomplete transcript fragments such as text ending in `...` or a trailing connector like "and", plus complete non-actionable closings like "I'll be right back" or "bye". Requests that mention a closing, such as "write a goodbye email", still reach the agent. Closing detection uses a bounded English-language heuristic; unrecognized wording continues to the agent. Logs show `forced agent consult skipped reason=...` when this prevents a stale queued answer.

## Voice messages

Discord voice messages show a waveform preview and require OGG/Opus audio. OpenClaw generates the waveform automatically, but needs `ffmpeg` and `ffprobe` on the gateway host to inspect and convert.

- Provide a **local file path** (URLs are rejected).
- Omit text content (Discord rejects text + voice message in the same payload).
- Any audio format is accepted; OpenClaw converts to OGG/Opus as needed.

The agent sends a voice message with the `message` tool, not from a shell:

```text
message(action="send", channel="discord", target="channel:123", path="/path/to/audio.mp3", asVoice=true)
```
