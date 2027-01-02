---
summary: "Upload files into a node terminal and move files with the File Transfer plugin"
read_when:
  - Dragging files into a paired-node terminal
  - Listing, fetching, or writing files on a node
  - Reading directory fetch limits and transfer policy checks
  - Keeping agent workspace files on a paired node
title: "Node file transfers"
sidebarTitle: "File transfers"
---

## Terminal file uploads

In the Control UI, drag files into an open terminal on a paired node. Each file can be up to 16 MiB. OpenClaw saves it in a private temporary directory on the node and types its quoted path into the terminal, without running it. Approve the `terminal.upload` pairing request the first time; only admins can use it.

This works in PowerShell, `cmd.exe`, and POSIX shells (`sh`, Bash, Dash, Ash, Ksh, Zsh, and Fish), including Git Bash. For WSL paths, run the node host inside WSL. `cmd.exe` refuses paths that contain `%` or `!`.

## Agent file transfers

The [File Transfer plugin](/plugins/reference/file-transfer) adds separate tools to list directories, fetch files, and write files. Allow each tool you need. The node's command and path rules still apply.

### Gateway workspace files

The plugin can keep an agent's workspace on a paired node. Set the agent ID, the node ID, and the absolute path on the node:

```json5 validate=false
// plugins.entries.file-transfer.config
{
  policyVersion: 2,
  workspaces: {
    main: { nodeId: "<paired-node-id>", remoteRoot: "/workspace" },
  },
  nodes: {
    "<paired-node-id>": {
      ask: "off",
      allowReadPaths: ["/workspace/AGENTS.md"],
      allowWritePaths: ["/workspace/AGENTS.md"],
      followSymlinks: false,
    },
  },
}
```

This mapping does not grant access. You must also allow the node commands and the paths; the example allows only `AGENTS.md`. Use a path without symlinks. If the node is offline, access fails; there is no local copy. Agents that share a Gateway workspace must use the same node and `remoteRoot`, or the Gateway does not start.

| Workspace operation                       | Node command |
| ----------------------------------------- | ------------ |
| Read bytes and their resolved source path | `file.fetch` |
| Write bytes                               | `file.write` |
| List directory entries                    | `dir.list`   |
| Read type, size, and modification time    | `file.stat`  |

Reads and writes are limited to 16 MiB by default. `file.write.expectedSha256` checks the bytes you send, not the previous version of the file.

The mapping also covers Memory files, workspace skills, and input attachments. Each needs its own commands and paths. It does not move the agent's shell or other Gateway data.

### Split-storage setup

Use this setup to keep the `main` agent's workspace on a Linux node. The node stores the workspace documents, Memory files, workspace skills, and input attachments. The Gateway keeps configuration, credentials, sessions, and the Memory index.

| Host        | Responsibility                                      | Example workspace path         |
| ----------- | --------------------------------------------------- | ------------------------------ |
| Gateway     | Maps the agent workspace and authorizes node access | `/srv/openclaw/workspace-main` |
| Paired node | Stores files and runs the workspace file services   | `/workspace`                   |

The two paths can differ. This setup does not copy an existing workspace.

#### Prepare and pair the node

Install the same OpenClaw version on both hosts. The File Transfer plugin is on by default. If a host uses `plugins.allow`, add `file-transfer` to that list.

Create `/workspace` on the node. The node's service account needs read and write access. Do not use a symlink. Fill the directory before you configure the Gateway, because OpenClaw does not create the workspace documents there:

