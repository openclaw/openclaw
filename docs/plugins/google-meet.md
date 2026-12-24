---
summary: "Google Meet plugin: join explicit Meet URLs through Chrome or Twilio with agent talk-back defaults"
read_when:
  - You want an OpenClaw agent to join a Google Meet call
  - You want an OpenClaw agent to create a new Google Meet call
  - You are configuring Chrome, Chrome node, or Twilio as a Google Meet transport
title: "Google Meet plugin"
---

The `google-meet` plugin joins Meet calls for an OpenClaw agent.

- It only joins explicit `https://meet.google.com/...` URLs.
- `googlemeet create` can create a new Meet URL through the Google Meet API (or a browser fallback) and join it by default.
- Chrome participation uses a signed-in Chrome profile, optionally on a paired node. Twilio participation dials a phone number plus PIN/DTMF through the [Voice call plugin](/plugins/voice-call); it cannot dial a Meet URL directly.
- `mode: "agent"` (default) transcribes participant speech with a realtime provider, routes it to the configured OpenClaw agent, and speaks the answer with regular OpenClaw TTS. `mode: "bidi"` uses realtime voice, including GPT-Live with native OpenClaw agent delegation. `mode: "transcribe"` joins observe-only with no talk-back.
- There is no automatic consent announcement when the plugin joins a call. Tell participants yourself.

## Quick start

