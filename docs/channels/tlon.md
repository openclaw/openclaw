---
summary: "Tlon/Urbit support status, capabilities, and configuration"
read_when:
  - Working on Tlon/Urbit channel features
title: "Tlon"
---

Tlon is a decentralized messenger built on Urbit. OpenClaw connects to your Urbit ship and
responds to DMs, group DMs, and group chat messages.

<a id="bundled-plugin" />
<a id="capabilities" />

The plugin ships bundled with OpenClaw. It supports threads, rich text, images, and owner approvals.
Reactions work only via the [bundled skill](#bundled-skill). Polls are not supported. On a custom
install that excludes the plugin, run `openclaw plugins install @openclaw/tlon`.

## Setup

```bash
openclaw channels add --channel tlon --ship ~sampel-palnet --url https://your-ship-host --code lidlut-tabwed-pillex-ridrup
```

Or edit config directly:

```json5
{
  channels: {
    tlon: {
      enabled: true,
      ship: "~sampel-palnet",
      url: "https://your-ship-host",
      code: "lidlut-tabwed-pillex-ridrup",
      ownerShip: "~your-main-ship", // recommended: your ship, always authorized
    },
  },
}
```

Run `+code` in the ship's dojo to print the current login code. It rotates, so re-read it whenever
authentication starts failing.

Check `openclaw channels status --probe`, then DM the bot or @ mention it in a group channel.

## Private/LAN ships

OpenClaw blocks private and internal addresses by default. For a ship on localhost or a LAN, opt in.
Only do this for a ship URL you trust; it disables SSRF protection for that account's requests:

```json5
{
  channels: {
    tlon: {
      url: "http://localhost:8080",
      network: {
        dangerouslyAllowPrivateNetwork: true,
      },
    },
  },
}
```

IPv6 literals need brackets, such as `http://[::1]:8080`. `openclaw doctor --fix` migrates the
retired `channels.tlon.allowPrivateNetwork` key.

## Group channels

Pin channels manually, or turn on auto-discovery:

```json5
{
  channels: {
    tlon: {
      groupChannels: ["chat/~host-ship/general", "chat/~host-ship/support"],
      autoDiscoverChannels: true,
    },
  },
}
```

`autoDiscoverChannels` defaults to `false`; the setup wizard suggests turning it on. It finds joined
group channels at startup, on accepted invites, and every 2 minutes.

## Access control

`dmAllowlist` applies only to verified 1:1 DMs (empty = only `ownerShip`). Group authorization
defaults to `restricted` per channel; `defaultAuthorizedShips` sets a baseline that channel rules
override:

```json5
{
  channels: {
    tlon: {
      dmAllowlist: ["~zod", "~nec"],
      defaultAuthorizedShips: ["~zod"],
      authorization: {
        channelRules: {
          "chat/~host-ship/general": {
            mode: "restricted",
            allowedShips: ["~zod", "~nec"],
          },
          "chat/~host-ship/announcements": {
            mode: "open",
          },
        },
      },
    },
  },
}
```

### Citations

<Warning>
Admitted senders can cite posts from channels they cannot read themselves, and the bot adds that
content to the agent's context. Set `channels.tlon.crossChannelCitations: false` to expand only
citations from the channel the message was posted in.
</Warning>

With auto-discovery off, citations expand only from channels in `groupChannels`. With it on, they
can expand from any channel the bot ship can read, including Notebook and Gallery channels. Citations
in a 1:1 DM from `ownerShip` always expand from any readable channel.

### Mentions and threads

Group replies need an @ mention (e.g. `~your-bot-ship`). Once the bot has replied inside a thread, it
keeps responding there without one.

- `channels.tlon.implicitMentions.threadParticipation: false` requires a mention for those
  follow-ups (per account: `channels.tlon.accounts.<id>.implicitMentions`). `replyToBot` and
  `quotedBot` have no effect on Tlon.
- `channels.tlon.requireMentionInBotThreads` applies to threads whose root this account's ship wrote:
  `false` accepts unmentioned replies, `true` always requires a mention. Override it with
  `accounts.<id>.requireMentionInBotThreads` or, most specifically,
  `authorization.channelRules.<nest>.requireMentionInBotThreads`. Sender authorization still applies.

## Owner and approval system

Set `channels.tlon.ownerShip` to your main ship. The owner is authorized everywhere and does not need
to be in any allowlist; its DM and group invites are always accepted.

With `ownerShip` set, the owner gets a DM to approve:

- DM requests from ships not on `dmAllowlist`
- Group DM enablement requests, or each group DM message under `approve-each`
- Mentions in channels where the sender fails authorization
- Group invites that are not auto-accepted

Without `ownerShip`, these are dropped and logged.

| Owner reply                                 | Effect                                                             |
| ------------------------------------------- | ------------------------------------------------------------------ |
| `approve` / `deny` / `block`                | Acts only when exactly one request is pending; otherwise lists IDs |
| `approve <id>` / `deny <id>` / `block <id>` | Acts on a specific pending approval                                |
| `unblock ~ship`                             | Reverses a native block                                            |
| `blocked`                                   | Lists currently blocked ships                                      |
| `pending`                                   | Lists pending approval requests                                    |

Up to 100 approvals can be pending. When the queue is full, the owner gets one notice and new
requests are not admitted; requesters must retry after you resolve some.

### Group DMs

<Warning>
Tlon does not authenticate group DM (club) authors, participants, or membership. Enabling a club
means accepting **unverified input** with the agent's normal permitted tools, from anyone in it now
or later. Owner and admin commands and `dmAllowlist` access work only in a verified 1:1 DM.
</Warning>

By default, the first message in an unknown club sends the owner one enablement request. Approving it
processes that message and enables automatic replies for the club. Other messages sent while the
request is pending must be resent.

```json5
{
  channels: {
    tlon: {
      clubPolicy: "approve-once", // Default; alternatives: "approve-each", "disabled"
      clubRules: {
        "0v1.abcde": "allow",
        "0v2.defgh": "deny",
      },
    },
  },
}
```

- `approve-each` requires approval for every message, even in an allowed club. `disabled` ignores all
  club messages.
- Denying or blocking a club request saves a `deny` rule for the club only. To re-enable it, change
  the rule to `allow`.
- Without `ownerShip`, enable clubs through `clubRules`; unknown clubs are dropped with a log message.
- Named accounts can override `accounts.<id>.clubPolicy` and `accounts.<id>.clubRules`.

After upgrading from versions without club rules, enable each existing club once. Old pending requests
grant no standing club access. Approving an old DM request adds the ship to `dmAllowlist`, but its
message is not processed and must be resent.

## Auto-accept settings

```json5
{
  channels: {
    tlon: {
      autoAcceptDmInvites: true, // from ships on dmAllowlist
      autoAcceptGroupInvites: true,
      groupInviteAllowlist: ["~zod"], // empty = no non-owner invites accepted
    },
  },
}
```

## Hot-reload via Urbit settings store

On first run, OpenClaw copies these settings into the ship's `%settings` agent (desk `moltbot`,
bucket `tlon`), then reads them live from there: `clubPolicy`, `clubRules`, `channelRules`,
`dmAllowlist`, `groupInviteAllowlist`, `groupChannels`, `defaultAuthorizedShips`,
`autoDiscoverChannels`, `autoAcceptDmInvites`, `autoAcceptGroupInvites`, `ownerShip`, and
`showModelSignature`. A value in the settings store wins over file config. Change it with a Landscape
client or the bundled skill; no restart is needed. An empty saved `clubRules` object removes saved
grants.

