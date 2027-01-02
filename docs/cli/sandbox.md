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

Shows each sandbox with its status, backend, age, idle time, and session or agent. For Docker and Podman,
`imageMatch` checks only the image. If a backend can't verify one runtime, that row shows
`unknown` and the other results stay visible. In JSON, `running` and `imageMatch` are `null` for that row.
A container saved for recovery shows its recovery name followed by its original name.

### `openclaw sandbox recreate`

Remove sandboxes so that they are built again with your current config the next time the agent runs.

Replace `<exact-scope-key>` with the full `Session` value from `openclaw sandbox list`, including any workspace suffix.

```bash
openclaw sandbox recreate --all
openclaw sandbox recreate --agent mybot        # includes agent:mybot:* sub-sessions
openclaw sandbox recreate --session "<exact-scope-key>"
openclaw sandbox recreate --session "<exact-scope-key>" --runtime "<name>"
openclaw sandbox recreate --browser --all      # only browser containers
```

Stop the Gateway first. Pass exactly one of `--all`, `--session`, or `--agent`.

| Flag               | Effect                                           |
| ------------------ | ------------------------------------------------ |
| `--all`            | Recreate every sandbox.                          |
| `--session <key>`  | Recreate all runtimes with this exact scope key. |
| `--runtime <name>` | Narrow `--session` to one exact runtime name.    |
| `--agent <id>`     | Recreate all sandboxes of one agent.             |
| `--browser`        | Only browser containers.                         |
| `--force`          | Skip the confirmation.                           |

Several runtimes can share a scope key. To remove just one, use `--runtime` with the name from
`sandbox list`. For a saved container, use the `openclaw-recovery-` name. For other runtimes
with a different label, use the name in parentheses. In JSON, use `containerName`.
Add `--browser` to both commands for a browser. If the name, key, or kind doesn't match, nothing is removed.

Without `--force`, recreate asks for confirmation. Scripts can pipe an answer (`y` or `n`) or use
`--force` after checking the selected runtimes. Ctrl-C cancels removal. A missing or unrecognized
answer exits with an error and keeps the runtimes.

<Warning>
For `ssh` and OpenShell `remote`, this deletes the remote workspace. Changes that exist only there are lost. The
next run copies your local workspace again.
</Warning>

The selected sandbox's backend must be reachable. If a Podman runtime shows `unknown` after a connection change,
restore the original connection, or use `recreate --session` with the exact key and `--runtime` with the known name.
Do not guess a name or key or fall back to `--all`.

#### Recreate while the Gateway runs

Admins can remove Docker sandboxes without stopping the Gateway. Call `sandbox.recreate` with exactly one of
`sessionKey`, `agent`, or `all`.

`--port` makes sure the call reaches the Gateway on this computer. Without it, the call goes to the Gateway your CLI
is set up for, which can be a remote one.

```bash
openclaw gateway call sandbox.recreate --port 18789 --admin --timeout 180000 --params '{"sessionKey":"agent:main:main"}'
```

`sessionKey` is the chat's key or the full key from `openclaw sandbox list`. The chat's key covers its sandboxes in
every workspace. An empty list means no sandbox was found under this key and nothing was removed. For chats that use
skills from the skill library, use the full key. For a sandbox shared by all chats of one agent, use
`agent`, `all`, or the full key. For one shared by all agents, use `all` or the full key, `shared`.

The result lists each sandbox as `removed`, `in-use`, or `failed`. Background commands still running in a removed
sandbox are stopped.

- `in-use`: a turn or a stream automation is using the sandbox. Wait for the turn to finish, or disable the automation,
  then try again. A chat cannot recreate its own sandbox.
- `failed`: the removal is not confirmed, and the sandbox may already be gone. Read `error`, fix the cause, and call it
  again with the `sessionKey` from this entry. That removes every idle Docker sandbox stored under this key. Until it
  succeeds, new messages for that sandbox may be refused.

If you use Docker over TCP or SSH, remove old sandboxes before switching to another Docker.

For browser containers and other backends, stop the Gateway and use `openclaw sandbox recreate`.

### `openclaw sandbox bind-original`

Use this as the host administrator when a shared Docker sandbox or browser has a
registration without a recorded Docker origin. This can include a working `rw`
workspace. The command records the original daemon and container IDs and leaves
the container and files in place.

1. Finish active work and stop the Gateway. In a local terminal, use `openclaw sandbox list`
   or `openclaw sandbox list --browser` to identify the registration.
2. Connect to the original daemon. Check `docker info --format '{{.ID}}'` and
   `docker inspect --format '{{.Id}}' "<name>"` against your records. A matching name
   alone cannot identify the original. If unsure, leave the registration unchanged.
3. Run the command for one exact runtime. Add `--browser` for a browser.

   ```bash
   openclaw sandbox bind-original --runtime "<name>" --daemon "<daemon-id>" --instance "<full-container-id>"
   ```

4. Confirm only if the displayed registration and both IDs match. Restart the Gateway and
   open a chat. OpenClaw can reuse an unchanged `rw` container. If the original still
   mounts the old shared root, OpenClaw checks it again before stopping and keeping
   it for [file recovery](/gateway/sandboxing/workspace-access#shared-workspaces).

### `openclaw sandbox retire-orphan`

Use this only as the host administrator when the original shared Docker sandbox or browser
is permanently gone and its old registration has no recorded Docker origin. If the original
is available, [bind it](#openclaw-sandbox-bind-original) on its own daemon.

1. Ensure the old runtime can never reach these workspaces again, including after restoring
   the host, daemon, or a backup. A missing name on the current daemon doesn't establish this.
   If you're unsure, leave the registration in place. A mistake could expose private files.
2. Stop the Gateway. In a local terminal, check the exact name in `openclaw sandbox list`
   (add `--browser` for a browser). Select one registration:

   ```bash
   openclaw sandbox retire-orphan --runtime "<name>"
   openclaw sandbox retire-orphan --browser --runtime "<browser-name>"
   ```

3. Check the kind, name, and creation time. Type the displayed phrase only if you can
   confirm permanent retirement. Restart the Gateway after the command succeeds.

This removes only the selected local registration. It leaves Docker containers and files
in place. If the registration changes, a container with that name exists, or a command
still needs it, resolve that conflict first. There is no force or bulk option.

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

For a Docker or Podman sandbox, `sandbox.configuredMemory` in JSON shows the flags OpenClaw would pass
when creating a container. `memory` sets the RAM limit. A positive `memorySwap` sets the combined RAM and
swap limit. Values are strings. `unset` (`null` in JSON) means OpenClaw omits that flag. The engine or host
may still impose a limit.

Check [sandbox settings](/gateway/config-agents/sandbox) for per-agent overrides. Shared sandboxes ignore
per-agent Docker settings. To check a running container on Linux with cgroup v2, read `memory.max` and
`memory.swap.max` in its cgroup. The latter counts swap alone.

## Why recreate is needed

Changing memory settings leaves a running container's limits in place. On the next use, OpenClaw can
keep a recently used container or replace an idle one. Save work stored only inside the container before
changing settings. Restoring the previous settings cannot recover a replaced container.

<a id="common-triggers" />

Use [sandbox recreate](#openclaw-sandbox-recreate) for the affected session or agent if it still uses old settings
after a change to any of the following keys.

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
