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

An OpenClaw session placed on the node runs its turn on the Gateway: the model
loop, prompt, transcript, and tool policy stay there. Commands and file tools run
on the node through the `node` sandbox backend. The node must advertise sandbox
exec support; an older node shows that it needs an update (run `openclaw update`,
then reconnect it). Windows nodes can't host OpenClaw sessions because sandbox
exec is POSIX-only.

<Warning>
Only enable session hosting on a machine you trust as shared Gateway infrastructure. Hosting consent applies to the device, not to an individual person's ownership of it. Existing session authorization still controls who may dispatch work.
</Warning>

Restart the app or node host after enabling this setting. The macOS app owns
one paired node identity and uses the shared node runtime for session hosting;
do not start a second CLI node for the same Mac. Its native camera, screen, and
desktop capabilities remain on that identity. If the shared runtime cannot
start, native capabilities remain available, but session hosting is unavailable.

Approving an updated capability surface on a connected host automatically
refreshes its session-hosting declaration and current worker slots. The Gateway
waits for that fresh declaration before making the host available again; the
app or node-host process does not need to restart.

After a Gateway update or reconnect, supported persistent paired hosts prefetch
the current sealed worker archive in the background. Prefetch downloads and verifies
the archive only; it does not extract, prewarm, or launch a worker. A session arriving
during prefetch takes priority and cancels the background transfer if needed.
Prefetch failures produce a warning and leave normal session installation available.
Older nodes and cloud-enrolled nodes keep session-owned installation.

When a session first needs the current worker build, the node reuses a valid
prefetched archive or acquires it from the paired Gateway. It verifies the exact content hash,
publishes the artifact atomically, and prewarms it when supported by the execution mode.
The artifact contains its complete JavaScript dependency closure; the node does
not install packages or execute lifecycle scripts. Runtime chunks are sealed and
verified with the artifact, and cold workers complete admission before loading
the turn runtime. Bootstrap and first-turn code use grouped chunks to reduce module
loading, while optional runtimes stay lazy. Installation belongs to the session
request and receives its cancellation signal.

If the node reaches the Gateway through an HTTP or HTTPS forward proxy, native worker processes use the node’s route for their Gateway WebSocket. Proxy credentials stay on the node host. The node verifies the Gateway certificate or configured fingerprint before sending the worker upgrade. This does not proxy worker tools or change networking inside container-isolated workers.

Once installed, persistent nodes retain one current worker artifact per Gateway
namespace, even with no sessions. Prefetched archives use the same bounded retention.
Older builds remain only while a live or recoverable placement needs them;
normal maintenance removes unreferenced builds.
Each new dispatch still validates the installed artifact and reuses it when valid,
avoiding another download. Cloud-enrolled nodes keep their own execution-mode-specific
installation and retention lifecycle.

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

After a host reboot, the node releases interrupted native worker slots and records
the interrupted turn when its saved launch boot identity differs from the current
OS boot identity. The next turn can start normally after the node reconnects.
Older launch records and hosts whose boot identity cannot be read keep the existing
conservative cleanup checks. Container workers still require their container
engine to confirm cleanup, including when that engine runs on another host.

In Control UI New Session, a
write-scoped operator chooses either a specific paired device or **Auto**.
Without an explicit project or folder selection, **New workspace** starts an
empty isolated workspace without requiring a user Git repository. A selected
GitHub repository or Gateway Git checkout remains an optional source. OpenClaw creates a
session-owned managed workspace, dispatches it with the exact
`deviceId` or `autoDevice: true`, and sends the first turn only after the chosen
device placement becomes active. New Session does not bind `execNode` or browse
the device filesystem.

The selected model's **harness** must also support the chosen device. OpenAI
models using the Codex harness require the official Codex plugin on that node;
installing it only on the Gateway is not enough. On the node, run:

```bash
openclaw plugins install @openclaw/codex
openclaw node restart
```

If the plugin is already installed but disabled, explicitly enable it with
`openclaw plugins enable codex` before restarting. Approve the node's updated
command surface on the Gateway. The picker keeps the device unavailable for
Codex until it advertises the command and approval is complete. Alternatively,
choose a model using the OpenClaw harness; OpenClaw does not switch harnesses
silently or install Codex when you enable session hosting.