## Delivery targets (CLI/cron)

- DM: `~sampel-palnet` or `dm/~sampel-palnet`
- Group: `chat/~host-ship/channel` or `group:~host-ship/channel`
- Group DM: `club:0v1.abcde` (use the club ID shown in its approval request)

## Bundled skill

The plugin bundles [`@tloncorp/tlon-skill`](https://github.com/tloncorp/tlon-skill), a CLI for
direct Urbit operations: activity, channels, contacts, groups, hooks, message history and search, DMs
(send, react, accept/decline), posts (react, delete), notebook posts, and plugin settings.

<a id="inbound-durability" />

## Notes

- Received messages survive a Gateway restart. A crash during handoff can replay a turn, so agent
  actions with external side effects may run twice.
- The agent gets the last 10 messages of a thread as context.
- Message-tool replies in direct messages, inside group threads, or to a different thread are not
  recorded in the session history.
- Asking for a channel summary (for example "summarize this channel") runs a built-in history
  summary instead of a normal reply.
- `channels.tlon.mediaMaxMb` limits each image in MiB, with a 6 MiB ceiling. Precedence:
  `accounts.<id>.mediaMaxMb`, the channel value, then `agents.defaults.mediaMaxMb`. With a cap, an
  image that cannot be checked or downloaded fails the send; without one, it is sent as a link.

## Troubleshooting

Start with the [command ladder](/channels/troubleshooting#command-ladder). Common failures:

- **DMs ignored**: sender not in `dmAllowlist` and no `ownerShip` configured for the approval flow.
- **Group DMs ignored**: approve the club enablement request or configure `clubRules`; check for
  a deny rule or `clubPolicy: "disabled"`.
- **Group messages ignored**: channel not discovered/pinned, or sender fails authorization with no
  `ownerShip` to queue an approval.
- **Connection errors**: check the ship URL is reachable; set
  `network.dangerouslyAllowPrivateNetwork` for local ships.
- **Auth errors**: copy the current login code from your ship.

## Configuration reference

Full configuration: [Configuration](/gateway/configuration)

| Key                                                    | Meaning                                                                                                                      |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `channels.tlon.enabled`                                | Enable/disable channel startup.                                                                                              |
| `channels.tlon.ship`                                   | Bot's Urbit ship name (e.g. `~sampel-palnet`).                                                                               |
| `channels.tlon.url`                                    | Ship URL (e.g. `https://sampel-palnet.tlon.network`).                                                                        |
| `channels.tlon.code`                                   | Ship login code.                                                                                                             |
| `channels.tlon.network.dangerouslyAllowPrivateNetwork` | Allow localhost/LAN ship URLs.                                                                                               |
| `channels.tlon.ownerShip`                              | Owner ship: always authorized, receives approval requests.                                                                   |
| `channels.tlon.dmAllowlist`                            | Ships allowed to DM (empty = none besides owner).                                                                            |
| `channels.tlon.clubPolicy`                             | Club admission: `approve-once` (default), `approve-each`, or `disabled`.                                                     |
| `channels.tlon.clubRules`                              | Club IDs mapped to `allow` or `deny`.                                                                                        |
| `channels.tlon.autoAcceptDmInvites`                    | Auto-accept DMs from ships in `dmAllowlist`.                                                                                 |
| `channels.tlon.autoAcceptGroupInvites`                 | Auto-accept group invites from `groupInviteAllowlist`.                                                                       |
| `channels.tlon.groupInviteAllowlist`                   | Ships whose group invites are auto-accepted.                                                                                 |
| `channels.tlon.autoDiscoverChannels`                   | Auto-discover joined group channels (default: `false`).                                                                      |
| `channels.tlon.groupChannels`                          | Manually pinned channel nests.                                                                                               |
| `channels.tlon.crossChannelCitations`                  | `false` expands only same-channel citations.                                                                                 |
| `channels.tlon.implicitMentions.threadParticipation`   | Let participated-thread follow-ups bypass mention gating.                                                                    |
| `channels.tlon.requireMentionInBotThreads`             | Override mention gating in threads this account's ship started.                                                              |
| `channels.tlon.defaultAuthorizedShips`                 | Ships authorized for all channels (used when no rule matches).                                                               |
| `channels.tlon.authorization.channelRules`             | Per-channel-nest auth mode, allowlist, and optional `requireMentionInBotThreads`.                                            |
| `channels.tlon.mediaMaxMb`                             | Per-image limit in MiB.                                                                                                      |
| `channels.tlon.showModelSignature`                     | Append `_[Generated by <model>]_` to replies.                                                                                |
| `channels.tlon.responsePrefix`                         | Automatic reply prefix: literal, `"auto"`, or a template such as `"[{model}]"`; account overrides win, and `""` disables it. |
| `channels.tlon.accounts.<id>`                          | Additional named accounts (multi-ship setups).                                                                               |

## Related

- [Channels Overview](/channels) — all supported channels
- [Groups](/channels/groups) — group chat behavior and mention gating
- [Channel routing](/channels/channel-routing) — session routing for messages
- [Security](/gateway/security) — access model and hardening
