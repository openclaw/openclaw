---
summary: "Multi-account layout, private homeservers, proxies, profiles, and target resolution"
read_when:
  - Running more than one Matrix account on one gateway
  - Connecting to a LAN or self-hosted Matrix homeserver
  - Repairing a drifted Matrix direct-message mapping
title: "Matrix accounts and homeservers"
sidebarTitle: "Accounts and homeservers"
---

## Profile management

```bash
openclaw matrix profile set --name "OpenClaw Assistant"
openclaw matrix profile set --avatar-url https://cdn.example.org/avatar.png
```

You can pass both options in one call. For an `http://` or `https://` avatar, OpenClaw uploads the file and stores the resulting `mxc://` URL in `channels.matrix.avatarUrl` (or the per-account override).

## Direct room repair

If OpenClaw sends direct messages to an old, empty room, check the mapping for that user:

```bash
openclaw matrix direct inspect --user-id @alice:example.org
```

Repair it:

```bash
openclaw matrix direct repair --user-id @alice:example.org
```

Both commands accept `--account <id>`. Repair uses an existing 1:1 room with that user, or creates one. It does not delete old rooms.

## Multi-account

```json5
{
  channels: {
    matrix: {
      enabled: true,
      defaultAccount: "assistant",
      dm: { policy: "pairing" },
      accounts: {
        assistant: {
          homeserver: "https://matrix.example.org",
          accessToken: "syt_assistant_xxx",
          encryption: true,
        },
        alerts: {
          homeserver: "https://matrix.example.org",
          accessToken: "syt_alerts_xxx",
          dm: {
            policy: "allowlist",
            allowFrom: ["@ops:example.org"],
            threadReplies: "off",
          },
        },
      },
    },
  },
}
```

**Inheritance:**

- Top-level `channels.matrix` values act as defaults for named accounts unless an account overrides them.
- Scope an inherited room entry to a specific account with `groups.<room>.account`. Entries without `account` are shared across accounts; `account: "default"` still works when the default account is configured at the top level.

**Default account selection:**

- Set `defaultAccount` to pick the named account that implicit routing, checking, and CLI commands prefer.
- If you have multiple accounts and one is literally named `default`, OpenClaw uses it implicitly even when `defaultAccount` is unset.
- With multiple named accounts and no default selected, CLI commands refuse to guess - set `defaultAccount` or pass `--account <id>`.
- The top-level `channels.matrix.*` block counts as the `default` account only when its auth is complete: `homeserver` + `accessToken`, or `homeserver` + `userId` + `password`.

See the [shared account schema](/gateway/config-channels/shared-policies#multi-account-all-channels) for the keys and inheritance rules every channel shares.

## Private/LAN homeservers

OpenClaw blocks private and internal homeservers by default. If yours runs on localhost, a LAN/Tailscale IP, or an internal hostname, enable `network.dangerouslyAllowPrivateNetwork` for that account:

```json5
{
  channels: {
    matrix: {
      homeserver: "http://matrix-synapse:8008",
      network: {
        dangerouslyAllowPrivateNetwork: true,
      },
      accessToken: "syt_internal_xxx",
    },
  },
}
```

CLI setup example:

```bash
openclaw matrix account add \
  --account ops \
  --homeserver http://matrix-synapse:8008 \
  --allow-private-network \
  --access-token syt_ops_xxx
```

Public homeservers over plain `http://` stay blocked. Prefer `https://` whenever possible.

## Proxying Matrix traffic

If your Matrix deployment needs an explicit outbound HTTP(S) proxy, set `channels.matrix.proxy`:

```json5
{
  channels: {
    matrix: {
      homeserver: "https://matrix.example.org",
      accessToken: "syt_bot_xxx",
      proxy: "http://127.0.0.1:7890",
    },
  },
}
```

Override it per account with `channels.matrix.accounts.<id>.proxy`.

## Target resolution

Matrix accepts these target forms anywhere OpenClaw asks for a room or user target:

- Users: `@user:server`, `user:@user:server`, or `matrix:user:@user:server`
- Rooms: `!room:server`, `room:!room:server`, or `matrix:room:!room:server` (room version 12+ room IDs have no `:server` suffix — `!room`, `room:!room`, `matrix:room:!room` — and are accepted the same way)
- Aliases: `#alias:server`, `channel:#alias:server`, or `matrix:channel:#alias:server`

Room IDs are case-sensitive. Copy them from Matrix, not from OpenClaw session keys, which are lowercase.
