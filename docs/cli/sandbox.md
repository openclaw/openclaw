---
summary: "Manage sandbox runtimes and inspect effective sandbox policy"
title: Sandbox CLI
read_when: "You are managing sandbox runtimes or debugging sandbox/tool-policy behavior."
status: active
---

# `openclaw sandbox`

List, rebuild, and inspect the sandboxes that agents run in: Docker or Podman containers, SSH targets, or
OpenShell.

## Commands

### `openclaw sandbox list`

```bash
openclaw sandbox list
openclaw sandbox list --browser  # browser containers only
openclaw sandbox list --json
```

Shows each sandbox with its status, backend, config match, age, idle time, and session or agent. If Docker is not
available, status is unknown (`running` and `imageMatch` are `null` in JSON).

### `openclaw sandbox recreate`

Remove sandboxes so that they are built again with your current config the next time the agent runs.

```bash
openclaw sandbox recreate --all
openclaw sandbox recreate --agent mybot        # includes agent:mybot:* sub-sessions
openclaw sandbox recreate --session "agent:main:main"
openclaw sandbox recreate --browser --all      # only browser containers
```

Stop the Gateway first. Pass exactly one of `--all`, `--session`, or `--agent`.

| Flag              | Effect                                                    |
| ----------------- | --------------------------------------------------------- |
| `--all`           | Recreate every sandbox.                                   |
| `--session <key>` | Recreate one, by the exact key that `sandbox list` shows. |
| `--agent <id>`    | Recreate all sandboxes of one agent.                      |
| `--browser`       | Only browser containers.                                  |
| `--force`         | Skip the confirmation.                                    |

Without `--force`, recreate asks for confirmation and requires an interactive terminal. When stdin is not a
terminal (a script, a pipeline, or CI), it refuses with an error instead of prompting. Scripts should make their
own yes/no decision and pass `--force` only after a yes:

```bash
openclaw sandbox recreate --all --force # non-interactive removal
```

<Warning>
For `ssh` and OpenShell `remote`, this deletes the remote workspace. Changes that exist only there are lost. The
next run copies your local workspace again.
</Warning>

The selected sandbox's backend must be reachable. If `sandbox list` fails because a Podman connection changed,
restore the original connection, or use `recreate --session` with the exact key. Do not guess a key or fall back
to `--all`.

### `openclaw sandbox recover`

New or changed files larger than 64 MiB stay in the sandbox and are not copied to your workspace. The session
lists them. Open **Files**, browse to the path, and choose **Download**.

If all changes together exceed 768 MiB, they are not saved until you move some files out. The error includes the
command to run:

```bash
openclaw sandbox recover --session agent:main:dashboard:example --path artifacts/archive.tgz
```

This moves one file to
`<state-dir>/workspace-recovery/<worktree-id>/<recovery-id>/<original-path>` and prints the path. Then retry the
session. Repeat for another file if the total is still too large. OpenClaw does not delete recovered files, so
clean them up yourself.

- Only new regular files qualify. Files that were already in the workspace, Git metadata, symlinks, and hardlinks are refused. Remote-worker workspaces are not supported.
- If the command is interrupted, check the destination, then run it again with `--recovery-id <uuid>`.
- `--json` returns the destination, byte count, and recovery ID.

To avoid the limits, write temporary build output to `.openclaw/tmp/` in the checkout root. That directory is
never copied to your workspace.

### `openclaw sandbox explain`

```bash
openclaw sandbox explain
openclaw sandbox explain --session agent:main:main
openclaw sandbox explain --agent work
openclaw sandbox explain --json
```

Shows the sandbox mode, scope, workspace access, mounts, tool policy, and elevated-tool settings that apply, with
the config keys to change. **Refused bind mounts** (`sandbox.refusedBinds` in JSON) lists binds that OpenClaw will
not create.

`--session` also accepts short names such as `main` and channel names such as `telegram:slash:123`.

## Why recreate is needed

A config change does not affect existing sandboxes. An agent that you use often can keep an old one
indefinitely.

<a id="common-triggers" />

Run `openclaw sandbox recreate --all` after you change:

- the image: `agents.defaults.sandbox.docker.image`
- any other key under `agents.defaults.sandbox.*`, including `ssh.*` and `setupCommand`
- OpenShell settings: `plugins.entries.openshell.config.{from,mode,policy}`

Do not remove containers by hand.

## Registry migration

Older versions stored sandbox records in `~/.openclaw/sandbox/`. Run `openclaw doctor --fix` to migrate them.

## Configuration

[`openclaw agent exec`](/cli/agent#agent-exec) runs commands on the host without a sandbox unless your config turns sandboxing on.

Sandbox settings are in `~/.openclaw/openclaw.json` under `agents.defaults.sandbox`. Set them for one agent in
`agents.entries.*.sandbox`:

```jsonc
{
  "agents": {
    "defaults": {
      "sandbox": {
        "mode": "all", // off, non-main, all
        "backend": "docker", // docker, podman, ssh; openshell is plugin-provided
        "scope": "agent", // session, agent, shared
        "docker": {
          "image": "openclaw-sandbox:trixie-slim",
          "containerPrefix": "openclaw-sbx-",
          // ... more Docker options
        },
        "prune": {
          "idleHours": 24, // remove after 24 idle hours
          "maxAgeDays": 7, // remove after 7 days
        },
      },
    },
  },
}
```

## Related

- [CLI reference](/cli)
- [Sandboxing](/gateway/sandboxing)
- [Agent workspace](/concepts/agent-workspace)
- [Doctor](/gateway/doctor): checks sandbox setup.
- [OpenShell](/gateway/openshell) — a managed sandbox backend driven through the `openshell` CLI
