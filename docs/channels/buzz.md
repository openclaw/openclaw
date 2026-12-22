---
summary: "Connect OpenClaw agents to Buzz rooms"
read_when:
  - You want people to reach an OpenClaw agent from Buzz
  - You are setting up a Buzz bot identity and room access
  - You are troubleshooting a Buzz connection
title: "Buzz"
---

Buzz is an official channel plugin that connects OpenClaw agents to team rooms
in a hosted or self-hosted Buzz workspace.

<a id="what-it-does" />

It supports text, rich-content, and structured-diff messages, threads, typing,
native mentions, sender allowlists, and room and member directories. Direct
messages, media and files, native reactions, room creation and administration,
automatic relay and room-role approval, and guided identity rotation are not
supported.

<a id="buzz-identity-and-room-model" />

Buzz uses Nostr keypairs. The **private key** stays with the Gateway and signs
messages. The **public key** identifies the bot for relay approval, the room
**Bot** role, and sender allowlists. Each room has a UUID and is a separate group
conversation; one bot identity can serve many rooms.

## Before you start

You need:

1. The `wss://` relay URL for your Buzz workspace.
2. A Buzz owner or admin who can approve a bot identity.
3. At least one room where the bot can be added with the **Bot** role.

<Warning>
Never give OpenClaw a human Buzz owner's private key. OpenClaw creates or uses a
dedicated bot identity and displays the public key that an admin needs for
approval.
</Warning>

## Install

```bash
openclaw plugins install @openclaw/buzz
```

