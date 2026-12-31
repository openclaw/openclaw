---
summary: "Use wake words and push-to-talk in the macOS app"
read_when:
  - Setting up wake words or push-to-talk on a Mac
  - Voice Wake cannot be enabled or does not send
title: "Voice wake (macOS)"
---

## Requirements

Voice Wake and push-to-talk require macOS 26.2 or newer.

Voice Wake also needs on-device speech recognition for the selected language and never
uses network recognition. Push-to-talk and Talk Mode may use Apple's network services. So may
Quick Chat dictation until its [voice pack](/platforms/mac/webchat) is downloaded.

## Modes

- **Wake word** (default): the Mac listens on-device for a trigger word. Pause briefly after
  the trigger, then speak. It sends after 2 seconds of silence, or 5 seconds if it heard only
  the trigger. A capture ends after 120 seconds.
- **Push-to-talk**: hold the right Option key and speak. Release it to send. This needs
  Microphone, Speech Recognition, and Accessibility or Input Monitoring permission. Some
  external keyboards do not report the right Option key correctly.

The wake word pauses while push-to-talk or Talk Mode uses the microphone. Push-to-talk is
unavailable during Talk Mode. For how the on-screen text behaves, see
[Voice overlay](/platforms/mac/voice-overlay).

<a id="user-facing-settings" />

## Settings

Open **Dashboard → Settings → Talk → This Mac**. Microphone and speech permissions are
under **Dashboard → Settings → This Mac → Permissions**.

- **Voice Wake** turns wake-word listening on or off. If your language lacks on-device
  recognition, the page explains why it cannot be enabled.
- **Hold Right Option to talk** turns on push-to-talk.
- Language and microphone pickers select this Mac's input. If the selected microphone
  disconnects, the app uses the system default until it returns.
- The microphone test shows a live level meter and does not send speech.
- Trigger words are [Gateway settings](/nodes/voicewake). The Mac uses the Primary Gateway's
  list.
- Other options cover trigger and send chimes, starting Talk Mode on wake, Talk phase
  sounds, Shift-to-stop, and realtime relay.

<a id="forwarding-behavior" />

## Where your message goes

The message goes to the active WebChat session, or to the Gateway's main session. The reply
uses that session's delivery channel, or WebChat if it has none. OpenClaw adds a line with
this Mac's name before your text.

If sending fails, the overlay keeps the text so you can retry. "Sent" means the Gateway
accepted the message, not that the agent finished.

## Related

- [Voice wake](/nodes/voicewake)
- [Voice overlay](/platforms/mac/voice-overlay)
- [macOS app](/platforms/macos)
