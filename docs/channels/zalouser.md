---
summary: "Connect a personal Zalo account with QR login: setup, access control, and configuration"
read_when:
  - Setting up Zalo Personal for OpenClaw
  - Debugging Zalo Personal login or message flow
title: "Zalo personal"
---

Status: experimental. This plugin automates a **personal Zalo account** through the unofficial `zca-js` library. Use it when the [Zalo Bot API](/channels/zalo) does not fit. The channel id is `zalouser`.

<Warning>
This is an unofficial integration. Zalo may suspend or ban the account. Use at your own risk.
</Warning>

## Install

Zalo Personal is an official external plugin. Install it before use:

```bash
openclaw plugins install @openclaw/zalouser
```

- Pin a version: `openclaw plugins install @openclaw/zalouser@<version>`
- From a source checkout: `openclaw plugins install ./path/to/local/zalouser-plugin`
- Details: [Plugins](/tools/plugin)

## Quick setup

1. Install the plugin (above).
2. Login (QR, on the Gateway machine):
   - `openclaw channels login --channel zalouser`
   - Scan the QR code with the Zalo mobile app.
3. Enable the channel:

```json5
{
  channels: {
    zalouser: {
      enabled: true,
      dmPolicy: "pairing",
    },
  },
}
```

4. Check `openclaw channels status --probe`; start the Gateway if it is offline. Config changes follow [hot reload](/gateway/configuration/hot-reload).
5. DM access defaults to pairing; approve the pairing code on first contact.

<a id="what-it-is" />
<a id="naming" />

## Finding IDs (directory)

```bash
openclaw directory self --channel zalouser
openclaw directory peers list --channel zalouser --query "name"
openclaw directory groups list --channel zalouser --query "work"
```

Use `zalouser:<id>` or `user:<id>` for a direct chat. For a group, use `group:<id>` as listed by `directory groups list`. The agent's Zalo tool calls this ID `threadId`.

## Limits

- Outbound text is chunked to 2000 characters (Zalo client limit).
- `channels.zalouser.mediaMaxMb` limits each attachment in MiB. An account's own `mediaMaxMb` overrides it, and `agents.defaults.mediaMaxMb` is the fallback.
- If an inbound attachment cannot be downloaded, the agent gets the message with a notice that the attachment is unavailable.
- Cancelling a send does not recall messages that were already submitted.
- Block streaming is off by default. Set `agents.defaults.blockStreamingDefault` to `"on"` to send completed reply blocks as separate messages; see [Streaming and chunking](/concepts/streaming).

The agent's `zalouser` tool sends from a saved login profile. Without one, it uses the profile named `default`.

<a id="inbound-durability" />

Messages that OpenClaw received but had not processed resume after a Gateway restart. Zalo does not resend messages that arrive while the Gateway is offline.

## Access control (DMs)

`channels.zalouser.dmPolicy`: `pairing | allowlist | open | disabled` (default: `pairing`).

`channels.zalouser.allowFrom` takes Zalo user IDs or static sender access groups (`accessGroup:<name>`). Interactive setup can turn names into IDs for you.

Names in config are ignored unless `channels.zalouser.dangerouslyAllowNameMatching: true` is set. Names can change, so prefer IDs.

Approve via:

- `openclaw pairing list zalouser`
- `openclaw pairing approve zalouser <code>`

## Group access (optional)

- Default: `channels.zalouser.groupPolicy = "allowlist"` (groups require an explicit allowlist entry).
- Open all groups: `channels.zalouser.groupPolicy = "open"`.
- Block all groups: `channels.zalouser.groupPolicy = "disabled"`.
- With `groupPolicy = "allowlist"`:
  - `channels.zalouser.groups` keys are group IDs. Names are ignored unless `channels.zalouser.dangerouslyAllowNameMatching: true` is set.
  - `channels.zalouser.groupAllowFrom` controls which senders in allowed groups can trigger the bot. It also accepts `accessGroup:<name>`.
- `groupAllowFrom` does **not** fall back to `allowFrom` for normal group messages: leaving it empty on an allowlisted group opens that group to any sender. Control commands such as `/new` do fall back to `allowFrom`.

Example:

```json5
{
  channels: {
    zalouser: {
      groupPolicy: "allowlist",
      groupAllowFrom: ["1471383327500481391"],
      groups: {
        "123456789": { enabled: true },
      },
    },
  },
}
```

<Note>
`openclaw doctor --fix` renames the legacy `channels.zalouser.groups.<id>.allow` field to `enabled`.
</Note>

### Group mention gating

- `channels.zalouser.groups.<group>.requireMention` controls whether group replies require a mention. The default is `true`. Use the `*` key to set it for all groups.
- Quoting a bot message counts as a mention.
- Authorized control commands (for example `/new`) work without a mention.
- Messages skipped for lack of a mention are included as context in the next reply. Set how many with `channels.zalouser.historyLimit`, then `messages.groupChat.historyLimit`; the default is `50`.

Example:

```json5
{
  channels: {
    zalouser: {
      groupPolicy: "allowlist",
      groups: {
        "*": { enabled: true, requireMention: true },
        "123456789": { enabled: true, requireMention: false },
      },
    },
  },
}
```

## Multi-account

Each account uses a saved login profile. Example:

```json5
{
  channels: {
    zalouser: {
      enabled: true,
      groupPolicy: "allowlist",
      defaultAccount: "work",
      accounts: {
        work: { enabled: true, profile: "work", groupPolicy: "allowlist" },
      },
    },
  },
}
```

## Environment variables

| Var                | Purpose                                                                    |
| ------------------ | -------------------------------------------------------------------------- |
| `ZALOUSER_PROFILE` | Profile name to use when no `profile` is set in channel or account config. |
| `ZCA_PROFILE`      | Legacy fallback, used only when `ZALOUSER_PROFILE` is not set.             |

If none of these is set, the profile is the account id, or `default` for the default account.

With several accounts, set `profile` on each account. Otherwise one environment variable makes them all share the same login.

<a id="typing-reactions-and-delivery-acknowledgements" />

## Reactions and receipts

- Agents can add a reaction with the `react` action. Use `remove: true` to remove one. See [Reactions](/tools/reactions).
- OpenClaw shows a typing indicator and sends delivered and seen receipts when it can.

## Troubleshooting

**Login doesn't stick:**

- `openclaw channels status --probe`
- Re-login: `openclaw channels logout --channel zalouser && openclaw channels login --channel zalouser`

**Allowlist or group name is ignored:**

- Use numeric user IDs in `allowFrom` and `groupAllowFrom`, and group IDs in `groups`. See [Finding IDs](#finding-ids-directory).

**DM history is missing after an upgrade:**

- Run `openclaw doctor --fix`. It repairs old DM session keys for every configured agent.

## Related

- [Channels Overview](/channels) - all supported channels
- [Pairing](/channels/pairing) - DM authentication and pairing flow
- [Groups](/channels/groups) - group chat behavior and mention gating
- [Channel routing](/channels/channel-routing) - session routing for messages
- [Security](/gateway/security) - access model and hardening
