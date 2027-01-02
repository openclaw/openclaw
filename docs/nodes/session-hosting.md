---
summary: "Enable worker session hosting on a paired node, choose a device, and isolate workers in containers"
read_when:
  - Enabling isolated OpenClaw session hosting on a paired node
  - Choosing a device or Auto placement in New Session
  - Isolating hosted worker sessions in containers
title: "Host OpenClaw sessions on a node"
sidebarTitle: "Session hosting"
---

## Host OpenClaw sessions

The macOS menu bar app and the headless node host can host full OpenClaw sessions. This is on by default, except on Windows and on nodes that offer only [some commands](/cli/connect#offer-only-some-commands).

When you use the OpenClaw harness, the device runs workspace tools. The Gateway sends requests to the model using its own credentials. If your device profile still sets `settings.inference: "worker"`, [switch it to Gateway inference](/gateway/cloud-workers/native-inference) before starting a session.

To use a node only for commands, turn hosting off on the node, then restart the app or node host:

```json5
{
  nodeHost: {
    workerRuns: { enabled: false },
  },
}
```

<Warning>
Pair only machines you trust as shared Gateway infrastructure, or turn session hosting off on them. Hosting applies to the device, not to an individual person's ownership of it. Existing session authorization still controls who may dispatch work.
</Warning>

<Note>
In older versions, hosting was off until you turned it on. After an update, a node without a saved `nodeHost.workerRuns.enabled` setting starts hosting sessions. This includes nodes that were added with **Command access only**, because that choice was not saved. Set it to `false` to keep a node for commands only.
</Note>

Do not start a second CLI node on a Mac that runs the app.

- **New service node:** run the command printed by `openclaw devices join-code`, `openclaw connect <join-url> --service --session-host`. Omit `--session-host` for a command-only node; this saves `nodeHost.workerRuns.enabled: false`, unless the setting is already `true` on that machine. Nodes added with an [OpenClaw ID invitation](/cli/connect#openclaw-id-invitations) use the default.
- **Paired headless node where hosting was turned off:**

  ```bash
  openclaw config set nodeHost.workerRuns.enabled true
  openclaw node install --force
  ```

- **Foreground process:** run `openclaw connect <join-url>`. The join URL is single-use; later, use `openclaw node run`. Add `--session-host` to host sessions for one run on a node where hosting is turned off. See [Reconnect a paired node](/cli/connect#reconnect-a-paired-node).

A paired node can host a chat as soon as it connects. It runs its own installed OpenClaw, and the Gateway never sends it a build. Workers use the node's HTTP or HTTPS forward proxy, if any. Plugin `before_agent_run` policies run on the Gateway before a node turn starts; see [hook boundaries](/plugins/hooks#choose-a-hook).

### Node and Gateway versions

| Device status                          | Action                                                                                                                              |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| **Update required** in the picker      | [Update the node by hand](/install/updating/automatic-updates#update-a-node-by-hand), or select **Update** if the picker offers it. |
| Devices shows the node needs an update | Update and reconnect it to restore requester-scoped background-process Stop.                                                        |

Update the node and Gateway to the same release where you can. Older combinations keep working without some newer features.

### Choose a device

In Control UI New Session, a write-scoped operator chooses a paired device or **Auto**. **New workspace** starts an empty isolated workspace; a GitHub repository or Gateway Git checkout is optional. New Session does not bind `execNode`.

A device is selectable when it is connected, paired, and hosting sessions. Other devices show **Unavailable**; focus or tap the row for the reason.

**Auto** picks an eligible device. If none is eligible, the error says why. API callers pass an exact `deviceId` or `autoDevice: true`.

The selected model's **harness** must also support the device. For OpenAI models on the Codex harness, install the official Codex plugin on the node, not only the Gateway:

```bash
openclaw plugins install @openclaw/codex
openclaw node restart
```

If the plugin is installed but disabled, run `openclaw plugins enable codex` before restarting. Then approve the node's updated command surface on the Gateway. Until then, the picker keeps the device unavailable for Codex because the command is missing from its `invocableCommands`. Or choose a model that uses the OpenClaw harness.

### Start a session on a paired device from the CLI

Use a session with its own workspace. You cannot dispatch an ordinary session that uses the agent's folder. This example assumes the `main` agent uses the OpenClaw harness and you can choose the device.

In `environments`, choose a row with `type: "node"`, `status: "available"`, `sessionHost: true`, and no `issues`. Copy its `id` without the leading `node:`.

```bash
openclaw gateway call environments.list --json --params '{"runtimeId":"openclaw","includeProfiles":false}'
```

Create an empty workspace for the `main` agent. Save the returned `key` and leave the first message until the device is ready.

```bash
openclaw gateway call sessions.create \
  --params '{"agentId":"main","worktree":true,"worktreeSource":"empty"}'
```

Replace `<session-key>` with that key and `<device-id>` with the device ID you copied. To let the Gateway pick a device, replace `"deviceId":"<device-id>"` with `"autoDevice":true`. The longer timeout gives the device time to start.

```bash
openclaw gateway call sessions.dispatch --timeout 1500000 \
  --params '{"key":"<session-key>","deviceId":"<device-id>"}'
```

If the CLI times out, check the session before you retry. The timeout tells you when the CLI stopped waiting. The device may already be ready.

```bash
openclaw gateway call sessions.describe --params '{"key":"<session-key>"}'
```

If `session.placement.state` is `failed`, check `session.placement.recoveryError` and follow [placement troubleshooting](/gateway/cloud-workers/troubleshooting) before retrying.

Wait for `placement.state` in the dispatch response or `session.placement.state` in the description to show `active`. Then [send the first message](/cli/gateway/query) with the same session key.

```bash
openclaw gateway call sessions.send --params '{"key":"<session-key>","message":"List the files in this workspace."}'
```

`started` means the Gateway accepted the message. The reply arrives later. To read it from the terminal, use the same session key with `chat.history`.

```bash
openclaw gateway call chat.history --params '{"sessionKey":"<session-key>"}'
```

### Tools on hosted turns

Hosted turns have the same tools and policy as Gateway-local turns, including `tools.fs.workspaceOnly`, `tools.exec.applyPatch.enabled`, and `tools.exec.applyPatch.allowModels`. File and process tools run on the node; tools such as web search, memory, and session discovery run on the Gateway.

For OpenClaw device sessions, the turn itself runs on the Gateway:

- The device needs a current OpenClaw, `/bin/sh`, and `python3`. Windows cannot host them.
- `exec` and `process` run on the hosting device when the effective exec host is `auto`, `gateway` or `sandbox`. `exec host=node` with another `node=` runs on that node.
- Commands follow the hosting device's exec approvals, even in Full access: a device set to `ask: "always"` still prompts, and Ask mode prompts for each command. A device with `tools.exec.security: "deny"` refuses commands and file tools.
- On an SSH worker, a command that needs review is refused, so use Full access.

Reply attachments inside the workspace are copied back, with relative or absolute `MEDIA:` paths. Paths outside it produce a remote-file attachment error.

On a dedicated, ephemeral node, the launcher can set `OPENCLAW_NODE_WORKER_EXECUTION` to a JSON object for process workers:

| Field           | Purpose                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------ |
| `pathPrepend`   | Absolute tool directories the node admits for the agent's configured search path.                      |
| `gitConfigFile` | Node-owned, read-only Git system configuration file.                                                   |
| `toolData`      | Named public strings for installed tools, passed to local exec as JSON in `OPENCLAW_WORKER_TOOL_DATA`. |

Every local exec command can read `toolData`, so never put secrets in it.

### Capacity and idle workers

Worker slots apply only to runtimes that launch a worker process on the node, not to OpenClaw or Codex sessions. `nodeHost.workerRuns.capacity` defaults to one slot per CPU core. Launches beyond capacity wait up to 10 seconds for a slot.

After a turn, a node can keep up to two idle workers for up to two minutes so follow-ups start faster. Each uses several hundred MiB of memory. Chat **Stop** cancels active work but does not release an idle worker; use placement Stop or reclaim for that.

### Offline devices

When a host disconnects, its sessions stay assigned to it. Control UI shows **Device offline**, and `sessions.list` and `sessions.describe` show `runner: { kind: "device", status: "offline" }`. Retry the turn after the device returns.

If the device disconnects while its workspace is still being copied, the chat shows **Waiting for the device to reconnect**. The copy starts again when the device returns, and then your message runs. To cancel the message instead, choose **Stop**. In a new chat, setup still finishes when the device returns, and you can then send a message as usual. In a chat whose device session was stopped earlier, choose **Restart session…** once the device is back. A Gateway restart while the chat waits also cancels the message; choose **Restart session…** once the device is back. If the device was cloning a repository instead of receiving a copy, setup does not repeat. Choose **Restart session…** once it is back.

<Warning>
**Continue on Gateway…** is destructive. It continues from the last Gateway-synced workspace without replaying the interrupted turn, so unsynced device files and in-flight work may be lost.
</Warning>

After 14 days offline, the device is treated as having lost its worker environment. Pairing remains, and a later reconnect creates a fresh environment. Disabling hosting does not discard a session's workspace.

See [Claude sessions across computers](/providers/anthropic#claude-sessions-across-computers) for Claude session behavior and storage.

### Writable volume ancestors

Startup rejects a group- or world-writable ancestor of the node's private state unless its sticky-directory rules permit it. On a dedicated node whose storage is isolated from other writers, you can trust specific ancestors:

```bash
OPENCLAW_NODE_TRUSTED_WRITABLE_ANCESTORS='["/sandbox"]' openclaw node run --session-host
```

Set this in the node service or container environment, not a workspace `.env`, and restart the node. Use canonical absolute paths; an entry does not cover its subdirectories.

This relaxes only the writability check. Use it only when no untrusted writer, including processes sharing the node's UID, can rename or recreate those directories. A dedicated Pod, PVC, or `ReadWriteOnce` access mode alone does not guarantee that.

### Work in an existing device folder

Session hosting allows existing folders by default. To restrict them, configure the paired device and restart the node host:

```json5
{
  nodeHost: {
    workerRuns: {
      enabled: true,
      folders: ["~/Projects"],
    },
  },
}
```

| `nodeHost.workerRuns.folders` | Behavior                                                                    |
| ----------------------------- | --------------------------------------------------------------------------- |
| Unset (default)               | Any existing directory, except filesystem roots and private worker storage. |
| Non-empty list                | Only those roots and their subdirectories. Symlinks cannot escape them.     |
| `[]`                          | Existing-folder sessions are disabled.                                      |

Paths must be absolute or home-relative (`~/`). This is a guardrail, not an exec sandbox: operators can already run agents with exec on the node. If `operator.write` sessions rely on `tools.fs.workspaceOnly`, also set a root list, because the selected folder becomes the workspace root.

Choose **Existing folder on** _device_ in the workspace picker. It appears for a specific device that advertises `workerHost.deviceFolders: true`, with the OpenClaw runtime, but not for **Auto** or cloud workers. Operators with `operator.admin` can browse folders (`fs.listDir`); others enter an absolute path. The folder is checked when the session is created.

<Warning>
The agent works directly in the folder, with no worktree or copy on the Gateway. Back up important files before giving an agent write access.
</Warning>

- Deleting the session does not remove the folder.
- The session records `deviceFolder: { deviceId, path }`. Do not combine it with a project, repository, managed worktree, or Gateway `cwd`.
- The session cannot move to another device or continue on the Gateway.
- Once the session is open, you can attach images, up to 25 MiB per message, if the model accepts them. They are never written to the folder. Other attachments are refused; refer to files in the folder by path.
- Session files and media previews need the device online. Editing from the Files panel and workspace reveal are unavailable.

### Restrict Linux worker filesystem access

Set `nodeHost.workerRuns.isolation` to `"filesystem"` to limit the worker and its child processes. They can write only the workspace, a private HOME, and a temporary directory, and can otherwise read only runtime code, system libraries, and CA files. It requires Linux with Landlock ABI 3 or later; without it, launches fail. Stop existing workers before enabling it, and restart the node host afterwards.

OpenClaw-runtime sessions don't run on nodes with `"filesystem"` or `"container"` isolation yet; the Gateway refuses the placement. Codex sessions are unaffected.

This mode does not restrict network access, signals, or inherited file descriptors. If Git history cannot be exported, verified file changes are kept and the session reports that commits were not adopted. After an abrupt node-host exit, remove leftover temporary directories only once its worker processes have exited.

### Isolate hosted worker sessions in containers

Set isolation to `"container"` on the node to run each worker in its own container:

```json5
{
  nodeHost: {
    workerRuns: {
      enabled: true,
      isolation: "container",
      // Optional: use a digest-pinned, private-registry, or preloaded image.
      // containerImage: "registry.example.com/openclaw/node:24.24.0-slim",
    },
  },
}
```

| Setting                              | Default             | Values                                             |
| ------------------------------------ | ------------------- | -------------------------------------------------- |
| `nodeHost.workerRuns.isolation`      | `"none"`            | `"none"`, `"filesystem"` (Linux), `"container"`    |
| `nodeHost.workerRuns.containerImage` | `node:24.24.0-slim` | Any image with Node.js 24.16.0+ on 24.x or 26.1.0+ |

Restart the node host after changing either setting. The Gateway cannot disable isolation.

**Refused placements.** If the node refuses a `sessions.dispatch`, the session's turns run on the Gateway. To forbid that, set [`cloudWorkers.requiredProfile`](/gateway/config-cloud-workers#required-worker-profile) to a device profile for this node.

**Engine.** Linux and macOS nodes need a working Docker-compatible engine; Windows is not supported. OpenClaw tries `docker` (including OrbStack), then `podman`. If a launch fails, check `docker version` or `podman version` and restart the node host.

**Image.** The default image is pulled on first use and can change when OpenClaw updates. Before upgrading an offline node, preload the new image or set `containerImage` to a cached one such as `node:26.15.1-slim`. Node.js 24.24.0+ or 26.15.1+ is strongly recommended for security.

**Access.** The container can write the session workspace and a private HOME that is not your home directory. It gets no other host mounts and no secrets from the environment. Browser assignments that need host-only browser state are not supported.

**Network.** The container uses the engine's normal outbound networking and must reach the Gateway's worker WebSocket. `127.0.0.1` and `localhost` point back into the container, so configure an address reachable from it.

**Certificates.** On Linux, `NODE_EXTRA_CA_CERTS` works with `/etc/ssl/certs/ca-certificates.crt`, `/etc/pki/tls/certs/ca-bundle.crt`, or `/etc/ssl/ca-bundle.pem`. Any other certificate must be inside the session workspace or worker bundle.

**Shutdown.** If the node host exits unexpectedly, a container can keep running until the next node-host start. Run the node host under a restarting service.
