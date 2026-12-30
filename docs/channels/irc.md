---
summary: "IRC plugin setup, access controls, and troubleshooting"
title: IRC
read_when:
  - You want to connect OpenClaw to IRC channels or DMs
  - You are configuring IRC allowlists, group policy, or mention gating
---

Connect OpenClaw to IRC channels (`#room`) and direct messages with the official IRC plugin.

## Quick start

1. Install the plugin:

```bash
openclaw plugins install @openclaw/irc
```

2. Set at least host, nick, and the channels to join in `~/.openclaw/openclaw.json`:

```json5
{
  channels: {
    irc: {
      enabled: true,
      host: "irc.example.com",
      port: 6697,
      tls: true,
      nick: "openclaw-bot",
      channels: ["#openclaw"],
    },
  },
}
```

3. Verify the channel:

```bash
openclaw channels status --probe
```

Config changes follow [hot reload](/gateway/configuration/hot-reload). If the
Gateway is offline, start it with `openclaw gateway run`.

Prefer a private IRC server. Do not coordinate bots in a public channel that others can find.

## Inbound durability

Channel messages that OpenClaw has received survive a restart. IRC does not resend messages missed while the bot is disconnected, so those are lost. Pending DMs are also dropped on reconnect, because someone else can take over a nickname.

## Connection settings

| Key                           | Default                       | Notes                                                       |
| ----------------------------- | ----------------------------- | ----------------------------------------------------------- |
| `host`                        | none (required)               | IRC server hostname                                         |
| `port`                        | `6697` with TLS, `6667` plain | 1-65535                                                     |
| `tls`                         | `true`                        | Set `false` only for intentional plaintext                  |
| `nick`                        | none (required)               | Bot nick                                                    |
| `username`                    | nick, else `openclaw`         | IRC username                                                |
| `realname`                    | `OpenClaw`                    | Realname/GECOS field                                        |
| `password` / `passwordFile`   | none                          | Server password; file must be a regular file                |
| `channels`                    | none                          | Channels to join (`["#openclaw"]`)                          |
| `replyToMode`                 | `all`                         | Reply-reference mode: `off`, `first`, `all`, or `batched`   |
| `accounts` / `defaultAccount` | none                          | Multi-account setup; env vars fill only the default account |

Named accounts inherit the channel-wide reply mode; override it with `channels.irc.accounts.<id>.replyToMode`.

Adding or editing a named account reconnects only that account. Removing a named
account disconnects it and leaves the others connected. Changing shared IRC
settings or `accounts.default` reconnects all IRC accounts.

If the server is silent for four minutes, OpenClaw reconnects.

## Outbound text

Markdown is sent as plain text that keeps code and link URLs.

Formatting settings under `channels.irc`:

- `textChunkLimit` and `streaming.chunkMode` control how long replies are split.
  The default `"length"` mode splits at the text limit; `"newline"` prefers
  blank-line paragraph boundaries and falls back to length splitting.
