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

Shared workspaces use their own directory beside agent and session workspaces.
After the Gateway starts, sandbox maintenance prepares older shared workspaces
in bounded batches. Opening Files or using an affected sandbox can also finish
its preparation. `openclaw doctor` reports pending work; `openclaw doctor --fix`
retries it through the same owner.

OpenClaw announces preparation before moving files or stopping an affected old
container. You can follow completed and remaining workspaces in Settings → Updates
or `openclaw gateway call status --admin --json`. Managed updates also record this
work in their update details. The live progress section disappears when
preparation finishes. Doctor and update history keep any file-recovery details.
If preparation cannot finish, Settings → Updates continues to show the affected
workspace and its recovery instructions.
The Gateway can finish starting while preparation continues. `openclaw doctor`
shows pending work and recovery instructions; `openclaw doctor --fix` retries it
with exclusive maintenance ownership.

OpenClaw prepares ordinary files from the old shared root in the new directory
without overwriting existing files. Their paths inside
the sandbox remain unchanged; host-side scripts using the old paths need to use
the new directory. Private workspace directories, setup metadata, conflicting
destination paths, directories whose access permissions cannot be preserved, and
links whose original file target cannot be verified remain in the old root.
If the destination already contained files when preparation began, an interruption
can leave links for Doctor to report even after their targets have moved.
Doctor lists retained paths and where to recover any files you need. If the old
root's permissions cannot be verified, preparation stays pending for that workspace.
Run `openclaw doctor --fix` to retry or explicitly use the new shared directory
with the files already there. Doctor names the location of any remaining files.
Network filesystems such as NFS require this explicit choice. OpenClaw leaves
the existing files in place.
The migration does not inspect file contents for historical compromise, and a
completed migration is not replayed.

If the old shared root is also an explicitly configured agent checkout, OpenClaw
keeps that checkout in place. It uses the new shared directory after verifying
directory access or receiving your choice in Doctor. Doctor reports the original
checkout and the destination for any files you want to recover. The existing
migration receipt records `.` as the retained whole root, distinct from ordinary
skipped relative paths.

When an older runtime can still expose the requested workspace, including through
a read-only mount, OpenClaw identifies its registered owner and physical container
on the configured or recorded engine. It waits for admitted work to settle,
disables automatic restart, and stops and retains that exact runtime. The request
then continues with the secure workspace, and the next sandbox use creates a
runtime with current config. The old container's writable layer remains available
through its original engine. Temporary files in `tmpfs` mounts and running process
state are lost when it stops. Bind mounts and volumes stay with their external
owner.

Retained runtimes are excluded from normal use. After retirement completes,
normal workspace access does not contact their old engines again. Keep retained
containers stopped while recovering files. Once the replacement workspace is
ready, the configured sandbox pruning policy governs their eventual removal;
cleanup verifies the original engine and stopped container before deleting it.
Ordinary private and intentionally shared runtimes resume that pruning policy after workspace preparation
establishes separation; an unfinished recovery keeps its original generation protected.
Recover any container-only files you need before that cleanup; external Docker or
Podman pruning can also remove stopped containers. Interrupted preparation resumes
on retry. Only a relevant runtime whose ownership, engine, or safe stopping cannot
be established requires operator intervention.

If a container removes itself when stopped, or its engine cannot disable an
active restart policy, OpenClaw leaves it untouched. Recover any needed data
through its original engine, remove that exact container, and use the named
command below to reconcile its registry entry. This includes older Podman
versions that cannot update restart policies in place.

If automatic preparation identifies a blocker, select the original engine and run
`sandbox recreate --runtime <name>` (add `--browser` for a browser runtime).
The command shows the selected engine and immutable container ID. Confirming that
exact runtime authorizes its retirement;
`--force` supplies the same confirmation without a prompt. If it is already
absent on the confirmed original engine, the command removes only its stale
registry entry. A changed recorded identity still refuses cleanup. Bulk, agent,
and session selectors can recreate verified legacy runtimes whose mounts are
separate from shared workspaces. They show individual recovery commands for
unresolved runtimes and continue with the others.

Automatic discovery checks the configured sandbox backend and recorded legacy
runtime targets, including browser runtimes. An unrelated unavailable engine or
legacy record does not block another workspace. An unregistered legacy container
whose mounts cannot be proven separate needs its original owner to establish
physical workspace separation or recover it. If an unrecorded older runtime
lives on another engine, select that original engine and remove its obsolete
parent-workspace mount before using the new layout.

Ordinary shared-root files move automatically; do not mount the whole old root,
which can still contain private agent and session directories.
Other runtimes and configured sharing stay intact. Generated workspace
directories cannot be symlinks; a configured `workspaceRoot` alias remains
supported.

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
