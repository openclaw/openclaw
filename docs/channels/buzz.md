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

## What it does

- Receives normal, rich-content, and structured-diff messages from approved
  Buzz rooms and replies in the same room and thread
- Shows typing while an accepted agent turn is running
- Sends Markdown text through OpenClaw's built-in `message` tool, with native
  Buzz mentions of current room members
- Supports mention requirements and sender allowlists
- Discovers rooms after the bot is approved, and resolves profile names,
  avatars, room names, and membership through directory commands
- Reconnects without processing the same message twice

Direct messages, media and files, native reactions, room creation and
administration, automatic relay and room-role approval, and guided identity
rotation are not supported.

## Buzz identity and room model

Buzz uses Nostr keypairs for identity:

- The **private key** lets OpenClaw authenticate and sign messages. It stays with
  the Gateway.
- The **public key** identifies the bot. Buzz owners use it for relay approval,
  room admins use it to grant the **Bot** role, and sender allowlists can use
  public keys.

The relay URL points to one Buzz workspace. Each room has a UUID, and each
configured UUID is a separate group conversation. One Gateway and bot identity
can serve many rooms.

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

The setup flow:

1. Choose an existing Buzz account or add a named account.
2. Enter the relay URL if that account has none.
3. Reuse the account's bot identity or generate one.
4. If the bot has no room access yet, give the displayed public key to a room
   owner or admin.
5. Wait for Buzz to confirm the **Bot** role. If the wait expires, choose Retry
   (same relay and identity) or Back. The timeout does not disable Buzz.
6. Select rooms and the default outbound room (a single room is selected
   automatically). At least one authorized room is required.
7. Save. When the Gateway is running, OpenClaw verifies the room.

Fresh setup accepts normal messages from current room members without a
mention. Rerunning setup preserves existing mention and sender-allowlist
settings. Setup resolves `privateKey` and `authTag` SecretRefs without
replacing them; if a secret is unavailable, setup reports the error and saves
nothing.

### Bot approval

Every target room must contain the bot identity with the **Bot** role. A human
or ordinary member role is not enough.

At startup, OpenClaw skips configured rooms where the bot lacks the Bot role and
logs a warning for each. If no configured room has the Bot role, the account
cannot start. A room that later gains the Bot role starts without a restart.

Buzz desktop cannot reliably assign the Bot role to an externally managed
identity. As the existing human room owner or admin, use the Buzz CLI:

```bash
buzz channels add-member \
  --channel <ROOM_UUID> \
  --pubkey <BOT_PUBLIC_KEY> \
  --role bot
```

A hosted or closed relay may also require the bot public key in the workspace
community first (the local `just dev` relay does not). Community membership
grants relay access only, not the Bot role in a room:

```bash
buzz-admin add-member --pubkey <BOT_PUBLIC_KEY> --role member
```

OpenClaw cannot grant room or relay access.

### Bot profile and presence

When it connects, OpenClaw keeps an existing non-empty profile display name.
For a new profile it uses the Buzz account name, then the identity name of the
single agent routed to the configured rooms, then `OpenClaw`.

OpenClaw also registers the identity in Buzz's agent directory (keeping any
existing profile and channel-add policy), so Buzz assigns the **Bot** role when
the identity is invited to more rooms. OpenClaw still only receives messages
from rooms listed in that account's `groups`.

Buzz shows `owner unavailable` when the profile has no valid NIP-OA owner
attestation. Room access is unaffected. Set the identity's `authTag`
(`channels.buzz.authTag` or `channels.buzz.accounts.<id>.authTag`) so Buzz can
show the verified human owner.

While connected, OpenClaw refreshes the bot's presence every 30 seconds. Buzz
clears it when the last Gateway connection for that identity closes.

## Agent tools and messaging

Buzz is a destination for the built-in `message` tool and normal reply
delivery; there is no separate Buzz tool. Agents can:

- Reply in the incoming message's room or thread, with room- or thread-scoped
  typing
- Receive Buzz kind `9` normal messages, kind `40002` rich-content messages,
  and kind `40008` structured diffs
- Send Markdown text to an approved room as a kind `9` message
- Use the configured default room when no target is given

Structured diffs add their repository, commit, file, branch, pull request,
language, description, truncation status, and unified diff to the agent context.
Diff content is never treated as a command or mention.

Typing refreshes every three seconds for replies and at the shared typing
interval (default six seconds) for heartbeat replies. Typing failures never
block the reply.

Test the outbound path from the CLI:

```bash
openclaw message send \
  --channel buzz \
  --target buzz:<ROOM_UUID> \
  --message "Hello from OpenClaw"
```

### Native mentions

Write a unique current room member's profile name as `@Display Name`. OpenClaw
keeps the text and adds the native Buzz `p` tag, including in threads. Names
resolve only against the target room's current membership.

For an explicit identity, include its NIP-27 reference:

```bash
openclaw message send \
  --channel buzz \
  --target engineering \
  --message "Please review this, nostr:npub1..."
```