- `markdown.tables` selects `"code"` (default), `"bullets"`, `"off"`, or `"block"`.
  IRC has no native table support, so `"block"` falls back to `"code"`. See
  [table handling](/concepts/markdown-formatting#table-handling).
- `responsePrefix` adds a prefix to reply text. Set `""` to disable an inherited
  prefix; see [reply prefixes](/concepts/messages#prefixes-threading-and-replies)
  for `"auto"` and template values.

Named accounts can override these settings under
`channels.irc.accounts.<accountId>`.

Send directly to a channel or nick with the message CLI:

```bash
openclaw message send --channel irc --target '#openclaw' --message 'Hello from OpenClaw'
```

## Security defaults

- IRC connects directly and does not use an operator-managed forward proxy. If all traffic must go through that proxy, set `channels.irc.enabled=false`.
- `channels.irc.dmPolicy` defaults to `"pairing"`: unknown DM senders get a pairing code you approve with `openclaw pairing approve irc <code>`.
- `channels.irc.groupPolicy` defaults to `"allowlist"`.
- With `groupPolicy="allowlist"`, set `channels.irc.groups` to define allowed channels.
- Use TLS (`channels.irc.tls=true`) unless you intentionally accept plaintext transport.

## Access control

An IRC channel message must pass two checks:

1. **Channel access** (`groupPolicy` + `groups`): does the bot accept messages from this channel?
2. **Sender access** (`groupAllowFrom` or `groups["#channel"].allowFrom`): can this person trigger the bot there?

Config keys:

- DM allowlist (DM sender access): `channels.irc.allowFrom`
- Group sender allowlist (channel sender access): `channels.irc.groupAllowFrom`
- Per-channel controls (channel + sender + mention rules): `channels.irc.groups["#channel"]` with `requireMention`, `allowFrom`, `enabled`, `tools`, `toolsBySender`, `skills`, and `systemPrompt`
- An explicit empty per-channel `allowFrom` denies all senders in that channel, even if a wildcard channel or global group sender list allows them.
- `channels.irc.groupPolicy="open"` allows unconfigured channels (**still mention-gated by default**)

Allowlist entries should use stable sender identities (`nick!user@host`).
Bare nick matching is mutable and only enabled when `channels.irc.dangerouslyAllowNameMatching: true`.

### Common gotcha: `allowFrom` is for DMs, not channels

`irc: drop group sender alice!ident@host (policy=allowlist)` in the logs means the sender is not allowed in **channels**. Fix it by either:

- setting `channels.irc.groupAllowFrom` (global for all channels), or
- setting per-channel sender allowlists: `channels.irc.groups["#channel"].allowFrom`

Example (allow anyone in `#openclaw` to talk to the bot):

```json5
{
  channels: {
    irc: {
      groupPolicy: "allowlist",
      groups: {
        "#openclaw": { allowFrom: ["*"] },
      },
    },
  },
}
```

## Reply triggering (mentions)

By default the bot replies in channels only when a message contains its nick or matches a configured mention pattern. Other messages log `drop channel … (missing-mention)`.

To reply **without a mention** in one channel:

```json5
{
  channels: {
    irc: {
      groupPolicy: "allowlist",
      groups: {
        "#openclaw": {
          requireMention: false,
          allowFrom: ["*"],
        },
      },
    },
  },
}
```

To allow **all** channels and reply without mentions:

```json5
{
  channels: {
    irc: {
      groupPolicy: "open",
      groups: {
        "*": { requireMention: false, allowFrom: ["*"] },
      },
    },
  },
}
```

## Security note (recommended for public channels)

If you allow `allowFrom: ["*"]` in a public channel, anyone can prompt the bot.
To reduce risk, restrict tools for that channel.

### Same tools for everyone in the channel

```json5
{
  channels: {
    irc: {
      groups: {
        "#openclaw": {
          allowFrom: ["*"],
          tools: {
            deny: ["group:runtime", "group:fs", "gateway", "nodes", "cron", "browser"],
          },
        },
      },
    },
  },
}
```

### Different tools per sender (owner gets more power)

Use `toolsBySender` to apply a stricter policy to `"*"` and a looser one to your nick:

```json5
{
  channels: {
    irc: {
      groups: {
        "#openclaw": {
          allowFrom: ["*"],
          toolsBySender: {
            "*": {
              deny: ["group:runtime", "group:fs", "gateway", "nodes", "cron", "browser"],
            },
            "id:alice": {
              deny: ["gateway", "nodes", "cron"],
            },
          },
        },
      },
    },
  },
}
```

Notes:

- `toolsBySender` keys should use explicit prefixes (`channel:`, `id:`, `e164:`, `username:`, `name:`). For IRC use `id:` with the sender identity value: `id:alice` or `id:alice!~alice@203.0.113.7` for stronger matching.
- Run `openclaw doctor --fix` to migrate retired unprefixed keys to `id:` entries before starting the Gateway.
- The first matching sender policy wins; `"*"` is the wildcard fallback.

See [Groups](/channels/groups) for shared rules.

## NickServ

To identify with NickServ after connect:

```json5
{
  channels: {
    irc: {
      nickserv: {
        enabled: true,
        service: "NickServ",
        password: "your-nickserv-password",
      },
    },
  },
}
```

NickServ identify runs by default whenever a password is set (`enabled` only needs to be `false` to opt out). `service` defaults to `NickServ`; `passwordFile` is an alternative to inline `password`.

Optional one-time registration on connect (`register: true` requires `registerEmail`):

```json5
{
  channels: {
    irc: {
      nickserv: {
        register: true,
        registerEmail: "bot@example.com",
      },
    },
  },
}
```

Disable `register` after the nick is registered to avoid repeated REGISTER attempts.

## Environment variables

Default account supports:

- `IRC_HOST`
- `IRC_PORT`
- `IRC_TLS`
- `IRC_NICK`
- `IRC_USERNAME`
- `IRC_REALNAME`
- `IRC_PASSWORD`
- `IRC_CHANNELS` (comma-separated)
- `IRC_NICKSERV_PASSWORD`
- `IRC_NICKSERV_REGISTER_EMAIL`

`IRC_HOST` cannot be set from a workspace `.env`; see [Workspace `.env` files](/gateway/security#workspace-env-files).

## Troubleshooting

- If the bot connects but never replies in channels, verify `channels.irc.groups` **and** whether mention-gating is dropping messages (`missing-mention`). If you want it to reply without pings, set `requireMention:false` for the channel.
- If login fails, verify nick availability and server password.
- If TLS fails on a custom network, verify host/port and certificate setup.

## Related

- [Channels Overview](/channels) — all supported channels
- [Pairing](/channels/pairing) — DM authentication and pairing flow
- [Groups](/channels/groups) — group chat behavior and mention gating
- [Channel routing](/channels/channel-routing) — session routing for messages
- [Security](/gateway/security) — access model and hardening
