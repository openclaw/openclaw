---
summary: "CLI reference for `openclaw directory` (self, peers, groups)"
read_when:
  - You want to look up contacts/groups/self ids for a channel
  - You are developing a channel directory adapter
title: "Directory"
---

# `openclaw directory`

Directory lookups for channels that support them: contacts/peers, groups, and "me" (self).

Results are meant to be pasted into other commands, especially `openclaw message send --target ...`.

## Common flags

- `--channel <name>`: channel id or alias. Required when several channels are configured, and auto-selected when only one is configured.
- `--account <id>`: account id (default: channel default)
- `--json`: output JSON
- `--limit <n>`: positive integer cap for peers/groups/members listings

Omit `--channel` to auto-select the only configured channel. Explicitly empty and
whitespace-only values fail with `--channel must not be blank` while options are parsed,
before command bootstrap and directory setup or lookup. Scripts that pass an unset shell
variable must omit the flag to request automatic selection.

If the channel name is unknown, run `openclaw channels list --all --json`. Use the key
under `chat` as the `--channel` ID (for example, `googlechat`, not its label `Google Chat`).

Omit `--account` to select the channel default. Explicitly empty and whitespace-only account
values fail with `--account must not be blank` before account setup or lookup.

`--limit` requires a positive integer. Omit `--limit` to use the selected channel plugin's default.
Explicitly empty and whitespace-only values are rejected.

Default output renders IDs and names in a table. Empty list results name the channel and account
that were queried. JSON list output uses an empty array (`[]`). Failures exit nonzero and use the
standard `{ "ok": false, "error": { "type": "cli_error", "message": "..." } }` envelope in
JSON mode.

## Notes

- For many channels, results are config-backed (allowlists / configured groups) rather than a live provider directory.
- Before a live lookup, OpenClaw resolves configured SecretRefs only for the selected channel and account. Resolved credentials remain runtime-only. Plugin installation and auto-enable writes preserve the authored references without persisting runtime defaults.
- WhatsApp group listing is live. Gateway lookups reuse its owned connection. A standalone command opens the linked session only when no other process owns that account. Otherwise it reports that live groups are unavailable.
- An already-installed channel plugin can lack directory support. In that case the command reports the unsupported operation. It does not try to reinstall or upgrade the plugin to add support.

## Using results with `message send`

```bash
openclaw directory peers list --channel slack --query "U0"
openclaw message send --channel slack --target user:U012ABCDEF --message "hello"
```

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

## Self ("me")

```bash
openclaw directory self --channel zalouser
```

If a channel doesn't support `directory self`, the command exits with code `1`.
For example, `openclaw directory self --channel signal --json` returns a `cli_error`.

```json
{
  "ok": false,
  "error": {
    "type": "cli_error",
    "message": "Channel signal does not support directory self"
  }
}
```

If the lookup completes but returns no identity, the command exits with code `0`.
With `--json`, the result has `status` set to `unavailable`.

```json
{
  "status": "unavailable",
  "channel": "telegram",
  "accountId": "default",
  "reason": "plugin-returned-no-self-identity"
}
```

For `plugin-returned-no-self-identity`, the text output suggests checking the account's
configuration and authentication. For `self-identity-unsupported`, it explains that the
channel doesn't expose a self identity.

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

`groups members` requires a non-blank `--group-id`. Empty or whitespace-only IDs fail before plugin setup or lookup.

## Related

- [CLI reference](/cli)
