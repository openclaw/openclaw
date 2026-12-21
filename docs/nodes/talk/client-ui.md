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
- Chat composer: ending Talk stops listening and playback without canceling accepted agent work (this needs a Gateway that advertises `talk-session-close-disposition`; older Gateways cancel the work). While Talk is active, the Talk control stays reachable alongside Stop or Send when a draft or stoppable response is present.
- Overlay: the orb renders the universal talk waveform (shared with iOS, watchOS, and Android). Listening follows the live mic level, Speaking follows the actual TTS playback envelope, Thinking breathes softly. Click the orb to pause/resume, double-click to stop speaking, click X to exit Talk mode.

## iOS UI

- An empty, idle Chat composer shows **Start voice conversation** in the same slot as **Send** and **Stop response**. While Talk is live, **End voice conversation** sits with the call controls and stops listening and playback without canceling accepted agent work. **Stop response** stays reachable during and after the call while there is a reply to stop; if a sendable follow-up takes its place, clear the draft to show Stop again.
- On iPhone, Talk has no camera controls. To attach a photo, end Talk and tap **+** → **Camera** in Chat.

## Apple status chimes

iOS and macOS play three device-local cues during Talk:

- **Listening**: the call is ready for speech.
- **Call end**: you end a call that reached readiness.
- **Ready for reply**: native speech recognition resumes after a completed spoken reply.

Live calls are always listening, so they don't play **Ready for reply**.
Use **Status chimes** in the device controls on **Settings → Talk** to change each cue.
The cues default to on. A macOS **Phase sounds** opt-out keeps unset chime preferences off.
On macOS, **Phase sounds** keeps the Tink cue.

## Apple Watch UI

Tap **Connect Apple Watch** in iPhone **Settings → Apple Watch**, then open
**Talk on Watch** and tap **Start**. Voice is included without a separate enable
setting; setup alone does not activate the microphone. The Watch asks you to choose an agent when
more than one is available, creates a separate chat for the call, and shows
the latest speech transcripts with **Mute** and **End** controls. It does not run
the agent or stock Codex runtime locally.

Keep the app in the foreground until connected. Established calls use
background audio; an unfinished startup stops if backgrounded. See [Watch setup and limits](/platforms/ios#standalone-voice).

## Android UI

Tap **Start live camera** in the Chat composer and allow microphone access.
When the call connects, tap **Share camera** and allow camera access. Use **Switch camera**,
**Mute**, and **Stop sharing camera** during the call; **End** closes it.
The full-screen call centers the agent identity and status, with the actual
camera feed in a bottom-right tile and call controls at the top.
Camera and microphone capture stop when you close the dialog, change
conversations, disconnect, or leave the app. Voice-only Talk remains available
through its existing controls. Live camera requires Android System WebView
with H.264 WebRTC support and a Gateway configured with GPT-Live-1.2 API access.
A reverse proxy that requires Basic authentication cannot share the offer
request’s authorization header with the session token.

- Android's main navigation is **Home**, **Chat**, and **Settings**. Voice input
  lives in the Chat composer rather than a separate Voice tab.
- Tap the composer microphone for on-device dictation. Long-press it to record
  a voice-note attachment. Start continuous Talk from the Talk waveform.
- While Talk is active, Chat shows its status, including why native Talk is
  used instead of realtime relay. Explicit `stt-tts` mode shows as native Talk.
- **End Talk** stops listening and playback without canceling accepted agent
  work. Its answer can still finish in chat history. To cancel work instead, say
  "cancel" before ending the call or use the chat run's Stop control. This
  needs a Gateway that advertises `talk-session-close-disposition`; older
  Gateways cancel the work.
- Native Talk uses the Gateway's `agents.defaults.timeoutSeconds` for agent runs.
  It keeps waiting while the Gateway reports its run in flight, including answers
  that take longer than 30 seconds.
- Dictation, voice-note recording, and Talk are mutually exclusive microphone
  paths; starting one stops or blocks the others.
- Realtime Talk prefers a connected Bluetooth Classic or BLE headset
  microphone; if it disconnects, the app requests another headset input or
  falls back to the default microphone, restoring the default preference once
  capture stops.
- Realtime Talk uses a connected external output or the built-in speaker.
  Microphone audio is sent during playback only while acoustic echo
  cancellation is enabled.
- Permanently losing audio focus or a playback-device failure ends realtime
  Talk with an error. While another app holds transient focus, such as a
  navigation prompt, Talk pauses the microphone and lowers or mutes its speech.
  A phone call, ringtone, or VoIP call taking over ends Talk.
- Realtime **Thinking** shows while the provider generates a response or an
  OpenClaw consult runs; buffered audio stays **Speaking** until playback
  drains.
- Dictation and voice-note recording stop when the app leaves the foreground or
  the user leaves Chat.
- Talk Mode keeps running until toggled off or the node disconnects, using Android's microphone foreground-service type while active.
- Android streams `pcm_8000`, `pcm_16000`, `pcm_22050`, `pcm_24000`, `pcm_32000`, `pcm_44100`, and `pcm_48000` through `AudioTrack`.