- For an existing agent, copy its workspace files from the current host. Keep a backup.
- For a new agent, create `AGENTS.md` and the other documents it needs, from the templates in the [workspace file map](/concepts/agent-workspace#workspace-file-map).

Merge this into the **node's** `openclaw.json`:

```json5
{
  agents: {
    entries: { main: { workspace: "/workspace" } },
  },
  plugins: {
    entries: {
      "file-transfer": { enabled: true },
    },
  },
}
```

Memory and skills need `remoteRoot` to match the workspace of an agent on the node. The agent IDs can differ. Path rules belong in the Gateway config, not here.

In the Gateway Control UI, open **Devices** and create a node setup link. Run it on the node, under the account that owns `/workspace`:

```bash
openclaw node run --pair "oc-pair://<setup-code>"
```

Keep the node running. On the **Gateway**, check the pairing. A setup code from an administrator can approve everything automatically. Otherwise, approve the device and then its commands; the two request IDs differ:

```bash
openclaw devices list
# Only if a device request is pending:
openclaw devices approve <deviceRequestId>
# After device approval, wait for the node to reconnect.
openclaw nodes pending
# Only if a command-surface request is pending:
openclaw nodes approve <nodeRequestId>
openclaw nodes status
openclaw nodes describe --node <paired-node-id>
```

Use the node ID from this output in the next example, not the display name or the `--node-id` value. If you saved a [`--commands` restriction](/cli/node#run-foreground) on the node, make sure that it includes the commands below.

#### Configure the Gateway

Merge this into the **Gateway's** `openclaw.json`. Replace both node ID placeholders with the same node ID:

```json5
{
  agents: {
    entries: { main: { workspace: "/srv/openclaw/workspace-main" } },
  },
  gateway: {
    nodes: {
      commands: {
        allow: [
          "file.fetch",
          "file.write",
          "dir.list",
          "file.stat",
          "file.create",
          "workspace.memory",
          "workspace.skills",
        ],
      },
    },
  },
  plugins: {
    entries: {
      "file-transfer": {
        enabled: true,
        config: {
          policyVersion: 2,
          workspaces: {
            main: { nodeId: "<paired-node-id>", remoteRoot: "/workspace" },
          },
          nodes: {
            "<paired-node-id>": {
              ask: "off",
              allowReadPaths: ["/workspace", "/workspace/**"],
              allowWritePaths: ["/workspace", "/workspace/**"],
              denyPaths: ["/workspace/secrets/**"],
              followSymlinks: false,
            },
          },
        },
      },
    },
  },
}
```

<Warning>
This grants read and write access to the whole node workspace, including hidden files. Use a directory with no unrelated private files.
</Warning>

The example also adds `denyPaths: ["/workspace/secrets/**"]` to deny operations on
that subtree.

To narrow the access, keep what each feature needs:

| Operation           | Required commands                                   | Paths covered by the example                                      |
| ------------------- | --------------------------------------------------- | ----------------------------------------------------------------- |
| Workspace documents | `file.fetch`, `file.write`, `dir.list`, `file.stat` | Workspace files                                                   |
| Memory              | `workspace.memory`                                  | Workspace root and Memory files                                   |
| Workspace skills    | `workspace.skills`, `file.create`                   | See [Workspace Skill installation](#workspace-skill-installation) |
| Input attachments   | `file.create`, `file.stat`, `file.fetch`            | `media/inbound/openclaw-staged-*`; do not create these yourself   |

- `policyVersion: 2` is required.
- Without a matching node policy, access is denied.
- `ask` must not be `"always"`, because Memory and skills cannot wait for a prompt.
- Bundled, managed, and plugin skills stay on the Gateway.

Two more node-policy keys bound access. `denyPaths` is a list of exact or glob
paths that always deny: a matching operation target returns `POLICY_DENIED`, and
matching paths cannot be approved, so it wins over `allowReadPaths` /
`allowWritePaths`, over `ask: "always"`, and over standing grants or interactive
approvals for that path. It denies matching targets only; it does not hide entries
in a listing of an allowed parent directory. With the example above, `dir.list` on
`/workspace` still returns the `secrets` entry and its metadata, while operations
on paths inside it are denied. `dir.fetch` checks every entry, so an archive of a
directory that contains a denied path is refused.

`dir.fetch` is not enabled by this example. It also needs `dir.fetch` in
`gateway.nodes.commands.allow` before the tool is offered to the agent.

`maxBytes` sets a per-node byte cap, rounded down to a whole number with a
minimum of `1`; leave it unset for no per-node cap. It bounds `file.fetch`,
`file.create`, and `dir.fetch`. For `file.fetch` and `file.create` it caps the
file size; for `dir.fetch` it caps the compressed archive size, so a directory of
highly compressible files can transfer under a cap smaller than any single file.
An ordinary `file.write` is not subject to `maxBytes`; it enforces its own
16 MB content limit. The gateway still applies its own workspace byte budget.

`maxBytes` also caps the replies of the two workspace commands in the table above,
not just file and archive transfers. A `workspace.memory` reply and a
`workspace.skills` discovery reply must each fit under the cap, so a small value
can make skill discovery fail even when no individual file is too large, and the
failure surfaces as `Remote workspace skill discovery failed` with a
`response exceeds` cause. Watch-mode replies are not capped.

#### Select execution separately

The mapping moves only files. It does not move shell commands or other Gateway tools. Choose where the agent runs separately:

- For a remote Codex app-server, set `appServer.remoteWorkspaceRoot` to `/workspace`. See [Codex app-server policy](/plugins/codex-harness/app-server#app-server-policy). WebSocket transport is experimental and not supported for production. The remote host needs Node.js.
- For the OpenClaw harness, configure the model and its credentials on the Gateway. If you previously ran inference on a worker, [update the device profile](/gateway/cloud-workers/native-inference).

To keep the model from using Gateway shell tools in Codex, exclude `gateway_exec` and `gateway_process` with [`codexDynamicToolsExclude`](/plugins/codex-harness/config-fields#config-fields).

#### Verify the setup

1. Run `openclaw config validate` on both hosts.
2. Apply the Gateway configuration.
3. Restart the node with `openclaw node restart`, or stop it and run `openclaw node run` again without `--pair`.
4. On the Gateway, run `openclaw nodes pending` and approve the new commands if asked.

Then start a new session for the agent and check:

1. `openclaw nodes describe --node <paired-node-id>` shows the node connected, with all seven commands.
2. A change to `AGENTS.md` in the Control UI appears in `/workspace/AGENTS.md` on the node.
3. The agent finds a new entry that you put in a Memory file on the node.
4. A skill in `/workspace/skills/<skill-name>/SKILL.md` is available.
5. The agent can read an attachment that you send.

`Workspace does not belong to this node` means that the agent workspace on the node does not match `remoteRoot`. A path-policy error means that a path is missing from the grants. Do not remove the mapping during an outage: the agent would then use different files on the Gateway.

### Size-limited node connections

If the route to a Linux node limits WebSocket replies to 4 MiB, set `boundedReplies: true` (default `false`) on the node's entry under `plugins.entries.file-transfer.config.nodes`. Use the exact node ID as the key and include its path rules there, because this entry replaces name and wildcard entries. Both hosts need the same OpenClaw version.

The node then has these limits:

- `dir.list` returns at most 120 entries per page, and `dir.fetch` is unavailable.
- A single `file.fetch` reply is limited to 2 MiB. Larger workspace reads still work.
- Paths must fit in 4,095 bytes.
- A read or a full directory listing must finish within 60 seconds.

### Workspace Skill installation

Install, update, and remove skills as usual, including from ClawHub. The files are stored on the node.

Allow `workspace.skills` and `file.create`, read access to the workspace, and write access to these paths:

- `/workspace/skills` and `/workspace/skills/**`
- `/workspace/.clawhub/lock.json` and `/workspace/.clawdhub/lock.json`
- `/workspace/.openclaw/skill-installs/**`

Archives that contain links or special files are rejected. These skills do not appear in channel command menus.

### Binary transfers for services

Plugin services can use the existing node channel to transfer file bytes:

- `file.fetch` accepts binary transfer when both hosts support it, bounded by the caller's byte limit and node policy.
- `file.create` publishes a complete new file without replacing an existing one, after checking its size and SHA-256 digest.

Both commands keep node pairing, file-path authorization, and approval checks.

### Transferred files

Each fetched file is saved on the Gateway. The tool returns `localPath` and `mediaId`. The saved name has a unique suffix, and its extension follows the detected type: `train.py` can become `train.txt`.

To write the same bytes to a node, pass that `mediaId` as `sourceMediaId`. For inline bytes, use `contentBase64`.

`dir_list` returns 200 entries by default and at most 5000. To continue, pass the `nextPageToken` from the text as `pageToken`, with the same node and path.

`dir_fetch` saves a whole directory and shows its local `rootDir`, `fileCount`, and the first files. Files that are not shown are still saved. It is limited to 5000 files and directories. It fails if the path policy denies any file, or if the directory contains links or file names that the Gateway's platform does not allow.