Install the plugin and the native audio dependencies for the Chrome host, then configure provider authentication. OpenAI is the default transcription provider for `agent` mode; `bidi` mode supports Google Gemini Live and OpenAI realtime voice, including GPT-Live. For GPT-Live with Cove, use the [explicit Live configuration](/plugins/google-meet/config#gpt-live-with-cove). The default agent path on macOS:

```bash
openclaw plugins install @openclaw/google-meet
brew install blackhole-2ch sox
export OPENAI_API_KEY=sk-...
# only needed when realtime.voiceProvider is "google" for bidi mode
export GEMINI_API_KEY=...
```

`blackhole-2ch` installs the `BlackHole 2ch` virtual audio device Chrome routes through. Homebrew's installer requires a reboot before macOS exposes the device:

```bash
sudo reboot
```

After reboot, verify both pieces:

```bash
system_profiler SPAudioDataType | grep -i BlackHole
command -v sox
```

On a Linux desktop with PipeWire-Pulse:

```bash
sudo apt install pipewire-audio pulseaudio-utils # Debian/Ubuntu
systemctl --user --now enable pipewire pipewire-pulse wireplumber
pactl info
command -v pactl pacat parec
```

OpenClaw provisions an `OpenClaw Meeting Audio` null sink and matching source in that desktop user's audio session. Run the Gateway or paired node as the same user that runs Chrome.

Installing the plugin enables it. In a source checkout or custom distribution, or for
`openclaw agent --local`, run `openclaw plugins enable google-meet`. See
[Enable bundled meeting plugins](/plugins/meeting-plugins#enable-bundled-meeting-plugins).
For settings, see [Google Meet configuration](/plugins/google-meet/config).

Check setup, then join:

```bash
openclaw googlemeet setup
openclaw googlemeet join https://meet.google.com/abc-defg-hij
```

`setup` checks what the selected transport and mode need. Fix every `ok: false` check before an agent joins. Use `--transport chrome|chrome-node|twilio` and `--mode` to check a specific combination, and `--json` for machine-readable output:

```bash
openclaw googlemeet setup --transport chrome-node --mode transcribe
```

Or let an agent join through the `google_meet` tool:

```json
{
  "action": "join",
  "url": "https://meet.google.com/abc-defg-hij",
  "transport": "chrome-node",
  "mode": "agent"
}
```

Local Chrome talk-back supports macOS with `BlackHole 2ch` and SoX, or Linux with PipeWire-Pulse and `pactl`/`pacat`/`parec`. On other operating systems, use `mode: "transcribe"`, Twilio dial-in, or a supported macOS/Linux `chrome-node` host.

### Create a meeting

```bash
openclaw googlemeet create --transport chrome-node --mode agent
openclaw googlemeet create --no-join
```

`create` has two paths, reported in the result's `source` field:

- **`api`**: used when Google Meet OAuth credentials are configured.
- **`browser`**: used without OAuth credentials. OpenClaw opens `https://meet.google.com/new` on the pinned Chrome node. The OpenClaw Chrome profile on that node must already be signed in to Google.

`create` joins by default. Pass `--no-join` (CLI) or `"join": false` (tool) to create only the URL.

For API-created rooms, set an explicit access policy instead of inheriting the Google account default:

```bash
openclaw googlemeet create --access-type OPEN --transport chrome-node --mode agent
```

| `--access-type` | Who can join without knocking                                       |
| --------------- | ------------------------------------------------------------------- |
| `OPEN`          | Anyone with the Meet URL                                            |
| `TRUSTED`       | Host org's trusted users, invited external users, and dial-in users |
| `RESTRICTED`    | Invitees only                                                       |

This requires OAuth with the `meetings.space.settings` scope. If your refresh token does not have it, add the scope to your OAuth consent screen and rerun `openclaw googlemeet auth login --json`.

If the browser fallback hits a Google login or Meet permission blocker, the tool returns `manualAction: { reason, message }` with the `browser.nodeId`/`browser.targetId`/`browserUrl`. Report that message and stop opening new Meet tabs until the operator finishes the browser step.

### Observe-only join

Set `"mode": "transcribe"` to listen without talking. This mode needs no virtual audio and does not use the microphone or camera. OpenClaw reads Meet's captions on a best-effort basis in every Chrome mode. `googlemeet status --json` and `googlemeet doctor` report `captioning`, `captionsEnabledAttempted`, `transcriptLines`, `lastCaptionAt`, `lastCaptionSpeaker`, `lastCaptionText`, and a `recentTranscript` tail.

To read the session transcript:

```bash
openclaw googlemeet transcript <session-id>
openclaw googlemeet transcript <session-id> --since <next-index> --json
```

The transcript holds at most 2,000 caption lines; `droppedLines` counts older lines that were lost. It is kept for the four most recently ended sessions and is lost when the Gateway restarts.

OpenClaw also saves the captions and a summary permanently. Use [`openclaw transcripts`](/cli/transcripts) to read or export them, or set `transcripts.enabled: false` to turn them off. Twilio joins have no captions and are not saved.

For a yes/no listen check:

```bash
openclaw googlemeet test-listen <meet-url> --transport chrome-node
```

It joins in transcribe mode, waits for fresh caption/transcript movement, and returns `listenVerified`, `listenTimedOut`, manual-action fields, and current caption health.

<a id="notes" />

## Audio bridge architecture

Chrome talk-back needs a supported virtual-audio device. By default, OpenClaw captures participant audio from the browser, plays assistant audio into the virtual microphone, and keeps meeting audio from being sent back into the call. You can replace parts of this path with your own commands:

| Setting                                                    | Use                                                                                                                             |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `chrome.audioInputCommand` and `chrome.audioOutputCommand` | Your own capture and playback commands. The default format is 24 kHz PCM16. Not supported with GPT-Live.                        |
| `chrome.audioBridgeCommand`                                | An external program that handles all local audio. It must exit after it starts or checks its daemon. Only valid in `bidi` mode. |
| `chrome.bargeInInputCommand`                               | A separate local microphone used to detect interruptions. Not used by GPT-Live, which handles interruptions itself.             |

These commands run on your computer. Use a trusted path or argument list.

`googlemeet speak` makes the agent speak in a Chrome session. `googlemeet leave` ends the session and hangs up a Twilio call. `googlemeet end-active-conference` also closes the conference for an API-managed space.

### Realtime session health

During talk-back sessions, `google_meet` status reports Chrome/audio bridge health: `inCall`, `manualAction`, `providerConnected`, `realtimeReady`, `audioInputActive`, `audioOutputActive`, last input/output timestamps, byte counters, and bridge-closed state. OpenClaw speaks only after `inCall: true`; until then `speechReady` is `false`. See the [status fields](/plugins/google-meet/tool-and-modes#tool).

<a id="where-each-section-moved" />

## More Google Meet pages

### Google Meet transports and hosts

[Google Meet transports and hosts](/plugins/google-meet/transports) — Chrome, Chrome node, and Twilio transports, the Parallels macOS VM topology, and the host audio tools they need.

- <a id="local-gateway-%2B-parallels-chrome"></a><a id="local-gateway-+-parallels-chrome"></a>[Local Gateway + Parallels Chrome](/plugins/google-meet/transports#local-gateway-%2B-parallels-chrome)
- <a id="common-failure-checks"></a>[Common failure checks](/plugins/google-meet/transports#common-failure-checks)
- <a id="install-notes"></a>[Install notes](/plugins/google-meet/transports#install-notes)
- <a id="transports"></a>[Transports](/plugins/google-meet/transports#transports)
- <a id="chrome"></a>[Chrome](/plugins/google-meet/transports#chrome)
- <a id="twilio"></a>[Twilio](/plugins/google-meet/transports#twilio)

### Google Meet OAuth and artifacts

[Google Meet OAuth and artifacts](/plugins/google-meet/oauth-and-artifacts) — Google Cloud credentials, the refresh token, OAuth verification, and reading Meet artifacts, attendance, and exports.

- <a id="oauth-and-preflight"></a>[OAuth and preflight](/plugins/google-meet/oauth-and-artifacts#oauth-and-preflight)
- <a id="create-google-credentials"></a>[Create Google credentials](/plugins/google-meet/oauth-and-artifacts#create-google-credentials)
- <a id="create-or-select-a-project"></a>[Create or select a project](/plugins/google-meet/oauth-and-artifacts#create-or-select-a-project)
- <a id="enable-the-google-meet-rest-api"></a>[Enable the Google Meet REST API](/plugins/google-meet/oauth-and-artifacts#enable-the-google-meet-rest-api)
- <a id="configure-the-oauth-consent-screen"></a>[Configure the OAuth consent screen](/plugins/google-meet/oauth-and-artifacts#configure-the-oauth-consent-screen)
- <a id="add-the-requested-scopes"></a>[Add the requested scopes](/plugins/google-meet/oauth-and-artifacts#add-the-requested-scopes)
- <a id="create-an-oauth-client-id"></a>[Create an OAuth client ID](/plugins/google-meet/oauth-and-artifacts#create-an-oauth-client-id)
- <a id="copy-the-client-id-and-client-secret"></a>[Copy the client ID and client secret](/plugins/google-meet/oauth-and-artifacts#copy-the-client-id-and-client-secret)
- <a id="mint-the-refresh-token"></a>[Mint the refresh token](/plugins/google-meet/oauth-and-artifacts#mint-the-refresh-token)
- <a id="verify-oauth-with-doctor"></a>[Verify OAuth with doctor](/plugins/google-meet/oauth-and-artifacts#verify-oauth-with-doctor)
- <a id="resolve%2C-preflight%2C-and-read-artifacts"></a><a id="resolve-preflight-and-read-artifacts"></a>[Resolve, preflight, and read artifacts](/plugins/google-meet/oauth-and-artifacts#resolve%2C-preflight%2C-and-read-artifacts)
- <a id="live-smoke-test"></a>[Live smoke test](/plugins/google-meet/oauth-and-artifacts#live-smoke-test)
- <a id="create-examples"></a>[Create examples](/plugins/google-meet/oauth-and-artifacts#create-examples)

### Google Meet configuration

[Google Meet configuration](/plugins/google-meet/config) — Plugin config defaults, optional overrides, and the ElevenLabs and Twilio config examples.

- <a id="config"></a>[Config](/plugins/google-meet/config#config)
- <a id="defaults"></a>[Defaults](/plugins/google-meet/config#defaults)
- <a id="optional-overrides"></a>[Optional overrides](/plugins/google-meet/config#optional-overrides)

### Google Meet tool and modes

[Google Meet tool and modes](/plugins/google-meet/tool-and-modes) — Tool actions for agents, session status fields, and the agent and bidi talk-back modes.

- <a id="tool"></a>[Tool](/plugins/google-meet/tool-and-modes#tool)
- <a id="agent-and-bidi-modes"></a>[Agent and bidi modes](/plugins/google-meet/tool-and-modes#agent-and-bidi-modes)

### Google Meet troubleshooting

[Google Meet troubleshooting](/plugins/google-meet/troubleshooting) — The pre-flight live test checklist and fixes for join, speech, creation, and Twilio failures.

- <a id="live-test-checklist"></a>[Live test checklist](/plugins/google-meet/troubleshooting#live-test-checklist)
- <a id="troubleshooting"></a>[Troubleshooting](/plugins/google-meet/troubleshooting#troubleshooting)
- <a id="agent-cannot-see-the-google-meet-tool"></a>[Agent cannot see the Google Meet tool](/plugins/google-meet/troubleshooting#agent-cannot-see-the-google-meet-tool)
- <a id="no-connected-google-meet-capable-node"></a>[No connected Google Meet-capable node](/plugins/google-meet/troubleshooting#no-connected-google-meet-capable-node)
- <a id="browser-opens-but-agent-cannot-join"></a>[Browser opens but agent cannot join](/plugins/google-meet/troubleshooting#browser-opens-but-agent-cannot-join)
- <a id="meeting-creation-fails"></a>[Meeting creation fails](/plugins/google-meet/troubleshooting#meeting-creation-fails)
- <a id="agent-joins-but-does-not-talk"></a>[Agent joins but does not talk](/plugins/google-meet/troubleshooting#agent-joins-but-does-not-talk)
- <a id="twilio-setup-checks-fail"></a>[Twilio setup checks fail](/plugins/google-meet/troubleshooting#twilio-setup-checks-fail)
- <a id="twilio-call-starts-but-never-enters-the-meeting"></a>[Twilio call starts but never enters the meeting](/plugins/google-meet/troubleshooting#twilio-call-starts-but-never-enters-the-meeting)

## Related

- [Meeting plugins overview](/plugins/meeting-plugins)
- [Voice call plugin](/plugins/voice-call)
- [Talk mode](/nodes/talk)
- [ElevenLabs](/providers/elevenlabs) — the speech and transcription provider used in the Meet config examples
- [Building plugins](/plugins/building-plugins)
