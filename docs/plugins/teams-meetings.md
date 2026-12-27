---
summary: "Microsoft Teams meetings plugin: join work or consumer meetings as a Chrome browser guest"
doc-schema-version: 1
read_when:
  - You want an OpenClaw agent to join a Microsoft Teams meeting
  - You need Teams-specific guest policy or manual-action guidance
title: "Microsoft Teams meetings plugin"
---

The `teams-meetings` plugin joins work links under
`teams.microsoft.com/l/meetup-join/...` or
`teams.microsoft.com/meet/<numeric-id>?p=<HashedPasscode>` and consumer links under
`teams.live.com/meet/...` as a guest in the OpenClaw Chrome profile. It does not
create meetings, dial in, call Microsoft Graph, or capture audio/video
recordings.

Use [Meeting plugins](/plugins/meeting-plugins) for shared installation, modes,
Chrome and virtual-audio setup, transcripts, remote-node requirements, and
verification.

`bidi` mode supports the shared GPT-Live voice and native agent delegation.
Use the [shared Live configuration](/plugins/meeting-plugins#configure-teams-or-zoom)
under `plugins.entries.teams-meetings.config`. Live can hear interruptions while
it is speaking.

Keep the entire work meeting URL, including its `p` query parameter. This opaque
value is not the separately displayed meeting passcode. The plugin does not
decode it or convert short links to legacy links. Different `p` values identify
different browser sessions even when the numeric meeting ID is the same.

## Handle Teams policy and manual actions

The plugin fills the guest name, turns the camera off, sets the microphone for the
selected mode, and joins the meeting.

Tenant policy may require sign-in, email verification, organizer admission, or
a browser device-permission decision. The plugin reports these as
`manualAction`. Complete the requested step in the same OpenClaw Chrome profile,
then retry status or speech. It does not bypass tenant policy.

## Tool and Gateway surface

The `teams_meetings` tool supports `join`, `leave`, `status`, `transcript`, and
`speak`. Gateway methods use `teamsmeetings.*`. The node command is
`teamsmeetings.chrome`.

## Related

- [Meeting plugins](/plugins/meeting-plugins)
- [Microsoft Teams channel](/channels/msteams)