Rules:

- The referenced public key must be a current room member. Out-of-room keys fail.
- Without an explicit identity, unknown or duplicate names fail instead of
  sending a mention that notifies nobody. Ambiguous errors list candidate public
  keys so you can retry with `nostr:npub...`.
- When a message contains an explicit identity, unresolved labels stay plain
  text. Include every intended identity explicitly.
- Mention-like text inside inline or fenced code is ignored.
- One message carries at most 50 native mentions.
- Profiles beyond the directory snapshot need an explicit `nostr:npub...`.

### Directory and sender labels

OpenClaw keeps a snapshot of configured rooms, their members, room metadata,
and member profiles. Agent context uses current profile and room names; the
sender public key stays the identity for authorization, routing, and sessions.

```bash
openclaw directory self --channel buzz
openclaw directory peers list --channel buzz --query "alice"
openclaw directory groups list --channel buzz --query "engineering"
openclaw directory groups members \
  --channel buzz \
  --group-id buzz:<ROOM_UUID>
```

Archived rooms are omitted from the directory and live subscriptions. One
account can configure up to 1,020 rooms; near that limit, member profile
subscriptions are reduced first and entries fall back to public keys.

Unique current room names resolve as outbound targets. Use `buzz:<ROOM_UUID>`
for automation and for rooms with duplicate names.

### Route rooms to different agents

Standard bindings can send each room to a different agent, workspace, or model
while one Gateway and bot serve all of them:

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
      agentId: "support",
      match: {
        channel: "buzz",
        peer: { kind: "group", id: "buzz:<SUPPORT_ROOM_UUID>" },
      },
    },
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

The channel-wide binding sends other admitted rooms to `support`. See
[Channel routing](/channels/channel-routing) for precedence.

## Access control

Buzz applies two independent controls:

- **Require mentions**: the agent responds only when the bot is mentioned.
- **Sender access**: allow every current member of an approved room, disable
  room ingress, or restrict room members to selected public keys.

Membership follows Buzz's relay-signed room roster live. Removing a member
drops their queued messages but does not cancel a turn already admitted. Losing
the bot's own Bot role stops output.

Startup and reconnect recover eligible messages from the last 24 hours, but
never from before the room's first activation by this account. Completed
messages never run twice. A relay rate limit pauses only the affected room;
after three retries OpenClaw warns that history recovery is incomplete and keeps
live delivery running.

Use `groupPolicy: "allowlist"` with `groupAllowFrom` (64-character hex public
keys) when only specific members should activate the agent. Each room can
override `groupPolicy`, `groupAllowFrom`, or both; omitted settings inherit the
account value. An empty room allowlist denies every sender when the effective
policy is `"allowlist"`. Set `requireMention: true` only when members' Buzz
clients can address the bot identity.

Set `requireMentionInBotThreads: false` on a room to accept unmentioned replies
in threads started by this bot while keeping mentions required elsewhere:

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

Named accounts use `channels.buzz.accounts.<id>.groups.<roomId>`. Setting it to
`true` requires mentions in bot-started threads even when the room otherwise
accepts unmentioned messages; omitting it keeps the room policy. A thread counts
as bot-started only when OpenClaw verifies its root message; replying inside
someone else's thread does not count.

These controls decide who can start a run, not what the agent can do. Treat room
messages as untrusted input and configure the agent's
[sandbox and tool policy](/gateway/sandbox-vs-tool-policy-vs-elevated)
for the room's trust level.

### Bot conversations

Room members with the relay-assigned **Bot** role can activate the agent under
the same mention and sender rules. Per Gateway, exchanges between each bot pair
in the same room are limited to 20 accepted messages in 60 seconds, then a
60-second cooldown. The budget is in memory, so a restart clears it. Human
messages are unaffected; suppressed bot turns are logged.

Tune `maxEventsPerWindow`, `windowSeconds`, `cooldownSeconds`, or `enabled`
under `channels.defaults.botLoopProtection` ([Bot loop protection](/channels/bot-loop-protection)).
Bot classification comes from the room roster, never a display name or message
content.

### Passive room context

Set `channels.buzz.historyLimit` (`1` to `20`, default `0` = off) to include
recent unmentioned messages with the next accepted turn in the same room and
thread. A new thread does not import room history. Denied senders are never
recorded, and senders no longer in the room are dropped.

Passive messages do not start a run, record a session, or send typing. History
is in memory per room and thread and clears on reconnect or restart. Each
message is truncated to 512 UTF-8 bytes, and the newest entries fit in a
1,024-byte context budget.

### Thread sessions

Each Buzz reply thread has its own session, keyed by its root event ID.
Top-level messages use the room session. A new thread starts without the room
transcript or a room-level `/model` override.

### Reply placement

Automatic replies are threaded by default (`channels.buzz.replyToMode: "all"`).
Set `replyToMode: "off"` to reply at the top level of the room, including to
messages inside threads; typing follows the same placement. Session identity and
inbound thread context are unchanged, and explicit message-tool or CLI sends
with a thread target still honor it.

