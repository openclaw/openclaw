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
- `openclaw sandbox recreate` **deletes the remote workspace** and copies the local one again on the next use. Save remote changes first.
- The automatic clean-up also **deletes the remote workspace**, after 24 hours without use or at 7 days of age. To keep all remote workspaces, set [`prune.idleHours` and `prune.maxAgeDays`](/gateway/config-agents/sandbox) to `0`.
- With `workspaceAccess: "rw"` and scope `agent` (the default), the clean-up keeps the agent's remote workspace unless you set a limit or delete the agent. Chats with a sandbox of their own are still cleaned up. These are chats that use [library skills](/tools/skills#personal-skills-on-a-shared-gateway) and sessions whose creator's role requires a sandbox.
- After you change sandbox settings, in the defaults or for one agent, stop the Gateway and run `openclaw sandbox recreate --agent <id>`. A workspace that the clean-up keeps is not rebuilt with the new settings. Do this before you change `ssh.target` or `ssh.workspaceRoot`, because OpenClaw does not remove the workspace in the old place.
- Deleting an agent does not remove its remote workspace, and a new agent with the same ID would work in the old files. If you want to use the ID again, stop the Gateway and run `openclaw sandbox recreate --agent <id>` before you delete the agent.
- The default `workspaceRoot` is below `/tmp`, which the remote machine may empty itself. Choose another directory for files that must last.
- `unsafe remote sandbox workspace path` means other users can change a directory in the path. The workspace root and its parents must belong to root or the SSH user, and must not be writable by others, except for sticky directories such as `/tmp`. Fix the directory in the error or choose another `workspaceRoot`.
- The sandboxed browser and `sandbox.docker.*` settings do not work with this backend.
