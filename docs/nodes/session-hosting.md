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

The macOS menu bar app and the headless node host can opt into full OpenClaw
session hosting with the same node-local setting:

```json5
{
  nodeHost: {
    workerRuns: { enabled: true },
  },
}
```

<Warning>
Only enable session hosting on a machine you trust as shared Gateway infrastructure. Hosting consent applies to the device, not to an individual person's ownership of it. Existing session authorization still controls who may dispatch work.
</Warning>

Restart the app or node host after enabling this setting. The macOS app owns
one paired node identity and uses the shared node runtime for session hosting;
do not start a second CLI node for the same Mac. Its native camera, screen, and
desktop capabilities remain on that identity. If the shared runtime cannot
start, native capabilities remain available, but session hosting is unavailable.

The command printed by `openclaw devices join-code` enrolls and enables a
service host in one step with `openclaw connect <join-url> --service --session-host`.
Omit `--session-host` for a command-only node service.

To enable hosting on an already-paired headless node, run on that device:

```bash
openclaw config set nodeHost.workerRuns.enabled true
openclaw node install --force
```

For a process-scoped host, enroll in the foreground with
`openclaw connect <join-url> --session-host`. The join URL is single-use; after
that process stops, restart the host with `openclaw node run --session-host`,
which reuses the saved pairing. See
[Reconnect a paired node](/cli/connect#reconnect-a-paired-node).

The Gateway applies plugin `before_agent_run` policies to node turns before
persisting input or launching the worker. The hook sees the Gateway input and
history, not node-local system context. See
[hook boundaries](/plugins/hooks#choose-a-hook).

The node downloads the current worker build from its paired Gateway, verifies
it, and reuses it for later sessions. The node does not install packages or run
lifecycle scripts. If the node reaches the Gateway through an HTTP or HTTPS
forward proxy, workers use the same route; proxy credentials stay on the node.

On POSIX hosts, managed workspace directories stay private (`0700`), including
when the host uses umask `0002`.

### Node and Gateway versions

| Device status                          | Action                                                                            |
| -------------------------------------- | --------------------------------------------------------------------------------- |
| **Update required** in the picker      | Run `openclaw update` and `openclaw node restart` on the node, then reconnect it. |
| **worker missing** on the Devices page | Start an explicit new session; it installs the current worker bundle.             |
| Devices shows the node needs an update | Update and reconnect it to restore requester-scoped background-process Stop.      |

Update the node and Gateway to the same release where you can. The Gateway does
not fall back to the node's local OpenClaw package. Some newer behavior, such as
newer local tools, cut-off reply warnings, and idle worker reuse, needs an
updated Gateway, node host, and worker bundle; older combinations keep working
without it.

### Choose a device

In Control UI New Session, a write-scoped operator chooses either a specific
paired device or **Auto**. Without a project or folder selection, **New
workspace** starts an empty isolated workspace. A GitHub repository or Gateway
Git checkout is an optional source. OpenClaw creates a session-owned managed
workspace, dispatches it with the exact `deviceId` or `autoDevice: true`, and
sends the first turn after the placement becomes active. New Session does not
bind `execNode` or browse the device filesystem.

To do the same from a terminal, create a session with its own workspace,
dispatch it to the host's node ID (from `openclaw nodes status --json`), then
run turns in that session:

```bash
openclaw gateway call sessions.create --json \
  --params '{"key":"agent:main:explicit:build-1","agentId":"main","worktree":true,"worktreeSource":"empty"}'
openclaw gateway call sessions.dispatch --json --timeout 120000 \
  --params '{"key":"agent:main:explicit:build-1","agentId":"main","deviceId":"<node-id>"}'
openclaw agent --session-key agent:main:explicit:build-1 --message "Run the tests"
```

`sessions.dispatch` requires a session-owned workspace: a managed worktree, a
repository workspace, or a device folder. Pass `"autoDevice": true` instead of
`deviceId` to let the Gateway choose a host. The first dispatch to a host
installs the worker runtime and can outlast the default 10-second
`gateway call` timeout. A call that times out can still complete on the Gateway,
so check the session's `placement` in `openclaw gateway call sessions.list --json`
before retrying.

The selected model's **harness** must also support the chosen device. OpenAI
models using the Codex harness require the official Codex plugin on that node;
installing it only on the Gateway is not enough. On the node, run:

```bash
openclaw plugins install @openclaw/codex
openclaw node restart
```

If the plugin is installed but disabled, run `openclaw plugins enable codex`
before restarting. Approve the node's updated command surface on the Gateway;
approval refreshes session hosting without another restart.
The picker keeps the device unavailable for Codex until the node advertises the
command in its effective `invocableCommands` and approval is complete.
Alternatively, choose a model using the OpenClaw harness; OpenClaw does not
switch harnesses or install Codex for you.

The picker derives every device row from `environments.list`. A device is
selectable when it is connected, paired, and hosting sessions; OpenClaw also
needs sandbox exec support. Neither OpenClaw nor Codex uses a worker slot. Other
devices stay visible with a warning
icon and **Unavailable**; focus or tap the row to read the reason. While node
inventory refreshes or after a refresh fails, remote rows are disabled; Local
stays selectable.

**Auto** picks an eligible connected session host. A runtime that uses worker
slots prefers the host with the least admitted work relative to capacity, then
the most free or reclaimable slots, then the lowest device ID. OpenClaw and
Codex choose the eligible host with the lowest device ID. If a host
becomes ineligible before workspace preparation starts, Auto tries the next
host, up to three hosts. If no host is eligible, the error says whether no
devices host sessions, hosts are disconnected or at capacity, a host needs an
update, or the runtime is unsupported. The dispatch response names the
selected device.

### Tools on hosted turns

Hosted turns use the same tool surface, Code Mode or Tool Search presentation,
and agent/session policy as Gateway-local turns. Workspace file and process
tools run on the node. Gateway-owned tools, such as web search, memory, and
session discovery, run on the Gateway. Hosted turns honor global and
agent-specific `tools.fs.workspaceOnly`, `tools.exec.applyPatch.enabled`, and
`tools.exec.applyPatch.allowModels`, plus the agent's exec timeout, background
delay, and cleanup interval.

OpenClaw device sessions run each turn on the Gateway; only `exec`, `process`,
and file tools run on the device, in its managed workspace, through the `node`
sandbox backend (SSH backend for SSH environments). The device needs a current
OpenClaw, `/bin/sh`, and `python3`; Windows can't host them. Commands are
reviewed like `exec host=node` on that device: the allowlist is checked against
the device, and Ask mode prompts for a one-time decision before the command
runs. The device's own exec approvals also apply, including in Full access, so a
device set to `ask: "always"` still prompts. On an SSH worker, a command needing
review is refused, so use Full access. A device with `tools.exec.security:
"deny"` refuses commands and file tools in device sessions. An older node
updates on reconnect; if that fails, tool calls say it needs an update.

In an OpenClaw device session, `exec` and `process` run on the hosting device
when the effective exec host is `auto`, `gateway` or `sandbox`. `exec host=node`
with another `node=` runs on that node under the normal `host=node` policy, as
in a Gateway-local chat. Codex sessions keep their own exec routing.

A dedicated, ephemeral node launcher can set `OPENCLAW_NODE_WORKER_EXECUTION`
to a JSON object that applies to process workers on that node:

| Field           | Purpose                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------ |
| `pathPrepend`   | Absolute tool directories the node admits for the agent's configured search path.                      |
| `gitConfigFile` | Node-owned, read-only Git system configuration file.                                                   |
| `toolData`      | Named public strings for installed tools, passed to local exec as JSON in `OPENCLAW_WORKER_TOOL_DATA`. |

Every command admitted to local exec can read `toolData`; keep tokens and other
secrets in their credential provider. Use this only on nodes dedicated to
workloads that share the same tool configuration.

Reply attachments inside the assigned workspace are copied back through the
node; relative and absolute `MEDIA:` paths work. Paths outside the workspace
produce a remote-file attachment error.

Worker slots and idle workers apply only to runtimes that launch a worker process
on the node. OpenClaw and Codex sessions don't: OpenClaw turns run on the Gateway
with commands in the device's managed workspace.

### Capacity and idle workers

| Setting                        | Default                      | Notes                                                      |
| ------------------------------ | ---------------------------- | ---------------------------------------------------------- |
| `nodeHost.workerRuns.capacity` | One worker slot per CPU core | Launches beyond capacity wait up to 10 seconds for a slot. |

An idle worker's slot can be reclaimed for new work; active turns and
background commands keep their slots. When no slot is free or reclaimable, the
node stays available for status and cancellation but is not selected for new
turns. If a capacity refresh fails, the node logs a warning and advertises no
slots; restart the node host if capacity does not recover.

After a turn settles, the node can keep its worker process for up to two
minutes so a follow-up starts faster. Each node keeps at most two idle workers,
within its capacity, and retires the least recently used first. Expect several
hundred MiB of memory per idle worker. Every reused turn still gets fresh
credentials, history, and execution policy. Chat **Stop** cancels active work
but does not release an idle worker; use placement Stop or reclaim for that.
There is no idle-retention setting.

A slot becomes available only after the worker's process tree or container has
stopped. After a host reboot, the node releases interrupted worker slots and
records the interrupted turn when it reconnects.

### Offline devices

When a session host disconnects, its row stays visible and disabled. Its active
placements stay active: `sessions.list` and `sessions.describe` show
`runner: { kind: "device", status: "offline" }` until the node reconnects.

Control UI shows **Device offline** and waits by default; retry the next turn
after the device returns. **Continue on Gateway…** is a destructive choice: it
continues from the last Gateway-synced workspace without replaying the
interrupted turn, so unsynced device files and in-flight work may be lost. A
node that stays disconnected for 14 days is treated as having lost its worker
environment, and the session placement reconciles normally. Pairing remains,
so a later reconnect provisions a fresh environment.

The Gateway samples free disk space on the volume holding a placement's
workspace. Samples are advisory and do not block turns. Checks pause while the
device runner is unavailable or hosting is disabled, and resume after it
reconnects. Disabling hosting does not discard the session's workspace.

See [Anthropic: Claude sessions across computers](/providers/anthropic#claude-sessions-across-computers)
for the Control UI behavior and storage sources.

### Writable volume ancestors

Startup rejects a group- or world-writable ancestor of the node's private state
unless its sticky-directory rules permit it. For a dedicated node whose
storage is isolated from other writers, you can trust specific ancestors:

```bash
OPENCLAW_NODE_TRUSTED_WRITABLE_ANCESTORS='["/sandbox"]' openclaw node run --session-host
```

Set this in the node service or container environment and restart the node.
Use canonical absolute paths; entries match only the named directory, not its
descendants. An empty array grants no exceptions. Subprocesses do not inherit
the setting, and workspace `.env` files cannot set it.

This relaxes only the writability check. Ownership, symlink, and confinement
checks still apply. Use it only when no untrusted writer, including processes
sharing the node's UID, can rename or recreate the trusted ancestry for the
workspace lifetime. A dedicated Pod, PVC, or `ReadWriteOnce` access mode alone
does not establish that isolation.

### Work in an existing device folder

Session hosting allows existing folders by default. To restrict sessions to specific
directory roots, configure the paired device:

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

| `nodeHost.workerRuns.folders` | Behavior                                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Unset (default)               | Any existing directory, except filesystem roots and private worker storage. The node advertises existing-folder support. |
| Non-empty list                | Only those roots and their subdirectories.                                                                               |
| `[]`                          | Existing-folder sessions are disabled and not advertised.                                                                |

Paths must be absolute or home-relative (`~/`). The node resolves symlinks and
checks the directory on every use; symlinks cannot escape configured roots.
Restart the node host after changing the setting.

Folder restrictions are a guardrail, not an exec sandbox: operators can already
run agents with exec on the node. The selected folder becomes the session
workspace root, so deployments with `operator.write` sessions that rely on
`tools.fs.workspaceOnly` should also set a root list.

For a specific paired device that advertises `workerHost.deviceFolders: true`,
choose **Existing folder on** _device_ in the workspace picker. Operators with
`operator.admin` browse folders through the device's `fs.listDir` command;
other operators enter an absolute path. The listing is not limited to `folders`
roots; the device validates the chosen folder when the session is created. This
option is not available for **Auto**, cloud workers, runtimes other
than OpenClaw, or devices without the capability.

The session records `deviceFolder: { deviceId, path }` and dispatches to that
exact device. Do not combine `deviceFolder` with a project, repository, managed
worktree, or Gateway `cwd`. The worker uses the folder in place: OpenClaw does
not create a worktree, transfer a workspace, or reconcile files back to the
Gateway. Back up important files before giving an agent write access. Deleting
the session does not remove the folder.

Device-folder sessions cannot move to another device or continue on the Gateway.
In an open session you can paste, drop, or attach images; the model receives
them directly, and OpenClaw never writes them into the folder. Images need a
model with image input, must fit the Gateway's attachment limits, and all
images in one message must fit the worker's 25 MiB input frame. Other file
attachments are refused; refer to files in the folder by path, or use a managed
workspace to upload them. New Session doesn't accept attachments for a device
folder: start the session, then send images in the chat.

While the device is connected, Session files, inline media previews, and
relative links read the folder through that device. When it is offline, they
show the file as unavailable. Editing from the Files panel and workspace reveal
are unavailable for device-folder sessions.

### Restrict Linux worker filesystem access

OpenClaw-runtime sessions don't run on nodes with `"filesystem"` or
`"container"` isolation yet; the Gateway refuses the placement and names this
setting. Codex sessions are unaffected.

Set `nodeHost.workerRuns.isolation` to `"filesystem"` to restrict the worker
process and its descendants. This mode requires Linux with Landlock ABI 3 or
later and the packaged native process helpers. Missing support or failed setup
rejects the launch; it never falls back to unrestricted execution. Restart the
node host after changing this setting, and stop existing workers before
enabling it.

The worker can write its workspace, a private model HOME, and a per-process
temporary directory. It can read runtime code, system libraries, and platform
CA files. Git history export accepts only the standalone Git storage created
for managed workspaces; when history is unavailable, reconciliation keeps
verified file changes and reports that commits were not adopted. Worker-local
inference works without a nested container. An abrupt node-host exit can leave
temporary directories; remove them only after its worker processes have exited.

This mode restricts filesystem access, not network access, signals, or
inherited file descriptors. Use outer isolation and tool policy for those
boundaries.

### Isolate hosted worker sessions in containers

Set `nodeHost.workerRuns.isolation` to `"container"` on the node to run each
worker in its own container. OpenClaw-runtime sessions don't run on
container-isolated nodes yet; run those sessions on another approved device or
on the Gateway.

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

Restart the node host after changing either setting. Isolation is enforced on
the node; the Gateway cannot disable it or fall back to an unisolated worker.

Isolation applies only to sessions placed on this node. When
`sessions.dispatch` to the node is refused (for example, because no container
engine works), the session stays unplaced and its turns run on the Gateway. To
forbid Gateway-local execution, set
[`cloudWorkers.requiredProfile`](/gateway/config-cloud-workers#required-worker-profile)
to a device profile for this node; turns then fail with an actionable error.

Container isolation is supported on Linux and macOS node hosts, not Windows.
The node needs a working Docker-compatible engine: OpenClaw tries the `docker`
CLI first (including Docker-backed OrbStack), then `podman`. If neither works,
the launch fails visibly. Install or start the engine, verify `docker version`
or `podman version`, and restart the node host. Daemon checks before each
launch allow up to 30 seconds; a timeout error names the engine operation (for
example, `docker info`).

The engine pulls the default image on first use. Node.js 24.24.0+ or 26.15.1+
is strongly recommended for security. If the image cannot be pulled or lacks a
suitable Node.js on its search path, the launch fails. The default image can
change when OpenClaw updates; before upgrading an offline node, preload the new
default image or set `containerImage` to a supported cached image (for example,
`node:26.15.1-slim`). Replace unsupported explicit images before upgrading.

Each container mounts the worker bundle read-only, the session workspace
read-write, and, when different, the worker's private HOME read-write, all at
their original host paths. For existing-folder sessions, this HOME is
OpenClaw-owned storage, not the node user's home directory. OpenClaw passes only
a fixed non-secret environment allowlist and adds no other host mounts. The
worker can still modify its workspace and private HOME and connect to the
Gateway.

Host-side workspace commands such as disk checks keep the session's private
HOME and use the node host's tools and search path.

The container uses the engine's normal outbound networking and must reach the
Gateway worker WebSocket. A Gateway address such as `127.0.0.1` or `localhost`
points back into the container; configure an address reachable from the
container network.

On Linux, OpenClaw mounts the selected system CA bundle read-only when
`NODE_EXTRA_CA_CERTS` names `/etc/ssl/certs/ca-certificates.crt`,
`/etc/pki/tls/certs/ca-bundle.crt`, or `/etc/ssl/ca-bundle.pem`. For another
custom certificate authority, `NODE_EXTRA_CA_CERTS` must point to a certificate
inside the mounted bundle or session workspace. Browser assignments that need
host-only browser state are not supported in container-isolated sessions.

Cancellation stops the container itself. On startup, the node host removes
orphaned worker containers for the same Gateway. If the node host exits
unexpectedly, a running container can survive until the next node-host start;
run the node host under a restarting service to keep that window short.