On POSIX hosts, OpenClaw keeps its managed workspace directories private (`0700`),
including when the host uses umask `0002`. Existing node-owned workspace ancestry
is tightened when reopened, so transfers can recover after an update without
changing the host's umask. Files inside a transferred workspace retain their
manifest permissions.

The Devices page shows the validated Gateway-owned worker version in the node's
metadata. If the current artifact is missing or fails validation, Devices shows
a **worker missing** warning; an explicit new session installs the current bundle.
This status is observational and reconnect-scoped: launch still
requires the exact durable receipt and current node authority.

Node hosts must support the current private worker-supervisor dialect before
they can host sessions. An older connected host remains visible but disabled in
the session picker. Update OpenClaw on that device and reconnect it; for a
headless node, run `openclaw update` followed by `openclaw node restart`. The
Gateway does not fall back to the node's local OpenClaw package or an older
supervisor dialect.

OpenClaw worker turns also require a node that supports the Gateway's captured
exec policy. If you update the Gateway first, older nodes show **Update required**
for OpenClaw sessions until you update and reconnect them. Their Codex remote
execution and other approved node commands retain their existing requirements.
Updating a node first remains compatible with an older Gateway; the node
advertises this support only when the Gateway understands it.

OpenClaw sessions on a device run every turn on the Gateway, through the same
agent loop as a Gateway session: compaction, retries, steering, Stop, images and
background processes behave the same. Only the tools move. The session's `exec`,
`process` and file tools (`read`, `write`, `edit`, `apply_patch`) run in the
placement's managed workspace on the device through the `node` sandbox backend,
the same way the SSH sandbox backend works; SSH environments use the SSH sandbox
backend. The device needs node sandbox-exec support from a current OpenClaw
version, `/bin/sh`, and `python3` for file tools. Windows devices can't host
OpenClaw sessions. Commands start inside the placement workspace for the current
owner epoch; the device refuses other directories and stale owners. The
Gateway's exec approvals apply as for any sandbox. In addition,
`tools.exec.security: "deny"` in the node's own configuration refuses these
commands, and the device re-checks it before each spawn. A node without
sandbox-exec support updates itself when it reconnects; if that update fails,
its tool calls report that the node needs an update.

Repository checkpoint and transfer checks require the node's negotiated Git
inspection capability. A managed workspace result needs this inspection only when
it contains worker commits, so file-only turns keep working on an older node. If
the Gateway requests an inspection from an older node, the operation asks you to
update and reconnect that node. Updating a node first remains compatible with an
older Gateway.

When updating a node before a `2026.9.8` Gateway, the node preserves that
Gateway's Skill Workshop launch binding for its supplied worker bundle.
Ordinary attributed chat turns continue to work without updating both sides together.

Turn completion uses a bounded status wait when both the Gateway and node host
support `node-worker-status-wait-v1`. The node wakes the waiting request as soon
as the exact turn's terminal result is journaled; transcript settlement and
worker cleanup ownership remain unchanged. This optional capability supports
mixed Gateway/node versions: update either side first, and older node hosts
continue to use status polling. A newer node advertises `workerHost.statusWait: 1`
only to a Gateway that announces the capability. Reconnects renegotiate support.

Hosted turns report a cut-off reply, an unanswered tool failure, or a turn that ended
without an answer with the same notice or warning as Gateway-local turns when the node
supervisor and its installed worker bundle both support `worker-terminal-evidence-v1`.
Such a bundle also receives the turn's reply expectation, so its settled-tool recovery
allows an intentional `NO_REPLY` only where the turn allows silence. With an older node
or bundle, the answer is still delivered without that notice or warning.

Requester-scoped background-process Stop is optional and negotiated against both
the connected node supervisor and its installed worker bundle. An older node
can still run an admitted turn with the same permission mode, approval policy,
sandbox, containment root, and placement fences. Foreground Stop still works.
After access is reduced, fresh work is refused, but termination of background
commands retained by an older or unreachable node may be unconfirmed. Devices
shows when the node needs an update; run `openclaw update`, reconnect it, and
install the current worker bundle to restore requester-scoped Stop.

