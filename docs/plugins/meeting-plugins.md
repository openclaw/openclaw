---
summary: "Choose and configure Google Meet, Microsoft Teams, Slack huddles, or Zoom participation"
doc-schema-version: 1
read_when:
  - You want an OpenClaw agent to join a video meeting
  - You are choosing between the Google Meet, Microsoft Teams meetings, Slack huddles, and Zoom meetings plugins
  - You need the shared Chrome, virtual-audio, or meeting-mode setup
title: "Meeting plugins"
---

OpenClaw has separate plugins for Google Meet, Microsoft Teams meetings, Slack huddles, and Zoom. All four can join through Chrome, on the Gateway host or on a paired node, and use the same participation modes.

These plugins participate in meetings. They are separate from messaging channels such as the [Microsoft Teams channel](/channels/msteams) and [Slack channel](/channels/slack), and from the [Voice call plugin](/plugins/voice-call).

## Choose a plugin

| Platform        | Plugin                                      | Accepted meeting links                                                                                      | Installation                                         | Participation paths                                      | Platform-specific capabilities                                                                                |
| --------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Google Meet     | [`google-meet`](/plugins/google-meet)       | `meet.google.com/...`                                                                                       | Install from npm or ClawHub; installation enables it | Local Chrome, Chrome on a paired node, or Twilio dial-in | Can create meetings through the Meet API or a signed-in browser; can read supported Meet artifacts with OAuth |
| Microsoft Teams | [`teams-meetings`](/plugins/teams-meetings) | Work links under `teams.microsoft.com/l/meetup-join/...` and consumer links under `teams.live.com/meet/...` | Install from npm or ClawHub; installation enables it | Local Chrome or Chrome on a paired node                  | Guest join for work and consumer meetings                                                                     |
| Slack huddles   | [`slack-huddles`](/plugins/slack-huddles)   | Slack `/huddle/<TEAM>/<CHANNEL>` or `/huddle/<CHANNEL>` links, or a channel id                              | Install from npm or ClawHub; enable explicitly       | Local Chrome or Chrome on a paired node                  | Joins active huddles as a dedicated signed-in Slack user                                                      |
| Zoom            | [`zoom-meetings`](/plugins/zoom-meetings)   | `zoom.us/j/...` and account subdomains such as `example.zoom.us/j/...`                                      | Install from npm or ClawHub; installation enables it | Local Chrome or Chrome on a paired node                  | Guest join through the Zoom Web App                                                                           |

Choose Google Meet when you need meeting creation, Google API artifacts, or a Twilio phone path. Choose Teams or Zoom for direct browser guest participation on those platforms. The Teams and Zoom plugins do not create meetings, dial in, call the vendor API, or capture audio/video recordings.

Choose Slack huddles to call the agent into an active huddle. It requires a
dedicated Slack user signed into the OpenClaw Chrome profile with membership in
the conversation. Slack app and bot tokens cannot join huddles or read their
audio. The plugin does not start huddles or answer incoming rings.

## Enable bundled meeting plugins

