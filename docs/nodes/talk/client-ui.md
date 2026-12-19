---
summary: "Talk controls and behavior in the macOS, Apple Watch, and Android clients"
read_when:
  - Using Talk from the macOS menu bar or overlay
  - Setting up standalone voice on Apple Watch
  - Using dictation, voice notes, or Talk on Android
title: "Talk client UI"
sidebarTitle: "Client UI"
---

## macOS UI

- Menu bar: **Voice & Talk Settings…** opens the native **Voice & Talk** settings page.
- Native settings: **Use realtime Gateway relay** is a local, default-off opt-in for this Mac.
- **Open in Dashboard** hands provider, model, voice, and transport setup to Control UI **Settings → Talk** under **Connections**.
- Menu bar: **Talk Mode** starts or stops the current Talk session.
- Chat composer: ending Talk stops listening and playback without canceling accepted agent work when the Gateway advertises `talk-session-close-disposition` (older Gateways keep their legacy aborting close). While Talk is active, the Talk control stays reachable alongside Stop or Send when a draft or stoppable response is present.
- Overlay: the orb renders the universal talk waveform (shared with iOS, watchOS, and Android). Listening follows the live mic level, Speaking follows the actual TTS playback envelope, Thinking breathes softly. Click the orb to pause/resume, double-click to stop speaking, click X to exit Talk mode.

## iOS UI

- An empty, idle Chat composer shows **Start voice conversation** in the same slot as **Send** and **Stop response**. While Talk is live, **End voice conversation** sits with the call controls and stops listening and playback without canceling accepted agent work. **Stop response** stays reachable during and after the call while there is a reply to stop; if a sendable follow-up takes its place, clear the draft to show Stop again.
- On iPhone, Talk has no camera controls. To attach a photo, end Talk and tap **+** → **Camera** in Chat.
- Realtime relay closes send `disposition: "detach"` when the Gateway advertises `talk-session-close-disposition` (older Gateways keep their legacy aborting close); direct WebRTC stops preserve accepted consult runs by default.
- Ending Talk does not retarget chat focus if the active Talk call belongs to a different session than the displayed chat.

## Apple status chimes

iOS and macOS play three device-local cues during Talk:

- **Listening**: the call is ready for speech.
- **Call end**: you end a call that reached readiness.
- **Ready for reply**: native speech recognition resumes after a completed spoken reply.

Live calls are always listening, so they don't play **Ready for reply**.
Use **Status chimes** in the device controls on **Settings → Talk** to change each cue.
The cues default to on. An existing macOS **Phase sounds** opt-out keeps unset chime preferences off.
On macOS, **Phase sounds** keeps the Tink cue.

## Apple Watch UI

Tap **Connect Apple Watch** in iPhone **Settings → Accessories → Apple Watch**, then open
**Talk on Watch** and tap **Start**. Voice is included without a separate enable
setting; setup alone does not activate the microphone. The Watch asks you to choose an agent when
more than one is available, creates a separate chat for the call, and shows
the latest speech transcripts with **Mute** and **End** controls. It does not run
the agent or stock Codex runtime locally.

On the **X-Large** face, put **OpenClaw → Lobster** in the middle slot
to start a call with one tap. During a call, the lobster reacts to the
microphone while listening and to the reply as it plays. The status text
stays visible with Reduce Motion on. Tap the microphone to mute or unmute
and the red phone to hang up.

To skip the picker when you tap **Lobster**, start a call from **Talk on Watch**
and tap the star beside an agent. Tap the agent's name to continue the call.
Starting from the app still lets you choose between multiple agents. If the
favorite is missing, the Watch asks you to choose instead of calling another
agent. To reset this shortcut, tap **Clear favorite** between calls.

Turn on **Agent avatar** between calls to see the selected agent's picture or
emoji during a call. If no avatar is available, the lobster stays on screen.
The complication always shows the lobster.

The Watch shows **Working** when it receives an agent task update. With
direct audio, this requires a Gateway that reports task progress for the
current voice turn. After a confirmed success, the lobster jumps. If the
call is in the background and Watch notifications are enabled, a quiet
notification tells you a reply is ready without showing your request or
the reply.