Hosted turns use the same prepared tool surface and agent/session policy as
Gateway-local turns. Workspace file and process tools execute on the node;
Gateway-owned tools, including web search, memory, and session discovery, execute
on the Gateway with the turn's live authority and tool hooks. Tool definitions
carry their execution location, so new Gateway tools do not require a separate
node allowlist.

The model-facing tools use the same Code Mode or Tool Search presentation as
local turns, including the Gateway's resolved model settings and limits. Code
Mode runs on the node and calls each catalog tool at its declared execution
location. Its catalog and pending cells belong to the current turn; a retained
worker receives a fresh presentation on the next turn.
Node workers use `dispatch_action` for Tool Search, including when directory mode is configured.

Concurrent Gateway tool calls wait for the existing transport budget, so larger
model tool batches do not lose calls. Cancellation and heartbeats remain independent.

Placement-local tools are offered only when the node declares their capability.
Unavailable placement or transport capabilities are recorded in the Gateway log.
Update OpenClaw on the node and restart it to enable newer local tools. Gateway
operations use the matching downloaded worker bundle and do not depend on the
installed supervisor recognizing their tool names. Updated nodes continue
advertising the Gateway tools expected by older Gateways, preserving those
tools when the node is updated first.

Hosted sessions offer `exec` and `process` when the effective exec host is
`gateway`. Commands run on the device hosting the session. `auto` resolves to
`gateway` without sandboxing, or `sandbox` when sandboxing is active.

If the effective host is `node` or `sandbox`, hosted turns keep their allowed
file and computer tools without `exec` or `process`. The Gateway logs one
`Worker exec/process withheld:` warning per turn, naming the effective host,
its configuration source, and recovery options.

For sessions that don't require sandboxing, set
`agents.entries.<id>.tools.exec.host` to `gateway`, or `auto` without sandboxing.
You can instead send `/exec host=gateway` in the hosted session to run commands
on its device. This session override takes precedence over agent and global
`tools.exec.host` settings. Keep sessions that need sandboxed commands on the
Gateway, or move the session back there to retain its configured exec host.

This setting enables supervised session turns on the paired device, including
Gateway-owned workspace transfer and result reconciliation. The Gateway prepares
the tool definitions and filesystem policy before the worker starts using tools.
Hosted turns honor global and agent-specific `tools.fs.workspaceOnly`,
`tools.exec.applyPatch.enabled`, and `tools.exec.applyPatch.allowModels`, with the
same session permission-mode precedence as local turns. Workspace containment
uses the assigned node workspace. Model read budgets and image sanitization also
come from the Gateway; the worker does not reconstruct them from an empty config.
The Gateway also sends the Agent's configured exec timeout, background delay,
and cleanup interval to workers that support these settings.

A dedicated, ephemeral node launcher can set `OPENCLAW_NODE_WORKER_EXECUTION`
before starting the node. This JSON object applies to process workers on that
node. Its optional `pathPrepend` lists absolute tool directories the node
admits for the Agent's configured search path. Its optional `gitConfigFile`
selects a node-owned, read-only Git system configuration file. Its optional
`toolData` contains named public strings for installed tools. Local exec receives
them as JSON in `OPENCLAW_WORKER_TOOL_DATA`. Every command admitted to local
exec can read those strings. Keep issuer tokens and other secrets in their
credential provider. Use this setting only on nodes dedicated to workloads
that share the selected tool configuration.

The Gateway includes this tool catalog and policy in each turn's worker admission
response, including when a warm worker process is reused. A retained process receives
the current turn's catalog and generation, so a turn does not need a separate
discovery request. This uses the existing
build-bound worker tool capability: the worker and Gateway must run the same
bundle. The authenticated admission response uses the same negotiated payload budget
as worker inference, so a complete tool catalog is not capped by the smaller
control-frame limit. Oversized catalogs fail explicitly instead of being truncated. The catalog grants
no execution authority; every Gateway tool call still checks the live turn claim.

