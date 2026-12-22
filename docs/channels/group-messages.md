---
summary: "WhatsApp group message handling — activation, allowlists, sessions, and context injection"
read_when:
  - Configuring WhatsApp groups specifically
  - Changing WhatsApp activation modes (`mention` vs `always`)
  - Tuning WhatsApp group session keys or pending-message context
title: "WhatsApp group messages"
sidebarTitle: "WhatsApp groups"
---

OpenClaw can sit in WhatsApp groups, answer only when mentioned, and keep each group separate from your DMs. This page covers WhatsApp specifics. For rules shared by all channels, see [Groups](/channels/groups).

## Behavior

**Activation.** The mode is `mention` (default) or `always`. Set it with `requireMention` under `channels.whatsapp.groups`, or per group with [`/activation`](#activation-command-owner-only).

In `mention` mode, any of these wakes the agent:

- a WhatsApp @-mention
- a configured mention pattern
- `@<number>` or `@+<number>` with the bot's full phone number
- a quoted reply to one of the bot's messages (not in self-chat setups that share your number)

In `always` mode, the agent handles every allowed message and replies by default. To let it stay silent, set `surfaces.whatsapp.silentReply.group: "allow"`; see [Silent replies](/concepts/messages#silent-replies). A [Decision Model](/concepts/decision-models#group-participation) can also decide whether an unmentioned message gets a reply.

**Group allowlist.** When `channels.whatsapp.groups` is set, only listed group JIDs are allowed. Add `"*"` to allow all groups. Dropped messages leave a log hint.

**Sender policy.** `channels.whatsapp.groupPolicy` is `allowlist` (default), `open`, or `disabled`. `allowlist` uses `channels.whatsapp.groupAllowFrom`, or `channels.whatsapp.allowFrom` when that is unset. No sender can trigger the bot until you add one.

**Sessions.** Each group has its own session, `agent:<agentId>:whatsapp:group:<jid>`. Non-default accounts append `:thread:whatsapp-account-<accountId>`. Directives such as `/verbose on` or `/think high` affect only that group.

**Context.** Messages that did not wake the agent (default 50) are included with the next mention. Each line shows the sender, for example `[WhatsApp <groupJid> <timestamp>] Alice (+447700900123): text`. The agent also receives the group subject and members as untrusted metadata.

Mentions inside disappearing and view-once messages work too.

## Config example (WhatsApp)

Make display-name pings work even when WhatsApp strips the visual `@` from the text body:

```json5
{
  channels: {
    whatsapp: {
      groups: {
        "*": { requireMention: true },
      },
      historyLimit: 50, // pending group context window (default 50)
    },
  },
  agents: {
    entries: {
      main: {
        groupChat: {
          mentionPatterns: ["@?openclaw", "\\+?15555550123"],
        },
      },
    },
  },
}
```

Notes:

- `mentionPatterns` follow the shared [mention gating](/channels/groups#mention-gating-default) rules.
- The pending-context window resolves as `channels.whatsapp.accounts.<id>.historyLimit` → `channels.whatsapp.historyLimit` → `messages.groupChat.historyLimit` → 50.

### Activation command (owner-only)

Use the group chat command:

- `/activation mention`
- `/activation always`

Your number must be in the account's `allowFrom` (or be the bot's own number when `allowFrom` is unset) and you must be a command owner, for example through `commands.ownerAllowFrom`. Send `/status` as a standalone message in the group to see the current mode.

## How to use

1. Add your WhatsApp account (the one running OpenClaw) to the group.
2. Mention the bot through WhatsApp, say `@openclaw ...` when configured, or use `@15555550123` with the bot's number. Only allowlisted senders can trigger it unless you set `groupPolicy: "open"`.
3. Send session commands (`/verbose on`, `/trace on`, `/think high`, `/new` or `/reset`, `/compact`) as standalone messages. They apply only to that group.

If the bot does not answer, run the Gateway with `--verbose` and look for `inbound web message` entries with `from: <groupJid>`.

<a id="known-considerations" />
<a id="testing-verification" />

## Limits

- Heartbeats run in the agent's main session, never in group sessions.
- An identical repeated batch of messages can be skipped as an echo.
- Typing indicators follow `agents.entries.*.typingMode` and `agents.defaults.typingMode`.

## Related

- [Groups](/channels/groups)
- [Channel routing](/channels/channel-routing)
- [Broadcast groups](/channels/broadcast-groups)
