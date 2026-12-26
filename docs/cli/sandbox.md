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
openclaw sandbox recreate --runtime openclaw-sbx-shared-a4d26868
openclaw sandbox recreate --agent mybot        # includes agent:mybot:* sub-sessions
openclaw sandbox recreate --session "agent:main:main"
openclaw sandbox recreate --browser --all      # only browser containers
```

Stop the Gateway through its service owner first. Pass exactly one of `--all`, `--runtime`, `--session`, or `--agent`.

| Flag               | Effect                                                     |
| ------------------ | ---------------------------------------------------------- |
| `--all`            | Recreate every sandbox.                                    |
| `--runtime <name>` | Recreate one exact registered runtime from `sandbox list`. |
| `--session <key>`  | Recreate one, by the exact key that `sandbox list` shows.  |
| `--agent <id>`     | Recreate all sandboxes of one agent.                       |
| `--browser`        | Only browser containers.                                   |
| `--force`          | Skip the confirmation.                                     |

Recreation holds exclusive offline ownership of the selected state directory through confirmation and cleanup.
A running Gateway makes the command refuse before inspecting or removing runtimes; `--force` does not bypass
this check. See [local state owner routing](/gateway/protocol/versioning#local-state-owner-routing).

<Warning>
For `ssh` and OpenShell `remote`, this deletes the remote workspace. Changes that exist only there are lost. The
next run copies your local workspace again.
</Warning>

Scoped recreation selects registered runtimes before inspecting their backends. An unrelated unavailable backend
or Podman connection does not block `--runtime`, `--session`, or `--agent`. The selected sandbox's original backend
must be reachable. If `sandbox list` fails because a Podman connection changed, restore the original connection,
or use `recreate --session` with the exact key. Do not guess a key, fall back to `--all`, or rewrite the recorded
target. Browser-only recreation does not inspect regular sandbox runtimes.

Shared workspaces use a separate directory beside agent and session workspaces.
After the Gateway starts, it prepares older workspaces in batches. Opening Files
or using an affected sandbox can also finish preparation. The Gateway announces
preparation before moving files or stopping an old container and can finish
starting while work continues. During a managed update, preparation waits until
the new version is confirmed so the previous workspace stays available if the update rolls back.

Settings → Updates and `openclaw gateway call status --admin --json` show pending,
active, or blocked preparation. Updates follows discovery when the page opens during
startup, refreshes while work is active, and checks blocked
workspaces once a minute while the page is visible. Opening the page or checking
for updates refreshes the status immediately. The live section disappears when
preparation finishes. Managed updates record progress in their update details.
`openclaw doctor` shows pending work and file recovery, and `openclaw doctor --fix`
retries preparation.

OpenClaw automatically prepares ordinary files from its standard state-directory
`sandboxes` folder when it can verify that location. The paths inside the sandbox
stay the same. Host-side scripts using the old paths need the new directory.
OpenClaw keeps existing files in custom roots, separately mounted roots, and
agent workspaces. It opens the separate shared workspace when it can verify access.
If that directory already contains files, Doctor asks you to confirm they can be shared.
Doctor shows where to recover any files you need. Never mount the entire old root
into a shared sandbox. It can contain private agent and session directories.

Linux bind mounts can give a private agent workspace inside `sandboxes` a second
path outside that folder. Configuring the workspace only through that external
path is unsupported. OpenClaw may move its files into the shared workspace. Before
upgrading, configure the path under `sandboxes` or move the agent workspace
outside that folder.

Private workspace directories, nested mounts, setup metadata, conflicting files,
and items with unverified access or link targets stay in place. Directories OpenClaw
cannot list also stay in place. If OpenClaw cannot list the standard sandbox root
or verify directory access, as on NFS, the workspace stays pending. `openclaw doctor --fix` lets you
retry or explicitly use the separate workspace with the files already there.

When an older runtime can expose a workspace, including through a read-only
mount, OpenClaw checks the registered owner and physical container on the
configured or recorded engine. It waits for admitted work to settle, disables
automatic restart, and stops and retains the runtime. The next sandbox use creates
a runtime with current config. The old writable layer stays on its original
engine. Running processes and temporary files in `tmpfs` are lost when it stops.
Bind mounts and volumes stay with their external owner.

Keep retained containers stopped while recovering files. After the replacement
workspace is ready, the configured sandbox pruning policy governs their removal.
Cleanup verifies the original engine and stopped container. External Docker or
Podman pruning can also remove stopped containers. Interrupted preparation resumes
on retry. A runtime that removes itself on stop or whose active restart policy
cannot be disabled remains untouched. Recover needed data through its original
engine, remove that exact container, and reconcile its registry entry.

For a blocked runtime, select the original engine and run `openclaw sandbox recreate
--runtime <name>` (add `--browser` for a browser runtime). The command shows the
engine and container ID. Confirm the exact runtime to retire it, or use `--force`
to supply that confirmation. If it is absent, the command removes its stale registry
entry. A changed identity still blocks cleanup. Bulk, agent, and session selectors
can recreate verified legacy runtimes whose mounts are separate and show recovery
commands for unresolved runtimes. Older browser entries lack an original engine
record. Group recreation can remove a verified browser on the selected Docker
engine after workspace preparation finishes. While preparation is pending, use
the named browser recovery command.

Discovery checks the configured sandbox backend and recorded runtime targets,
including browser runtimes. An unavailable unrelated engine or legacy record does
not block another workspace. For an unregistered legacy container whose mounts
cannot be proven separate, use its original engine to establish separation or
recover it. Remove any obsolete parent-workspace mount on another engine before
using the new layout. Generated workspace directories cannot be symlinks. A
configured `workspaceRoot` alias remains supported.

Stop the Gateway before restoring old sandbox containers or changing Docker or
Podman connections. Restart it before using sandboxes so it checks the engine
again. Any host directory you mount at the prepared shared workspace becomes
visible to shared sandboxes.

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