Worker reply attachments inside the assigned workspace are copied through the
node transport before workspace reconciliation. Relative and absolute `MEDIA:`
paths use the worker's bytes, including completed live replies. Raw paths outside
that workspace produce a remote-file attachment error; allowed managed media
references and HTTP URLs retain their existing delivery policy. Final chat
completion still waits for reconciliation and includes any conflict summary.

By default, each node has one worker slot per available CPU core. Configure the slot count with
`nodeHost.workerRuns.capacity`. Launches beyond capacity wait up to 10 seconds
for a durable slot. A slot occupied only by an idle worker can be reclaimed for
new work; active turns and background commands keep their slots. When no free
or reclaimable slot remains, the node stays available for status and cancellation
but is not selected for a new session turn.

If a capacity refresh fails, the node logs a warning and advertises no available
slots. Restart the node host if its capacity does not recover.

Capacity, host-stat, and skill-bin updates do not interrupt active node work or
change its pairing authority. This behavior requires an updated Gateway; node
configuration and stored pairings remain unchanged.

After a turn settles, OpenClaw can retain its worker process for up to two
minutes so an immediate follow-up avoids loading the runtime again. The timer
starts after the worker confirms that turn cleanup is complete. Each node keeps
at most two idle workers, bounded by its configured capacity; it retires the
least recently idle worker first when space is needed. Idle workers still use
memory: expect several hundred MiB per retained worker and its supervision
processes even for a small session, with larger heaps possible after substantial work.
Workers are started by turns, never just by activating a placement.

Idle reuse requires support from the Gateway, node, and installed worker bundle
through the `node-worker-idle-retention-v1` capability. Older combinations keep
their existing background-command retention behavior. Every reused turn still
gets fresh credentials, admission, history, execution policy, and a turn
profile. Entering idle closes the turn connection, joins its write-capable
cleanup, and removes the finished turn's temporary profile. Background commands
remain protected from idle eviction and timeouts; their existing environment
and credential lifetime applies until they finish.

Idle retention uses the same workspace-reconciliation contract as background
command retention, in both process and container mode. Neither contract suspends
the worker process. Capture, verification, renewal, and final verification of
the workspace manifest detect concurrent changes; a conflict or failed fence
uses the existing reconciliation and recovery flow. Retaining a settled runtime
does not grant it authority for another turn.

Disconnect, node shutdown, update pause, or placement teardown retires idle
workers through normal process-tree or container cleanup. Reconnect waits for
that cleanup before publishing fresh capacity. If idle cleanup fails, the running
supervisor keeps its slot reserved and retries after two minutes. Stop, Move, and reclaim retain
their exact placement ownership checks; idle workers are never restored after
a crash or restart. Chat **Stop** cancels active work and does not flush an idle
worker when no turn is running. Use placement Stop or reclaim to release it
immediately. There is no separate idle-retention setting.

Stopping an active hosted turn records the accepted cancellation even if the
worker encounters an error while stopping. Worker diagnostics retain the shutdown
failure separately. A worker slot becomes available only after its process tree
or container has finished cleanup.

Current Linux and macOS node hosts also retain that cleanup ownership when the
application worker or node host crashes, when the Gateway-provided worker bundle
supports process lineage. Update the Gateway and update and restart the node host
to receive this protection; installing a new worker bundle alone does not update
the node's supervisor. Recovery keeps capacity occupied while the previous owner
finishes stopping its commands. An upgraded node host preserves the released
startup message and detached process-group ownership for older worker bundles.

Windows node hosts record when the native Job launcher contains a worker tree
with kill-on-close ownership. If that node host dies, Windows terminates the Job;
after restart, recovery waits until the recorded supervisor and worker are gone,
checking their PIDs and process creation times. It then allows one second for
the remaining Job members to exit before interrupting the launch and releasing
its slot. A descendant that broke away from the Job or is unusually slow to die
could briefly overlap the next turn; this is an accepted recovery tradeoff.
Older receipts and launches without the native helper retain conservative cleanup
checks.