Google Meet, Microsoft Teams meetings, and Zoom meetings are off by default in a
source checkout or custom distribution that bundles them. The npm package does not
include them; [install them](#install-or-disable-plugins) instead.

To enable a bundled copy, use the **Plugins** page, or run:

```bash
openclaw plugins enable google-meet teams-meetings zoom-meetings
```

Enable only the entries you need. The Gateway also enables a meeting plugin at
startup when you have configured it. `openclaw agent --local` does not, so enable
the entry explicitly there.

## Choose a mode

The four plugins share the same modes:

| Mode         | Behavior                                                                                              | Audio requirements                                           |
| ------------ | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `agent`      | Realtime transcription goes to the configured OpenClaw agent; regular OpenClaw TTS speaks the reply.  | Chrome talk-back requires a supported virtual-audio backend. |
| `bidi`       | A realtime voice model listens and replies directly, with OpenClaw agent delegation when supported.   | Chrome talk-back requires a supported virtual-audio backend. |
| `transcribe` | Joins observe-only and exposes a bounded live-caption transcript when the platform provides captions. | No virtual-audio bridge.                                     |

Use `transcribe` when the agent only needs meeting text. Use `agent` for normal OpenClaw reasoning and tools. Use `bidi` when fast, direct voice matters more than routing each turn through the regular agent. `bidi` supports GPT-Live.

In `agent` mode, `realtime.toolPolicy: "none"` keeps consult history separate from
the requesting chat. The consult receives the meeting transcript instead of
forking that chat, including when an earlier consult for the same meeting had
inherited chat history. Other tool policies retain their existing context behavior.
The configured agent's workspace instructions still apply; use a separate agent
when the meeting needs different workspace context.

If a warning says that audio cleanup did not complete, check Chrome and the audio
bridge on the host that runs Chrome before retrying. If leaving fails, run `leave`
again.

### Meeting notes

In all three modes, browser joins save completed captions and meeting notes. Notes
update about every five minutes while people speak, using the meeting agent's
utility model. Leaving the meeting writes the final summary. Use
[`openclaw transcripts`](/cli/transcripts) to list, inspect, or export them. No
audio or video is recorded.

Automatic notes are on by default. Set `transcripts.enabled: false` to turn them
off. A `transcribe` session then still shows its live captions. Caption
availability depends on the meeting platform, account, language, and host policy.

## Configure Teams or Zoom

Teams, Zoom, and Slack huddles share these settings, except that the Slack account
supplies the display name. Add an entry only to override a default. This
example changes the guest display name and runs Chrome on a paired node:

```json5
{
  plugins: {
    entries: {
      "teams-meetings": {
        config: {
          defaultMode: "agent",
          chrome: { guestName: "OpenClaw Agent" },
          chromeNode: { node: "meeting-node" },
        },
      },
    },
  },
}
```

Use `"zoom-meetings"` as the entry id for Zoom. Omit `chromeNode` to run
Chrome on the Gateway host.
For Slack, use `"slack-huddles"`, enable the plugin explicitly, and follow its
[account setup](/plugins/slack-huddles#requirements).

| Setting                          | Purpose                                                                           |
| -------------------------------- | --------------------------------------------------------------------------------- |
| `defaultMode`                    | `agent` (default), `bidi`, or `transcribe`                                        |
| `chrome.guestName`               | Guest display name entered on the platform prejoin page                           |
| `chrome.browserProfile`          | OpenClaw browser profile used for the meeting                                     |
| `chrome.audioBackend`            | `auto` (default), `blackhole-2ch`, or `pipewire-pulse`                            |
| `chromeNode.node`                | Paired node id, name, or IP that owns Chrome and the native virtual-audio backend |
| `realtime.transcriptionProvider` | Realtime transcription provider used by `agent` mode                              |
| `realtime.voiceProvider`         | Realtime voice provider used by `bidi` mode                                       |
| `realtime.model`                 | Optional realtime model override                                                  |
| `realtime.agentId`               | Agent consulted in `agent` mode                                                   |
| `realtime.toolPolicy`            | `safe-read-only`, `owner`, or `none`                                              |

For GPT-Live with Cove, set `defaultMode: "bidi"`,
`realtime.voiceProvider: "openai"`, `realtime.model: "gpt-live-1-codex"`, and
`realtime.providers.openai.voice: "cove"`. Sign in with
`openclaw models auth login --provider openai` on the Gateway host. The
[Google Meet configuration example](/plugins/google-meet/config#gpt-live-with-cove)
uses the same fields; substitute `teams-meetings`, `slack-huddles`, or `zoom-meetings` for the
plugin entry.

## Prepare Chrome and audio

Chrome can run on the Gateway host or on a paired node. A remote Chrome node must allow `browser.proxy` plus the platform command:

| Plugin          | Node command           |
| --------------- | ---------------------- |
| Google Meet     | `googlemeet.chrome`    |
| Microsoft Teams | `teamsmeetings.chrome` |
| Slack huddles   | `slackhuddles.chrome`  |
| Zoom            | `zoommeetings.chrome`  |

For `agent` or `bidi` mode through Chrome, install the native audio dependencies on the host that runs Chrome. On macOS:

```bash
brew install blackhole-2ch sox
sudo reboot
system_profiler SPAudioDataType | grep -i BlackHole
command -v sox
```

On a Linux desktop with PipeWire-Pulse, install the PulseAudio command-line tools. OpenClaw creates an `OpenClaw Meeting Audio` device in the desktop user's audio session:

```bash
# Debian/Ubuntu
sudo apt install pipewire-audio pulseaudio-utils
systemctl --user --now enable pipewire pipewire-pulse wireplumber
pactl info
command -v pactl pacat parec
```

Run the Gateway or paired node as the same desktop user that runs Chrome. A root or headless service cannot access that user's audio, and setup fails.

The Gateway host still owns the OpenClaw agent and model credentials when Chrome runs on a paired node. Configure a realtime transcription provider and OpenClaw TTS for `agent` mode, or a realtime voice provider for `bidi` mode. The platform guides contain the provider and audio-command options.

GPT-Live does not work with a custom `chrome.audioInputCommand`. Remove that setting to use it.

## Install or disable plugins

Google Meet, Teams, and Zoom are enabled after installation. Enable Slack huddles
yourself after you set up its dedicated user account:

```bash
openclaw plugins install @openclaw/google-meet
openclaw plugins install @openclaw/teams-meetings
openclaw plugins install @openclaw/slack-huddles
openclaw plugins enable slack-huddles
openclaw plugins install @openclaw/zoom-meetings
```

Disable any meeting plugin you do not use:

```bash
openclaw plugins disable google-meet
```

These changes apply to a running Gateway automatically.

## Verify and join

| Platform        | Setup check                    | Join command                                                                  |
| --------------- | ------------------------------ | ----------------------------------------------------------------------------- |
| Google Meet     | `openclaw googlemeet setup`    | `openclaw googlemeet join 'https://meet.google.com/abc-defg-hij'`             |
| Microsoft Teams | `openclaw teamsmeetings setup` | `openclaw teamsmeetings join 'https://teams.microsoft.com/l/meetup-join/...'` |
| Slack huddles   | `openclaw slackhuddles setup`  | `openclaw slackhuddles join 'channel:C0123ABCD'`                              |
| Zoom            | `openclaw zoommeetings setup`  | `openclaw zoommeetings join 'https://zoom.us/j/1234567890'`                   |

Fix any failed setup check before you join. For a first test, select `transcribe` mode and confirm that status reports an in-call session.

For `agent` or `bidi`, `speechOutputVerified: true` in the status means OpenClaw heard its own speech on the virtual microphone. To confirm that others can hear it, join with a second participant.

## Handle platform policy prompts

Browser automation handles the normal guest-name, prejoin camera and microphone, join, in-call, and leave controls. It does not bypass platform or organizer policy.

- Google Meet may require Google sign-in, host admission, or a browser permission decision.
- Microsoft Teams may require tenant sign-in, email verification, or organizer admission.
- Slack huddles requires a signed-in user and an active huddle; confirmation, another device, request-to-join, or browser permissions can require manual action. Enable the account's captions-on-join preference for caption transcripts.
- Zoom may require authentication, email verification, a passcode, CAPTCHA completion, or host admission; an account can also disable browser join.

When a join or status result includes `manualAction`, complete its reported step in the same OpenClaw Chrome profile before retrying. Repeatedly opening new tabs does not resolve an account, tenant, lobby, or CAPTCHA gate.

Only join meetings where the operator is authorized to add an agent. Tell participants when local policy or consent rules require disclosure of automated participation, transcription, or synthesized speech.

## Discord voice chat

[Discord voice channels](/channels/discord/voice-channels#voice-channels) offer audio-only conversation without a browser. OpenClaw can join a voice channel, listen, and speak replies. It does not send or receive camera video or screen sharing.

<a id="platform-guides" />

## Related

- [Google Meet plugin](/plugins/google-meet)
- [Microsoft Teams meetings plugin](/plugins/teams-meetings)
- [Slack huddles plugin](/plugins/slack-huddles)
- [Zoom meetings plugin](/plugins/zoom-meetings)
- [Manage plugins](/plugins/manage-plugins)
- [Browser control](/tools/browser)
