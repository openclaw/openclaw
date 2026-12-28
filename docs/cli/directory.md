---
summary: "CLI reference for `openclaw directory` (self, peers, groups)"
read_when:
  - You want to look up contacts/groups/self ids for a channel
  - You are developing a channel directory adapter
title: "Directory"
---

# `openclaw directory`

Look up the IDs of contacts, groups, and your own account on a channel. Use them in commands such as `openclaw message send --target ...`.

```bash
openclaw directory peers list --channel slack --query "U0"
openclaw message send --channel slack --target user:U012ABCDEF --message "hello"
```

## Common flags

| Flag               | Description                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `--channel <name>` | Channel ID, such as `googlechat`. Required when several channels are configured. List IDs with `openclaw channels list --all --json`. |
| `--account <id>`   | Channel account. Default: the channel's default account.                                                                              |
| `--query <text>`   | For `peers list` and `groups list`: filter the results.                                                                               |
| `--limit <n>`      | Maximum number of peers, groups, or members.                                                                                          |
| `--json`           | Output JSON.                                                                                                                          |

An empty or whitespace-only value for `--channel`, `--account`, or `--query` is an error. In scripts, leave the flag out if you have no value (omit `--query` for an unfiltered list).

Many channels list only the contacts and groups in your config, not everyone on the service. Live WhatsApp groups need the running Gateway, or no other process using that account.

## ID formats by channel

| Channel                             | Target id format                                                                                                            |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| WhatsApp                            | `+15551234567` (DM), `1234567890-1234567890@g.us` (group), `120363123456789@newsletter` (Channel/Newsletter, outbound only) |
| Signal                              | Configured aliases resolve to E.164/UUID DM targets or `group:<id>` group targets                                           |
| Telegram                            | `@username` or numeric chat id; groups use numeric ids                                                                      |
| Slack                               | `user:U…` and `channel:C…`                                                                                                  |
| Discord                             | `user:<id>` and `channel:<id>`                                                                                              |
| Matrix (plugin)                     | `user:@user:server`, `room:!roomId:server`, or `#alias:server`                                                              |
| Microsoft Teams (plugin)            | `user:<id>` and `conversation:<id>`                                                                                         |
| Zalo (plugin)                       | User id (Bot API)                                                                                                           |
| Zalo Personal / `zalouser` (plugin) | Thread id (DM/group), from `zca` (`me`, `friend list`, `group list`)                                                        |

## Peers (contacts/users)

```bash
openclaw directory peers list --channel zalouser
openclaw directory peers list --channel zalouser --query "name"
openclaw directory peers list --channel zalouser --limit 50
```

## Groups

```bash
openclaw directory groups list --channel zalouser
openclaw directory groups list --channel zalouser --query "work"
openclaw directory groups members --channel zalouser --group-id <id>
```

## Self ("me")

```bash
openclaw directory self --channel zalouser
```

If the channel does not support this, the command exits `1`. If it returns no identity, the command exits `0` and JSON shows why:

```json
{
  "status": "unavailable",
  "channel": "telegram",
  "accountId": "default",
  "reason": "plugin-returned-no-self-identity"
}
```

For `plugin-returned-no-self-identity`, check the account's configuration and sign-in. `self-identity-unsupported` means that the channel does not provide one.

## Related

- [CLI reference](/cli)
