---
summary: "Talk controls and behavior in the macOS, iOS, Apple Watch, and Android clients"
read_when:
  - Using Talk from the macOS menu bar or overlay
  - Sharing live camera video from iOS
  - Setting up standalone voice on Apple Watch
  - Using dictation, voice notes, or Talk on Android
title: "Talk client UI"
sidebarTitle: "Client UI"
---

## macOS UI

- **Talk Mode** in the menu bar starts or stops Talk. **Voice & Talk Settings…** opens the native settings.
- **Use realtime Gateway relay** is off by default and applies only to this Mac.
- **Open in Dashboard** opens **Settings → Talk** for provider, model, voice, and transport.
- In the overlay, click the orb to pause or resume, double-click it to stop speaking, and click X to exit Talk.
- Ending Talk in the chat composer stops listening and playback. Agent work already accepted continues. On older Gateways without `talk-session-close-disposition`, ending Talk cancels the work.

## iOS UI

- When the Chat composer is empty and idle, tap **Start voice conversation**. **End voice conversation** stops listening and playback but not agent work already accepted. Use **Stop response** to stop the reply. If you typed a follow-up, clear the draft to see Stop again.
- For camera sharing, set these on the Gateway and use an OpenAI Platform API key with GPT-Live-1.2 access: `talk.realtime.mode: "realtime"`, `talk.realtime.provider: "openai"`, `talk.realtime.transport: "webrtc"`, and `talk.realtime.model: "gpt-live-1.2"`. The camera control appears only on that model.
- The call opens with the camera off. Tap **Share camera** and allow access. The bottom-right preview shows what you share; tap **Switch camera** on it to change lenses.
- **Show chat** keeps the call and camera running. Tap the voice status in Chat to return. **Stop sharing camera** keeps voice connected. Sharing stops when the app leaves the foreground or the call ends.

## Apple status chimes

iOS and macOS play three device-local cues during Talk:

- **Listening**: the call is ready for speech.
- **Call end**: you end a call that reached readiness.
- **Ready for reply**: native speech recognition resumes after a completed spoken reply.

Live calls are always listening, so they don't play **Ready for reply**.
Change each cue under **Status chimes** in the device controls on **Settings → Talk**.
They are on by default, unless you turned off **Phase sounds** on macOS.

## Apple Watch UI

In iPhone **Settings → Apple Watch**, tap **Connect Apple Watch**. Then open
**Talk on Watch** and tap **Start**. If you have several agents, the Watch asks you to
choose one. Each call gets its own chat, with live transcripts and **Mute** and **End**
controls.

Keep the app in the foreground until connected. After that, the call continues in the
background. See [Watch setup and limits](/platforms/ios#standalone-voice).

## Wear OS

To keep talking when the watch screen turns off, open **Controls** and turn on
**Background Live** before starting a call. It’s off by default. Your choice applies
to future calls until you turn it off. Turning it on doesn’t start the microphone.

You can turn **Background Live** off during a call. The call continues in the
foreground and ends when you leave the app. To turn it back on, end the call first.

To end the call from the watch face, tap OpenClaw’s ongoing activity to return
to the app. Tap **Live** again, or tap the active microphone in **Thread**.

Background Live requires an ongoing microphone notification. Allowing watch
notifications also allows chat reply previews. For the microphone indicator only,
open **Controls → Reply alerts** and turn off **OpenClaw replies** in the watch’s
notification settings. Leave **Background Live** on.

If your watch shows **End Live** in the notification, you can also end the call
there. Dismissing the notification ends a background call.

## Android UI

- Tap the composer microphone for on-device dictation. Long-press it to record a
  voice note. Tap the Talk waveform to start Talk. Only one of these can run at a
  time.
- While Talk is active, Chat shows its status, including why native Talk is used
  instead of realtime.
- **End Talk** stops listening and playback, but agent work already accepted continues
  and its answer appears in chat. To cancel the work, say "cancel" before ending the
  call or use Stop in chat. On older Gateways without
  `talk-session-close-disposition`, ending Talk cancels the work.
- Native Talk waits for long answers, up to the Gateway's
  `agents.defaults.timeoutSeconds`.
- Realtime Talk prefers a connected Bluetooth headset microphone, and falls back to
  the default microphone if it disconnects.
- Talk keeps running in the background until you turn it off or the node disconnects.
  Dictation and voice-note recording stop when you leave Chat or the app.
- A navigation prompt or similar sound pauses the microphone. A phone or VoIP call, or
  another app taking over audio, ends Talk.

### Share your camera on Android

Configure OpenAI WebRTC Talk with `gpt-live-1.2` and a Platform API key with model
access. Tap the Talk waveform and allow microphone access. The call opens with the
camera off. Tap **Share camera** and allow access. Use **Switch camera** to change
lenses, or **Stop sharing** to continue with voice alone.

The call and camera stop when you end the call, change conversations, disconnect, or
leave the app. Camera sharing needs an Android System WebView with H.264 WebRTC
support. It does not work behind a reverse proxy that requires Basic authentication.
