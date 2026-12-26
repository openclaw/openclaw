---
summary: "Who can reach the agent: DM policy, allowlists, DM session isolation, context visibility, and command authorization"
read_when:
  - Deciding who can DM or trigger the bot
  - Isolating DM sessions for a shared or multi-user inbox
  - Limiting which supplemental context reaches the model
title: "Access control and allowlists"
sidebarTitle: "Access control"
---

## DM access: pairing, allowlist, open, disabled

`dmPolicy` (or `*.dm.policy`) decides who can DM the bot: `pairing` (default), `allowlist`, `open`, or `disabled`. See [DM policies](/channels/pairing#dm-policies) for each value, pairing codes, and approval.

Use pairing or allowlists for DMs. `groupPolicy: "open"` is fine for a private room whose members you trust. Where strangers can join or post, use sender allowlists or require mentions.

### Allowlists (two layers)

- **DM allowlist** (`allowFrom` / `channels.discord.allowFrom` / `channels.slack.allowFrom`; legacy: `channels.discord.dm.allowFrom`, `channels.slack.dm.allowFrom`): who can DM the bot. Approved pairings are added to this list per channel and account. See [Pairing state](/channels/pairing#where-the-state-lives).
- **Group allowlist** (channel-specific): which groups/channels/guilds the bot accepts at all.
  - `channels.whatsapp.groups`, `channels.telegram.groups`, `channels.imessage.groups`: per-group defaults like `requireMention`; when set, also acts as a group allowlist (include `"*"` to keep allow-all behavior). Customize mention triggers with `agents.entries.*.groupChat.mentionPatterns` (for example `["@openclaw", "@mybot"]`) so `requireMention` gates on your own bot names.
  - `groupPolicy="allowlist"` + `groupAllowFrom`: restrict who can trigger the bot inside a group session (WhatsApp/Telegram/Signal/iMessage/Microsoft Teams).
  - `channels.discord.guilds` / `channels.slack.channels`: per-surface allowlists + mention defaults.
  - Group allowlists are checked before mentions. Replying to the bot does **not** bypass `groupAllowFrom`.

Details: [Configuration](/gateway/configuration) and [Groups](/channels/groups)

### DM session isolation (multi-user mode)

By default, all DMs share the main session. If more than one person can DM the bot, isolate their sessions so they do not see each other's context:

```json5
{ session: { dmScope: "per-channel-peer" } }
```

`session.dmScope` values:

| Value                      | Scope                                                                  |
| -------------------------- | ---------------------------------------------------------------------- |
| `main` (config default)    | All DMs share one session.                                             |
| `per-channel-peer`         | Each channel+sender pair gets an isolated DM context (secure DM mode). |
| `per-account-channel-peer` | Like above, split further by account (multi-account channels).         |
| `per-peer`                 | Each sender ID gets one session, whichever channel it comes from.      |

`openclaw security audit` recommends isolation when it finds DMs from several people.

This separates conversations, not permissions. For users who do not trust each other, run [separate gateways](/gateway/security/trust-model).

If the same person contacts you on several channels, use `session.identityLinks` to join those DM sessions. See [Session Management](/concepts/session) and [Configuration](/gateway/configuration).

## Context visibility vs trigger authorization

Two separate concepts:

- **Trigger authorization**: who can trigger the agent (`dmPolicy`, `groupPolicy`, allowlists, mention gates).
- **Context visibility**: what supplemental context reaches the model (reply body, quoted text, thread history, forwarded metadata).

`contextVisibility` controls the second:

- `"all"` (default): supplemental context kept as received.
- `"allowlist"`: supplemental context filtered to senders allowed by active allowlist checks.
- `"allowlist_quote"`: like `allowlist`, but still keeps one explicit quoted reply.

Set per channel or per room/conversation - see [Groups](/channels/groups#context-visibility-and-allowlists).

## Command authorization

Only authorized senders can use slash commands and directives. By default, authorization follows the channel allowlist and pairings. Set `commands.allowFrom` per provider to use a separate list. If a channel allowlist is empty or includes `"*"`, commands are open to everyone on that channel. See [Access groups](/channels/access-groups) and [Slash commands](/tools/slash-commands).

`/exec` changes the current session only. It does not write config.
