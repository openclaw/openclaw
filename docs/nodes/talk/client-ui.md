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

In iPhone **Settings → Accessories → Apple Watch**, tap **Connect Apple Watch**. Then open
**Talk on Watch** and tap **Start**. If you have several agents, the Watch asks you to
choose one. Each call gets its own chat, with live transcripts and **Mute** and **End**
controls.

During a call, the lobster reacts to the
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
complication. The Watch never switches paths on its own. Pairing again restores direct audio.

To check the paired Gateway between calls, scroll to the bottom of **Talk on
Watch** and tap **Show Gateway address**. Tap the address to hide it. Starting
a call or leaving the screen hides it again.

Keep the app in the foreground until connected. After that, the call continues in the
background. See [Watch setup and limits](/platforms/ios#standalone-voice).

### Watch face shortcuts

For a large Talk button under the time, open **Settings → Accessories → Apple Watch** on iPhone. The preview shows the finished **X-Large** face. Tap **Open red X-Large in Watch** and confirm in Apple's Watch app. You can also add **X-Large** directly from the Face Gallery.

On Apple Watch, touch and hold the face, tap **Edit**, swipe to **Complications**, and choose **OpenClaw → Lobster** in the middle slot. Press the Digital Crown to save, then tap the face. You can also use a circular slot on another face.

Tap the lobster to start **Talk on Watch** without tapping **Start** again. Adding the face never starts the microphone. The lobster stays still on the face and reacts to speech inside the app.

For three shortcuts on one face, choose **Infograph** in the Face Gallery.
Edit its corners on your watch and choose **OpenClaw** in each:

- **Chat** (top left) opens the chat synced from your iPhone.
- **Lobster** (top right) starts a separate Watch call. You can star an agent to skip the picker.
- **Dictate** (bottom right) opens the system message input for the synced chat. Use the microphone or keyboard and confirm the message to request a spoken reply.

If Dictate asks you to refresh, open the chat in OpenClaw on iPhone, then tap **Refresh** in Chat on your watch.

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
