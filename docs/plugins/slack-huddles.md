---
summary: "Slack huddles plugin: join active huddles through a signed-in Chrome user account"
doc-schema-version: 1
read_when:
  - You want an OpenClaw agent to join a Slack huddle
  - You need to set up the dedicated Slack user or understand manual actions
title: "Slack huddles plugin"
---

The `slack-huddles` plugin joins active Slack huddles through the Slack web client
in the OpenClaw Chrome profile. It uses a dedicated Slack **user account** for
the agent, because Slack has no app or bot API for joining huddles. The plugin is
separate from the [Slack messaging channel](/channels/slack).

Use [Meeting plugins](/plugins/meeting-plugins) for shared modes, Chrome and
virtual-audio setup, transcripts, remote-node requirements, and verification.

## Requirements

- An OpenClaw version at least as new as the plugin's. Install refuses older hosts.
- A dedicated Slack user account signed into Slack in the OpenClaw Chrome profile.
- Membership in the channel or conversation containing the huddle.
- An active huddle, started by a person in Slack.
- Slack's English UI.
- For talk-back (`agent` or `bidi`), BlackHole 2ch and SoX on macOS, or
  PipeWire-Pulse and its command-line tools on Linux, on the host that runs Chrome.

For caption transcripts, turn on Slack's preference to **turn on captions by
default when joining huddles** for the dedicated account. The plugin cannot turn
captions on. Without them, status reports `captioning: false` and stored
transcripts and notes are limited.

## Install and enable

Install the plugin if needed, then enable it explicitly:

```bash
openclaw plugins install @openclaw/slack-huddles
openclaw plugins enable slack-huddles
```

It is disabled by default because it needs a signed-in dedicated Slack user.
Verify prerequisites:

```bash
openclaw slackhuddles setup
```

Sign in using the same Chrome profile that OpenClaw controls. A Slack app's bot
token or user OAuth token does not replace that browser sign-in.

For talk-back, the plugin selects the virtual microphone in Slack's audio
settings: BlackHole 2ch on macOS or the OpenClaw Meeting Audio source on Linux. If
the picker is unavailable, select it manually and retry status. Check with a
second participant that they can hear the agent.

## Configure

The plugin uses the shared meeting configuration. This example uses the normal
agent path and Chrome on a paired node:

```json5
{
  plugins: {
    entries: {
      "slack-huddles": {
        enabled: true,
        config: {
          defaultMode: "agent",
          chrome: {
            browserProfile: "openclaw",
            autoJoin: true,
            audioBackend: "auto",
          },
          chromeNode: { node: "meeting-node" },
        },
      },
    },
  },
}
```

Omit `chromeNode` to run Chrome on the Gateway host. A paired node must allow
`browser.proxy` and `slackhuddles.chrome`; select it with
`plugins.entries.slack-huddles.config.chromeNode.node`.

Use `agent` for OpenClaw reasoning and tools with TTS replies, `bidi` for direct
realtime voice, or `transcribe` for observe-only captions. Configure providers
using the [shared meeting settings](/plugins/meeting-plugins#configure-teams-or-zoom).
The agent appears under the Slack account's display name.

## Join and manage a huddle

In Slack, use **Copy huddle link**, then pass the link to OpenClaw:

```bash
openclaw slackhuddles join 'https://app.slack.com/huddle/T0123ABCD/C0123ABCD'
openclaw slackhuddles status
openclaw slackhuddles leave <session-id>
```

A channel reference also works. Without a workspace id, Slack uses its active
workspace:

```bash
openclaw slackhuddles join 'channel:C0123ABCD' --mode transcribe
```

Accepted inputs:

| Input                                                               | Example                                                                        |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| HTTPS huddle link, with or without the team id                      | `https://app.slack.com/huddle/T0123ABCD/C0123ABCD`                             |
| Channel id, optionally prefixed with `channel:` or `slack:channel:` | `channel:C0123ABCD`                                                            |
| Channel in a specific workspace                                     | `team:T0123ABCD:channel:C0123ABCD` or `slack:team:T0123ABCD:channel:C0123ABCD` |

Channel ids begin with `C`, `G`, or `D`, and team ids with `T` or `E`, followed by
at least eight uppercase letters or digits. Message permalinks, user ids,
`slack://` deep links, and Slack `/client/...` browser URLs are not accepted.

The `slack_huddles` tool supports `join`, `leave`, `status`, `transcript`, and
`speak`. Its join `url` can be a huddle link or channel reference. In a Slack
conversation, the **Conversation info** `chat_id` carries the channel id.
Gateway methods use `slackhuddles.*`; the node command is `slackhuddles.chrome`.
The transcript source provider is `slack-huddle`, with alias `slack-huddles`;
stored transcripts use the provider name **Slack huddle**.

## Handle manual actions

With `chrome.autoJoin: true`, the plugin clicks **Join Huddle** for an active
huddle when the account is not already in another one. It always joins muted. For
talk-back, it unmutes only after Slack reports the virtual microphone as the
input, so the host's physical microphone never goes live. `transcribe` stays
muted. The camera stays off.

| Reason                        | Action                                                                                                                |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `slack-login-required`        | Sign the OpenClaw Chrome profile into the dedicated Slack account, then retry.                                        |
| `slack-huddle-not-active`     | No one is in this huddle yet. Start the huddle in Slack, then ask again.                                              |
| `slack-confirmation-required` | Read and complete the reported confirmation in Slack. The plugin does not confirm switching huddles or other prompts. |
| `slack-session-conflict`      | The account is already in another huddle, in this browser or on another device. Leave it, then retry.                 |
| `slack-admission-required`    | Complete the request-to-join step and wait for admission. Refresh status after admission.                             |
| `slack-permission-required`   | Resolve the browser microphone permission prompt in the OpenClaw Chrome profile.                                      |

Leave uses Slack's **Leave Huddle** control. It never ends the huddle for everyone.

## Limits

- The plugin does not start huddles, answer incoming rings, or join occupied
  channels automatically. It has no screen sharing, canvas, AI notes, or emoji
  controls, and does not record audio or video.
- Use one huddle per dedicated Slack account; another device using that account
  can cause a session conflict.
- Keep the OpenClaw Slack tab on the huddle's channel. On any other view, status
  reports the call as unverified, and audio, captions, and Leave stay blocked.
- Slack does not sanction automated user clients, and changes to its web client
  can break the plugin.

## Related

- [Meeting plugins](/plugins/meeting-plugins)
- [Slack channel](/channels/slack)
- [Transcripts CLI](/cli/transcripts)
