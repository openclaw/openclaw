---
summary: "Install the plugin, configure a homeserver account, and control which invites the bot accepts"
read_when:
  - Setting up Matrix in OpenClaw for the first time
  - Choosing token or password auth for a Matrix account
  - Restricting which Matrix invites the bot accepts
title: "Matrix setup"
sidebarTitle: "Setup"
---

## Install

```bash
openclaw plugins install @openclaw/matrix
```

`@openclaw/matrix` installs from ClawHub by default. Use `npm:@openclaw/matrix` to install directly from npm. From a local checkout: `openclaw plugins install ./path/to/local/matrix-plugin`.

## Setup

1. Create a Matrix account on your homeserver.
2. Configure `channels.matrix` with `homeserver` + `accessToken`, or `homeserver` + `userId` + `password`. Create the access token in your Matrix client or homeserver admin UI; password auth creates and saves one on first login.
3. Check `openclaw channels status --probe`; start the Gateway if it is offline. Config changes follow [hot reload](/gateway/configuration/hot-reload).
4. Start a DM with the bot, or invite it to a room. Fresh invites only land when [`autoJoin`](#auto-join) allows them.

### Interactive setup

```bash
openclaw channels add
openclaw configure --section channels
```

The wizard asks for the homeserver, credentials, E2EE, room access, and auto-join. It can use existing `MATRIX_*` env vars. If a listed room has no allowed users yet, the wizard asks who the bot answers there and saves them for that room only. When you change the room list later, rooms listed by room ID keep their settings. A room listed by alias or name gets a new entry without its earlier settings. To find a room ID for an allowlist, run `openclaw channels resolve --channel matrix "Project Room"`.

### Minimal config

Token-based:

```json5
{
  channels: {
    matrix: {
      enabled: true,
      homeserver: "https://matrix.example.org",
      accessToken: "syt_xxx",
      dm: { policy: "pairing" },
    },
  },
}
```

Password-based:

```json5
{
  channels: {
    matrix: {
      enabled: true,
      homeserver: "https://matrix.example.org",
      userId: "@bot:example.org",
      password: "replace-me", // pragma: allowlist secret
      deviceName: "OpenClaw Gateway",
    },
  },
}
```

`accessToken` and `password` also accept [SecretRefs](/gateway/secrets#provider-config).

### Auto-join

`channels.matrix.autoJoin` defaults to `"off"`: the bot ignores new invites, including DMs, until you join manually. `dm.policy` applies only after the bot has joined.

<Warning>
Set `autoJoin: "allowlist"` plus `autoJoinAllowlist` to restrict accepted invites, or `autoJoin: "always"` to accept every invite.

`autoJoinAllowlist` accepts room IDs, `#alias:server`, or `*`. Room names and user IDs are ignored with a warning. Allow senders with `dm.allowFrom` or `groupAllowFrom` instead.
</Warning>

```json5
{
  channels: {
    matrix: {
      autoJoin: "allowlist",
      autoJoinAllowlist: ["!ops:example.org", "#support:example.org"],
      groups: {
        "!ops:example.org": { requireMention: true },
      },
    },
  },
}
```

### Group join introductions

When the bot joins an allowed group room, it posts one introduction. Set
`channels.matrix.joinIntro: false` (or `channels.matrix.accounts.<accountId>.joinIntro`)
to disable it. See [group join introductions](/channels#group-join-introductions).

### Allowlist target formats

| Setting                                                 | Format                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------ |
| `dm.allowFrom`, `groupAllowFrom`, `groups.<room>.users` | `@user:server`                                                           |
| `approvals.exec.targets[].to` with `channel: "matrix"`  | `user:@user:server`                                                      |
| `groups` keys                                           | `!room:server` (`!room` on room version 12 and later) or `#alias:server` |
| `autoJoinAllowlist`                                     | Same as `groups` keys, or `*`                                            |

Matrix user IDs are case-sensitive. Copy the exact value from Matrix.

`dangerouslyAllowNameMatching: true` also accepts display names and room names in `dm.allowFrom`, `groupAllowFrom`, `users`, and `groups`. Other people can change those names, so prefer IDs.

### Account ID normalization

The wizard converts a friendly name into a normalized account ID (`Ops Bot` -> `ops-bot`). Punctuation is hex-escaped in scoped env-var names so accounts cannot collide: `-` (0x2D) becomes `_X2D_`, so `ops-prod` maps to env prefix `MATRIX_OPS_X2D_PROD_`.

### Cached credentials

OpenClaw saves the Matrix login in its database, so Matrix can count as configured even without an `accessToken` in the config file. To clear a saved login, run `openclaw channels remove --channel matrix --account <id> --delete`. The account's encrypted room state is kept.

### Environment variables

These apply when the matching config key is unset. For `<ID>`, see [Account ID normalization](#account-id-normalization).

| Default account       | Named account (`<ID>` = account token) |
| --------------------- | -------------------------------------- |
| `MATRIX_HOMESERVER`   | `MATRIX_<ID>_HOMESERVER`               |
| `MATRIX_ACCESS_TOKEN` | `MATRIX_<ID>_ACCESS_TOKEN`             |
| `MATRIX_USER_ID`      | `MATRIX_<ID>_USER_ID`                  |
| `MATRIX_PASSWORD`     | `MATRIX_<ID>_PASSWORD`                 |
| `MATRIX_DEVICE_ID`    | `MATRIX_<ID>_DEVICE_ID`                |
| `MATRIX_DEVICE_NAME`  | `MATRIX_<ID>_DEVICE_NAME`              |

The `*_HOMESERVER` variables cannot be set from a workspace `.env`; see [Workspace `.env` files](/gateway/security).

OpenClaw does not read a recovery key from the environment. Pipe it to the command; see [Verify this device with a recovery key](/channels/matrix/encryption#verify-this-device-with-a-recovery-key).

## Configuration example

A practical baseline with DM pairing, room allowlist, and E2EE:

```json5
{
  channels: {
    matrix: {
      enabled: true,
      homeserver: "https://matrix.example.org",
      accessToken: "syt_xxx",
      encryption: true,

      dm: {
        policy: "pairing",
        sessionScope: "per-room",
        threadReplies: "off",
      },

      groupPolicy: "allowlist",
      groupAllowFrom: ["@admin:example.org"],
      groups: {
        "!roomid:example.org": { requireMention: true },
      },

      autoJoin: "allowlist",
      autoJoinAllowlist: ["!roomid:example.org"],
      threadReplies: "inbound",
      replyToMode: "off",
      streaming: { mode: "partial" },
    },
  },
}
```
