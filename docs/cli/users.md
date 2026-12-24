---
summary: "CLI reference for `openclaw users` (profiles, email aliases, and duplicate merges)"
read_when:
  - You need to find a durable Gateway profile ID
  - You want to link an email alias or merge duplicate profiles
title: "Users"
---

# `openclaw users`

Manage the people known to a Gateway. These profiles are not the CLI's `--profile`
option, which selects a separate OpenClaw configuration.

| Flag              | Default                              | Description                       |
| ----------------- | ------------------------------------ | --------------------------------- |
| `--url <url>`     | `gateway.remote.url` when configured | Gateway WebSocket URL.            |
| `--token <token>` | none                                 | Gateway token, if required.       |
| `--timeout <ms>`  | `10000`                              | RPC timeout.                      |
| `--json`          | off                                  | Print the Gateway result as JSON. |

Place these options after the subcommand.

## List profiles

```bash
openclaw users list
```

Requires `operator.read`. Shows each profile's ID, display name, and email aliases.

## Link an email alias

```bash
openclaw users link-email person@example.com --to <profile-id>
```

Requires `operator.admin`. Moves the email to the target profile. If the previous
profile has no other email, it is merged into the target.

## Merge duplicate profiles

```bash
openclaw users merge <source-profile-id> --into <target-profile-id>
```

Requires `operator.admin`. Use this when both profiles belong to the same person.
The source profile is retired. The target keeps its own role, name, and conflicting
settings, and receives the source's logins, channel links, and personal accounts.

JSON returns the surviving `profile` and `movedAliasKinds` (`email`, `provider`,
`channel`).

- If the source was already merged into another profile, the command fails and names
  that profile.
- The shared **Owner** profile cannot be merged. On a single-user Gateway, signing in
  with a personal identity such as Tailscale Serve creates a separate profile next to
  **Owner**. It cannot be deleted or merged into **Owner**.

See [Merging duplicate profiles](/concepts/user-model#merging-duplicate-profiles) for
what moves, including personal `USER.md` files.

## Related

- [CLI reference](/cli)
- [User model](/concepts/user-model)
