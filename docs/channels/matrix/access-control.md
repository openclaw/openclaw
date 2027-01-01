---
summary: "DM and room policy, allowlists, bot-to-bot traffic, and command authorization"
read_when:
  - Deciding who may DM the bot or talk to it in a Matrix room
  - Debugging a Matrix room where the bot stays silent
  - Allowing traffic between two OpenClaw Matrix accounts
title: "Matrix access control"
sidebarTitle: "Access control"
---

Decide who can reach OpenClaw through Matrix and who can run commands.

## Bot-to-bot rooms

Messages from other Matrix accounts configured on the same Gateway are ignored by default. Use `allowBots` to accept them:

```json5
{
  channels: {
    matrix: {
      allowBots: "mentions", // true | "mentions"
      groups: {
        "!roomid:example.org": {
          requireMention: true,
        },
      },
    },
  },
}
```

- `allowBots: true` accepts messages from other configured Matrix bot accounts in allowed rooms and DMs.
- `allowBots: "mentions"` accepts those messages only when they visibly mention this bot in rooms; DMs are still allowed regardless.
- `groups.<room>.allowBots` overrides the account-level setting for one room.
- Accepted configured-bot messages use shared [bot loop protection](/channels/bot-loop-protection). Configure `channels.defaults.botLoopProtection`, then override per-account with `channels.matrix.botLoopProtection` or per-room with `channels.matrix.groups.<room>.botLoopProtection`.
- OpenClaw always ignores messages from its own Matrix user ID.

Use strict room allowlists and mention requirements when enabling bot-to-bot traffic in shared rooms.

## Context visibility

Matrix supports the shared [`contextVisibility`](/channels/groups#context-visibility-and-allowlists) control (`all`, `allowlist`, `allowlist_quote`) for supplemental room context such as fetched reply text, thread roots, and pending history.

## Tool context reads

With the `message` tool, the agent can read messages, reactions, pins, custom emotes, member profiles, and room details. The account's room and DM rules and its `actions` settings apply.

History reads return `nextPageToken` while older messages remain. Pass it back unchanged as `pageToken`, with the same target and `threadId`, to read the next older page. `pageToken` only pages toward older messages; use `after` with a Matrix batch token to page toward newer ones.

## DM and room policy

```json5
{
  channels: {
    matrix: {
      dm: {
        policy: "allowlist",
        allowFrom: ["@admin:example.org"],
        threadReplies: "off",
      },
      groupPolicy: "allowlist",
      groupAllowFrom: ["@admin:example.org"],
      groups: {
        "!roomid:example.org": { requireMention: true },
      },
    },
  },
}
```

Write `dm.allowFrom` as a list, even for one person. If it is text with valid Matrix user IDs, separated by commas or spaces, `openclaw doctor --fix` turns it into a list. It does the same for `"*"` when `dm.policy` is `"open"`. Doctor leaves any other text unchanged, names the setting so you can correct it, and exits with code 1.

To silence DMs entirely while keeping rooms working, set `dm.enabled: false`:

```json5
{
  channels: {
    matrix: {
      dm: { enabled: false },
      groupPolicy: "allowlist",
      groupAllowFrom: ["@admin:example.org"],
    },
  },
}
```

`dm.policy` and `dm.allowFrom` follow the shared [DM policies](/channels/pairing#dm-policies); `groupPolicy`, `groupAllowFrom`, and `groups` follow [Groups](/channels/groups). Approve DM pairing codes with `openclaw pairing approve matrix <CODE>`.

## Slash commands

Slash commands (`/new`, `/reset`, `/model`, `/agents`, `/session`, `/acp`, `/approve`, etc.) work directly in DMs. In rooms you can put the bot's mention first: `@bot:server /new`.

Command senders must pass the same DM, room, and owner rules as for plain messages.