Installed node hosts package the POSIX launch helpers separately to reduce
per-turn startup work. Update and restart the node host to receive this
improvement. The worker still waits for its durable launch receipt before
starting a turn, and cleanup continues to hold its worker slot until the
process tree is gone.

The picker derives every device row from `environments.list`. Every selected
runtime requires an available, connected paired session host. OpenClaw
additionally requires sandbox exec support and does not consume or require a
worker slot. Codex paired-device execution launches its exec-server directly, so
it does not consume or require a worker slot either. Its required command must appear in the node's effective `invocableCommands`,
not merely its declared capabilities. A declared command is usable only when
the approved pairing and Gateway command allowlist both authorize it.
Connected non-hosts, ineligible or saturated hosts, update-required devices,
and unavailable hosts remain visible but disabled with an actionable reason.
The session picker and command palette show a warning icon and **Unavailable**
for these computers. Focus or tap the row to read why it cannot host the session;
the command palette shows one unavailable row instead of repeating project choices.
For an already-paired headless node, enable `nodeHost.workerRuns.enabled` and
run `openclaw node install --force` as shown above. Update-required hosts must
be upgraded and restarted before selection.

While node inventory refreshes, or if that refresh fails, the picker keeps known
devices visible but disables remote selection and Start until fresh inventory
arrives. Local remains selectable; cached worker slots never authorize a new
remote session.

Choose **Auto** to let the Gateway select an eligible paired,
connected session host. OpenClaw and Codex do not consume worker slots, so Auto
chooses the eligible host with the lowest device ID. For a runtime that consumes
worker slots, Auto first prefers hosts with less admitted work relative to their
worker capacity. It then compares free and reclaimable idle worker slots after
accounting for dispatches still starting, and breaks remaining ties by device ID.
A session's placement alone does not reserve a worker slot.

If a selected host becomes ineligible before workspace preparation begins, the
Gateway tries the next ranked host, up to three hosts total, after confirming
that any failed allocation has been cleaned up. Other dispatch failures are
returned immediately; Auto never replays workspace preparation or work already
started. Once workspace preparation is admitted, another turn filling the host's
slots does not cancel it; the node checks physical capacity when the session
launches a turn.
Node identity and command authorization remain checked throughout preparation.

If no host is eligible, the error explains whether no devices have session hosting enabled,
hosts are disconnected or at capacity, a host needs an update, or the selected
runtime is unsupported. Current pairing, connection, and command errors take
precedence over previously advertised worker slots. The dispatch response
identifies the device that was selected.

When a known session host disconnects, its paired-device record preserves only
the last accepted current-v6 hosting consent. The offline row remains visible
and disabled with status unavailable. A current disabled or empty v6
publication records false; older v1-v5 and update-required dialects do not
overwrite the last current fact. Connected inventory always wins over stored
history, a missing stored value means false, and exact worker slots are never
persisted or shown as offline capacity.

If the device is offline, its active placement remains active: availability is
process-current, not a terminal placement state. `sessions.list` and
`sessions.describe` project `runner: { kind: "device", status: "offline" }`
until that exact current-v6 node runner reconnects. Gateway restart therefore
shows an active device placement as offline until reconnect; current inventory
then changes the projection to `available` and emits a session refresh. Exact
worker slots gate only new placements whose runtime consumes a worker slot;
they do not affect OpenClaw or Codex placements or an existing session's availability.

Control UI shows **Device offline** and waits by default without giving up the
placement, workspace, or authority. Retry the next turn after the device
returns. **Continue on Gateway…** is a separate destructive choice: it fences
the device owner and continues from the last Gateway-synced workspace without
replaying the interrupted turn. Unsynced device files and in-flight work may be
lost. A paired node remains dormant for 14 days after its exact recorded
disconnect; at that boundary its old worker environment is treated as gone and
the session placement reconciles normally. Pairing itself remains, so a later
reconnect can provision a fresh environment. Legacy pairings without exact node
disconnect history are retained fail-safe rather than expired from unrelated
device activity. Removing the device pairing, silently pruning a superseded
pairing, or removing only its node role invalidates clients first, then runs
targeted environment and placement reconciliation; explicit removal waits for
the credential fence before returning success, and the periodic sweep retries
failed provider or placement cleanup.

