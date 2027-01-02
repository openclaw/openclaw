---
summary: "Sandboxing tools on an arbitrary SSH-accessible machine, and its remote workspace as the source of truth"
title: "SSH backend"
read_when: "You are offloading sandboxed tool execution to a remote machine over SSH."
---

Run an agent's commands and file tools on another machine that you reach over SSH.

## SSH backend

The remote machine needs `/bin/sh`, `python3`, and GNU `stat` and `readlink`, available to
non-interactive SSH commands. The Gateway can run on macOS or Windows.

```json5
{
  agents: {
    defaults: {
      sandbox: {
        mode: "all",
        backend: "ssh",
        scope: "session",
        workspaceAccess: "rw",
        ssh: {
          target: "user@gateway-host:22",
          identityFile: "~/.ssh/id_ed25519",
        },
      },
    },
  },
}
```

<Warning>
What the agent writes in the remote workspace exists only there, and OpenClaw deletes that workspace after 24 hours without use or at 7 days of age. To turn this off, add `prune: { idleHours: 0, maxAgeDays: 0 }` to `sandbox`. Read [Remote workspace](#remote-workspace) before you do.
</Warning>

Keys under `agents.defaults.sandbox.ssh`:

| Key                                                 | Default                     | Meaning                                                                         |
| --------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------- |
| `target`                                            | none                        | `user@host` or `user@host:port`                                                 |
| `command`                                           | `"ssh"`                     | SSH client to run                                                               |
| `workspaceRoot`                                     | `"/tmp/openclaw-sandboxes"` | Remote directory for sandbox workspaces                                         |
| `strictHostKeyChecking`                             | `true`                      | Refuse unknown or changed host keys                                             |
| `updateHostKeys`                                    | `true`                      | Accept key updates from a known host                                            |
| `identityFile`, `certificateFile`, `knownHostsFile` | none                        | Local files for authentication                                                  |
| `identityData`, `certificateData`, `knownHostsData` | none                        | The same, as text or a [SecretRef](/gateway/secrets). Used instead of the file. |

### Remote workspace

- OpenClaw copies the local workspace to the remote machine once, on first use. After that, tools and reply attachments use the remote copy.
- Changes are not copied back to the Gateway. Later local edits are not visible on the remote machine.
- With `workspaceAccess: "rw"`, OpenClaw refreshes managed skills separately. OpenClaw prepares the remote workspace first, then checks for Node or Bun (1.3.3 or later) from that directory through non-interactive SSH. The [runtime timeout](/gateway/sandboxing/images-and-setup#bundled-javascript-helpers-in-existing-sandboxes) starts after the initial workspace copy. The check does not upload skills. If neither works, OpenClaw keeps an earlier bundled helper available only after verifying its files and checking that Python 3.9 or later still runs in the guest. Otherwise the skill stays pending. Put Node or Bun on the remote PATH and retry. You can keep the workspace.
- When a helper or its interpreter path changes, an active command can still use the old copy. A later turn checks the replacement again and drops unused copies from the next skills upload.
- The [operation timeout](/gateway/configuration-reference#operation-timeouts) `sandbox.remote-stage-control` defaults to 5,000 ms per staging directory creation or cleanup command. After cancellation, OpenClaw waits for creation to settle and gives cleanup its own deadline. File uploads follow the caller’s cancellation signal. The SSH connection timeout is five seconds.
- By default, the automatic clean-up **deletes the remote workspace** after 24 hours without use or at 7 days of age. The chat does not tell you, and the next message starts in a new copy.
- Setting both [`prune` limits](/gateway/config-agents/sandbox) to `0` turns the automatic clean-up off. OpenClaw then deletes a remote workspace only when you run [`openclaw sandbox recreate`](/cli/sandbox#openclaw-sandbox-recreate). Until then:
  - Each sandbox leaves its own copy of the workspace on the remote machine. With scope `session`, that is one for every chat.
  - After you change `workspaceAccess`, the remote workspace keeps the files it was made with. From `none` to `rw`, the other files of the agent's local workspace are missing. From `rw` to `none`, they are still there.
  - With `ro` or `none`, changed skills do not reach it.
  - Deleting an agent does not delete it, and a new agent with the same ID can work in the old files. Before you delete an agent whose ID you want to use again, save the files you need, stop the Gateway, and run `openclaw sandbox recreate --agent <id>`.
  - That command does not reset a workspace with scope `shared`. With `backend: "ssh"` in `agents.defaults.sandbox`, `openclaw sandbox recreate --session shared` does, for all agents that use it.
- `openclaw sandbox recreate` **deletes the remote workspace** and copies the local one again on the next use. Save remote changes first.
- The default `workspaceRoot` is below `/tmp`, which the remote machine may empty itself. For files that must last, choose another directory before the first use. OpenClaw does not move or delete files in the old directory.
- `unsafe remote sandbox workspace path` means other users can change a directory in the path. The workspace root and its parents must belong to root or the SSH user, and must not be writable by others, except for sticky directories such as `/tmp`. Fix the directory in the error or choose another `workspaceRoot`.
- The sandboxed browser and Docker container settings do not apply. SSH commands and interpreter checks keep the remote SSH user's `PATH` by default. `sandbox.docker.env.PATH` replaces it, and `tools.exec.pathPrepend` adds remote directories before it. Gateway-only helper directories are not added. Other `sandbox.docker.env` values also apply.