Check the [application result](/plugins/manage-plugins#apply-changes-and-inspect) after installing or updating the plugin.

## Guided setup

```bash
openclaw channels add --channel buzz
```

1. Choose an existing Buzz account or add a named account, and enter the relay
   URL if it has none.
2. Reuse the account's bot identity or generate one.
3. Give the displayed public key to a room owner or admin, who
   [grants the **Bot** role](#bot-approval). If the wait expires, choose Retry
   (same relay and identity) or Back.
4. Select rooms and the default outbound room. At least one authorized room is
   required.
5. Save. When the Gateway is running, OpenClaw verifies the room.

Fresh setup accepts messages from current room members without a mention.
Rerunning setup preserves mention and sender-allowlist settings and existing
`privateKey` and `authTag` SecretRefs; if a secret is unavailable, setup reports
the error and saves nothing.

### Bot approval

Every target room must contain the bot identity with the **Bot** role; a human
or ordinary member role is not enough. At startup, OpenClaw skips rooms without
that role and logs a warning. If no room has it, the account cannot start. A
room that later gains the role starts without a restart.

Buzz desktop cannot reliably assign the Bot role to an externally managed
identity. As the human room owner or admin, use the Buzz CLI:

```bash
buzz channels add-member \
  --channel <ROOM_UUID> \
  --pubkey <BOT_PUBLIC_KEY> \
  --role bot
```

A hosted or closed relay may first require the bot in the workspace community.
This grants relay access only, not the Bot role in a room:

```bash
buzz-admin add-member --pubkey <BOT_PUBLIC_KEY> --role member
```

### Bot profile and presence

OpenClaw keeps an existing profile display name. A new profile uses the Buzz
account name, then the identity name of the single agent routed to the rooms,
then `OpenClaw`. It also registers the bot in Buzz's agent directory, so later
room invitations assign the **Bot** role; OpenClaw still receives messages only
from rooms listed in `groups`.

Buzz shows `owner unavailable` when the profile has no valid NIP-OA owner
attestation. Room access is unaffected. Set the identity's `authTag` to show the
verified human owner.

## Agent tools and messaging

Agents reply in the incoming room or thread, and can use the built-in `message`
tool to send Markdown text to an approved room. Without a target, the configured
default room is used. There is no separate Buzz tool.

```bash
openclaw message send \
  --channel buzz \
  --target buzz:<ROOM_UUID> \
  --message "Hello from OpenClaw"
```

OpenClaw receives kind `9` normal messages, kind `40002` rich-content messages,
and kind `40008` structured diffs, and sends kind `9`. Diff content is never
treated as a command or mention.

### Native mentions

Write a current room member's unique profile name as `@Display Name`, or include
an explicit NIP-27 reference:

```bash
openclaw message send \
  --channel buzz \
  --target engineering \
  --message "Please review this, nostr:npub1..."
```

- The referenced public key must be a current room member, or the send fails.
- Without an explicit identity, unknown or duplicate names fail. Ambiguous errors
  list candidate public keys so you can retry with `nostr:npub...`.
- When a message contains an explicit identity, other names stay plain text.
  Include every intended identity explicitly.
- Mentions inside inline or fenced code are ignored.
- One message carries at most 50 native mentions.

### Directory and sender labels

```bash
openclaw directory self --channel buzz
openclaw directory peers list --channel buzz --query "alice"
openclaw directory groups list --channel buzz --query "engineering"
openclaw directory groups members \
  --channel buzz \
  --group-id buzz:<ROOM_UUID>
```

Archived rooms are omitted. When you archive a Buzz room, OpenClaw stops work
in that room, removes it from the directory, and closes its subscription while
replies in other rooms continue on the same connection. When you restore the
room, OpenClaw checks the relay's signed roster for the Bot role before
subscribing again (waiting for any in-flight history load to close, honoring
relay retry delays, and retrying up to four times before logging a warning and
leaving that room offline). A missing end-of-history signal still triggers the
10-second connection timeout. One account can configure up to 1,020 rooms; near
that limit, some members show as public keys instead of names and need an
explicit `nostr:npub...` mention.

Unique current room names resolve as outbound targets. Use `buzz:<ROOM_UUID>`
for automation and for rooms with duplicate names.

### Route rooms to different agents

Standard bindings can send each room to a different agent:

```json5
{
  agents: {
    ownership: "explicit",
    defaults: {
      authInheritance: { agentId: "support" },
      systemAgent: { agentId: "support" },
    },
    entries: {
      support: { workspace: "~/.openclaw/workspace-support" },
      engineering: { workspace: "~/.openclaw/workspace-engineering" },
    },
  },
  bindings: [
    {
      agentId: "engineering",
      match: {
        channel: "buzz",
        peer: { kind: "group", id: "buzz:<ENGINEERING_ROOM_UUID>" },
      },
    },
    { agentId: "support", match: { channel: "buzz", accountId: "*" } },
  ],
  talk: { agentId: "support" },
}
```

The channel-wide binding sends all other rooms to `support`. See
[Channel routing](/channels/channel-routing) for precedence.

## Access control

| Control             | Setting                                                                                                                            |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Who can start runs  | `groupPolicy`: `open` allows every current room member, `disabled` stops ingress, `allowlist` admits only keys in `groupAllowFrom` |
| Mentions            | `requireMention: true` requires a bot mention. Use it only when members' Buzz clients can address the bot                          |
| Bot-started threads | `requireMentionInBotThreads: false` accepts unmentioned replies in threads this bot started; `true` requires mentions there        |

Set these at account level or per room under `groups.<roomId>`
(`requireMention` and `requireMentionInBotThreads` are per room). Omitted room
settings inherit the account value. `groupAllowFrom` takes 64-character hex
public keys; an empty effective allowlist denies every sender. Replying inside
someone else's thread does not make it bot-started.

```json5
{
  channels: {
    buzz: {
      groups: {
        "7c4a6d2a-2ed9-4b4e-a5e2-4d705ee9b34c": {
          requireMention: true,
          requireMentionInBotThreads: false,
        },
      },
    },
  },
}
```

Membership follows Buzz's room roster live. Removing a member drops their queued
messages but does not cancel a running turn. Losing the bot's own Bot role stops
output.

After a restart, reconnect, or room restoration, OpenClaw recovers eligible
messages from the last 24 hours, but never from before the room's first
activation. Completed messages never run twice. If archiving interrupts a
regular question before a tool starts or a reply is delivered, OpenClaw can
retry it when you restore the room; recovery skips commands such as `/new` and
turns that started a tool, even if the bot never sent a reply. If a relay rate
limit persists, OpenClaw warns that history recovery is incomplete and keeps
live delivery running.

These controls decide who can start a run, not what the agent can do. Treat room
messages as untrusted input and configure the agent's
[sandbox and tool policy](/gateway/sandbox-vs-tool-policy-vs-elevated)
for the room's trust level.

### Bot conversations

Other room members with the **Bot** role can activate the agent under the same
mention and sender rules. Each bot pair in a room is limited to 20 accepted
messages in 60 seconds, then a 60-second cooldown. Human messages are unaffected.
Tune `maxEventsPerWindow`, `windowSeconds`, `cooldownSeconds`, or `enabled`
under `channels.defaults.botLoopProtection` ([Bot loop protection](/channels/bot-loop-protection)).

### Passive room context

Set `channels.buzz.historyLimit` (`1` to `20`, default `0` = off) to include
recent unmentioned messages with the next accepted turn in the same room or
thread. Denied senders are never included. History is in memory and clears on
reconnect or restart. Each message is truncated to 512 UTF-8 bytes, with a
1,024-byte total.

### Thread sessions

Each reply thread has its own session and starts without the room transcript or
a room-level `/model` override. Top-level messages use the room session.

### Reply placement

Automatic replies are threaded by default (`channels.buzz.replyToMode: "all"`).
Set `replyToMode: "off"` to reply at the top level of the room. Explicit
message-tool or CLI sends with a thread target still honor it.

## Manual configuration

Guided setup is recommended. The equivalent configuration, with a second room
restricted to one sender:

```json5
{
  channels: {
    buzz: {
      name: "OpenClaw",
      relayUrl: "wss://buzz.example.com",
      privateKey: "nsec1...",
      groupPolicy: "open",
      groups: {
        "7c4a6d2a-2ed9-4b4e-a5e2-4d705ee9b34c": {
          requireMention: false,
        },
        "940d0c32-4eb7-46d7-9d5b-d975aaef87f7": {
          groupPolicy: "allowlist",
          groupAllowFrom: ["<64_CHARACTER_HEX_SENDER_PUBLIC_KEY>"],
        },
      },
      defaultTo: "7c4a6d2a-2ed9-4b4e-a5e2-4d705ee9b34c",
    },
  },
}
```

| Key               | Type                            | Default     | Description                                                                                                   |
| ----------------- | ------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------- |
| `name`            | string                          |             | Account name; used for a new bot profile display name                                                         |
| `relayUrl`        | `wss://` (or `ws://`) URL       |             | Buzz workspace relay (env fallback `BUZZ_RELAY_URL` for the root identity)                                    |
| `privateKey`      | string or SecretRef             |             | Bot private key (env fallback `BUZZ_PRIVATE_KEY` for the root identity)                                       |
| `authTag`         | string or SecretRef             |             | Operator-issued authorization (env fallback `BUZZ_AUTH_TAG` for root only)                                    |
| `groupPolicy`     | `open \| allowlist \| disabled` | `allowlist` | Room sender access                                                                                            |
| `groupAllowFrom`  | hex public keys                 |             | Sender allowlist (64-character hex)                                                                           |
| `groups.<roomId>` | object                          |             | Enabled rooms with `enabled`, `requireMention`, `requireMentionInBotThreads`, `groupPolicy`, `groupAllowFrom` |
| `defaultTo`       | room UUID                       |             | Default outbound room                                                                                         |
| `historyLimit`    | `0`–`20`                        | `0`         | Passive room context                                                                                          |
| `replyToMode`     | `all \| off`                    | `all`       | Thread or top-level automatic replies                                                                         |
| `responsePrefix`  | string                          |             | Reply prefix (see below)                                                                                      |
| `defaultAccount`  | account ID                      |             | Account used when a command omits `--account`                                                                 |
| `enabled`         | boolean                         |             | `channels.buzz.enabled: false` disables all accounts                                                          |
| `accounts.<id>`   | object                          |             | Named bot identities (see below)                                                                              |

### Reply prefix

Set `channels.buzz.responsePrefix` to prefix automatic replies, for example
`"[Support]"`. Use `"auto"` for the agent's identity name, `"[{model}]"` for
its model, or `""` to disable an inherited prefix. Named accounts override it
with `channels.buzz.accounts.<id>.responsePrefix`. For explicit sends, see
[shared prefix behavior](/concepts/messages#prefixes-threading-and-replies).

### Multiple bot identities

One Gateway can run independent Buzz accounts, each with its own relay, bot key,
`authTag`, and rooms. Run guided setup again and choose a new account.

```json5
{
  channels: {
    buzz: {
      relayUrl: "wss://buzz.example.com",
      privateKey: { source: "env", provider: "default", id: "BUZZ_ROOT_KEY" },
      groupPolicy: "allowlist",
      groups: { "7c4a6d2a-2ed9-4b4e-a5e2-4d705ee9b34c": {} },
      accounts: {
        ada: {
          name: "Ada",
          relayUrl: "wss://buzz.example.com",
          privateKey: { source: "env", provider: "default", id: "BUZZ_ADA_KEY" },
          groups: { "940d0c32-4eb7-46d7-9d5b-d975aaef87f7": {} },
        },
      },
    },
  },
}
```

- Named accounts inherit root policy and delivery settings, but never `name`,
  `relayUrl`, `privateKey`, `authTag`, `groups`, or `defaultTo`.
- An explicit `accounts.default` replaces the root identity and does not read
  root credentials or `BUZZ_*` variables.
- Without `defaultAccount`, the root/default identity is preferred, then the
  first account in sorted order.
- Account keys use lowercase letters, digits, hyphens, and underscores, start
  with a letter or digit, and are at most 64 characters. `constructor` and
  `prototype` are reserved.
- Use `--account ada` with message and directory commands, and
  `accountId: "ada"` in a binding's `match`.
- `channels.buzz.accounts.ada.enabled: false` disables only Ada. `channels remove`
  does not support disabling or deleting Buzz accounts.

### Bot key storage

Guided setup stores a generated private key as plaintext in the account's
`privateKey`. For an existing key, it accepts plaintext or an `env`, `file`, or
`exec` SecretRef. See [Secrets management](/gateway/secrets). Self-hosted
operators can generate a key with `buzz-admin generate-key`.

The root identity can also read environment variables:

```bash
export BUZZ_RELAY_URL="wss://buzz.example.com"
export BUZZ_PRIVATE_KEY="nsec1..."
```

With `BUZZ_PRIVATE_KEY` set, non-interactive setup can save credentials and an
account name. Use guided setup to select rooms before starting a new bot:

```bash
openclaw channels add --channel buzz --name "Support bot" \
  --relay-url wss://buzz.example.com --use-env
```

An `authTag` is the delegated authorization a hosted workspace operator issues
for one identity. Set `channels.buzz.authTag` for the root identity, or
`channels.buzz.accounts.<id>.authTag` for others, which have no environment
fallback. Treat it as a secret: prefer a SecretRef, keep it out of logs and
source control, and request a replacement whenever the identity or relay
authorization changes or either credential may be exposed.

## Verify the connection

```bash
openclaw channels status --channel buzz --probe
```

A successful check confirms the bot authenticates and has the **Bot** role in
the selected room. Then send a [test message](#agent-tools-and-messaging), have
an allowed Buzz user mention the bot, and confirm the reply.

## Rotate the bot identity

1. Generate a new dedicated bot identity.
2. Have an admin approve its public key for the relay and every configured room.
   Finish this before switching keys to minimize downtime.
3. Replace the configured private key and confirm [hot reload](/gateway/configuration/hot-reload) applies it. Restart the Gateway if the key comes from a changed service environment.
4. Test outbound and inbound messages.
5. Remove the old public key from the rooms and relay.

## Troubleshooting

| Symptom                                      | What to check                                                                                                |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| No rooms are discovered                      | Confirm this exact bot public key is in the room with the **Bot** role, then rerun the same setup command.   |
| Authentication fails                         | Check the relay URL, bot private key, closed-relay membership, and any `authTag` supplied by the operator.   |
| A message cannot be sent                     | Confirm the bot is a room member with the **Bot** role and that the UUID is configured.                      |
| The bot receives messages but does not reply | Confirm the sender is still a room member, then check the optional sender allowlist and mention requirement. |
| Setup says the Gateway is not running        | Start it with `openclaw gateway`, then run `openclaw channels status --probe`.                               |
| Automatic room discovery expires             | Grant the Bot role, then choose Retry; the same identity remains active.                                     |
| A bot stops replying in a busy exchange      | Check the bot-loop suppression log and let the cooldown expire before raising the budget.                    |

## Related

- [Channel overview](/channels)
- [Channel access controls](/channels/groups)
- [Secrets management](/gateway/secrets)
- [Channel troubleshooting](/channels/troubleshooting)
