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
- With `workspaceAccess: "rw"`, OpenClaw refreshes managed skills separately. For bundled JavaScript helpers it checks Node or Bun (1.3.3 or later) through non-interactive SSH before the refresh. If neither works, it keeps a verified, authorized earlier helper when available. Otherwise the skill stays pending. Make the runtime available on the remote PATH and retry. You do not need to recreate the workspace.
- `openclaw sandbox recreate` **deletes the remote workspace** and copies the local one again on the next use. Save remote changes first.
- `unsafe remote sandbox workspace path` means other users can change a directory in the path. The workspace root and its parents must belong to root or the SSH user, and must not be writable by others, except for sticky directories such as `/tmp`. Fix the directory in the error or choose another `workspaceRoot`.
- The sandboxed browser and `sandbox.docker.*` settings do not work with this backend.