## Manual configuration

Guided setup is recommended. The equivalent configuration:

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
      },
      defaultTo: "7c4a6d2a-2ed9-4b4e-a5e2-4d705ee9b34c",
    },
  },
}
```

Restrict one room while keeping other rooms open:

```json5
{
  channels: {
    buzz: {
      groupPolicy: "open",
      groups: {
        "7c4a6d2a-2ed9-4b4e-a5e2-4d705ee9b34c": {
          groupPolicy: "allowlist",
          groupAllowFrom: ["<64_CHARACTER_HEX_SENDER_PUBLIC_KEY>"],
        },
      },
    },
  },
}
```

Use the room UUID shown during discovery or ask a room admin for it.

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
its model, or `""` to disable an inherited global prefix. Explicit `message`
tool and CLI sends also apply literal and identity prefixes; see
[shared prefix behavior](/concepts/messages#prefixes-threading-and-replies).
Named accounts override it with `channels.buzz.accounts.<id>.responsePrefix`
(`""` suppresses the root prefix). CLI sends without `--account` use the default
account's prefix.

### Multiple bot identities

One Gateway can run independent Buzz accounts, each with its own relay, bot key,
`authTag`, and rooms. Run `openclaw channels add --channel buzz` and choose a
new account. Adding a named account does not replace the root identity.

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
  `relayUrl`, `privateKey`, `authTag`, `groups`, or `defaultTo`. Set those on
  each account.
- An explicit `accounts.default` owns a complete identity, replaces the implicit
  root identity, and does not read root credentials or `BUZZ_*` variables.
- Without `defaultAccount`, the root/default identity is preferred, then the
  first account in sorted order.
- Account keys use lowercase letters, digits, hyphens, and underscores, start
  with a letter or digit, and are at most 64 characters. `constructor` and
  `prototype` are reserved.
- Use `--account ada` with message and directory commands, and
  `accountId: "ada"` in a binding's `match`.
- `channels.buzz.accounts.ada.enabled: false` disables only Ada. `channels remove`
  does not support disabling or deleting Buzz accounts.
- Editing one named account reloads only that account. Changing shared Buzz
  settings or `accounts.default`, or removing an account, reloads the whole
  channel.

### Bot key storage

Guided setup reuses the current bot identity or generates a private key and
stores it as plaintext in the account's `privateKey`. For an existing key, setup
accepts plaintext or an `env`, `file`, or `exec` SecretRef. See
[Secrets management](/gateway/secrets).

The implicit root identity can also read:

```bash
export BUZZ_RELAY_URL="wss://buzz.example.com"
export BUZZ_PRIVATE_KEY="nsec1..."
```

With `BUZZ_PRIVATE_KEY` set, non-interactive setup can save credentials and an
account name (omitting or blanking `--name` keeps the existing name). Use guided
setup to select rooms before starting a new bot:

```bash
openclaw channels add --channel buzz --name "Support bot" \
  --relay-url wss://buzz.example.com --use-env
```

An `authTag` is the delegated authorization a hosted workspace operator issues
for one identity. The root identity uses `channels.buzz.authTag` and can fall
back to `BUZZ_AUTH_TAG`; nested identities, including `accounts.default`, use
`channels.buzz.accounts.<id>.authTag` with no environment fallback. It accepts
plaintext or SecretRef. Treat it as a secret: prefer a SecretRef, keep it out of
logs and source control, and request a replacement whenever the identity or
relay authorization changes or either credential may be exposed.

Self-hosted operators can generate a key manually:

```bash
buzz-admin generate-key
```

## Verify the connection

```bash
openclaw channels status --channel buzz --probe
```

A successful check confirms the bot authenticates and Buzz reports the selected
room with the **Bot** role. Then send a real message:

```bash
openclaw message send \
  --channel buzz \
  --target buzz:<ROOM_UUID> \
  --message "OpenClaw Buzz test"
```

For a round trip, have an allowed Buzz user mention the bot and confirm the
reply. Source checkouts can also run the live QA lane: see
[Buzz QA](/concepts/qa-e2e-automation/channel-qa-reference#buzz-qa).

## Rotate the bot identity

1. Generate a new dedicated bot identity.
2. Have an admin approve its public key for the relay and every configured room.
3. Replace the configured private key and confirm [hot reload](/gateway/configuration/hot-reload) applies it. Restart the Gateway if the key comes from a changed service environment.
4. Test outbound and inbound messages.
5. Remove the old public key from the rooms and relay.

Complete approval before switching keys to minimize downtime.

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
| Profile shows `owner unavailable`            | Set the identity's `authTag`; room access is unaffected.                                                     |

## Related

- [Channel overview](/channels)
- [Channel access controls](/channels/groups)
- [Secrets management](/gateway/secrets)
- [Channel troubleshooting](/channels/troubleshooting)