Audio goes directly to the voice provider by default. To send microphone
and reply audio through your paired Gateway, turn on **Gateway audio** in
**Talk on Watch** between calls. This choice also applies to the **Lobster**
complication. The Watch never switches paths on its own.

To check the paired Gateway between calls, scroll to the bottom of **Talk on
Watch** and tap **Show Gateway address**. Tap the address to hide it. Starting
a call or leaving the screen hides it again.

Keep the app in the foreground until connected. Established calls use
background audio; an unfinished startup stops if backgrounded. Physical
wrist-down, speaker routing, cellular handoff, and long-call endurance remain
unverified. Simulator results and macOS provider-audio checks are not proof of
Watch background behavior. See [Watch setup and limits](/platforms/ios#standalone-voice).

## Android UI

- Android's main navigation is **Home**, **Chat**, and **Settings**. Voice input
  lives in the Chat composer rather than a separate Voice tab.
- Tap the composer microphone for on-device dictation. Long-press it to record
  a voice-note attachment. Start continuous Talk from the Talk waveform.
- While Talk is active, Chat shows its current status. Native Talk identifies
  device speech recognition and the configured Talk voice, and explains when
  the Gateway does not advertise GPT-Live relay support or explicitly rejects
  relay support for the configuration.
  Explicit `stt-tts` mode is shown as native Talk, not as a realtime failure.
- **End Talk** stops listening and playback without canceling accepted agent
  work. Its answer can still finish in chat history. To cancel work instead, say
  "cancel" before ending the call or use the chat run's Stop control. Realtime
  detachment requires a Gateway that advertises `talk-session-close-disposition`;
  older Gateways retain their legacy aborting close.
- Native Talk uses the Gateway's `agents.defaults.timeoutSeconds` for agent runs.
  It keeps waiting while the Gateway reports its run in flight, including answers
  that take longer than 30 seconds.
- Dictation, voice-note recording, and Talk are mutually exclusive microphone
  paths; starting one stops or blocks the others.
- Realtime Talk prefers a connected Bluetooth Classic or BLE headset
  microphone; if it disconnects, the app requests another headset input or
  falls back to the default microphone, restoring the default preference once
  capture stops.
- Realtime Talk requests Android communication mode and audio focus, using a
  connected external output or the built-in speaker. Microphone audio is sent
  during playback only while acoustic echo cancellation is enabled and the
  communication mode and focus remain active. Without echo cancellation,
  microphone audio is not sent during playback. Android presentation timestamps
  estimate playback completion when available. Routes without usable timestamps use
  approximate playback position plus the nominal PCM duration; this cannot
  guarantee that all acoustic output has drained on every device.
- Permanently losing audio focus or encountering a playback-device failure ends
  realtime Talk with an error. While another app holds transient focus, such as
  a navigation prompt or notification sound, Talk stops sending microphone audio
  until focus returns. Talk lowers its own speech if Android allows it to keep
  playing quietly; otherwise Talk is silent. A transient loss still ends Talk
  when a call appears to take over: a phone call, a ringtone, or another app
  capturing voice-communication audio, which most VoIP apps do during a call.
  This is best effort; a VoIP app that uses neither signal only interrupts Talk. Interrupting a reply clears queued output before capture resumes;
  stopped sessions cannot acknowledge playback through a replacement Gateway.
- Realtime **Thinking** follows provider response generation or an accepted
  OpenClaw consult, not input transcription, which may finish after the answer.
  Direct replies without a provider or Gateway response-start signal stay
  **Listening** until output arrives. Empty completed responses return to **Listening**;
  buffered audio stays **Speaking** until playback drains.
- Dictation and voice-note recording stop when the app leaves the foreground or
  the user leaves Chat.
- Talk Mode keeps running until toggled off or the node disconnects, using Android's microphone foreground-service type while active.
- Android streams `pcm_8000`, `pcm_16000`, `pcm_22050`, `pcm_24000`, `pcm_32000`, `pcm_44100`, and `pcm_48000` through `AudioTrack`.
