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
`imageMatch` checks only the image. If Docker is unavailable, `running` and `imageMatch` are `null` in JSON.

### `openclaw sandbox recreate`

Remove sandboxes so that they are built again with your current config the next time the agent runs.

Replace `<exact-scope-key>` with the full `Session` value from `openclaw sandbox list`, including any workspace suffix.

```bash
openclaw sandbox recreate --all
openclaw sandbox recreate --runtime openclaw-sbx-shared
openclaw sandbox recreate --agent mybot        # includes agent:mybot:* sub-sessions
openclaw sandbox recreate --session "<exact-scope-key>"
openclaw sandbox recreate --browser --all      # only browser containers
```

Stop the Gateway first. Pass exactly one of `--all`, `--runtime`, `--session`, or `--agent`.

| Flag                             | Effect                                                                |
| -------------------------------- | --------------------------------------------------------------------- |
| `--all`                          | Recreate every sandbox.                                               |
| `--runtime <name>`               | Recreate one runtime by its `containerName` in `sandbox list --json`. |
| `--original-docker-daemon <id>`  | Confirm the original Docker daemon when using `--runtime`.            |
| `--original-podman-store <path>` | Confirm the original local Podman account and storage configuration.  |
| `--session <key>`                | Recreate one, by the exact key that `sandbox list` shows.             |
| `--agent <id>`                   | Recreate all sandboxes of one agent.                                  |
| `--browser`                      | Only browser containers.                                              |
| `--force`                        | Skip the confirmation.                                                |

Without `--force`, recreate asks for confirmation. Scripts can pipe an answer (`y` or `n`) or use
`--force` after checking the selected runtimes. Ctrl-C cancels removal. A missing or unrecognized
answer exits with an error and keeps the runtimes.

<Warning>
For `ssh` and OpenShell `remote`, this deletes the remote workspace. Changes that exist only there are lost. The
next run copies your local workspace again.
</Warning>

Named recreation shows the registered runtime before confirmation. It checks the native engine during
removal. The selected sandbox's backend must be reachable. If `sandbox list` fails because a Podman connection changed,
restore the original connection, or use `recreate --session` with the exact key. Do not guess a key or fall back
to `--all`.

The named command requires the original daemon ID for shared Docker or browser registrations without a
recorded daemon, even when the Docker connection is unchanged. This includes shared browsers
and shared Docker sandboxes created through TCP or SSH. Select the original Docker connection and verify the daemon's ID with
`docker info --format '{{.ID}}'`. Save any needed files from the runtime. Pass that ID with
`--original-docker-daemon` and the runtime name with `--runtime`. Add `--browser` for a browser. OpenClaw checks
the daemon and the registered container labels and removes the matching container by its ID. If the original
daemon confirms that the container is gone, the command clears the stale registration. For previous shared
runtimes, OpenClaw first removes verified orphaned stream containers on that daemon. If a stream still depends
on the registration, recovery keeps the registration and reports the stream. For previous shared
runtimes without a recorded daemon, bulk and live recreation leave the registrations in place and direct you
to the named command.

If a previous shared local Podman runtime is missing, restore the original Podman account and
storage configuration before clearing its registration. Verify the graph-root path with
`podman info --format '{{.Store.GraphRoot}}'`. Pass that path with `--original-podman-store` and
the runtime name with `--runtime`. This confirms that you restored the original account and complete
storage configuration. OpenClaw checks the active graph-root path before clearing the registration.
If restoring the original store makes the runtime visible, restart the Gateway to stop and retain it.
The confirmation option refuses to remove a present runtime. Bulk recreation leaves missing
previous shared local Podman runtimes for named recovery.

If a different runtime has the registered name in the confirmed original store, stop the Gateway
and use `podman rename <name> <temporary-name>` to free the name. Run the named recovery command
with `--original-podman-store`, then restore the other runtime's name before restarting the Gateway.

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
The `shared` key covers both current and retained Docker sandboxes. To remove only one, stop
the Gateway and use `openclaw sandbox recreate --runtime <name>`.

The result lists each sandbox as `removed`, `in-use`, or `failed`. Background commands still running in a removed
sandbox are stopped.

- `in-use`: a turn or a stream automation is using the sandbox. Wait for the turn to finish, or disable the automation,
  then try again. A chat cannot recreate its own sandbox.
- `failed`: the removal is not confirmed, and the sandbox may already be gone. Read `error`, fix the cause, and call it
  again with the `sessionKey` from this entry. That removes every idle Docker sandbox stored under this key. Until it
  succeeds, new messages for that sandbox may be refused.

If you use Docker over TCP or SSH, remove old sandboxes before switching to another Docker.

For browser containers and other backends, stop the Gateway and use `openclaw sandbox recreate`.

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
