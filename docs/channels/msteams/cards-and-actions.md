---
summary: "Microsoft Teams Adaptive Card approvals, polls, presentation cards, member info, and targets"
read_when:
  - Sending approvals, polls, or presentation cards to Teams
  - Addressing a Teams user or conversation from the CLI or message tool
  - Resolving roster details for a Teams conversation
title: "Microsoft Teams cards and actions"
sidebarTitle: "Cards and actions"
---

## Member info action

The `member-info` action looks up a person's name, email, and roles in a standard channel. In the current DM or group chat it returns only the sender's user ID. Private and shared channels, and other chats, are not supported.

It needs Graph credentials and the `ChannelSettings.Read.Group` and `TeamMember.Read.Group` RSC permissions, which are in the recommended manifest.

Select a channel with `channelId` in the form `<team-id>/<channel-id>`:

```json5
{
  action: "member-info",
  channel: "msteams",
  channelId: "<team-id>/<channel-id>",
  userId: "<user-id>",
}
```

`search` takes the same `channelId` with a `query` instead of `userId`. Without
`channelId`, both use the current conversation. [Access rules](/channels/msteams/access-control#access-control-dms-+-groups) apply.

## Native approval cards

OpenClaw can post exec and plugin approval requests as cards in the conversation they came from. A card offers the allowed decisions, such as **Approve once**, **Always allow**, and **Deny**, and shows the result afterward.

Turn on each approval type you want:

```json5
{
  approvals: {
    exec: { enabled: true, mode: "session" },
    plugin: { enabled: true, mode: "session" },
  },
  channels: {
    msteams: {
      allowFrom: ["00000000-0000-0000-0000-000000000000"],
    },
  },
}
```

Approvers come from that account's `allowFrom` or `defaultTo` and must be AAD object IDs. Names, email addresses, groups, and conversation IDs do not count. At least one approver is required.

If a card cannot be sent, use `/approve <id> <decision>`. See [Approval forwarding to chat channels](/tools/exec-approvals#approval-forwarding-to-chat-channels) for modes and decisions.

## Polls (Adaptive Cards)

```bash
openclaw message poll --channel msteams --target conversation:<id> \
  --poll-question "..." --poll-option "..." --poll-option "..."
```

- The Gateway must be online to record votes.
- Results are not posted automatically, and there is no CLI command to show them.
- If you have an old `msteams-polls.json` file, run `openclaw doctor --fix` on 2026.9.5 before upgrading further. See [Upgrading very old versions](/install/updating#upgrading-very-old-versions).

## Presentation cards

The `presentation` parameter sends an Adaptive Card. Message text is then optional. Buttons, pie charts, and bar charts render in the card. Select menus and line and area charts are sent as text.

**Agent tool:**

```json5
{
  action: "send",
  channel: "msteams",
  target: "user:<id>",
  presentation: {
    title: "Hello",
    blocks: [{ type: "text", text: "Hello!" }],
  },
}
```

**CLI:**

```bash
openclaw message send --channel msteams \
  --target "conversation:19:abc...@thread.tacv2" \
  --presentation '{"title":"Hello","blocks":[{"type":"text","text":"Hello!"}]}'
```

## Target formats

MSTeams targets use prefixes to distinguish between users and conversations:

| Target type         | Format                           | Example                                                                                                |
| ------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------ |
| User (by ID)        | `user:<aad-object-id>`           | `user:40a1a0ed-4ff2-4164-a219-55518990c197`                                                            |
| User (by name)      | `user:<display-name>`            | `user:John Smith` (requires Graph API)                                                                 |
| Group/channel       | `conversation:<conversation-id>` | `conversation:19:abc123...@thread.tacv2`                                                               |
| Group/channel (raw) | `<conversation-id>`              | `19:abc123...@thread.tacv2`, `19:...@unq.gbl.spaces`, or a bare `a:`/`8:orgid:`/`29:` Bot Framework id |

**CLI examples:**

```bash
# Send to a user by ID
openclaw message send --channel msteams --target "user:40a1a0ed-..." --message "Hello"

# Send to a user by display name (triggers Graph API lookup)
openclaw message send --channel msteams --target "user:John Smith" --message "Hello"

# Send to a group chat or channel
openclaw message send --channel msteams --target "conversation:19:abc...@thread.tacv2" --message "Hello"
```

<Note>
Without the `user:` prefix, names default to group or team resolution. Always use `user:` when targeting people by display name.
</Note>

## Proactive messaging

- The bot can post in a channel or group chat only after it has received a message there.
- The bot can DM `user:<aad-object-id>` once that user has the app installed.