While a device runner is unavailable, including after session hosting is disabled,
the Gateway pauses advisory disk-space checks and retains the last sample for
that placement. Checks resume on the next scheduled sweep after the current
runner reconnects. Disabling hosting does not discard the session's workspace.
The same pause applies to managed workers that reach their workspace through a
node runner. Workers that use SSH continue their regular disk-space checks.

The Gateway samples the volume containing the placement's remote workspace.
New placements, placement activity, and runner availability changes refresh the
sample on the next maintenance pass. An unchanged idle placement reuses its
successful sample for up to 15 minutes. Samples are advisory and do not block
turns or workspace writes.

See [Anthropic: Claude sessions across computers](/providers/anthropic#claude-sessions-across-computers)
for the Control UI behavior and storage sources.

### Writable volume ancestors

Startup rejects a group- or world-writable ancestor of the node's private state
unless its existing sticky-directory rules permit it. For a dedicated node whose
storage is isolated from other writers, the operator can trust specific ancestors:

```bash
OPENCLAW_NODE_TRUSTED_WRITABLE_ANCESTORS='["/sandbox"]' openclaw node run --session-host
```

Set this in the node service or container environment and restart the node.
Use canonical absolute paths: entries match only the named directory, not its
descendants. The default remains strict. An empty array grants no exceptions.
Node admission, workspace transfers, and node temp-root selection (including
terminal uploads) use the same captured policy. Importing the shared temp-root
resolver does not activate it. Subprocesses do not inherit the setting, and
workspace `.env` files cannot set it.

This relaxes only the writability check for the listed ancestors. Private state
and temporary directories must remain private and correctly owned; fs-safe's
ownership, symlink, confinement, and identity checks still apply. Trusting an
ancestor does not prevent another writer from replacing directories below it.
Use this only when the deployment prevents untrusted writers, including processes
sharing the node's UID, from renaming or recreating the trusted ancestry throughout
the workspace lifetime, and trusts its storage administrators. A dedicated Pod,
PVC, or `ReadWriteOnce` access mode alone does not establish that isolation.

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

`nodeHost.workerRuns.folders` has three modes:

- Unset: any existing directory is allowed, except filesystem roots and directories
  overlapping private worker storage. The node advertises existing-folder support.
- A non-empty list: only those roots and their subdirectories are allowed.
- `[]`: existing-folder sessions are disabled and the node does not advertise support.

Paths must be absolute or home-relative (`~/`). The node resolves symlinks and
checks the directory on every use; symlinks cannot escape configured roots.
Restart the node host after changing the setting.

This default uses the existing session-host trust boundary: operators can already
run agents with exec on the node. Folder restrictions are an optional guardrail,
not an exec sandbox. Only enable session hosting on a trusted device; use a narrow
root list or `[]` if you do not want unrestricted in-place folder selection. The
selected folder becomes the session workspace root, so deployments that contain
`operator.write` sessions with `tools.fs.workspaceOnly` should also set a root list.

For a specific paired device that advertises `workerHost.deviceFolders: true`,
choose **Existing folder on** _device_ in the workspace picker. Operators with
`operator.admin` then browse folders on that device through its `fs.listDir`
command; other operators enter an absolute path on that device. This option is
not available for **Auto**, cloud workers, runtimes other than OpenClaw, or
devices that do not advertise the capability. The listing is not limited to `folders` roots; the device validates the chosen
folder when the session is created. The Gateway never browses or resolves this
path locally.

The session records `deviceFolder: { deviceId, path }` and dispatches to that
exact device. Do not combine `deviceFolder` with a project, repository,
managed worktree, or Gateway `cwd`. The worker uses the existing folder in place:
OpenClaw does not create a worktree, transfer a workspace, or reconcile its files
back to the Gateway. Back up important files before giving an agent write access.
The session display retains the device and folder path. Deleting the session
does not remove the existing folder.

Device-folder sessions cannot move to another device or continue on the Gateway.
In an open session you can paste, drop, or attach images: the model receives
them directly, and OpenClaw never writes them into the folder. Images need a
model with image input. The Gateway's attachment size limits apply, and the
images in one message must fit the worker's 25 MiB input frame. If an image
can't be decoded, the other images are still sent and the model is told to ask
you to resend it. Other file attachments are refused because they would
have to be copied into the folder; refer to files already in the folder by
path, or use a managed workspace when you need to upload them. New Session
doesn't accept attachments for an existing device folder: start the session
without them, then send images in the chat.

While the device is connected and runs the session, Session files, inline media
previews, and relative links in replies read the folder through that device,
including files from earlier messages. When the device is offline, these show
the file as unavailable; the Gateway never reads a similarly named local path
instead. Editing files from the Files panel and workspace reveal are unavailable
for device-folder sessions; use the agent's file tools on the selected device
instead.

### Restrict Linux worker filesystem access

OpenClaw-runtime sessions don't run on nodes with `"filesystem"` or
`"container"` isolation yet; the Gateway refuses the placement and names this
setting. Codex sessions are unaffected.

Set `nodeHost.workerRuns.isolation` to `"filesystem"` to restrict the worker
process and its descendants before the worker runtime starts. This mode requires
Linux with Landlock ABI 3 or later and the packaged native process helpers.
Missing support or failed setup rejects the launch; it never falls back to
unrestricted execution. Restart the node host after changing this setting.

The worker can write its admitted workspace, a model HOME below its captured
execution HOME, and a per-process temporary directory. It can read runtime code,
system libraries, and captured platform CA files. Writable roots must not overlap
protected runtime paths or captured trust files. They must not contain the captured
execution HOME or shared OpenClaw temporary root. Path entries and their targets
are checked; disjoint projects beneath broad read grants such as `/usr` remain allowed.
It cannot rename those writable roots through their ungranted parent directories.
Node-owned commands that inspect the worker repository use the same filesystem
boundary. Git history export ignores repository-selected commands and accepts
only the standalone Git storage created for managed workspaces. Ordinary result
reconciliation keeps verified file changes when history is unavailable and reports
that commits were not adopted. Moves and forks that require complete history
preserve the original disk and fail with a retryable explanation instead.
The existing process owner keeps responsibility for descendants. Normal shutdown
removes temporary storage after their extinction. An abrupt node-host exit can leave
temporary directories; remove them only after its worker processes have exited.

This mode restricts filesystem access, not network access, signals, or all file
metadata operations. It does not revoke inherited file descriptors or confine
other node processes. Deployments using trusted writable ancestors must still
exclude other unconfined writers for the workspace lifetime, including writers
left over from before this mode was enabled. Stop existing workers before enabling
it. Use existing outer isolation and tool policy for the remaining boundaries.

### Isolate hosted worker sessions in containers

By default, hosted worker sessions run directly on the paired node. Set
`nodeHost.workerRuns.isolation` to `"container"` on that node to run each
worker inside its own container instead. OpenClaw-runtime sessions don't run on
container-isolated nodes yet; keep the isolation the node's operator chose, and
run those sessions on another approved device or on the Gateway.

```json5
{
  nodeHost: {
    workerRuns: {
      enabled: true,
      isolation: "container",
      // Optional: use a digest-pinned, private-registry, or preloaded image.
      // containerImage: "registry.example.com/openclaw/node:24.22.1-slim",
    },
  },
}
```

Restart the node host after changing either setting. Isolation defaults to
`"none"`, preserving the existing direct-process behavior. This setting is
enforced locally on the node; the Gateway cannot silently disable it or fall
back to an unisolated worker.

Isolation applies only to sessions placed on this node. When `sessions.dispatch`
to the node is refused (for example, because no container engine works), the
session stays unplaced, and its turns run on the Gateway like any other
undispatched session. To forbid Gateway-local execution entirely, set
[`cloudWorkers.requiredProfile`](/gateway/config-cloud-workers#required-worker-profile)
to a device profile for this node; turns then fail with an actionable error
instead of running on the Gateway.

Container isolation is supported on Linux and macOS node hosts; Windows is
unsupported because native Windows paths cannot be mounted at their original
paths inside the container. The node must have a working Docker-compatible
container engine. OpenClaw tries the `docker` CLI first, including Docker-backed
OrbStack installations, and then `podman`. The selected engine and daemon are
checked when the node host starts and again before each container is created.
If the platform is unsupported, neither engine works, or the daemon changes,
session hosting or the affected launch fails visibly instead of falling back to
an unisolated worker. Install or start the engine, verify `docker version` or
`podman version`, and restart the node host.

Before each container launch, daemon identity revalidation allows up to 30 seconds.
If an engine command times out, the launch error names the engine and operation
(for example, `docker info`) and its deadline. It omits command arguments and
environment values. Check that operation against the selected daemon before retrying.

The default image is `node:24.22.1-slim`; the engine pulls it on first use when it
is not already present. Set `nodeHost.workerRuns.containerImage` to choose a
digest-pinned image, a private-registry image, or an image already available
to the engine. The image must provide a compatible Node.js 24.16.0+ on 24.x or 26.1.0+ runtime (24.22.1+/26.12.1+ strongly recommended for security) on
its standard executable search path. If the image cannot be pulled, is
inaccessible, or does not provide a suitable Node.js runtime, that session
launch fails visibly; it never retries as a bare host process. Preload the
image or configure registry access before hosting sessions on an offline or
restricted node. The default image can advance when OpenClaw updates its dependencies.
Before upgrading an offline node, preload the new default image or set
`nodeHost.workerRuns.containerImage` to a supported image already cached on that node.
For example, a cached `node:26.12.1-slim` can be selected explicitly.
Existing explicit image settings are preserved; replace unsupported Node images before
upgrading OpenClaw. Worker startup requires a supported runtime; older releases may
fail before the runtime diagnostic can run.

Each worker container mounts its verified worker bundle root read-only and its
assigned session workspace read-write. When the worker's private HOME differs
from that workspace, it receives a third, read-write mount for HOME. For
existing-folder sessions, this private HOME belongs to OpenClaw's namespaced
session-generation storage and follows its lease and retention lifecycle; it
is not the node user's home directory. Collecting that private state does not
remove the user-owned existing folder.

These directories are mounted at their original absolute host paths so the
sealed bundle and workspace descriptor remain valid; the session workspace is
also the container working directory. OpenClaw passes only the existing frozen,
non-secret worker environment allowlist. On Linux, it can also mount the system CA
bundle described below read-only. OpenClaw adds no other host mounts.
Container isolation protects the rest of the host filesystem and separates
the worker process, but the worker can still modify its assigned workspace
and private HOME and connect to the Gateway.

The container uses the engine's normal outbound networking and must be able
to reach the Gateway worker WebSocket endpoint. A Gateway address such as
`127.0.0.1` or `localhost` that works on the node host points back into the
container when used by the worker; configure a Gateway address reachable from
the container network instead.

On Linux, OpenClaw mounts the selected system CA bundle read-only when
`NODE_EXTRA_CA_CERTS` names `/etc/ssl/certs/ca-certificates.crt`,
`/etc/pki/tls/certs/ca-bundle.crt`, or `/etc/ssl/ca-bundle.pem`.
This covers automatic selection for version-manager Node installations, including
Mise, and values already saved in installed services. OpenClaw mounts only the
resolved bundle file, never its containing directory.

If a Gateway requires another custom certificate authority, `NODE_EXTRA_CA_CERTS`
must point to a certificate already inside the mounted bundle or session workspace.
OpenClaw won't mount another host path for it.
Browser assignments that require access to host-only browser
state are not supported in container-isolated sessions.

Cancellation and fencing terminate the container itself rather than only the
container-engine client. The node host records the container's durable engine
and container identity, checks that identity during restart reconciliation,
and removes orphaned worker containers labeled for the same Gateway. If the
node-host process exits unexpectedly, a running container can survive until
the next node-host startup; keep the node host under a restarting service if
that cleanup window must remain short.
