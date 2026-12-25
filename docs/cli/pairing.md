---
summary: "CLI reference for `openclaw pairing` (approve/list pairing requests)"
read_when:
  - You're using pairing-mode DMs and need to approve senders
title: "Pairing CLI"
---

# `openclaw pairing`

List and approve people who want to send direct messages to your agent. For devices and nodes, use [`openclaw devices`](/cli/devices).

You can also review these requests in the Control UI under **Settings → Channels → DM access requests**. See [Channel pairing](/channels/pairing) for how pairing works.

## Commands

```bash
openclaw pairing list telegram
openclaw pairing list --channel telegram --account work
openclaw pairing list telegram --json

openclaw pairing approve <code>
openclaw pairing approve telegram <code>
openclaw pairing approve telegram <code> --owner
openclaw pairing approve --channel telegram --account work <code> --notify
```

Name the channel by position or with `--channel`. You can omit it when only one channel supports pairing.

Both commands need `operator.admin` when the Gateway is running. If the Gateway refuses the command, update the Gateway, or stop it and retry. If the result of an approval is unclear, run `pairing list` and check the channel allowlist before you approve again.

## `pairing list`

| Option                  | Description                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| `--channel <channel>`   | Channel ID.                                                                                                   |
| `--account <accountId>` | Show one channel account. Default: all accounts.                                                              |
| `--json`                | Print `{ channel, requests }`. Each request has `id`, `code`, `createdAt`, `lastSeenAt`, and optional `meta`. |

## `pairing approve`

Approving a code lets that sender message the agent. It does not make them an owner.

| Option                  | Description                                                                         |
| ----------------------- | ----------------------------------------------------------------------------------- |
| `--channel <channel>`   | Channel ID.                                                                         |
| `--account <accountId>` | Restrict the approval to one channel account.                                       |
| `--notify`              | Tell the sender on the same channel that they were approved.                        |
| `--owner`               | Also make this sender the first command owner. Works only when no owner is set yet. |

### Owner bootstrap

A command owner can run owner-only commands such as `/diagnostics`, `/export-session`, `/export-trajectory`, and `/config`, and can approve exec requests. Owners are listed in `commands.ownerAllowFrom`, for example `account:telegram:work:123456789` for one account or `telegram:123456789` for the channel.

A code works only once. If you approved a sender without `--owner`, run [`openclaw doctor`](/cli/doctor). When no owner is set, it prints the exact `openclaw config set commands.ownerAllowFrom ...` command to use.

## Related

- [CLI reference](/cli)
- [Channel pairing](/channels/pairing)
- [`openclaw qr`](/cli/qr) — mobile/device bootstrap QR and setup code, not a channel DM pairing code
