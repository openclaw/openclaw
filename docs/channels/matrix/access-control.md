---
summary: "DM and room policy, allowlists, bot-to-bot traffic, and command authorization"
read_when:
  - Deciding who may DM the bot or talk to it in a Matrix room
  - Debugging a Matrix room where the bot stays silent
  - Allowing traffic between two OpenClaw Matrix accounts
title: "Matrix access control"
sidebarTitle: "Access control"
---

Who may reach OpenClaw through Matrix, which supplemental context it keeps, and which senders may run commands.

## Bot-to-bot rooms

By default, Matrix messages from other configured OpenClaw Matrix accounts are ignored. Use `allowBots` to intentionally allow inter-agent traffic:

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
- OpenClaw still ignores messages from the same Matrix user ID to avoid self-reply loops.
- Matrix has no native bot flag; OpenClaw treats "bot-authored" as "sent by another configured Matrix account on this OpenClaw gateway".

Use strict room allowlists and mention requirements when enabling bot-to-bot traffic in shared rooms.

## Context visibility

Matrix supports the shared [`contextVisibility`](/channels/groups#context-visibility-and-allowlists) control (`all`, `allowlist`, `allowlist_quote`) for supplemental room context such as fetched reply text, thread roots, and pending history.

## Tool context reads

The official Matrix plugin supports message-tool reads of messages, reactions, pins, custom emotes, member profiles, and room details when bundled or installed from npm or ClawHub. These reads use the selected account's room and DM scope checks and its `actions` settings. Member profiles require membership in the requested room; custom emotes include that room's packs and the account's personal pack.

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

Write `dm.allowFrom` as a list, even for one person. If it is text with one valid Matrix user ID, `openclaw doctor --fix` turns it into a list. It does the same for `"*"` when `dm.policy` is `"open"`. Doctor leaves any other text unchanged and names the setting so you can correct it.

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

If an unapproved Matrix user keeps messaging before approval, OpenClaw reuses the same pending pairing code and may send a reminder reply after a short cooldown instead of minting a new code.

## Slash commands

Slash commands (`/new`, `/reset`, `/model`, `/agents`, `/session`, `/acp`, `/approve`, etc.) work directly in DMs. In rooms, OpenClaw also recognizes commands prefixed with the bot's own Matrix mention, so `@bot:server /new` triggers the command path without a custom mention regex - this keeps the bot responsive to the room-style `@mention /command` posts that Element and similar clients emit when a user tab-completes the bot before typing the command.

Authorization rules still apply: command senders must satisfy the same DM or room allowlist/owner policies as plain messages.

Command authorization does not make ordinary messages commands. Plain room messages still follow the configured [visible-reply and silence policies](/gateway/config-channels/mention-gating-and-history).
