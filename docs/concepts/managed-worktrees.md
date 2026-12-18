---
summary: "Run agent tasks in isolated git checkouts with automatic snapshots and cleanup"
read_when:
  - You want an isolated branch and checkout for an agent task
  - You are configuring Workboard cards with worktree workspaces
  - You want to store managed worktrees on another disk or in a custom folder
  - You need to restore or clean up an OpenClaw-managed worktree
title: "Managed worktrees"
---

Managed worktrees give an agent task its own git branch and checkout without placing temporary directories inside the source repository. OpenClaw records them in the shared state database and snapshots their tracked and non-ignored untracked contents before ordinary removal. [Capacity eviction](#capacity-and-eviction) also preserves the checkout if its recovery snapshot cannot be completed.

Projects cloned by OpenClaw always start new sessions in managed worktrees,
including when a saved folder points to the clone root. Omitting `worktree` or
setting it to `false` does not opt out. The shared clone is
the maintenance-owned source for refreshes, Git objects, and templates. The
project picker offers **New worktree** for these clones; explicitly registered
folders and agent workspaces can still use **Current checkout**. Opening a
repository URL also allocates a managed worktree.

Keep disposable builds and temporary clones in the session's `.openclaw/tmp/`,
which follows the [scratch cleanup policy](#snapshots-cleanup-and-restore). Save durable
outputs outside that directory. Do not create task worktrees inside a shared
project clone. Existing sessions retain their accepted working directories;
start a new project session to leave a previously selected shared checkout.
Unregistered nested Git worktrees are preserved because OpenClaw cannot prove
their ownership or lossless removal from their path names alone.

Agent shell commands receive `TMPDIR`, `TMP`, and `TEMP` pointing to the
checkout's `.openclaw/tmp/`. Changing a command's working directory does not move
its scratch root. Local native Codex shells (including Code Mode) and local CLI
agent processes use the same policy. This puts default temporary files on the
workspace filesystem instead of a host `/tmp` tmpfs. Keep workspaces on disk and
use the provided variables (for example, `mktemp -d "$TMPDIR/validation.XXXXXXXX"`).
Explicit command or sandbox environment overrides remain supported.

When scratch creation fails with `EACCES` or `EROFS`, OpenClaw uses its private
temporary directory if a safe one is available. Other workspace validation
failures still stop execution. This fallback leaves workspace permissions
unchanged and is outside the checkout's snapshots and workspace scratch cleanup.

Unix-domain sockets have much shorter path limits than ordinary files. A deeply
nested workspace can therefore fail socket creation with `AF_UNIX path too long`.
For those tools, select a short workspace path or explicitly override the temp
variables with a short directory and remove it when the command finishes. Such
overrides do not gain workspace scratch retention automatically. OpenClaw's test
runner already owns a short, process-scoped temp directory for native socket tests.

Docker and Podman have private `/tmp`, `/var/tmp`, and `/run` tmpfs mounts by
default; they do not bind the host's `/tmp`. Their agent commands instead default
to `.openclaw/tmp/` in the writable workspace mount. If the sandbox user cannot
create or write that directory, or the workspace is read-only, commands use
the container's `/tmp` without changing workspace permissions. By default,
that scratch stays in private tmpfs until the
container lifecycle releases it. Maintenance expires workspace scratch
in registered local sandbox workspaces, with the same live/queued-session guard.
Container retirement also releases the private tmpfs mounts. Remote execution
uses the remote host's environment and lifecycle; Gateway-local paths are never
forwarded to it. Programs that explicitly select `/tmp` bypass this policy;
OpenClaw does not sweep arbitrary host temp entries based on their names.

Branch pickers display the last recorded local refs while discovery refreshes in
background. A refreshing indicator stays visible until the Gateway sends the
updated options; slow Git keeps cached choices available. Discovery never fetches
from a remote or scans checkout contents. Ref changes and Git initialization in
the selected folder or an intermediate parent invalidate the suggestions, so a
new nested repository supplies its own branches. Session creation validates the
selected base before changing a checkout.
Failed or non-Git discovery becomes eligible for another user-requested read after
five seconds of elapsed time, even if the system wall clock moves backward.

When the selected source is a folder inside a Git repository, **Recents** keeps
that folder rather than replacing it with the repository root or the managed
checkout. Choosing the recent source again starts the next session in the same
selected folder.

When a new chat starts a managed worktree, OpenClaw can begin the first model
turn while the checkout finishes. It first prepares the project instructions,
workspace skills, and other prompt files from the selected Git commit in the
final worktree directory. The initial prompt therefore uses the same paths and
contents as a completed checkout. Workspace tools, including PDF analysis,
local message attachments, and generation tools reading local references, wait for checkout and the session's
initial diff baseline. Tools that do not use the workspace can run immediately,
including generation with inline or remote references. Completion also waits
for preparation, and a preparation failure ends the turn with a retryable error.
If workspace ownership expires or is lost, retry the operation. Caller access
revocation is separate: restore access before retrying. Preparation diagnostics
retain the failing phase when a lease error wraps the original failure.
Accelerated clones can start prompt preparation once their files are complete,
while Git index preparation finishes behind the same workspace-tool gate.

Repositories with setup scripts, included files, unsupported checkout transforms,
or project configuration whose required files are not yet available finish preparation before
the first turn starts. Active bootstrap hooks, including `bootstrap-extra-files`,
also retain complete preparation so configured instructions remain available.
Sandboxed projections require a fully published worktree before startup, as do
required remote-worker placements. Codex configurations without native tool-hook
admission and plugins that read workspace files while constructing tools wait for
preparation before starting their model turn. An explicitly
requested worktree name or existing session title can name the checkout.
Otherwise, allocation chooses a short generated name while display-title
generation runs in the background.

Worktree registration waits at most 30 seconds for a shared repository Git
operation, including object repair. After one second it logs the wait; if the
operation remains busy, creation reports a retryable error naming the repository
wait. A timed-out registration cannot create a checkout later. Git operations
that have already started retain their normal execution and cleanup budgets.

Pull-request statistics may refresh Git's cached file timestamps in a managed
checkout; they do not stage content or change commits. Statistics for user-managed
checkouts keep their index unchanged.

## Existing folders on devices

An existing folder on a device is separate from a managed worktree. A compatible
paired session host can run a session directly in an absolute folder on that
specific device. OpenClaw does not clone, snapshot, transfer, reconcile, or remove
that folder as a managed worktree. Choose **New workspace** or a repository source
when you want an isolated, OpenClaw-managed workspace instead. See
[session hosting](/nodes/session-hosting#work-in-an-existing-device-folder).

## Sandboxed sessions

Sandboxed project sessions use a private Git checkout for execution,
while the managed worktree remains the source of truth for accepted changes.
Docker and Podman support this local projection. The host repository's shared Git
metadata and ignored-file provisioning are not mounted or copied into it.

Changed local checkpoints report `Local workspace checkpoint capture` in the
`agents/worktrees` log, with the worktree ID and selected `path=snapshot` or `path=paused`.
The rendered `reason` distinguishes adaptive direct capture, a non-subvolume root,
an unavailable Btrfs clone backend, clone failure, and a nested-subvolume fallback.
`attemptedSnapshot=true` also identifies a snapshot attempt that fell back to
paused capture; `cloneError` names an expected clone failure code.
`preCopyMs` measures from completed pause preparation to the copy attempt,
including settlement of an earlier checkpoint. `copyMs` covers the complete
native copy helper, and `postCopyBeforeResumeMs` covers the interval from its
completion to the resume call. `resumeMs` sums resume calls, including container
inspection, unpause, and receipt persistence. Missing measurements appear as `-`.
These are owner-operation timings, not syscall or writeback timings, and their
sum is not the container's frozen duration. The record follows finalization
attempts, including failures that retain a pause. `accepted=true` means
synchronization returned successfully; it does not certify that resume succeeded.

On Btrfs, the first eligible project chat on the default branch uses a normal
Git checkout. After the first turn ends, the Gateway checks whether Git filters
apply and builds a separate source template for later chats when possible.
While the first workspace and the template both exist, allow disk space for
two copies of the tracked files.

The Gateway refreshes the default branch after a successful accelerated
checkout and again when idle. The Gateway remembers up to 32 active
checkout recipes in memory for 24 hours, including source-only checkouts used by
sandboxes. It discovers repositories serially, at most once per repository every
two minutes. The idle pass defers for foreground work or host I/O pressure; the
refresh right after a create does not, so a busy Gateway still keeps templates
current. The Gateway updates an existing template in place. A chat that starts
during the update waits for it and then uses the updated template. Linux Git and native clone
children use idle I/O priority, and macOS children use background task policy.
Restarting the Gateway clears these recipes; the next successful create registers
the repository again. A create that falls back to a cached default after its fetch
fails does not register a recipe. If an idle default-branch discovery later fails,
the Gateway drops that repository's recent recipes. Another successful accelerated
create can register it again. For the 32 most recently registered repositories,
a new recipe still waits until two minutes after the previous discovery began
before it can fetch again. Background work does not extend the 24-hour window.

On Btrfs, APFS, and ReFS, new private checkouts with a committed `pnpm-lock.yaml`
can reuse installed dependencies. OpenClaw prepares the dependencies once in a
disposable sandbox, then clones the prepared checkout for each session. After the
Gateway is ready, the same idle pass prepares dependency templates for the recent
source-only checkout recipes described above, even before their first sandbox use.
It reuses the managed pass's resolved default tip and fetch cooldown. Matching
sandbox policies include creator-role-required sandboxes when the agent's sandbox
mode is `off`. After each completed pass, the Gateway checks again after one idle
minute. Background preparation does not renew the 24-hour eligibility window;
template generations keep the existing cleanup policy. Background dependency installs
use `ionice -c 3` when available inside the Linux guest and normal I/O priority
otherwise. Background passes run serially and defer for foreground work or host
I/O pressure. Each build keeps the existing disk admission and generation
retention. Each pass selects the newest default base. A sandbox dependency build
can finish after the default branch advances. The next idle pass selects the latest tip.

Chat startup uses an exact ready template when one exists. Otherwise, it can clone
the newest compatible ready ancestor template and advance that private clone to
the session's selected commit. Compatibility requires the same sandbox image and
build settings, identical pnpm lockfile contents, and unchanged package manifests
and pnpm configuration. Local file dependencies, patches, pnpm hooks, and project
install scripts also require unchanged source. When no compatible generation
exists, chat startup still clones the newest ready generation for the same image
and build settings and advances its source to the selected commit; its installed
dependencies can predate the selected lockfile until the agent reinstalls. A start with no ready generation, or whose only ready generations
differ from the selected commit in `.gitattributes`, uses a source-only checkout. Both cases request a
template for the selected commit, including a non-default branch or pinned commit. The existing idle preparation pass builds it
when host pressure allows and keeps preparing eligible default commits.

When the private checkout has a pnpm lockfile and no `node_modules`, the current
turn tells the agent which `pnpm install` command to run from the repository root.
Later chats can clone the completed template. An existing checkout keeps its own
dependencies, including any the agent installs during the session.

When Git attributes are unchanged, OpenClaw clones a prepared template into a separate generation,
imports only the new Git objects, and checks out the source delta before reinstalling
into its retained dependencies against the selected frozen lockfile.
A lockfile change updates dependencies without rematerializing unchanged source files.
Repeat installation still runs repository lifecycle scripts when manifests and
lockfiles are unchanged. Refresh reuses compressed Git objects without searching
the entire snapshot for new deltas; obsolete source objects are still removed.
Ready sandbox generations are immutable and reuse their publication-time validation.
Installation output is still validated after the builder stops, before publication.
Preparation logs distinguish native snapshot cloning (`templateClone`), installer
shutdown (`templateRetire`), and publication validation (`templateValidateOutput`).
`templateDetails.identity` identifies the template backend, cache key, and content
key; the dependency-builder message carries the same `identity`. The `sandbox-`
backend prefix identifies dependency templates, separately from source checkouts.
Preparation summaries are emitted at completion: subtract `durationMs` from the
log timestamp to find their start. A builder message inside that interval is not
evidence of a template that was ready before the request began.
The `snapshot` phase measures the content manifest, not the native filesystem clone.
Nested phase durations are inclusive; do not add them to their parent duration.
Concurrent requests for that commit share the refresh. Attribute changes
build a fresh template so checkout transforms also apply to unchanged blobs. Refresh never changes the source generation, including while
another session is cloning it. Each
clone still receives only the selected source snapshot in its private Git object
store. Shutdown cancels preparation and
drains accepted installer cleanup. Validation leaves the last-good generation published;
refreshes and replacement builds publish atomically after preparation succeeds. An
interrupted build leaves that previous generation available for requests with matching
inputs. Before publishing a template, OpenClaw fences
the disposable installer against restart and verifies that it has stopped. Container
removal runs serially in the background, so a slow Docker or Podman removal does
not delay the prepared workspace. Failed removals remain registered, log a warning,
and retry during housekeeping, including after a Gateway restart. This cleanup
also runs when ordinary sandbox idle and age pruning are disabled.
The private checkout storage must support filesystem acceleration, and
`worktreeAcceleration: false` disables this preparation too.

Sandbox preparation retains up to four recently used generations per repository
and private template root, across runtime identities. Returning to a retained
commit reuses its prepared dependencies instead of refreshing the shared template
back and forth. Every build still passes disk admission. Live clone and installer
readers can temporarily retain additional generations; cleanup never removes
their files before those readers settle.

The template registry keeps compressed content manifests in a process-local LRU
bounded to 64 MiB, keyed by generation, selected commit and build-cache path policy.
A matching preparation uses that manifest instead of hashing the cloned source again. Commit refreshes reuse
unchanged file hashes from the previous generation using Git's source delta;
metadata discovery still records empty directories and changed input markers.
Missing manifests or changed checkout attributes use a full capture. Canonical
workspace edits are reconciled separately, so cached template contents never
replace authored changes. Retirement deletes the cached manifest. After a Gateway
restart or cache eviction, the first preparation rebuilds it; the template registry
does not persist manifests.

Older runtime identities become eligible for cleanup after six unused hours.
The most recently used identity keeps the ordinary idle retention window, subject
to the four-generation limit. Hourly maintenance shares the existing deletion
spacing and IO-pressure limits without holding the template publication lock while
waiting. Completed projections have independent Git metadata and COW file references,
so retiring their original template does not remove their files or dependencies.

Dependency preparation uses the selected sandbox image, network restrictions,
and guest working directory, without configured credentials, custom bind mounts,
or setup commands. Git metadata stays read-only during installation. Only
`node_modules` directories are retained as additional output, regardless of Git
ignore spelling; generated native protocol files and other setup artifacts are
not shared. Repository code never
runs on the host as part of this preparation. Existing permission requirements
for unsandboxed repository setup are unchanged.
With `network: "none"`, pnpm uses offline mode so a missing package or metadata
cache falls back promptly instead of waiting through network retries.

The reusable generation binds the source commit, frozen lockfile, immutable image
(including its Node and pnpm versions), guest path, and sandbox policy. A changed
generation uses a distinct builder identity, including incremental refreshes.
Exact commit identity remains necessary because repository lifecycle scripts and
local packages can consume source files outside the lockfile and manifests.
Background housekeeping recovers interrupted builders independently of template expiration. Installation failure or changed tracked source
records a warning with a bounded, redacted tail of the installer output and keeps
a source-only template for that generation. Repeated preparations with the same
inputs reuse that source-only template without rerunning the failed install. Missing
lockfiles, unsupported filesystems, and unavailable images use source-only
checkout. The agent can install normally in that private checkout. Dependency
preparation does not update an already-used session when its lockfile changes.
Layouts whose pnpm virtual store is outside `node_modules` also use the
source-only fallback, preserving their ordinary installation contract.

See [Workspace access](/gateway/sandboxing/workspace-access#managed-project-workspaces)
for write policy, reconciliation, and conflict recovery. To update an existing
local sandbox workspace from its selected repository base, use `github_publish`
action `refresh_base` before tests and Auto Review.
For an open PR originally published from this conversation, refresh uses that
PR's current destination, including an externally changed base branch. It keeps
the original PR selected for subsequent publication; the earlier publication
receipt remains unchanged.
Publication and base refresh reuse exact commits already stored locally instead
of fetching them again. Partial clones still fetch missing contents when the
operation needs those files. Missing publication commits use the cached target
and default base tips for fetch negotiation when available, avoiding unrelated
session histories while retaining commit ancestry and trees. When a cached base
and an existing promisor registration for the publication URL are available,
acquisition uses temporary Git metadata and writes directly to the existing
object store. This avoids scanning every session ref before negotiation; local
refs and shallow boundaries stay unchanged. The first filtered fetch for a URL
uses the original repository so Git can register it for later content hydration.
Managed worktree default-branch refresh uses the same isolated object-store
transport regardless of origin's configured fetch mappings. It fetches only the
default branch and publishes its tracking ref; additional PR refspecs and custom
destinations do not broaden that operation. The shared repository's ref-mutation
queue is held only for ref publication, so other worktrees can register while
transport runs. Origin's effective transport settings, other branches, and the
source `FETCH_HEAD` remain unchanged. An unavailable cached base is fetched through
the same isolated transport; ordinary explicit fetches still own broader ref
refresh and repository repair.
Isolated fetches snapshot the selected remote and effective transport policy in
a private temporary Git config file. Branch settings and unrelated remotes stay
out of that snapshot, so large shared-clone configs do not exceed process-launch
environment limits. Conditional includes resolve against the source checkout;
the isolated fetch does not reread user or system config.
Only sessions with a writable managed sandbox are offered this action; direct
host sessions merge the base with git in their workspace before publishing.
Resolve reported conflicts and repeat it with `conflictsResolved: true` and the
returned `baseCommit`. Completion stages current source inside the sandbox while
retaining its HEAD and commit
history; use the returned local/base Auto Review target before publishing. The host retains the integrated base ancestry; guest Git metadata,
host credentials, and unrelated ignored host files remain separate.

Local sandbox baselines share immutable directory packs and compressed source path
sets in the existing shared-state database. Sessions on the same source tree
reuse those records. Compact file fingerprints let a restarted Gateway reuse
unchanged hashes while detecting same-size edits and files moved by directory
renames. Initialization retains the identities and timestamp eligibility observed
while hashing its private checkout, so the first reuse can use those same facts.
Fresh sandbox projections also include producer-created protected skill directories
in that initial baseline. A prepared template supplies the unchanged file inventory;
adding the mount directories does not require another whole-workspace checkpoint.
Filesystem discovery still checks for additions and deletions on every
scan. Existing projections convert one at a time during reconciliation; database
open does not rewrite their inventories. Local checkpoint acceptance reuses the
prepared tree and checks the affected target paths for conflicts. It does not
build another target manifest that the checkpoint would discard; rollback
journals and pending-conflict recovery retain their existing ownership.

Reconciliation journals contain the old bytes of changed paths needed for rollback,
not a history of accepted checkpoints. Acceptance clears the journal together with
publication of the accepted baseline. Large local rollback packs use a separate
worker-prepared publication buffer transferred to the database worker; the original
remains available for recovery. Oversized-mutation diagnostics inspect payloads in
that worker, keeping pack serialization and diagnostic parsing off the Gateway thread.

The hourly maintenance job owns manifest cleanup; archive-triggered passes do
not repeat the global scan. Cleanup records pending work in the existing
machine-state table when the workspace writer prepares content or changes a
manifest reference. Two sweep epochs retain the preparation grace period; a
completed sweep settles that work only if no later write needs another epoch. Unchanged maintenance passes skip the
reachability scan, including after restart. Interrupted sweeps remain pending,
and databases without the marker receive an initial sweep cycle.

Archive preparation compares live sandbox files with that accepted tree in the
filesystem worker. If Git already preserves every accepted file and directory,
cleanup needs no separate workspace overlay. Ignored files and empty directories
still retain their restore receipt, and owner protection gates removal.

This storage format requires [shared-state schema 35](/reference/database-schemas/state-schema-history#state-schema-35).
Let pending workspace operations settle before downgrading. Older builds refuse
the newer schema; rollback requires the verified pre-upgrade backup and its
matching build. Keep private projection files and pending recovery data intact
when returning to a supporting version.
Versions that support projections but predate `refresh_base` reject a retained
result from an interrupted base transfer. After both copies accept, that result is
cleaned and native merge state owns any remaining conflict resolution. Complete
refresh and conflict resolution on a supporting version before downgrading.

## Choose where worktrees are stored

By default, OpenClaw stores managed checkouts under `<openclaw-state-dir>/worktrees`. Set the global `worktreeRoot` option in `openclaw.json` to use another folder or disk:

```json5
{
  worktreeRoot: "/mnt/workspaces/openclaw-worktrees",
}
```

Use an absolute path on the Gateway host, `~` for the Gateway user's home directory, or a path beginning with `~/` for a folder inside it. Relative paths are rejected. The Gateway user must be able to create and write to the directory.

This setting applies to all managed worktrees, including session, manual, and Workboard worktrees; there is no per-agent override. It changes checkout storage only. The shared state database, snapshots of provisioned ignored files, allocation limits, and cleanup lifecycle remain associated with the same OpenClaw state directory.

Changing `worktreeRoot` affects new allocations. Existing registered worktrees keep their recorded paths for reuse and cleanup, and removed worktrees restore to their original paths. OpenClaw does not move existing checkouts or snapshots when this setting changes. Keep their original storage available until those worktrees are no longer needed.

Outside the default state-owned worktree directory, cleanup acts only on registered worktrees and acceleration templates. It leaves unrelated, unregistered folders in your custom location alone.

See [Configuration reference](/gateway/config-runtime#worktreeroot) for the option's default and scope.

## Capacity and eviction

`worktreeMaxCount` sets one limit for live managed worktrees and pending creations across all agents, repositories, and owners sharing the state directory. The default is **4096**. There is no separate per-agent or per-repository count cap. To allow more checkouts on a larger disk, increase it in `openclaw.json`:

```json5
{
  worktreeMaxCount: 8192,
}
```

Background cleanup prefers branches merged into the repository's default branch, then branches detected as squash-landed, then idle worktrees ordered from oldest to newest by last use.

When you create or restore a worktree at the cap, OpenClaw tries the least recently used idle worktrees first. If a pass frees no slot after 8 attempts or about 5 seconds, the request reports the cap error. The next request on the same Gateway continues where that pass stopped and checks eligibility again.

Manual worktrees and moved branches remain eligible. OpenClaw keeps the worktree if it can't save a recovery snapshot or if a retry delay or preservation receipt protects it. Commit or otherwise back up work you need to retain.

Creation and snapshot restore reserve a persisted slot before preparing files. Name and owner checks happen at that reservation; materialization, ignored-file provisioning, and setup then run independently of other creates. Publication atomically replaces the pending slot with a live record. Concurrent requests for the same owner wait and reuse its completed checkout. Capacity admission waits for an in-progress creation when its slot prevents admission; pending checkouts are never eviction candidates. The global allocation lease covers reservation and count checks only. Snapshot capture, hydration, restoration, rollback, and recursive deletion retain checkout custody outside that lease, so slow maintenance does not block unrelated allocations. Eviction claims the selected checkout against run admission and checks its authoritative binding before destructive work.

Sandbox projection preparation uses its existing worktree's mutation lease, so a cold
dependency build does not hold global creation capacity. Preparations of the same
template still share one build. Disk reservations account for concurrent writes.
A clone that writes no new data, such as a Btrfs snapshot of the template's own
commit, only checks the volume's free space against the fixed reserve instead of
recording a reservation;
a preparation waiting for disk capacity releases its worktree and projection leases
before retrying.

Full Git checkout materialization can continue beyond five minutes while Git
reports progress. Five minutes without output stops the checkout with a retryable
error; cancellation still stops it immediately. A single large file or a silent
object lookup can still reach the idle timeout. Registration and other Git
operations retain their existing execution deadlines.

The `managed worktree preparation` log reports `errorClass` and `errorPhase`
when preparation throws, including the innermost failed timed phase. Failures
outside a timed phase use `unattributed`. The receipt omits error messages and
command output.

Lease acquisition appears separately as `allocationWait` for global slot admission,
`mutationWait` for checkout custody, and `capacityWait` for disk reservations.
These durations also appear in slow-chat diagnostics under `worktree.<kind>`.
`reservation` measures the protected allocation work after acquisition. Phases
can overlap, so their sum is not the total preparation duration.

`provisionEstimate` measures included-file discovery and byte estimation before checkout;
`provisionInspect` measures fresh selection before copying, after source custody is reacquired.

Linux provisioning records `clonedFiles`/`clonedBytes` and
`copiedFiles`/`copiedBytes` in `copyDetails` when GNU coreutils 9.2 or newer
reports the transfer method. `reflinkFallbackReason` records the first reported
clone fallback. `reflinkFallbackRootHash` and `reflinkFallbackPrefixHash` identify
the resolved source checkout and the first fallback file’s top-level path component,
respectively (first 16 hexadecimal characters of SHA-256; no literal paths).
`reflinkFallbackErrno` classifies the report as `EOPNOTSUPP`, `EINVAL`, `EXDEV`,
or `unknown`. When older coreutils reports only `unsupported`, one clone-only
probe of the still-pinned source writes into private staging. Its separate
`reflinkFallbackProbeErrno` records the error class, `unknown`, or
`clone-succeeded`; a probe cannot establish the original attempt’s errno and
never retries byte copying. Older tools or incomplete reports use
`unreportedFiles`/`unreportedBytes`; they are never counted as confirmed clones.
Byte counts are admitted logical source sizes for completed copy batches, not physical
storage writes. Cross-filesystem and incompatible filesystem-policy copies may
still fall back to copying bytes. These counters describe included-file
provisioning, separately from native template snapshots.

Native template copies record `nativeCloneCount` in `templateDetails`. On Linux,
`nativeCloneWriteBytes` sums the worker's `/proc/self/io` `write_bytes` increase
during completed clone calls. This is kernel IO accounting at page-dirtying time,
not measured device traffic, logical tree size, or evidence of a byte-copy fallback. It excludes
worker startup, Git checkout/index writes, and failed clone calls. A Btrfs snapshot
can incur metadata writes while sharing file contents. Operations without IO
accounting, including macOS clones, increment `nativeCloneUnmeasuredCount` instead
of reporting zero. Native copies require cloning; unsupported clones fail rather
than silently copying the tree.

Bulk template cleanup and interrupted projection replacement run in a bounded
child process, leaving the Gateway's shared filesystem threadpool available for
session reads and writes. Cleanup still finishes before the path is reused.

Repository-backed creation discovers unmanaged Git branches and checkout paths before waiting for capacity admission. Reservation still checks current managed names, owners, and pending slots under the allocation lease. Git enforces branch and path conflicts when creating the checkout, including external changes after discovery. Each admission retry refreshes its Git inventory.

If a registered project's checkout is busy, creation releases allocation before waiting for that project. Other repositories can continue reserving and creating workspaces. Once project access is available, creation releases it and retries the reservation with current source, owner, name, and capacity checks. Registered-source waits share the existing 30-minute creation contention budget, including source checks before checkout and before final session binding. The accepted request stays pending and cancellable while waiting; it continues when access becomes available without another request. Source contention after checkout or setup waits at that stage without repeating completed work.

A session waiting for another operation to finish cloning the same GitHub repository also stays pending and cancellable for up to 30 minutes. When the shared clone becomes available, its original message continues without starting a second clone or requiring a resend.

Source custody inspects managed checkout and Git storage ownership once per operation. Destination protection reuses that inventory while reserving a slot, so ordinary repository creation does not rescan every managed repository under the allocation lease. Unchanged inspected paths reuse the database owner's prepared ancestry index; changed paths update it while in-flight operations retain their original snapshot. Filesystem aliases and external Git metadata are still inspected for each operation, and cleanup checks live dependencies before deleting a checkout.

When creation definitively fails, its slot is released even if the checkout must be kept for recovery. The retained name and files stay protected. If an unsettled creation still occupies the last slot, an unrelated request reports the worktree limit rather than a branch-name conflict. If the caller crashes or a native operation has an uncertain outcome, the next allocation or `openclaw worktrees gc` reclaims count capacity after proving the caller is dead. It retains the unfinished checkout and its name in recovery custody and reports its path. Inspect the Git registration and any surviving native processes before manually recovering those files; cleanup does not assume parent-process death stopped a native write. Recovery custody does not publish an incomplete checkout as ready or block a new checkout with an unused name. Creation shares one 30-minute contention budget across admission retries and lease waits. Successful checkout, provisioning, setup, and publication do not consume that budget; an available lease can still be acquired after the wait budget is exhausted. Further contention reports the inspection and cleanup commands instead of starting another wait. Existing records need no schema migration. Let pending operations settle before downgrading to a version that does not understand these reservations.

Live owner leases protect active runs. If creation would require evicting an active run, OpenClaw refuses it and names the cap and live owners. Let those runs finish or raise `worktreeMaxCount`, then retry. Background cleanup and create admission share the same capacity owner, including concurrent creates and snapshot restoration. Removed checkouts and their retained snapshots no longer consume a live-worktree slot.

At the cap, concurrent creates and restores on the same Gateway share repository inspection and retry admission as slots open. Their eviction work does not wait for background Git ranking or block unrelated checkout preparation. With a cap of 32 or more, background cleanup starts at the cap and aims to free 5% of the slots (at least 16 and at most 256), if enough idle checkouts can be safely evicted. Missing that headroom target does not mean the configured cap was exceeded. Below the cap, background cleanup does not rank checkouts for count eviction.

Eviction preserves source repositories and Git storage needed by other managed checkouts, including objects borrowed through `git clone --shared`. Creation and snapshot restoration also hold source custody, so freeing their slot cannot purge the object donor they need.

Lowering the setting applies the eviction policy to existing checkouts. Disk-space checks still apply independently: raising the count does not bypass the measured allocation and snapshot reserves. See [`worktreeMaxCount`](/gateway/config-runtime#worktreemaxcount).

Creation hydrates only the selected commit's missing contents. Its object census
returns only missing IDs, keeping preparation responses small for large checkouts.
The batch fetch uses that commit as its only negotiation tip, avoiding reads of
unrelated session branch tips even though object negotiation is disabled.
Neither creation nor snapshot removal scans every promisor pack to classify missing
objects. Removal fetches missing contents first and requires an offline census with
no missing objects before snapshot capture. Unrecoverable locally authored data
still preserves the checkout. Successful
default-base hydration is already shared by commit while the Git worker remains
active. Hydration failures are not cached.

## Filesystem acceleration

OpenClaw automatically uses filesystem acceleration for new managed worktrees when supported. Linux uses native Btrfs snapshots without requiring the `btrfs` command, or per-file reflinks on XFS. macOS uses a native APFS directory clone, preserving independent file contents, executable modes, and symbolic links. Windows uses ReFS block clones, including on Dev Drive volumes. OpenClaw keeps the template on the same writable filesystem as the new checkout; the source repository can be on another filesystem. Effective checkout filters, sparse checkout, or external attributes in the target or template use normal Git checkout. Enabling Git's `extensions.worktreeConfig` or configuring sparse checkout in another worktree does not disable acceleration for full checkouts. OpenClaw checks each worktree's checkout settings before reusing a template. Git remote and maintenance settings can change between checkouts while OpenClaw reuses the same template.

To opt out, set:

```json5
{
  worktreeAcceleration: false,
}
```

Omitting the option or setting it to `true` enables automatic selection. Setting it to `false` uses normal Git checkout and file copying for new worktrees. Existing worktrees keep their contents and lifecycle. NTFS, ext4, HFS+, and other unsupported filesystems use normal Git checkout, parallel by default for 100 or more files. Unavailable native bindings or failed clones also fall back to Git; APFS and ReFS file-data cloning never silently substitute ordinary file copies inside the accelerated path.

Installing Git LFS alone doesn't prevent acceleration. For ordinary workspaces,
OpenClaw uses a normal Git checkout if a tracked file uses a configured filter
or Git can't tell which files use it.

APFS and Btrfs operations use isolated native helpers without changing the Gateway process's filesystem configuration. APFS acceleration also works under Rosetta with a matching x64 native helper. ACL inspection runs in the metadata worker; unknown ACL state or inheritable parent ACLs select normal Git checkout. The Gateway and these helpers retain fs-safe's `auto` native default. An explicit `FS_SAFE_NATIVE_MODE=off` or `OPENCLAW_FS_SAFE_NATIVE_MODE=off` also disables these helpers. Read-only metadata workers can stop on cancellation; recovery waits for a write helper to exit before touching its destination.

On Windows, point `worktreeRoot` at a directory on a ReFS volume, such as `D:\worktrees`. ReFS provides file block cloning rather than a writable directory snapshot: OpenClaw creates the directory tree and clones each file's data. Full clusters can share storage; partial file tails and filesystem metadata still consume space. The Gateway needs ordinary file access, not administrator access, to clone worktrees on an existing volume.

OpenClaw keeps one source template per repository, destination root, and checkout mode. Once a build starts, concurrent requests can share it and clone the ready template independently. Every create acquires reader custody atomically without waiting for the template mutation lease; a ready template is not revalidated before reuse. Its publication, and each in-place advance, validate it, so contamination of the template directory is found at the next advance. Concurrent callers in the same process share the pending preparation wait, then each acquires its own reader custody instead of queuing another mutation lease. Template retirement stops new readers before touching files and waits for accepted readers to settle. A create without a base ref starts at the ready template's commit without fetching, even if `origin` has advanced since the template was last refreshed, as long as that commit is on the remote default branch. An explicit base ref, including `origin/<default>`, resolves and fetches normally. The background refresh fetches and advances the template, so later creates follow the new tip. A create for a different commit, including a pinned or older one, clones the current template and advances only its private clone through Git, writing only changed files. The idle background pass advances the template itself in place to the default branch tip when no reader holds it, then publishes the new commit and content identity together. An interrupted advance leaves the template unpublished; the next create rebuilds it. Checkout policy or `.gitattributes` changes rebuild the template so transforms apply even to unchanged blobs. Replacing an unusable template unpublishes it under a separate registry key; background housekeeping or `openclaw worktrees gc` removes its files and Git registration. The Gateway's five-minute retired-checkout sweep handles them independently of idle worktree cleanup: missing directories skip deletion spacing, directories on disk keep spacing and IO-pressure limits, and templates with readers wait. New requests wait for the replacement build, but do not wait for deletion of the old tree. The old template continues to occupy disk space until cleanup runs. Cleanup also retires extra source-template generations kept by earlier versions. Cleanup retires templates unused for seven days once their readers have settled. Uncertain native operations retain template custody while their process owner is live or unknown. The next template acquisition or cleanup reclaims readers whose process owner is definitely dead, without requiring an OS reboot. Allocation and template mutation leases retain their existing expiry-based recovery. Git continues to own worktree registration, indexes, and branches; the filesystem backend supplies the shared file contents.

Sandboxed source-only sessions also reuse templates. Template creation, validation, and index refresh use the same isolated Git configuration as ordinary source-only materialization, so repository filters never run on the host. Ordinary and source-only checkouts have separate templates per repository and destination root. Alternating between them preserves both templates while their content identities still prevent reuse across checkout policies.

Preparation logs include `templateDetails` with the backend, selection or failure reason, clone-byte estimate, and an error code when available. Reasons distinguish disabled acceleration, empty or profiled checkouts, native probing, ACL rejection, checkout policy, missing or stale templates, template creation, and disk admission.

On Btrfs, a compatible source-only template can advance by updating only the changed files when the commit adds or modifies a small set of regular files. Larger changes, removals, and file type changes use Git's full checkout path.

Git remote URLs and fetch or push refspecs do not affect template reuse.

When a managed or sandbox refresh selects a cold rebuild, `refreshRejectReason`
distinguishes a missing template directory, failed old-generation validation,
changed `.gitattributes`, incompatible checkout policy, or a failed Git diff probe.
`validationFailure` identifies checkout policy, status-probe failure, malformed
status output, dirty files, or a mismatched HEAD. Failed probes include the bounded
`refreshErrorClass`: `exit-nonzero`, `timeout`, `no-output-timeout`, `signal`, or
`output-truncated`. These facts survive through the final preparation outcome;
they contain no command output or paths. `missReason=commit-changed` still describes
why selection missed, separately from why incremental refresh was rejected.

Preparation phases are inclusive. For sandbox dependency preparation, `checkout`,
`setup`, and a concurrent caller's `mutationWait` are inside `templatePrepare`;
`templateApply` measures each private clone separately. A warm caller waiting
for a build therefore reports preparation time without running a second install.
For managed source checkouts, `checkout` includes its child phases; do not add it
to `templateApply`. Sub-phases separate registration metadata and inspection, commit preparation, clone admission estimates, destination preparation, marker replacement, index location/copy/refresh, private template advance (`templateAdvance`), prompt publication, and template release. The clone-byte estimate is a disk-admission allowance, not measured bytes written.

The `workspaceWait` phase records waits for private sandbox workspace reconciliation custody and for an already-running preparation. Accelerated sandbox setup reserves the workspace's initial commit, then looks for a ready dependency template outside the session's reconciliation and worktree mutation locks. A second turn in the same workspace can wait for projection preparation. OpenClaw rechecks the reservation and manifest inputs before publishing the private checkout.

Slow chat startup details under `attempt.setup.sandbox.workspace_selection.prepare.reconcile` also name source admission, reservation, initialization, baseline persistence, and checkpoint synchronization. Checkpoint children separate directory validation, rejected-result repair, canonical export, and projection import; warm reuse reports these children under `reuse.reconcile`. These fixed, cumulative phase names appear on the existing slow chat line, including preparation during media staging. Template selection is measured separately from final reconciliation; it is not time spent holding projection custody. Durations within nested phases remain inclusive, so do not add parent and child durations.

Under `attempt.setup.sandbox`, `layout.skills_sync` measures skill synchronization,
while `layout.mount_sources` and `layout.checkpoint` identify subsequent mount preparation
and reconciliation. `workspace_selection.owner.session`, `.owner.registry`, and
`.owner.handoff` distinguish owner-resolution waits; `workspace_selection.baseline.prepare`
and `.baseline.accept` separate manifest preparation from accepted baseline publication.

The `provision` phase includes ignored-file selection (`provisionInspect`), copy admission and worker preparation (`provisionCopyWait`), safe file copying (`provisionCopy`), and repository script execution (`setup`). Selection includes the Git worker queue. `provisionCopyWait` includes filesystem worker queueing, startup, and eligibility checks before the first authorized mutation; `provisionCopy` covers the remaining copy work and safety checks. Copying runs in a filesystem worker so other sessions remain responsive; the new worktree waits for copying to finish before becoming ready. `provisionCopy` starts at the first authorized copy-directory or file admission. Safe copying requests copy-on-write cloning when supported and falls back to ordinary copying otherwise; destination files remain independent of their source. On Linux with procfs and GNU `cp`, selected directories are admitted once and retained by descriptor; batches of up to 128 pinned files are reflinked through private staging while preserving nanosecond timestamps. One small helper runs those batches, so each batch does not fork the Gateway's resident address space. Other systems retain the portable guarded copier. `copyDetails` records the selected copier and fallback reason, admitted source bytes, batch and Gateway-child counts, synchronous spawn time, child wait time, and live-authority check count/time. Source bytes describe selected content, not exclusive disk usage; reflinks can share those bytes. These bounded diagnostics include no file paths. Creation records the provisioned file paths; later recovery snapshots may replace that ledger with file modes and chunk counts. Those snapshot fields describe recovery storage, not whether initial provisioning used a reflink. Source custody waits and disk admission also occur inside `provision`; `diskAdmission` accumulates space checks across the entire preparation, so it is not exclusively a provisioning sub-phase. These timings do not log paths or setup output.

Private Git index copies for template checkouts prefer native copy-on-write, including on APFS, and fall back to independent byte copies when cloning is unavailable. Safety snapshots use Git's read-only status and cached file metadata to identify changes. Clean checkouts reuse the committed tree without building a private snapshot index; changed checkouts hash only selected paths. Hidden index flags do not exclude edits from snapshots.

Supported filesystems keep using copy-on-write templates even when an isolated Git checkout is faster. Avoiding repeated file-data writes protects other work sharing the volume during concurrent creation. Unsupported filesystems and failed clone operations retain normal Git checkout; no calibration checkout is needed after restart.

New checkouts with no file data, including empty session workspaces, use normal Git checkout without preparing or cloning a template.

If template cleanup cannot acquire its template lease or read its cache, OpenClaw logs a warning and continues ordinary worktree and snapshot cleanup. A later cleanup pass retries template retirement.

Shared worktree templates contain checked-out source only. `.worktreeinclude` provisioning and `.openclaw/worktree-setup.sh` still run separately for each new worktree, under their existing permissions. Private sandbox dependency templates follow the separate preparation contract above; they never copy ignored files from the host repository. Copy-on-write snapshots share storage until files change; their actual savings depend on the repository and subsequent writes.

The first accelerated worktree includes the cost of preparing a template through Git. Later APFS worktrees clone the whole directory in one native operation. OpenClaw reads shared data-stream identities in bounded native batches before updating Git's cached file metadata, avoiding a content reread for proven unchanged files. Git metadata preparation counts toward the timestamp-safety delay, so finishing it after the clone's timestamp boundary does not add another wait. Git still validates the resulting index and detects subsequent edits; unsupported index formats and unverified files receive ordinary Git validation.

Apple discourages general directory cloning through `clonefile` without publishing its complete rationale. One verified limitation is that directory clones do not apply the destination's inherited ACL permissions to descendants. OpenClaw uses normal Git checkout when the destination parent has inheritable ACL entries, when the template root carries ACLs, or when ACL inspection fails. It checks again around cloning to catch policy changes during preparation. Non-inheritable ACLs on the destination parent alone do not disable acceleration. Git owns permission inheritance; OpenClaw does not rewrite ACLs after cloning.

The fast path is limited to OpenClaw's private source-only templates; do not customize ACLs inside the template cache. Cancellation waits for an already-started native clone to finish before recovery can touch its destination.

ReFS cloning can take longer than native Git checkout for repositories with many small files because each file needs independent metadata and Git refreshes its index. Use `worktreeAcceleration: false` if checkout latency matters more than source storage savings.

## Repository source profiles

Full source remains the default. To select a repository-owned sparse source
profile when creating a **new** worktree:

```bash
openclaw worktrees create /path/to/repo --name gateway-task --source-profile gateway
openclaw worktrees create /path/to/repo --name combined-task --source-profile gateway --source-profile tooling
```

Track plain UTF-8 cone-directory lists in
`.openclaw/worktree-profiles/<name>`. Names use lowercase letters, digits and
hyphens (up to 64 characters, starting with a letter or digit). Each nonempty
line names a tracked repository-relative directory; do not use comments, globs,
absolute paths or parent traversal. Selected lists compose as a sorted union.
Git cone mode also retains files at the root and ancestor directories. OpenClaw
includes the definition directory so the selection remains inspectable.

Definitions are read from the immutable checkout commit, not uncommitted source
files. A default-remote retry loads the definitions again from its fallback
commit. Selection finishes before ignored-file provisioning and setup. It does
not request a dependency install or build, and an existing repository setup
script retains its independent policy. Profiles cannot reshrink reused or
restored worktrees; choose a new name.

The existing `--profile` option still selects runtime state; `--source-profile`
only selects repository source:

```bash
openclaw --profile work worktrees create /path/to/repo --name task --source-profile gateway
```

Expand intentionally before native work or whole-repository checks:

```bash
git -C /path/to/worktree sparse-checkout disable
```

If sparse materialization fails after registration, keep the partial checkout
and Git registration for recovery. A retry with the same name does not shrink
that partial state; inspect it before choosing a new worktree name.

Selected profiles currently use ordinary Git checkout. Git enables shared
per-worktree configuration when setting sparse rules, so subsequent full
checkouts of that repository also use Git fallback, including after a native
full expansion. Existing checkouts retain their own source and indexes.

Then run the separately requested dependency/build preparation. PR
whole-repository gates still require full source. Sparse checkout changes source
materialization, not shared Git objects or history; it is not shallow cloning.

## Layout and names

Each worktree lives at:

```text
<worktreeRoot>/<repo-fingerprint>/<name>
```

The repository fingerprint is the first 16 hexadecimal characters of a SHA-256 hash over the resolved Git common directory and origin URL. A supplied name must match `[a-z0-9][a-z0-9-]{0,63}`. Without a name, OpenClaw generates a readable crustacean-themed name such as `brisk-lobster-3f9a1c`. A generated or title-derived name first gets the first six characters of the new worktree's random ID, which makes its `openclaw/<name>` branch very unlikely to match a branch left on GitHub by earlier work, without a network lookup. A supplied name is used exactly as given. If that candidate is still occupied locally by a registered worktree (including the caller's own removed checkout), local branch, or unmanaged path, it also gets a numeric suffix; only a supplied name reuses or restores the caller's existing record.

OpenClaw creates branch `openclaw/<name>` at the requested base ref. When a ready accelerated template exists on a repository with an `origin` remote, a create without a base ref starts at that template's commit if it is the remote default tip or an ancestor of it, as described in [filesystem acceleration](#filesystem-acceleration). An explicit base ref, including `origin/<default>`, always resolves as described below; the rest of this paragraph describes those creates and creates without a usable template. Without a base ref, repositories with an `origin` remote discover and fetch its default branch, reusing a successful preparation for up to 30 seconds across nearby creates. When `origin` still advertises the commit already tracked by the remote default ref, OpenClaw uses it without fetching. To use a freshly fetched commit immediately, fetch it and select its explicit base ref. A base ref that names the default branch as `origin/<default>` or `refs/remotes/origin/<default>` follows the same path and starts at the fetched `origin/<default>` tip. A bare `<default>` such as `main` does too, unless the local branch has commits `origin` lacks; then the local branch is used as named. `refs/heads/<default>` always names the local branch. If the fetch fails, it uses the last-fetched remote default and logs a warning with the Git failure reason. When `origin` is configured, OpenClaw never substitutes local `HEAD`; if no remote default is available, repair `origin` or choose an explicit base ref. When no `origin` remote is configured, OpenClaw instead uses the primary checkout's current `HEAD` commit, including a detached `HEAD`, without remote discovery, fetching, or local fast-forwarding. Remote options such as `remote.origin.prune` alone do not prevent this local-HEAD path. Concurrent creates share that local base decision, record `HEAD` as the base ref, and log `local HEAD (no origin remote)` with the chosen SHA and commit age. A local default branch is fast-forwarded when it is a strict ancestor of the selected remote commit and the clean primary checkout is on that branch. Dirty, diverged, sparse, locked, separately checked-out, and detached checkouts are preserved. An active Git rebase, am, or bisect in the primary checkout also defers local advancement. Linked-checkout operations defer advancement only when they reserve the default branch, including a rebase that names it in `--update-refs`; unrelated operations do not block it. Creation logs identify the worktree and session owner, chosen base SHA, commit age, and fetch outcome; commits older than seven days produce a warning. An explicitly requested base must resolve to a commit; OpenClaw never substitutes another base for it. Git first registers the branch without materializing files, preserving its normal upstream-tracking rules. OpenClaw then captures that branch's commit and uses it for the size estimate, source template, and checkout. Later changes to the source ref cannot switch the files being written or reuse a smaller commit's allowance.

When refreshing a changed default branch, OpenClaw negotiates from its previous
remote-tracking commit to avoid advertising unrelated session histories. A new
default branch without a tracked commit uses ordinary Git negotiation.

When a session starts from a GitHub URL and its explicit base is missing locally,
OpenClaw refreshes the managed clone from its recorded remote before resolving
the base again. This refresh accepts complete ref inventories up to 8 MiB, both
before and after fetching. Truncated inventories are rejected instead of being
used to prune tracking refs. If this limit is exceeded, choose a base already
available in the checkout or ask the Gateway administrator for help; a large
inventory alone does not mean branches are obsolete. Ordinary default-branch
creation and bounded branch suggestions keep their separate behavior.

Concurrent creations from the same source checkout share remote-default preparation and the local-default advancement decision, including creations waiting for allocation. Existing callers retain their prepared result until their group finishes. New callers reuse a successful preparation for up to 30 seconds; callers arriving after expiry start a new refresh even while an older group is still active. If the initiating caller is canceled, loses authority, or closes preparation, still-authorized callers share a replacement after the native attempt safely settles. This also covers callers that joined before waiting for source access. Recovery uses the remaining creation waiting budget without resetting it. Retry workspace creation if that budget is exhausted. Canceling a follower does not cancel another caller's fetch. Each replacement retains its initiating caller's current authority, and a caller that only reads the base cannot authorize local branch advancement. Other failed preparation is discarded when its group finishes. Preserving a busy local default does not fail a Git ref mutation. Branch registration uses the repository's shared Git mutation queue so upstream tracking cannot race another registration; file materialization remains concurrent. A fetch that loses a ref-lock race retries once within its original timeout. Creation reports unconfirmed Git cleanup without starting another fetch.

Git worktree registration, ordinary checkout removal, and source materialization during creation or snapshot restore each have a five-minute timeout. Fetching missing objects for the size estimate uses the same five-minute budget. Remote-default discovery has a 30-second budget and its fetch has a 60-second budget. Other managed-worktree Git commands keep their two-minute timeout, except automatic Git maintenance, which gets 30 minutes. Explicit interrupted-removal recovery joins deletion without a deadline. The separate `.openclaw/worktree-setup.sh` step also keeps its own two-minute timeout.

Background Git maintenance and pack-index repair use only locally available objects. Removal snapshots inspect objects offline, then fetch missing contents from the clone's configured promisor remote in one batch under the removal operation's authority and five-minute fetch budget. A second offline census requires all HEAD contents to be present locally, avoiding a scan of every promisor pack to classify the missing objects. Snapshot capture also runs offline before recording the capture or removing the checkout. A missing promisor remote, failed fetch, remaining missing object, or lost removal authority preserves the checkout; restore remote access or repair the repository before retrying cleanup. Locally authored contents can be recovered when the selected remote serves their exact object IDs; remote configuration or a successful fetch alone never proves local object custody.

Local agent shells, including worker-local execution and Codex shells in app-server processes started by OpenClaw on the Gateway host, disable Git's automatic maintenance and legacy auto-GC. Execution adapters append these settings to the effective Git parameters, preserving unrelated author and transport settings. This also covers Git child processes such as promisor fetches and applies to the next run in existing worktrees after an update. The Gateway cleanup owner remains responsible for managed-repository maintenance; explicit maintenance commands remain available. Sandboxes, node transports, and externally started app-server peers keep their own policy.

New Gateway-cloned projects use `blob:none` filtering: they keep complete history
and all branches without downloading every historical file version. Uncached file
contents are fetched when needed and require remote access. Existing clones keep
their current filtering configuration.

Gateway-cloned projects also persist `maintenance.auto=false` and `gc.auto=0` in
the repository's shared local Git configuration. Linked worktrees inherit this
policy even when a command clears the agent environment. The clone owner applies
it at creation and reapplies it under the checkout lifecycle lease when reusing
or refreshing an existing managed project. This lazy adoption needs no Doctor
migration or immediate repack. Operator-registered repositories keep their own
configuration. Managed clones additionally set `pack.threads=1` and
`pack.windowMemory=64m`; the latter limits delta-search memory per thread, not
total process RSS. Gateway maintenance performs bounded pack consolidation independently of checkout
cleanup and agent commands, as described below.

Internal worktree and publication Git commands also disable automatic maintenance and GC for operator-registered repositories without changing their saved configuration; scheduled maintenance remains owned by `src/agents/worktrees/git-maintenance.ts`.

## Capacity and disk space

Creation and restoration enforce the [count and eviction policy](#capacity-and-eviction) before allocating files. Disk admission independently measures every affected volume.

Before allocating a checkout, OpenClaw checks its destination, Git metadata, source checkout, and state volumes. It keeps a fixed 4 GiB operational reserve on each volume, plus twice the estimated Git checkout and provisioned-file size. A validated reusable source template replaces the full Git checkout allowance with an estimate for clone metadata and Git index writes. Btrfs snapshots share directory metadata; APFS, XFS, and ReFS clones budget metadata per tracked entry, with the ReFS volume allocation size included. Cold templates and every native Git fallback require the full checkout allowance again immediately before allocation. Provisioned files retain their separate full-copy allowance. An executable setup script requires additional room equal to the larger of 4 GiB or the full estimated Git checkout size plus the provisioned-file size; ignored files that exist only in the source checkout do not count. Space is checked again before provisioning/setup and after setup. An unavailable capacity reading stops allocation with an actionable error.

For partial clones, OpenClaw inventories missing objects before estimating checkout size and fetches them from the clone's promisor remote in one batch. Default-base creations share that preparation by captured commit while the Git worker remains active, including across later creation groups, before advancing local main. Explicit refs without shared preparation recheck object availability. If the selected ref moves before worktree registration, the registered commit gets its own preparation. The batch requests only the missing objects without treating shared commits as proof that their contents are available locally. Hydration uses no-op negotiation rather than forced refetch, so a batch completed by another preparation can return without downloading it again. Partially satisfied batches may still transfer some already-present objects. Neither size inventory nor checkout can trigger per-object lazy fetches. A failed prefetch logs the missing-object count and stops preparation. Allocation fetches skip Git auto-maintenance; the Git maintenance owner repairs pack lookup and consolidates small packs before running threshold-gated commit-graph and loose-object packing tasks hourly per shared repository with live managed worktrees or retained snapshots. The Gateway checks independently every five minutes, so a cleanup sweep paused for storage pressure or paced checkout removal cannot block repository maintenance. Between hourly passes, a group of at least 512 eligible small promisor or ordinary packs triggers bounded consolidation. A small pack uses at most 256 KiB of the memory estimate defined below. If the retirement budget leaves duplicate inputs, the next five-minute check continues that work even below the backlog threshold. This check does not require an idle Gateway or repeat commit-graph and loose-object work. `openclaw worktrees gc` also uses this owner. Archive-triggered cleanup still removes eligible checkouts and orphans immediately; it does not repeat repository housekeeping within that hour. Newly registered repositories are maintained on their first cleanup pass, and `--retry-deferred` bypasses the hourly limit. Removing an individual checkout never rebuilds the shared pack index or consolidates packs. These tasks preserve unique objects and worktree reflogs; cleanup does not run full Git GC or expire reflog history. A Git pack crash or memory refusal retains the input packs and defers that repository for 15 minutes. The next automatic pass tries a smaller fold. Job results in `openclaw worktrees gc --job <id> --json` show the reason and the earliest retry time. Other pack failures suspend maintenance for that repository for the service lifetime. A later commit-graph or loose-object task failure suspends only those tasks; bounded pack consolidation continues on subsequent hourly maintenance passes. After repairing the repository, run `openclaw worktrees gc --retry-deferred` or restart the Gateway to retry. Other repositories and worktree cleanup continue. New managed clones use blob filtering to avoid downloading every historical file version. Full clones remain supported when checkout and restore must work without fetching missing remote contents. If objects are missing without a promisor remote, fetch or repair the clone before retrying. A Git timeout reports its budget and suggests checking remote reachability, repository locks, and partial-clone behavior.

Optional background work skips source repositories that a sandbox can write: Git maintenance from the five-minute check, the hourly sweep and archive-triggered cleanup (pack consolidation, object repair, commit-graph and loose-object tasks), orphan managed-branch discovery and its branch cleanup in those passes, post-create and idle default-branch discovery, and idle sandbox dependency-template preparation. For Docker and Podman sandboxes, a repository counts as writable when it is inside an agent workspace mounted with sandbox `workspaceAccess: "rw"`, inside a generated sandbox workspace used with `workspaceAccess: "none"` (the whole sandbox workspace root with `scope: "shared"`), or inside a writable sandbox bind mount. When the Docker sandbox browser is enabled and its tool is allowed, its own mounts (including `browser.binds`, which replace the shell binds for the browser) count the same way. A repository whose Git metadata lives elsewhere, such as one created with `--separate-git-dir`, also counts as writable when a sandbox can write that metadata directory. Read-only workspace mounts do not count, and neither do paths under a read-only mount configured inside a writable one, such as a read-only sandbox bind or protected skill folders, unless another writable mount exposes them. This check uses only the OpenClaw config and makes no Docker calls. When the Gateway itself runs in a container, a read-only Gateway bind nested under a configured writable workspace is not part of that config: sandboxes still receive it read-only, but repositories under it count as writable and miss this optional background work. In a containerized Gateway, explicit `docker.binds` sources are Docker host paths that cannot be matched to Gateway paths from config. Podman binds use the Gateway's own paths and are compared directly. If an agent with an active Docker-backend sandbox has a writable explicit bind that the sandbox actually sees, this optional work is skipped for every repository, with a separate reason in the cleanup result. Read-only or masked explicit binds do not cause this. Requested `openclaw worktrees gc`, worktree lifecycle cleanup and recovery are unchanged. Each agent's effective sandbox settings are checked, so a repository shared with any such agent is skipped. Agents whose sandbox mode is `off`, and remote backends such as SSH that work on an uploaded copy, do not count. Skipped repositories appear as deferred `git-maintenance` items in the job result. When the owner of a generated workspace cannot be determined from config, such as session-scoped workspaces under a shared `workspaceRoot`, the repository is treated as writable and skipped. Worktree lifecycle cleanup still runs and may run Git in the source: automatic removal of idle and archived worktrees, and retirement of recovery snapshots after the 30-day retention period. When every registered record for a repository is retiring, the pass still finds and deletes its unowned managed branches first, because no record remains to find them later. Other repositories, read-only and unsandboxed workspaces, and user-requested operations are unchanged. When no cleanup job is queued or running, `openclaw worktrees gc` starts a requested job that still maintains a skipped repository; while an automatic job is queued or running, the command returns that job instead. Skipping discovery does not discard the ready template; creates keep starting from its commit. Changing the sandbox config so a repository is no longer writable resumes idle default-branch discovery on the next idle pass. A skipped post-create refresh is not retried; the next successful accelerated creation requests a new one.

Repos under the checkout's disposable `.openclaw/tmp` directory are excluded from scheduled Git maintenance. Empty pack directories skip pack mutation admission; threshold-gated commit-graph and loose-object maintenance still runs. Packs arriving after that inventory are handled by the next maintenance pass.

Pack consolidation keeps promisor and ordinary packs separate. Each group selects up to 1,024 eligible packs with a combined 256 MiB memory estimate. OpenClaw charges the packed bytes plus 32 times the index bytes to account for per-object Git metadata. Packs that individually exceed the budget are skipped during selection so they cannot block an affordable fold. When no eligible fold fits, OpenClaw logs the refusal once for that eligible pack set and reconsiders it when the packs or their eligibility change. Consolidation keeps packs in a factor-two size progression: each larger pack should be at least twice the size of the next smaller pack. It starts with the smallest group that breaks this progression and folds affordable peers in that group. Within the group an expensive pack can wait while other peers fold. This folds the cheap small-pack tail before larger history peers; it never reaches past a stable size gap just to absorb small arrivals. A continuous stream of small packs can defer larger history folds until the tail drains. The next pass uses the actual replacement size; summing overlapping inputs does not predict their unique content. A bounded roll-up can temporarily break the progression and need another pass. Git verifies each selected pack and index, then packs its indexed object IDs directly, without walking commit ancestry for delta hints or fetching missing partial-clone objects. The writer retains compact offset delta references instead of expanding them to full object IDs, which can inflate packs containing many small deltas. Before publication, Git indexes an owned staging file with its maximum input size set to the selected pack bytes. If recompression would exceed that size, OpenClaw logs the skipped fold, removes its staging files, and retains every input. Successful folds copy the bounded staging pack through Git’s normal publication path; this adds one temporary pack write, and the staging files are removed after the command settles. Git uses one thread and 8 MiB limits for the delta window, delta cache, and delta-base cache. Blobs larger than 16 MiB are excluded from new delta searches. Git rejects individual checked allocations over 64 MiB in the pack writer and 32 MiB in verification and indexing. The selection estimate and Git's memory controls bound work per fold. Git inherits host resource limits, and object-list sorting uses a 32 MiB buffer. Inputs retire only after Git publishes the verified replacement. Kept packs, cruft packs, hardlinked packs, and packs outside the batch remain untouched. Only single-link pack bytes participate in geometric selection: unlinking a hardlinked pack would reclaim no data while its replacement consumes new storage. Logs report published replacement pack bytes and single-link pack bytes removed per pass; these exclude staging writes and sidecars and are not filesystem extent accounting. Deferred retirement can free bytes in a later pass. Once the progression is restored, small additions roll up below the dominant history pack. A Gateway restart re-arms the hourly pass; it can advance a remaining bounded roll-up, but an unchanged geometric inventory requires no pack rewrite. Maintenance removes optional multi-pack-index lookup metadata, including stale indexes, so Git uses individual pack indexes without a repository-wide rebuild. Verification and rewriting each have a 30-minute subprocess budget. Eligible backlogs drain over successive passes. Large history packs can remain separate. Consolidation uses low-priority Git subprocesses, one thread per pack process, and idle I/O priority where `ionice` is available. On delegated Linux services, maintenance runs in the resource-limited `agent-exec` group. Foreground Git retains its Gateway placement. A separate project Git maintenance lease serializes background passes. Verification and rewriting do not hold the project checkout lease, so foreground preparation and fetch can proceed during pack writing. Only optional pack-index invalidation and retirement take the checkout lease without waiting; a busy checkout defers maintenance without consuming its hourly slot and logs the lease reason. Retirement joins the ref-mutation queue before acquiring the checkout lease and stops starting pack deletions after 250 ms, leaving valid duplicates for a later sweep. Losing maintenance ownership defers the pass instead of suspending the repository. Lease-wait logs include the holder's operation as well as its unique identity.

If a replacement would use more disk space than its inputs, or the smaller retry
cannot fit a pair of packs, automatic maintenance leaves that group alone until
its eligible packs change. The other group can still consolidate. After freeing
memory or changing Git compression settings, run `openclaw worktrees gc --retry-deferred`
to try again. Restarting the Gateway also clears these deferrals.

A fresh clone is not a replacement for a managed project's object store: remote
history does not include its unpublished commits, local branches, snapshots, or
worktree reflogs. Replacing the store requires preserving those objects and all
linked-worktree administrative metadata, plus a quiet window for the directory
swap. Prefer the existing online, promisor-aware compactor for fragmentation.
Do not substitute native `maintenance run --task=incremental-repack` on partial
clones: Git versions including 2.56 can combine promisor and ordinary packs
without retaining the promisor marker, then expire the original promisor pack.

On Linux, maintenance also removes up to 256 abandoned temporary pack files (`tmp_pack_*`, `tmp_idx_*`, other `tmp_*_` files, and repack’s `.tmp-<pid>-pack-*` files with `.pack`, `.idx`, `.rev`, `.bitmap`, or `.mtimes` extensions) per pass once they are older than 24 hours. An isolated native helper must obtain an exclusive Linux file lease, which detects open users across user IDs and blocks new opens through deletion. It rechecks each file's identity, size, and timestamps before unlinking it. A live user, unsupported filesystem lease, or changed file preserves that temporary file. Repack files also require a definitely exited PID; a live or unobservable PID preserves all its sidecars, including closed files awaiting publication. Cleanup logs removed file counts and apparent bytes; hardlinked bytes may remain pinned elsewhere. Other platforms retain temporary packs. Installing an update requires no migration or immediate repack; the next ordinary maintenance pass applies these bounds.

Managed fetches (the default-branch refresh, the project-checkout default refresh
and object hydration) write into a private `objects/tmp_objdir-openclaw-fetch-<pid>-*`
directory that reads existing objects from the store. After the fetch, finished
packs and loose objects move into the store, each pack's `.idx` last, and the
directory is removed. A failed or interrupted fetch therefore leaves no temporary
pack in the shared store. If the process is killed, the next managed fetch into
that store finishes the move for every directory whose owner process has exited,
then removes it. If exec cleanup cannot confirm that the process tree stopped, the
directory stays until its owner process exits. Temporary packs from other writers
stay under the maintenance policy above.

Transient fetch failures, including an incomplete object transfer, retry once after one second within the original fetch timeout. Cancellation and expired workspace authority stop recovery; a second failure surfaces the Git error. See [Retry policy](/concepts/retry#managed-git-operations).

If a fetch finds a ref tip in the commit graph but not in the object store,
OpenClaw attempts one bounded repair before retrying. For Git versions that
report only the missing object ID, repair requires a physically missing commit
that was explicitly requested or is named by a local ref or worktree HEAD. It prunes only origin
tracking branches confirmed deleted upstream (unless the fetch explicitly uses
`--no-prune`), preserving tracking refs required by local symbolic refs or
worktree HEADs, then fetches missing ref and
worktree-HEAD objects by ID with commit-graph lookup and automatic maintenance
disabled. Repair negotiates from a physically present commit when available,
including in isolated transport metadata, to reuse local history. If requested
objects remain missing, it retries once without negotiation: a resident descendant
can otherwise hide a missing ancestor. Local branches, tags, and worktree HEADs
are never deleted. Repair is
limited to 50,000 refs, 4,096 missing tips, and five minutes; healthy fetches do
not scan repository health. Managed project refresh retains its isolated,
URL-pinned transport during recovery.

Pinned project fetches also verify that the requested commit is present after
Git reports success. A commit that still exists only in the commit graph enters
the same bounded repair path. The requested commit stays in that repair plan
even if local refs moved or are pruned.

Repair may clear empty origin-tracking ref locks on supported local Linux
filesystems when their unchanged inode timestamps prove they predate the current
boot by at least one hour. Age alone cannot establish that a native Git lock has
no live owner, so same-boot, nonempty, symlinked, and otherwise uncertain locks
remain intact. Recovery logs its result and an actionable warning if missing
objects or locks still prevent fetching. No configuration or state migration is
required.

The Git worker reuses a bounded set of successful commit-size estimates while it remains active. Default-base object hydration is shared by immutable commit while the worker remains active; explicit refs without shared preparation recheck object availability. Free disk space is checked on every allocation. Git replacement refs disable reuse of the affected size estimates, and worker shutdown discards them.

Missing-object hydration uses isolated Git metadata and does not wait behind shared
repository ref writes, including recovery-ref publication during removal. Actual
shared ref changes still use the repository's ordered writer queue.

Creation, restore, orphan cleanup, and snapshot expiry share an allocation owner across repositories and processes using the same state directory. Registered worktree removal holds custody of its own checkout, so an unrelated creation can proceed while background removal runs. Every allocation reserves its estimated pending writes on each volume. If another operation’s reservations leave insufficient space, creation waits for that operation to settle before retrying. A peer with no pending bytes and no stronger safety reserve does not block admission; insufficient disk space then fails immediately instead of waiting for that peer. Reserved bytes remain accounted for until native work settles, including after cancellation or lease loss. Managed sources stay protected while a creation copies them. Slot admission and orphan cleanup share allocation custody. Template preparation serializes per template while independent checkouts materialize concurrently. A dedicated heartbeat thread renews operation leases, and contention waits are bounded to 30 minutes, allowing a dependency install's 15-minute budget plus checkout and cleanup. Caller cancellation and overall request limits can stop the wait earlier. The separate Git and setup timeouts described above still apply. Costs on the same volume are added together. These checks are conservative estimates, not a disk quota: other OpenClaw state directories, shell commands, deployment tools, and arbitrary setup/build output can still consume space. Reusing an existing valid checkout does not allocate another checkout. Worktrees created directly through Git are outside the managed cleanup lifecycle.

Git inventories run on bounded background workers. Branch and checkout-context reads use a dedicated worker, separate from diff and snapshot processing. Session diffs, baseline capture, pull-request statistics, removal snapshots, checkout deletion, and Git maintenance share a limit of two Git subprocesses and run at a lower CPU priority on POSIX systems.

The Gateway keeps ownership of Git subprocesses, cancellation, operation leases, and registry writes. Canceling an operation waits for its subprocesses and temporary-index cleanup to settle before releasing that ownership. A ref mutation still waiting behind another writer can cancel without waiting for that writer; mutations already running finish their cleanup before cancellation returns. Preparation is cancellable. Once destructive checkout deletion starts, it either finishes and records the removed checkout or exhausts its five-minute budget, joins its child processes, and retains the completed snapshot for recovery. The operation lease and removal claim retain finalization authority even if maintenance stops or its configuration changes. Ref cleanup failures preserve the removed record and snapshot for recovery.

A snapshot reuses its operation's path inventories and pins the source HEAD while constructing its temporary index. Publication verifies HEAD atomically after waiting for other ref mutations. If HEAD changes during preparation, cleanup preserves the checkout and asks you to retry. Provisioned-file membership is checked again at capture time because ignore rules and the source index can change independently. Concurrent operations retain independent checkout custody and shared disk admission without weakening snapshot protection.

Snapshot removal uses a smaller reserve of 128 MiB plus estimated snapshot writes, so safe cleanup remains possible below the operational reserve. If a required snapshot cannot fit, ordinary removal and cap eviction preserve the checkout and report the capacity failure.

## Provision ignored files

Add `.worktreeinclude` at the source repository root to copy selected ignored, untracked files into a new worktree. The file uses gitignore-pattern syntax, one pattern per line, with `#` comments:

```gitignore
.env.local
fixtures/generated/**
```

The manifest is read from the actual source checkout and does not need to be committed. Without it, provisioning copies no ignored files; there are no default include patterns. Broad patterns can select build outputs and caches, so include only files the new checkout needs.

Only files reported by git as both ignored and untracked are eligible. Tracked files are already present through git and are never copied by this step. OpenClaw does not overwrite or change destination files that already exist, does not follow symlinked directories, and preserves copied file modes and access/modification times at the filesystem’s supported precision. This keeps the timestamp ordering of prepared build inputs and outputs instead of making every copied file look newly written. It records only paths it actually creates, so later manifest edits cannot make those files disappear from cleanup protection.

Ordinary removal snapshots omit provisioned files inside `node_modules` directories,
including nested package dependencies. Reinstall those dependencies after restoring
the worktree. Other provisioned files, including edited local configuration, remain
recoverable. Tracked files and non-ignored untracked files keep their normal snapshot
protection, including files inside `node_modules`. Existing snapshots still restore
their recorded dependencies; explicit exact-state retirement retains its complete
provisioned-file capture.

## Run repository setup

Git source materialization leaves submodules unpopulated, matching native worktree creation even when `submodule.recurse` is enabled. A repository setup script can initialize the submodules it needs.

If `.openclaw/worktree-setup.sh` exists in the source repository and is executable, OpenClaw runs it with the new worktree as its current directory. The script receives:

```text
OPENCLAW_SOURCE_TREE_PATH=<source checkout>
OPENCLAW_WORKTREE_PATH=<managed worktree>
```

A nonzero exit aborts creation and removes the new worktree and branch. This is a repository-local contract; there is no OpenClaw config key for it.

Setup failures report the exit code or termination signal, or an actual timeout after 120 seconds, with a bounded excerpt of recent output rather than the full setup log. If setup times out, inspect `.openclaw/worktree-setup.sh` and its dependencies for slow downloads, unavailable services, or commands waiting for interactive input.

## Session worktrees

Native `sessions_spawn` children can use a managed worktree while remaining hidden:

```json
{
  "runtime": "subagent",
  "visible": false,
  "context": "isolated",
  "projectId": "example-project",
  "worktree": true,
  "worktreeName": "review-api",
  "worktreeBaseRef": "origin/main",
  "completionTarget": "parent",
  "cleanup": "keep",
  "task": "Review the API change and report findings to the parent."
}
```

Hidden children use the same session worktree preparation and persisted binding as visible sessions. Acceptance does not wait for checkout and setup; the first agent turn waits until the managed workspace is ready. The child stays a native subagent, retaining its completion routing, sandbox policy, run timeout, and cleanup choice. `cleanup: "delete"` uses session deletion to snapshot the checkout before removal; `"keep"` retains it under the normal idle and archive lifecycle. Session lists and the Worktrees page can inspect the recorded worktree without making the child a sidebar session.

For hidden children, `projectId` requires `worktree: true`. Worktree names and base refs also require `worktree: true`. `projectId` and `cwd` are mutually exclusive. `group`, `projectGitUrl`, and cloud placement profiles remain visible-only; ACP does not accept managed-worktree parameters. See [Sub-agent tool parameters](/tools/subagents/tool-reference#tool-parameters).

For a fresh isolated session without a source repository, call `sessions.create` with `worktree: true` and `worktreeSource: "empty"`. This does not copy the agent workspace or any selected folder. It cannot be combined with `cwd`, project or repository selection, an external catalog, `execNode`, or `worktreeBaseRef`. The Control UI uses this mode for **New workspace** on paired devices and cloud destinations.

Each fresh session has its own OpenClaw-owned backing repository under `<openclaw-state-dir>/worktree-sources/empty`, so Git remotes and history remain isolated between sessions. The existing managed-worktree registry owns allocation, snapshots, restore, and cleanup; no database migration is needed. The backing source remains available while a live worktree or retained snapshot references it and is removed after its final expired snapshot is collected. Git is still required internally. Existing installations adopt this mode only for new explicit empty-workspace requests; existing sessions and their snapshots keep their original source.

If worktree preparation fails before the first model reply, the session records the failure reason. The Control UI shows it with the failed session and in the chat, and the transcript retains a failure notice. Command failures identify the command and its exit or timeout reason, so a Git setup timeout is distinguishable from a model-provider timeout.

Start an isolated chat from a Git-backed folder with a worktree session: on the Control UI's New session page, use the **Place** picker to choose a Gateway source folder, then select **Worktree** (with an optional base branch and worktree name). Choosing a paired device or cloud profile with a Gateway folder selected uses this managed-worktree path; remote placement never browses or binds an arbitrary node working directory. When the name is omitted, OpenClaw derives it from the explicit session label or the concise title generated from the first message, then falls back to a crustacean-themed name. iOS exposes the same choice from Chat actions, and Android exposes it beside New Chat, when the active agent workspace is Git-backed.

Remote sessions started from a Gateway folder retain a durable managed-worktree mirror for workspace reconciliation, recovery, and publication. The same disk-space checks apply to this mirror. To start without a Gateway checkout, select a GitHub repository and a remote destination instead: [repository cloud sessions](/gateway/cloud-workers#dispatching-a-session) fetch on the node and retain accepted checkpoints on the Gateway. Their checkpoints have a separate lifecycle from managed-worktree snapshots.

The Control UI offers **Worktree** only after confirming a usable Git checkout with at least one commit, or when a selected remote Git repository is awaiting cloning. Plain folders and newly initialized repositories without commits can run directly on the Gateway. A failed Git check also leaves direct execution available if the folder is accessible; a `.git` entry or saved project alone does not enable isolation. If you already selected **Worktree** and a later check fails, that selection stays visible and starting is blocked. Clear **Worktree** to run directly, or reselect the folder to check it again.

The base-ref field suggests up to 100 local and 100 remote refs, plus the default and current branches. When suggestions share a short branch name, the picker shows just one: it prefers the local branch, then `origin`. The current branch comes from the selected checkout, including linked worktrees; a detached checkout has no current branch. Branch discovery reads that checkout directly without inventorying sibling worktrees. Repeated lookups reuse the completed branch list, including bounded suggestions from large repositories, for up to 30 seconds without checking ref or HEAD metadata or starting another Git process. Repository changes can leave suggestions and repository status stale until that refresh; they never bypass validation of the selected ref during creation. You can enter any branch or commit even when it is not suggested. If branch suggestions cannot be loaded, the Control UI explains that you can enter a ref manually; a verified Git checkout remains available for worktrees. The selected ref must still resolve to a commit before session creation.

Group **New session defaults** checks the agent workspace the same way as a custom folder. If verification fails, retry before saving the group defaults. A remembered cloud destination cannot block a new local draft in a plain folder; a transient Git-check failure leaves the saved destination intact for the next visit.

The Place picker's **Projects** section can start the same worktree flow from a registered project ID. The Gateway resolves the recorded checkout path, so this path remains available at [`operator.write`](/gateway/operator-scopes); selecting an arbitrary host folder still requires `operator.admin`.

Agents can also call `suggest_task` when they discover confirmed follow-up work outside the current task. The Gateway-backed TUI offers **Start in a new session**. This starts the task directly in the suggested folder without creating a worktree or requiring Git. The new session is instructed to explain the need and ask the user before creating or switching to a worktree later. Dismissing a suggestion starts nothing. Suggestions and their IDs are ephemeral and do not survive a Gateway restart.

The TUI calls `taskSuggestions.accept` with `mode: "local"`. RPC clients can also request `worktree`, `session`, or `cloud` mode. Omitting the mode defaults to `worktree`.

Only a turn with a supported operator client can use `suggest_task` and `dismiss_task`. A shared session can still list these tools on a channel or automation turn to keep the prompt cache stable. Codex receives the current availability of each listed tool on every turn. Calls without a grant are refused.

The resulting managed worktree is owned by the session, and every agent run in that session uses its checkout. When the workspace is a repository subdirectory, the worktree is anchored at the repository root and the session runs from the matching subdirectory inside it. Session worktree creation uses the method's `operator.write` scope. Repository checkout/ref hooks and filesystem monitors are always disabled. The `.openclaw/worktree-setup.sh` step runs only for an `operator.admin` caller; retries evaluate the current caller's scope rather than retaining the original caller's permission. `.worktreeinclude` provisioning still applies to every caller. Deleting the session attempts to snapshot and remove its managed worktree, including dirty worktrees and branches with unpushed commits. Hourly cleanup also snapshots session worktrees after 7 idle days, treating recent session activity as worktree activity. Removed worktrees remain restorable from their snapshots as described below.

Reply commands `/new` and `/reset`, and automatic idle resets, start a fresh conversation context while keeping the session's managed worktree, project, and working directory. Plain **New Chat** in the Control UI deliberately leaves the previous worktree through the normal cleanup flow.

If an earlier local publication adopted a conversation into a managed worktree,
create a linked ordinary conversation to continue in its original workspace.
Call `sessions.create` with the old conversation's key as `parentSessionKey`, the
absolute original workspace as `cwd`, `worktree: false`, and
`emitCommandHooks: false`; leave `key` unset. Continue using the returned key.
The new conversation starts fresh at that folder under the normal workspace-path
permissions. The old conversation keeps its history, file links, managed checkout,
and publication receipts. Recover any pending publication there using its original
request identity. This also keeps each conversation's historical file references
associated with the source that produced them.

Archiving a session returns after its archive state and publication are committed, preserving the conversation and worktree binding. After sending the response, a newly archived session with a bound checkout wakes background maintenance to snapshot and remove it. Repeating an archive or archiving a session without a checkout does not start another worktree pass. The response does not wait for Git or the worktree allocation lease. A failed metadata write leaves the checkout untouched. If cleanup cannot finish safely, the session stays archived and its files remain available for a later cleanup pass. Automatic session maintenance also wakes cleanup once it commits a batch that newly archives a session with a checkout. The hourly pass remains a fallback. If a cleanup pass is canceled because its worktree or session configuration changed, the Gateway queues one fresh pass with the new settings. Cleanup holds the session lifecycle mutation only while admitting its registry claim and publishing the removed checkout. Git runs outside that mutation. Unarchiving before cleanup starts keeps the existing checkout; during cleanup, unarchive reports that removal is in progress and asks you to retry after it settles. An incomplete deletion requires recovery of its preserved snapshot before unarchive.

Slow archive requests log request-owned phase durations, including snapshot reads,
projection, runtime selection, archive placement checks, commit, cron effects, and
response preparation. These timings separate foreground metadata work from
background Git cleanup; nested phases can overlap.

Archive preparation reads the selected session without reserving its database's
writer, so unrelated queued writes do not delay stopping that session. Committed
policy changes invalidate the prepared source. The archive mutation still joins
the writer queue and rechecks the current session and permissions before committing.

Explicit unarchiving restores the original branch HEAD plus saved dirty and untracked files before admitting work. A restore failure leaves the session archived. An incoming message can reopen an archived session only while its workspace is available; a removed workspace requires explicit restoration first. If the original repository or its snapshot is missing, or the 30-day snapshot retention has expired, recover the original repository/snapshot or start a new task; OpenClaw does not substitute an empty checkout for saved work during unarchiving.

If a conversation's worktree was removed by cleanup or deletion, the Control UI
shows a restore prompt in place of the message composer. Your chat history stays
visible, and your draft returns with the composer. Choose **Restore workspace**
to recover its snapshot, including saved uncommitted work. If the registry record
has no snapshot, **Restore fresh checkout** recreates the recorded branch, or
falls back to the recorded base if that branch is gone. OpenClaw checks for a
missing registry record when you open or use its conversation. If a valid
managed checkout still exists on disk, OpenClaw re-adopts
the record without writing any checkout files and without recording an empty
provisioned-files manifest, so cleanup cannot assume the checkout has no
provisioned files. When both the registry record and checkout are missing,
OpenClaw offers **Restore fresh checkout** (recreating the recorded branch, or
`HEAD` if that branch is gone) only if the destination path is free, the source
repository is valid, and no surviving snapshot ref exists. If a Git snapshot ref
survives after its SQLite registry record and provisioned-files ledger are lost,
OpenClaw preserves the orphaned snapshot for registry or backup recovery rather
than substituting a fresh checkout. When the destination is occupied, an orphaned
snapshot lacks its registry record, or no usable source repository remains,
OpenClaw cannot restore the workspace automatically. The conversation shows a
notice instead of a restore button and tells you to ask an administrator to
recover the original workspace or start a new conversation. Invalid saved
snapshots report an error and never silently fall back to a fresh checkout.

If an enabled automation targets the conversation (`--session session:<key>`) and
tries to run while the checkout is missing, run history records "Bound automation
worktree is missing, retired, or mismatched." This also applies if someone deleted
the folder outside OpenClaw. Restore the workspace, then retry the run.

Archiving the conversation can disable bound automations before they run. Jobs
created from the conversation can also pause. Restoring the conversation does not
re-enable them. After restoring the workspace, [re-enable paused jobs](/automation/cron-jobs/troubleshooting).

The button uses the `worktrees.restore` operation. Administrators and the person
who started the conversation see it; everyone else is asked to have an
administrator restore the workspace or to start a new conversation.
**Settings > Worktrees** offers the same restore to administrators. Progress stays visible during restore;
failure includes a typed reason and recovery guidance. Restore has a five-minute
budget, including lease waits, and joins started Git cleanup before returning.
Concurrent restores serialize through the worktree lifecycle. An expired registry
record or unavailable source repository requires recovery or a new conversation.

Channels, API callers, task sessions, subagents, and Review (`sessions.diff`)
receive the same Restore guidance until explicit restoration completes. Sending
a prompt never restores a removed workspace or starts the agent there.

`sessions.create` may include an absolute `cwd` to run directly in another Gateway folder or to choose the source checkout together with `worktree: true`. Connections with `operator.write` may use a Gateway `cwd` contained in any configured agent workspace; realpath containment prevents symlinks from escaping that boundary. Gateway paths outside those workspaces require `operator.admin`. Ordinary worktree chat creation remains `operator.write` and stays anchored to the configured workspace. For a Gateway source, New Session dispatches the completed worktree session to paired devices or cloud profiles instead of passing a paired-node working directory to creation. The separate `repository: { url, ref? }` create input starts a remote-owned repository session without a Gateway path or `worktree: true`.

`sessions.create` also accepts `worktreeBaseRef` and `worktreeName` alongside `worktree: true` to pick the base ref and the worktree name (the branch becomes `openclaw/<name>`); both stay at `operator.write`. If `worktreeName` is omitted, the session label or generated first-message title supplies the readable branch name (at most 40 characters, cut at a word boundary), followed by a six-character worktree ID suffix, with a two-word, crustacean-themed fallback if naming fails or exceeds the 30-second wait. Raw first-message text is never a branch-name fallback. A title that arrives later updates the session without renaming its local branch. If the checkout still has the fallback name when the session first publishes, publication pushes to `openclaw/<label or title>-<worktree ID suffix>` instead. The checkout and its local branch keep the fallback name; the session continues the pull request it opened, so later publications and the chat PR panel follow that branch. Chat subjects, channel names, and space names never name a branch. Incognito sessions and fallback branches that already exist on GitHub keep the fallback name. For a new session with an initial message or task, creation returns the admitted session and run before worktree preparation finishes. The chat shows the submitted message and repository-update, checkout, and setup progress, including after reopening the session; failures remain visible and retryable in the same session. The agent starts only after the finalized worktree is bound. Creation without an initial turn still waits for preparation and returns the worktree in the create result. The bound checkout is persisted on the session row as `worktree: { id, branch, repoRoot }`, so session lists can show its checkout and branch. Ordinary session deletion waits for cleanup; if it cannot finish, `worktreePreserved` identifies the active worktree record that needs attention and reports one bounded reason: owner mismatch, active use or competing cleanup, a foreign Git lock, snapshot failure, or another cleanup failure. These reasons describe cleanup and ownership, not whether the checkout is dirty or has unpushed commits.

For `sessions.delete` with `archivedOnly: true`, the response confirms durable session deletion and transcript export before worktree cleanup finishes. The Gateway retains the cleanup operation and blocks same-key successors until it settles. Inspect `worktrees.list` for the retained worktree and its `runEndCleanup` outcome; a snapshot failure preserves the checkout and records the failure there. A crash leaves the registry binding available to lossless garbage collection, which also runs hourly or through `worktrees.gc`. Removal still requires a completed snapshot; the early response does not authorize discarding unsaved work. Incognito deletion keeps its existing synchronous cleanup behavior.

An explicit session base must resolve to a commit. Local refs are checked before the session is saved; remote-project refs are checked after cloning. A missing remote ref is refreshed from the recorded project URL and retried only in a Gateway-managed clone, never an operator-registered checkout. Once accepted, the commit stays pinned across setup failures and retries while the original ref remains publication metadata. Invalid explicit refs never silently switch to the repository default. Managed-clone refresh uses an isolated Git repository for network transport, so checkout-local URL rewrites and hooks cannot redirect or execute during the fetch. Pinned-commit presence checks disable lazy fetching; missing commits use the explicit incremental fetch rather than downloading their ancestry again through a promisor remote. Refresh preserves an existing clone's partial-clone filter; checkout preparation fetches the selected commit's missing contents when needed.

For a same-agent `sessions_spawn` with `worktree: true`, omitting `cwd` uses the parent's live managed repository or its directly selected registered project. The child gets its own managed worktree. An explicit source selection takes precedence; other spawns use the target agent workspace. A parent working directory alone does not authorize inheritance outside that workspace.

The parent session and its managed-worktree or registered-project binding must remain current until the child is accepted. Accepted child sessions retain their saved repository choice across parent archive, replacement, or worktree changes. A retry must still be authorized for the current child session and uses the current caller's setup permissions.

## Troubleshoot creation

If creation reports `git checkout has no commits`, create an initial commit in the source repository, then retry. Running `git init` alone does not provide a commit for the new worktree.

If **New session** reports `git worktree add failed`, read the termination reason and the final Git error lines. `Preparing worktree` and `Updating files` are progress, not the cause of failure. Error messages collapse carriage-return progress redraws and bound the diagnostic tail so it cannot flood the banner.

`timed out after 300 seconds` means a worktree checkout reached its five-minute limit. Other Git commands report `timed out after 120 seconds` at their two-minute limit. Check repository access and available disk space on the Gateway host. A signal or nonzero exit status alone does not establish a timeout; use any accompanying `fatal:` or `error:` detail to investigate. An output-limit error means the command exceeded its output capture limit.

Automatic base selection gives remote discovery 30 seconds and fetch 60 seconds. If a fetch fails and its Git processes have stopped, OpenClaw can use the last-fetched remote default. A refresh that fails before checkout creation leaves the requested checkout slot available for retry.

If allocation ownership is lost during creation, cleanup is best effort. Without cleanup authority, OpenClaw preserves the checkout and branch; manual cleanup or another worktree name may be required. Before another creation attempt after a cleanup failure, inspect `git -C <repo-root> worktree list` and `git -C <repo-root> branch --list 'openclaw/*'` for partial state. A failed creation does not guarantee that its checkout and branch were removed. Do not delete a checkout or branch without checking whether it contains work you need.

If a checkout's `.git` link points to missing administrative files, OpenClaw preserves its files and refuses to reuse it. Restore the original repository metadata before using `git worktree repair` from that repository. A different clone with the same remote URL does not recover the missing index or unpushed history; do not replace the link or rebuild the index without verifying the original metadata.

## Snapshots, cleanup, and restore

Registry lookups, pending-slot inspection, and template listings use read-only
workers so they do not wait in the shared SQLite writer queue. Creation, activity,
and removal still await their durable writes; an unchanged registry update does
not rewrite the row. Inspecting an empty registry does not create its database.

Ordinary removal retains a recovery point before deleting the checkout. Dirty worktrees use a synthetic commit containing tracked and non-ignored untracked files at `refs/openclaw/snapshots/<id>`. Clean worktrees pin their original HEAD directly at `refs/openclaw/snapshots/clean-v1/<id>`. Both use the same 30-day recovery retention. Host-provisioned ignored files do not enter the Git snapshot or repository object database. OpenClaw stores the ignored files it actually provisioned, except files inside `node_modules` directories, in chunked shared-state database rows; the recorded path set remains authoritative even if `.worktreeinclude` later changes or disappears. Restore reads those bytes from the immutable snapshot and reapplies their complete modes. Idle cleanup preserves a live worktree when a recorded path can no longer be snapshotted safely. If snapshot creation fails, ordinary removal stops unless `--force` explicitly permits snapshot loss. Cap eviction is best effort and can purge the checkout without a snapshot.

For an ordinary clean checkout, one read-only Git status scan uses the existing index stat cache. The owner also checks untracked and ignored paths for recoverable staged inputs and nested repositories. Hidden index flags require the full capture path so they cannot conceal edits. Clean recovery skips the private snapshot index, full tree inventory, second object-availability scan, and synthetic commit. HEAD object availability is still checked before deletion, including in partial clones; missing objects preserve the checkout with a repository-repair error. Provisioned ignored files retain their separate byte capture even when tracked files are clean. Dirty capture starts a private index at HEAD and hashes only selected changed/new paths; it does not add every tracked file again. Exact-state snapshots continue capturing their complete recorded state.

`snapshotMs` measures Git capture, excluding Btrfs snapshots. Before deletion, retries replace the same snapshot ref. Once deletion starts, a pending removal ref protects the recovery point. Completed removals report `recovery` as `head`, `capture` or `none`. `tracked` counts all indexed files. Slow failures include the worktree ID, bounded error class and sanitized message. Finish any pending `github_publish prepare_pr` or `refresh_base` action before retrying. Pending integration blocks capture.

For reconciled sandbox-created ignored files, symlinks and empty directories, the projection owner saves missing snapshot data in a pending-result receipt and private recovery refs for the same retention period. Restore replays it before workspace synchronization. Publication and unrelated ignored host files stay unchanged. Unaccepted private edits defer cleanup. Older versions recover Git and the regular-file provisioned ledger only. Use a supporting version to replay the projection receipt.

Ordinary removal forces Git checkout removal after capture, even without `--force`. Use `openclaw worktrees remove <id> --if-lossless` for non-force removal. The same owner handles run-end cleanup. It retains dirty or unpublished work and never retries Git refusals with force. `--if-lossless` and `--force` are incompatible.

For inventory-based cleanup, `--owner-terminal-before <ms>` implies `--if-lossless` and requires an epoch cutoff at least 24 hours old. A terminal listing alone never authorizes removal. OpenClaw rechecks terminal session status, checkout and repository bindings, and session and checkout activity against the cutoff. Active controllers and live worker placements protect checkouts even without a run lease.

This mode retains any ignored or untracked files or directories, including `node_modules` and `.worktreeinclude` copies. Provisioning cannot prove current contents were captured. Nested repositories and filesystems, preserved checkouts and stopped retries remain protected. Seven-day GC and ordinary run-end cleanup stay unchanged.

Removal snapshots HEAD even after branch renames, switches or detachment. Ordinary removal and idle cleanup retain the checkout as `branch-moved` if its recorded branch has commits absent from HEAD, is checked out elsewhere or cannot be recreated because a rename occupies its namespace (such as `openclaw/task/continued` under `openclaw/task`). Capacity eviction still applies. Git deletes the recorded branch using `git branch -d` against the completed snapshot. Advanced tips, locally renamed branches and branches without snapshots survive. Restore recreates the recorded branch at captured HEAD. Removal unregisters only that worktree, without repository-wide pruning.

Idle cleanup protects nested user repositories and linked worktrees even with a shared Git directory. Untracked or ignored clones in `.openclaw/tmp/` skip inspection and capture and leave with eligible checkouts. Stopped nested-repository records get one recheck per maintenance-owner lifetime and another on fingerprint change. Re-armed removals use ordinary pacing and leases. Capacity eviction can purge unmanaged nested repositories. Managed children retire under their own claims and snapshots and protect enclosing checkouts while live. Capacity admission holds managed source and destination containers during creation or restoration.

OpenClaw applies these cleanup rules:

- Before processing the worktree-removal backlog, each maintenance pass spends its separate bounded scratch budget deleting disposable entries in each managed worktree, project checkout, configured agent workspace, and registered local sandbox workspace's `.openclaw/tmp/` after **24 hours**, measured from the newest file's modification time (or the entry's modification time when it contains no files). The same pass expires `node-coverage-*` directories in the runtime temp root. There is no configuration option. Live or queued runs protect their checkout. A changing session binding retains its known paths and session-owned worktrees; it does not defer unrelated roots. An execution without a resolvable checkout owner protects roots created since its admission (and roots whose creation time is unavailable), alongside its known agent directories. Unrelated runs do not protect shared runtime coverage. Idle sessions and recorded artifact references do **not** protect scratch. Save durable outputs outside these roots. Missing scratch artifacts display `file expired (scratch cleaned after 24 h)` when listed or opened.
- Scratch cleanup never follows symlinks: a symlinked scratch root is refused, while expired links inside scratch are unlinked without touching their targets. Nested clone object files with multiple hardlinks use their containing Git object directory's modification time for expiry; Git refreshing a shared pack elsewhere does not renew the scratch clone's lifetime. New links still update the directory's age. Removing scratch entries also invalidates the parent worktree's nested-repository deferral so idle cleanup can retry. Each pass enumerates at most 4,096 top-level names and inspects at most 256 candidates, with separate limits of 2 million filesystem entries for age scanning and removal, to depth 64. Recursive scratch scans and deletion run in a filesystem worker. The Gateway decides expiry and custody, then atomically renames each expired directory within scratch before handing its device/inode identity to the worker for rechecking. New runs can use the original path while the worker deletes the claimed tree. Interrupted claims remain discoverable by ordinary scratch cleanup after restart; no separate journal is needed. Scratch checks for pressure before scanning and at each pause. High Btrfs metadata reservations on the state volume defer scratch alone. Only host I/O pressure carries over to worktree removal. Deletion streams through the tree and pauses 100 milliseconds after every 128 removals. An incomplete scan retains the entry and reports a deferral. The next pass resumes the directory iterator; an entry exceeding the full scan or depth limit is deferred so later entries remain reachable. The cleanup receipt and health log include scratch entries and bytes removed, live-run skips, and deferred inspections; `openclaw worktrees gc --job <id>` shows the latest receipt.
- At run end, it removes a worktree without Git force only when `git status --porcelain` is empty and `git log HEAD --not --remotes --oneline` finds no unpushed commits. It also checks the captured contents for edits hidden by index flags. Otherwise it retains the checkout and records why.
- Background cleanup snapshots and removes unlocked idle Workboard- and session-owned worktrees, even when dirty. Workboard age-based expiry waits 7 days plus a stable delay of up to one hour. Present, unarchived session owners retain the same 7-day window plus stable delay, including completed, failed, killed, and timed-out runs. Session idle age starts at the later of the worktree registry activity stamp and the owning session’s last interaction or activity timestamp. If no usable session timestamp is available, cleanup uses the registry stamp. Live or queued work continues to protect the checkout. Archived or absent owners are eligible without waiting 7 days. Interrupted and cancelled input history is not queued work. Failed owner lookups defer idle cleanup. Run `openclaw worktrees gc` to request cleanup and see its progress.
- Run workspace preparation and run-lease acquisition/release record worktree activity. Writes are coalesced over five minutes using the persisted timestamp, so Workboard idle expiry and capacity ordering reflect recent use rather than only creation time.
- The same background owner enforces `worktreeMaxCount`, default `4096`, using the [capacity eviction policy](#capacity-and-eviction). Manual worktrees and unsaved data are eligible when enforcing the cap.
- Snapshot records remain restorable for 30 days. Cleanup then deletes the snapshot ref and registry row.
- Live owner leases protect active runs from eviction. Ordinary idle cleanup also preserves foreign or unrecognized Git worktree locks.

Maintenance works in small batches with a time budget, yields between batches, and resumes from its previous position until the sweep finishes; the batch size is not an hourly removal limit. A [Gateway suspension](/gateway/external-apps#cooperative-host-suspension) attempt stops the running pass instead of waiting out its pacing or host IO pressure backoff; a removal already under way finishes first, and the next pass resumes the backlog. Filesystem scans, lossless checks, and nested-repository inspection run in the Git worker. The Gateway request starts or observes the same background job instead of waiting for the entire fleet to be inspected; `openclaw worktrees gc` reports that owner's progress. Health summaries include each eviction reason and any live-owner refusal. Scratch entry deferrals are counted in the cleanup receipt and completion summary, with up to 16 sampled reasons. Host IO pressure is recorded as the optional `scratchDeferred: "io-pressure"` reason and formatted as a scratch deferral. These summaries use info level unless the worktree cleanup outcome is partial; exceptions that prevent the scratch phase from running still report a failure.

The first cleanup pass starts with post-ready maintenance, after deferred startup
settles and its grace period expires; later passes remain hourly. Restarting drops
the in-memory directory cursor, but completed scratch deletions remain completed.
Scratch visits the oldest-created managed worktrees first so a restarted pass does
not spend its candidate budget repeatedly inspecting the newest, fresh scratch.
The new owner evaluates only entries still present, with fresh custody and expiry
checks and the same bounded budgets; no cleanup checkpoint file is needed.
The 256-candidate limit counts files and directories inspected, not clones removed;
large clones can instead exhaust the filesystem-entry budget.

Scratch expiry applies only to the declared scratch roots. Clones placed directly
under `.openclaw/<name>` or under a workspace path such as
`loops/contributor-prs/worktrees/pr-*-native` are outside this policy. Their
creating task or maintainer workflow owns closeout: use that workflow's cleanup
for its registered worktrees, and retain unregistered clones until their owner
has verified that no live work or required changes remain. The broader
`.openclaw` directory can contain durable files; a clone's location or name does
not establish disposal authority. Put future disposable landing clones under
`.openclaw/tmp/` to opt into automatic expiry.

Gateway idle cleanup starts at most one removal attempt every four seconds, including
across archive-triggered sweeps. On Linux, a current or newly observed Btrfs
commit of at least one second, Btrfs commits totaling at least one second and
accounting for at least half the time between samples, a one-second delay in the
Gateway’s own asynchronous kernel-counter reads (including event-loop and IO-pool
wait), or IO PSI `some avg60` of at least 50% pause admission for five minutes
before checking again. These derive distress from filesystem latency, local
responsiveness, and sustained host stalls; background PSI-full and short spikes
alone do not stop reclaim. Scratch checks the same brake before its pass and
after each paced deletion batch, deferring its remaining slice under pressure so
capacity eviction can still proceed. Missing kernel
counters retain the four-second pacing. Waiting releases no snapshots and holds no
checkout or session mutation custody; the existing live checks still run after
the wait. Capacity eviction and explicit single-worktree removal retain their
existing policies.

Orphan branch cleanup failures only warn. Optional branch scans and Git maintenance skip `.openclaw/tmp/` repositories. The Gateway logs the leading cause after two stalled passes with actionable failures or deferrals, or an hour of backlog growth.

In each sweep's JSON progress, `eligibleCount` counts candidates passing initial policy and checkout checks. Final checks can still defer them. `deferredCount` includes protected checkouts. Both it and `failedCount` span all stages.

`idleSkips` counts live Workboard or session checkouts inside their idle window (`notIdle`) and owners exempt from idle collection (`ownerKind`, including manual worktrees). Neither contributes to `issues` or `deferredCount`.

`removalPressure` counts five-minute I/O backoffs (`waits`), including inherited scratch delays. `waitedMs` totals time spent waiting and `waitingSince` marks the current start time or `null` after resuming. After an hour of uninterrupted pressure, each waiting removal logs one error with the sweep's removal count.

The 64 issue slots prioritize current failures in order, then interrupted creations, then other issues. Displaced creations still count toward `failedCount`. `retiredCheckoutPaths` retains all retained paths. `orphansRetired` counts orphan records retired with files preserved. Only actual removals count as deletions.

Stall warnings group interrupted creations by cause across paths and report the sample size when details were truncated.

Idle collection checks registry eligibility, remembered dispositions, owner activity, and run leases before requesting Git inventories. It classifies candidates serially and shares one preliminary lock and branch inventory per repository. Known provisioning ledgers use filesystem checks without Git setup. Ordinary removal rereads the current lock and HEAD and verifies worktree activity under its allocation lease. Cap eviction ranks branch history in the Git worker and checks live removal authority again before deletion. Preliminary inventories never authorize removal. If cleanup cannot acquire the lease, it preserves orphan candidates and expired snapshots for a later pass.

Each cleanup pass batches session-owner activity and worker-placement reads in database workers without loading saved prompts or full session entries. Owner classification yields between batches. Cleanup still rechecks the current session identity, activity, archive state, worktree binding, and worker placement immediately before mutations. Unreadable or uncertain owner state preserves the checkout.

Cleanup remembers protected checkouts' deferral reasons and fingerprints instead of repeating unchanged inspections. Managed activity, registry lifecycle changes, and observed checkout or HEAD changes invalidate those decisions. Run `openclaw worktrees gc --retry-deferred` to force another inspection after repairing files or Git metadata. Preservation backoff and terminal receipts also protect checkouts from cap eviction. The nullable derived-state column is added on database admission without a schema-version change; older builds ignore these dispositions and resume their previous inspection behavior. Snapshot retention remains 30 days. Expiration removes empty leftover checkout directories with non-recursive directory removal. A non-empty directory, symlink, or filesystem refusal preserves recovery refs and the branch, and records a hold in the existing cleanup disposition. Later automatic passes report the held path in `retiredCheckoutPaths` without retrying removal or repeating its warning, including after restart. Recover the remaining files or repair access, then run `openclaw worktrees gc --retry-deferred`; retry never recursively deletes those files.

A Git timeout records its removal stage, elapsed milliseconds, attempt count, and next retry time in the existing revision-bound cleanup disposition. Automatic retries wait two hours initially, then double up to 24 hours; passes inside that window skip checkout inventory work. This backoff survives Gateway restarts. An explicit `--retry-deferred` bypasses the wait, while owner activity or a new registry lifecycle invalidates the old disposition. Existing rows require no migration; builds that understand only the deferral reason retain their existing protection behavior. Slow-removal log lines include the checkout path, stage durations, tracked and non-ignored untracked counts when available, and the deferral decision. A timeout during deletion preserves the pending snapshot and prevents a new run from using the potentially partial checkout; use the recovery procedure below.

When cleanup recaptures a workspace created by an older build, current Git eligibility excludes ignored `dist/` and `.cache/openclaw-bun/` output even if an older capture accepted those paths. This retires capture membership without deleting files; tracked or explicitly admitted inputs remain eligible.

A rejected local workspace checkpoint or archive overlay is terminal for automatic application. Accepted checkpoints can accumulate more data than one archive overlay permits; that rejection also preserves the checkout and records the byte count, limit, and largest new paths. Idle cleanup preserves its result reservation, any saved Git ref, and guest files, and records a cleanup deferral instead of retrying removal on a timer. The cleanup summary (`openclaw worktrees gc --json` or `worktrees.gc`) names the reserved result and guest path. Reduce the change and checkpoint the corrected workspace, or recover the files manually, then run `openclaw worktrees gc --retry-deferred`. The existing result byte and path limits remain enforced; an explicit retry does not reapply the rejected result.

If a pending guest checkpoint contains an unsafe path, idle cleanup preserves the worktree and reports the reserved result. A directory name with a literal backslash on a POSIX guest can trigger this check. Rename the invalid entry in the guest workspace, checkpoint the corrected changes, then run `openclaw worktrees gc --retry-deferred`.

If removal reports a pending integration, finish the original `github_publish prepare_pr` or `refresh_base` action before archiving. If it names a file above the 64 MiB workspace result limit, move the file outside the workspace or reduce its size before retrying. Use `openclaw sandbox recover` when the error gives you the command for an eligible guest file.

Missing or corrupt Git objects and permission failures defer only the checkout that failed; they retry after two hours, then four hours, and stop after the third failed attempt. Nested Git repositories stop automatic retries immediately: the outer snapshot cannot preserve the inner repository losslessly. The checkout remains on disk, with its typed refusal reason and attempt count in the existing cleanup receipt. Terminal preservation survives restarts and skips further snapshot work. It does not reclaim the retained disk space.

Administrators can inspect the preservation reason with `openclaw worktrees list` (or `--json`) and in cleanup job results. Repair missing objects or permissions, or inspect and preserve the inner repository manually, then run `openclaw worktrees gc --retry-deferred`. Explicit retry still requires a complete recovery snapshot; it does not authorize data loss. `worktrees remove --force` also refuses these preservation failures. Owner activity or a new registry lifecycle invalidates the prior receipt.

A missing-object failure never pauses siblings in the same repository; each checkout keeps its own retry count. Pack consolidation independently verifies only the bounded batch it may retire; missing snapshot objects do not force a full repository integrity scan or block healthy packs. Capacity eviction honors recorded backoff and terminal preservation, and refuses removal when snapshot capture fails. No database migration is required.

Listing and cleanup mark a missing checkout as removed only if its recorded path, activity, and repository identity still match the earlier check. A restore or repository repair that completes during that check preserves the newer live record.

If the checkout's parent directory or source repository is temporarily unavailable, OpenClaw retains the registered worktree. Reconnect or mount the original storage, then retry the session without restoring a fresh checkout.

If a linked checkout's Git metadata directory is gone but its source repository remains available, idle cleanup retires the orphan record while preserving checkout files and the normal snapshot retention period. These dispositions do not fail `openclaw worktrees gc`; genuine inspection or cleanup failures still return a nonzero exit status. The summary and JSON output include orphan retirement counts and totals for every protection reason, even when individual details are truncated. Capacity eviction also requires a successful recovery snapshot.

Permission-denied idle inspections (`EACCES` or `EPERM`) retain the checkout, with bounded error detail including the offending path in the persisted disposition. Later sweeps report that detail without repeating the inspection during backoff or after the third failed attempt. If a registered path cannot be resolved, orphan deletion also waits. Repair access for the Gateway user, then run `openclaw worktrees gc --retry-deferred`. Capacity eviction honors the same preservation receipt and requires a successful recovery snapshot.

A missing checkout or gitdir with a local workspace projection remains registered as `local-workspace-projection`. Projection-only files may still need recovery; cleanup defers retirement until the projection owner releases custody, including during later retention passes.

An orphan retired without a snapshot no longer appears in `worktrees list` and cannot use `worktrees restore`. GC verifies the recorded repository identity and reports every preserved checkout path for manual recovery in `retiredCheckoutPaths`, independently of the bounded issue details. These cases are deferred cleanup: the CLI exits 0, and the Gateway's existing deferred-cleanup response includes all recovery details without changing its success-response contract. The text summary preserves every recovery path too. Keep those files and the retained source branch; recover work into a separate checkout instead of deleting or overwriting the preserved files. Retirement does not reconstruct missing Git metadata or create a replacement snapshot.

Run-end cleanup records its outcome on the worktree record: lossless removal, retention because the checkout is busy, dirty, unpushed, or has provisioned-file drift, or failure with an error reason. Inspect the recorded outcome with `openclaw worktrees list --json` or `worktrees.list`.

Ordinary forced checkout removal first renames the captured file tree, then lets Git remove the original registration. File deletion runs serially in the background, so cleanup can release the checkout name without waiting for every file to be unlinked. A deletion failure logs the retained directory. The Gateway can resume interrupted deletion at startup or during periodic cleanup. In a custom location, OpenClaw keeps the linked checkout’s `.git` marker until the last deletion batch so cleanup can verify the directory even after `worktreeRoot` changes. Cleanup needs the removed worktree record and the marker. It leaves custom directories without that evidence alone, including older interrupted deletions whose marker is already gone. If the retired directory still has a `.git` marker, GC resumes only when its name identifies an already-removed registry record in the same parent, the marker is a plain linked-worktree pointer to missing metadata in that record's verified repository, and Git lists neither path. GC preserves legacy retired directories that still have a marker and leaves unregistered directories in custom roots alone. Non-force lossless removal and explicit interrupted-removal recovery keep Git's final check and joined file deletion.

On Linux, the cleanup worker uses `btrfs subvolume delete` for a retired checkout
that is a Btrfs subvolume when the command and filesystem permissions allow it.
This operation makes progress under I/O pressure, with an eight-second pause
in the shared deletion queue after each pressured subvolume deletion.
The checkout path disappears when the deletion succeeds. Btrfs reclaims its space
asynchronously. This operation applies to the whole subvolume, including files
with inode flags such as immutable. Managed worktree run leases protect active
runs at removal admission. Linux cleanup checks visible process working directories,
including bind-mounted paths, before deleting a retired checkout. It defers deletion
when a process uses the checkout, or when a visible working directory on the same
filesystem cannot be resolved to its backing path. Mounted filesystems in the
retired checkout also defer deletion.

Other checkouts use batched deletion, which pauses for 100 ms between batches of at most 128 entries
or 8 MiB of apparent file bytes. An individual larger file occupies its own batch;
file sizes do not measure physical space reclaimed from shared extents. Between
batches, the existing host pressure probe checks sustained I/O stalls and current
or recent slow btrfs commits. On Linux, a current or newly observed commit taking
at least 500 ms yields the pass even when PSI is low. Deletion pauses at 40 GiB of
Btrfs metadata reservations. From 20 GiB it also pauses when reservations reach
the unused metadata allocation on the retired volume, if measurable. It resumes
below 20 GiB. A Linux pass that reaches its 30-second budget rejoins the back
of the deletion queue.
If a recursive pass sees I/O pressure, a newly retired checkout waits 30 seconds
outside the deletion queue before retrying. A checkout found by a sweep defers
recursive deletion until the next sweep. A resumed pass in the same deletion attempt
initially uses the 20 GiB reservation watermark.
Each pass ignores completed commits from before its first sample. Pending ownership
protects unfinished trees from orphan GC across passes. Each child retains a separate
30-minute timeout for stalled operations; a single filesystem call can exceed the
pass budget. Pacing bounds unlink bursts, but does not guarantee the latency of a filesystem transaction shared with other writers.

The cleanup receipt and Gateway health log include a count of retired checkout
directories under the default worktree root at the start of the sweep. The
receipt's `retiredCheckoutBacklog` reports directory count and apparent file bytes.
When directory enumeration reaches its budget or encounters unreadable repository
directories, both totals are lower bounds and the receipt sets
`directoriesComplete` and `bytesComplete` to false. A bounded or incomplete file
scan sets `bytesComplete` to false. Shared file extents can keep some of those bytes
allocated after deletion.

The Gateway sweeps for retired artifacts at startup and every five minutes,
independently of paced logical cleanup. After four minutes, cleanup stops starting
new checks. Later sweeps resume where they stopped. When snapshots are waiting,
every fourth sweep gives them priority over checkout deletion. Other orphan removals
still share the logical removal rate limit and host I/O backoff. The batch log
reports deletions, the remaining count from the sweep's directory inventory,
and reasons for skipped entries.
The sweep skips queued or active deletions. Before claiming a directory, it
rechecks registered and pending paths under the allocation lease. Activity on an
unrelated checkout doesn't stop the sweep.

In the default root, a retired directory with a worktree ID needs a matching
removed record in the same parent, even when the worker already removed `.git`.
Cleanup verifies the repository and checks that Git lists neither the original
nor the retired path. If verification fails, the cleanup receipt identifies the
preserved directory and what to inspect before retrying, such as the repository
origin or Git worktree registrations. Cleanup preserves the directory while a restore is pending
or the repository is unavailable. Automatic sweeps also respect a stored cleanup
hold. If a retired sibling remains, the receipt includes both paths and the saved
reason. After repairing the original checkout path, `--retry-deferred` rechecks
the retirement and lets snapshot expiry verify the repair. If the record already
expired, GC reports the preserved path in `retiredCheckoutPaths` for inspection,
even on an explicit retry. Ordinary snapshot expiry waits while the matching
directory remains. GC reports its path and retries expiry after cleanup without
delaying unrelated snapshots.

In a custom location, retries require the Git marker and stop when the removed
record expires. If a process is using the directory or adds files during deletion,
cleanup defers it to the next sweep. An unavailable spawn broker pauses the
sweep until the next attempt. On permission
denial, the worker retries once after restoring owner write permission on
directories owned by the Gateway user. It never changes file permissions or
follows symlink targets. Other deletion failures, including worker interruptions,
produce a warning and leave siblings eligible for cleanup. After 30 minutes, a
later sweep retries the same directory automatically. A replacement directory is
checked independently. After repairing access, run
`openclaw worktrees gc --retry-deferred` to retry immediately.

Idle artifact sweeps skip the allocation lease when all observed checkout directories are already registered and no pending creation or expired snapshot needs work. Unknown paths still take the lease and receive the full cleanup checks. A checkout that becomes unregistered during this read-only inspection is reconsidered on a later sweep.

If checkout deletion fails or is interrupted, OpenClaw preserves the completed capture at `refs/openclaw/removals/<id>`. A later removal refuses to replace that capture with files from a possibly partial checkout. Preserve the remaining files, recorded branch, snapshot refs, and shared-state database for recovery. Inspect the original removal error and Git worktree registration before attempting cleanup; do not repeatedly force removal or prune registrations. A normal completed removal, successful restore, or snapshot expiry clears this recovery ref. A failure after checkout removal can leave its branch retained and require operator reconciliation before restore can recreate that branch.

Scheduled cleanup pauses between snapshots when time runs out. Failed expiry checks normally wait 30 minutes before retry. Manual cleanup can retry immediately. Git retires each snapshot and its recovery refs together. If a lock fails or the snapshot or restore receipt changes, cleanup reports the failure and preserves all those refs. No migration is needed.

For an interrupted **ordinary clean snapshot** removal, use the exact pending commit:

```bash
openclaw worktrees recover-removal <id> --snapshot <pending-commit> --json
```

Recovery keeps the original capture, verifies the retained index and all remaining
files, repairs only that checkout's missing Git link, and recreates only missing
captured files without overwriting existing paths. Native non-force Git removal
then completes the checkout and branch cleanup. This can temporarily require disk
space for the missing files. The snapshot remains available for restore; this
command does not retire snapshots or run repository-wide repair/prune.

Stop external editors, terminals, and other unmanaged writers before recovery.
Managed consumers stay excluded until finalization; a synchronous byte/mode check
admits native deletion without an intervening asynchronous check.

Changed files, foreign paths, live consumers, changed refs/registry ownership,
missing original metadata, and an index that differs from the capture stop recovery.
Dirty captures, provisioned ignored files, projected workspaces, and exact-state
retirements retain their existing recovery owners. Preserve those sources for
inspection; this command does not reinterpret them as clean removals. An interrupted
recovery can be repeated with the same ID and snapshot after its blocker is resolved.
Once checkout deletion is admitted, it is joined without the ordinary Git command
deadline so that the timeout cannot interrupt deletion again.

Restore recreates `openclaw/<name>` at the original pre-snapshot commit (or the directly retained HEAD for clean recovery), reusing its clean source template when available. Git applies the saved differences as unstaged modifications and untracked files without replacing the template with snapshot contents. Without a reusable template, Git materializes the snapshot directly. Disk admission includes space for changed and added files alongside clone metadata, or the full snapshot for an ordinary checkout. If the snapshot changes `.gitattributes` or its diff exceeds the bounded inventory size, Git rematerializes all snapshot files with a full-copy space allowance. This applies the snapshot's line endings and filters even to unchanged blobs. The synthetic snapshot stays out of branch history; its ref remains recorded as provenance.

A branch at a shallow history boundary can still be snapshotted and restored. If a later depth-limited fetch makes the snapshot commit itself shallow, Git may no longer resolve its parent. Restore then preserves the snapshot and reports the repository and snapshot commit with `git fetch --unshallow` guidance. OpenClaw does not deepen automatically: origin may not contain the local snapshot, so even a successful fetch cannot guarantee recovery. If the snapshot remains shallow after fetching, recover its parent from the original repository before retrying.

## Retire an already removed snapshot early

Use `openclaw worktrees retire-snapshot` only when the removed snapshot is redundant
with a retained local branch or remote-tracking commit. This CLI operation
requires the exact worktree ID, snapshot ref and commit, recorded `removedAt`
milliseconds, and retained source ref and commit. Read those identities from the
removed record and repository before invoking it:

```bash
openclaw worktrees retire-snapshot <id> \
  --expected-ref refs/openclaw/snapshots/<id> --expected-oid <snapshot-commit> \
  --removed-at <milliseconds> \
  --retained-ref refs/heads/<retained-branch> --retained-oid <source-commit> --json
```

The retained source must be an ordinary branch outside `openclaw/*` or a
remote-tracking ref. Managed branches expire with their worktrees and cannot
serve as durable source custody after the snapshot's registry row is retired.

Retirement applies only to ordinary snapshots, not exact-state recovery snapshots or
their retained checkouts. It requires identical source trees and retained snapshot-parent history.
It refuses a live or reappeared checkout, Git registration, changed identity,
pending removal, run/removal consumer, unknown or nonempty provisioned-file
inventory, or any retained local workspace projection. Git equality does not prove
that accepted ignored projection data is redundant. It uses the existing allocation
lease and projection owner, then atomically verifies the retained ref and deletes
only the expected snapshot ref. It does not create a backup, delete the retained
source or PR outcome refs, run global garbage collection, or report reclaimed disk
bytes. Git object storage can remain shared after ref retirement.

A successful JSON result is `{ "retired": true, "id": "<id>" }`; the removed
registry entry is then absent and cannot be restored. A refusal is not cleanup
success. If an interruption occurs after the ref is retired, inspect the remaining
record and projection custody before further cleanup; this command does not infer
safe retirement from a missing ref. The CLI uses `worktrees.retireSnapshot` on a
live same-root Gateway; the Control UI does not expose this action.

## Exact-state detached retirement

Ordinary removal, forced removal, and `--if-lossless` still refuse a detached
HEAD. To retire a deliberately detached managed checkout without changing its
recorded branch or staging state, use an explicit owner-fenced request:

```bash
openclaw worktrees remove <id> --exact-state /path/to/retirement.json --json
openclaw worktrees restore <id> --json
```

The request contains the current registry owner and lifecycle timestamps from
`worktrees list --json`, the detached `HEAD` commit, the recorded branch's commit,
and the SHA-256 of the original Git index bytes. For example:

```json
{
  "ownerKind": "session",
  "ownerId": "example-session",
  "createdAt": 1800000000000,
  "lastActiveAt": 1800000000001,
  "head": "1111111111111111111111111111111111111111",
  "branchHead": "2222222222222222222222222222222222222222",
  "indexSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}
```

Use actual observed values, not the example. Omit `ownerId` for a manual record
without an owner ID. This option cannot be combined with `--force` or
`--if-lossless`. A live run lease, foreign Git lock, changed owner/lifecycle, or
changed HEAD, branch, index, or captured files preserves the checkout. It does
not authorize removing another session's active work.

The versioned snapshot keeps the detached commit and separate recorded branch
tip, the original index bytes and split-index dependency, and objects referenced
only by staging, cache-tree, or resolve-undo state. It saves raw tracked and
non-ignored untracked bytes, symbolic links, permission mode bits, and modification
times. Ignored-file selection in this snapshot stays unchanged: only the native
provisioned-file ledger and staged-input contract preserve eligible ignored files.
Object-only recovery does not reproduce filesystem identities such as inode
numbers or change times. The recorded branch stays at its original commit.

**Exact retirement is archival, not immediate disk reclamation.** It moves the
original checkout through native Git to a private recovery name and removes the
live managed-worktree binding. The original checkout and its native registration
remain under the same 30-day recovery retention as the immutable snapshot. The
result includes `recoveryPath` and `recoveryRetainedUntil`. This retains writes
from processes that already held a working directory or open file descriptor;
Git index/ref locks alone cannot make deleting those bytes safe. The recovery
path is not an active workspace. Snapshot expiration deletes this retained
checkout and retires its managed branch once no other checkout or recovery owner
needs it, so do not continue working there or treat it as permanent storage.
If branch deletion fails, the snapshot still expires and the branch remains. A checkout retired because its Git metadata is missing keeps its branch
and registry recovery ownership while source files remain, even after the normal
snapshot retention period.

Exact-state retirement requires a full, non-sparse checkout with Git file refs
and supported Git index extensions. Index files must be regular files, and a
split-index dependency must match the checksum in its filename. Invalid metadata
preserves the checkout. Retirement holds native Git index and ref locks while
revalidating its index, refs, files, and authority before archival finalization.
A validation failure moves the complete checkout back when its original path is
still available. Neither move overwrites a recreated source path.

Restore normally moves the retained original checkout back, preserving its index,
metadata, ignored caches, and even workfile writes made through old handles after
capture. If its HEAD or index changed, restore refuses and preserves both recovery
sources. If the retained checkout and its registration are both unavailable,
restore instead materializes the immutable snapshot directly from Git objects,
without filters, line-ending conversion, or working-tree encoding. That fallback
restores only the snapshot's eligible ignored files, not unrelated caches. Both
routes restore detached HEAD without replacing the recorded branch. If restore
is interrupted after its native move, retry restore: it recognizes only the
captured original directory incarnation at the live path and never adopts a
recreated replacement directory.

Object-only restoration also keeps a versioned native Git recovery receipt for
the newly allocated directory incarnation. It publishes complete files and the
original index atomically while native Git locks exclude staging and HEAD
writers through registry finalization. If the Git metadata directory changes
during publication, restore refuses and preserves the recovery snapshot.
Retry the same restore command after an
interruption; it resumes only that receipt-owned directory and preserves changed
or replacement sources. Publishing the exact index is the restoration commit
point: a retry after that point preserves subsequent workfile edits and only
finishes registry cleanup. The receipt is cleared after successful finalization.
A retry after interrupted snapshot expiration can finish the expired registry
entry without guessing the identity of an unknown retained directory.

Snapshots use `refs/openclaw/snapshots/exact-v1/<id>` and the existing 30-day
retention owner. Keep repository objects, retained recovery checkout, and the
shared-state database together. Use a runtime supporting this option; older
restore implementations cannot preserve the extra index state. Ordinary
snapshots retain their existing behavior.

If the native archival move completes but registry finalization is interrupted,
reconcile and restore with the original request:

```bash
openclaw worktrees restore <id> --recover-exact-state /path/to/retirement.json --json
```

Recovery requires the matching completed capture and unchanged owner and recorded
branch. Recovery holds the existing removal claim while the registry still shows
a live row, rejecting active runs and new run admission until it settles. A retry
recognizes the captured original directory already moved back; it never adopts an
unknown occupied path. An inconsistent source/registration preserves all recovery
material and refuses to overwrite it. Listing and garbage collection
do not infer completed retirement from the missing original path. Preserve
unfinished source and recovery for inspection; do not force another removal,
reset the index, reattach HEAD, or prune the registration.

## CLI

Human-readable worktree reports escape control characters in displayed values. The records and paths returned by `--json` are unchanged.

Worktree CLI mutations use the authenticated Gateway that owns the selected local
state directory when one is running. This includes creation, ordinary, lossless
and exact-state removal, restoration, garbage collection, interrupted-removal
recovery, and snapshot retirement. The route requires `operator.admin`, preserves
source profiles and repository setup, and never redirects local paths to a
configured remote Gateway. Creation binds the captured repository directory;
every mutation binds the request to the current owner's incarnation.

While a Gateway owns the local state, `worktrees list` inspects the registry through
a read-only worker and leaves its rows unchanged. Missing checkouts appear as
retirement candidates in the table and as IDs in `retirementCandidates` with
`--json`; these observations do not authorize deletion. Offline listing retains
exclusive state ownership because it can retire missing checkouts.
Reconciliation waits for each checkout's mutation
lease and rereads its registry record and path before recording retirement, so a
checkout restored while the listing waits remains active.

Each operation requires its own supported parameter and result contract. A Gateway
that supports routed creation can still lack routed removal or recovery. A changed
owner, missing capability, authentication failure, or uncertain reply never triggers
local mutation. Upgrade an older Gateway or stop it through its service owner and
retry offline. After an uncertain reply, inspect `worktrees list --json`, the source
repository, and any reported recovery paths before retrying. Exact-state JSON files
are validated by the CLI and sent as request data, not as client-local filenames.

Offline mutation holds exclusive state-directory lifecycle ownership through Git
work, database settlement, and cleanup, including interruption. A Gateway starting
during that operation waits or reports ownership contention. SDK workspace and
worktree capabilities retain their existing ownership boundaries; this does not
exclude arbitrary direct writers or a different state root sharing external files.
The updater and Doctor retain their existing owners and do not require this routing
capability to upgrade an older installation. No schema or configuration migration
is required.

The [local state owner contract](/gateway/protocol/versioning#local-state-owner-routing)
lists each required capability, refusal state, and retained writer boundary.

```bash
openclaw worktrees list [--json]
openclaw worktrees create <repo-root> [--name <name>] [--base-ref <ref>] [--source-profile <name>]... [--json]
openclaw worktrees remove <id> [--force | --if-lossless | --exact-state <file>] [--retry-preserved] [--json]
openclaw worktrees restore <id> [--recover-exact-state <file>] [--json]
openclaw worktrees gc [--retry-deferred] [--json]
openclaw worktrees gc --job <id> [--json]
openclaw worktrees recover-removal <id> --snapshot <oid> [--json]
openclaw worktrees retire-snapshot <id> --expected-ref <ref> --expected-oid <oid> --removed-at <milliseconds> --retained-ref <ref> --retained-oid <oid> [--json]
```

In the Control UI, **Sessions → Worktrees** lets you create, remove, restore, and clean up worktrees. Each row shows the repository name; expand it to see the full path, branch, owner (session, Workboard, or manual), and last activity. A session owner links to its conversation and shows the conversation’s name, or **Session** when no name is available. Names can load after the list without delaying worktree actions. If removing a worktree fails to save a snapshot, you can retry with force.

In **Worktrees → New worktree**, choose a repository from existing managed-worktree records or enter another path. **Base branch** offers discovered branches and custom branch, tag, or commit references. Changing repositories clears the previous branch selection and its suggestions; choosing either field does not create a checkout until you click **Create**.

Choose **Automatic base** to fetch and use the remote default branch, or the primary checkout's current `HEAD` commit when no `origin` remote is configured. Branch suggestions do not select a base; choosing or entering a branch or commit uses that exact ref without fetching. Clearing the field restores automatic selection. Automatic selection also fast-forwards a clean, strictly older local default branch. For repositories with `origin`, failed fetches use the cached remote default with a warning; unavailable remote defaults require repairing `origin` or choosing an explicit ref.

`worktrees list --json` includes optional `cleanup` metadata for a recorded removal
failure: `state` is `preserved` (automatic retries stopped) or `retrying` (retry
scheduled), `reason` explains the refusal, `attempts` counts failed attempts, and
`nextAttemptAt` is Unix milliseconds or `null` for terminal preservation. An absent
`cleanup` means no current removal retry receipt. Automated sweeps can skip rows
where `cleanup.state === "preserved"`.

Removing a preserved worktree exits with code 1 immediately, without snapshot or
object hydration work. JSON output is `{ "removed": false, "preserved": { ... } }`,
where `preserved` carries the same metadata as the list's `cleanup`. After repairing
the cause, run `openclaw worktrees remove <id> --retry-preserved` to explicitly retry.
The flag also works with `--force` or `--exact-state`, but not `--if-lossless`.
It does not bypass preservation checks or authorize deleting unpreserved content.
`gc --retry-deferred` remains the explicit retry for a cleanup sweep.
On the Worktrees page, **Cleanup stopped** shows why the checkout was kept. After repairing the cause, select **Retry cleanup** and confirm to try again with snapshot safety enabled. If cleanup will retry automatically, the row shows the earliest retry time instead.

`--if-lossless --json` reports `removed` and any `cleanup` outcome. `--owner-terminal-before` returns this attempt’s outcome and any caller-only retention `reason`, even when newer owner activity prevents saving the outcome. Retention means `removed: false`. Gateway `worktrees.remove` preserves these results with `ifLossless: true` and `ownerCleanup: { terminalBefore: <ms> }`. Cancellation or failure cannot confirm deletion. Reconcile unknown outcomes or incomplete-removal markers before retrying.

With a running local Gateway, `openclaw worktrees gc` queues background cleanup and prints its receipt plus a command to inspect progress:

```bash
openclaw worktrees gc
openclaw worktrees gc --job <id>
```

`--json` prints the receipt, including the job state and current cleanup summary. Polling observes the job without starting another pass. Enqueue requests made while a job is queued or running return that same job; only the latest job is retained, and restarting the Gateway discards its receipt. To force reinspection of unchanged deferred checkouts, start a new job with `--retry-deferred` after any current job finishes.

Ordinary GC also removes orphaned local `openclaw/*` branches in repositories
recorded by the worktree registry or pending creation. It preserves branches
attached to any Git worktree, referenced by a live or retained registry record, or
reserved by pending creation. Recovery refs without a matching registry record
preserve all branch candidates in that repository. Other local branches and
remote-tracking refs are outside this cleanup's scope.

Cleanup holds the existing allocation lease and revalidates its live authority
immediately before each native Git deletion. Successful deletions and failures appear
in the worktree log; a failed branch is retried on a later pass while its repository has records.
No new persisted cleanup flag is required: existing recovery records protect their
branches until their recovery obligations expire. Repositories with no remaining
registry or pending records are not discovered by this sweep.

For partial clones, `openclaw worktrees gc --retry-deferred` also checks the
objects needed by all Git-registered worktree indexes and current HEAD trees
during repository maintenance.
It fetches missing objects from the existing promisor remote in bounded batches,
preserving staged and working files. Historical commits remain filtered, and
ordinary background maintenance does not fetch. Repair has a five-minute budget
and a 4,096-object limit per pass; completed fetches survive interruption.
Each checkout is inspected separately. The shared state database records the
last attempted checkout, so the next explicit retry starts with its successor
even after a Gateway restart. A slow or unreadable checkout cannot keep later
linked indexes from being repaired. This position only schedules work; it never
certifies object availability or permits checkout removal. Failed checkouts are
revisited on later sweeps, and a completed sweep clears the position.
If repair cannot finish, maintenance logs a warning. Restore remote access and
run the command again to continue. A checkout whose own inventory exceeds the
budget still needs repository repair; locally created objects unavailable from
the remote require recovery from another copy.

Gateway Git inspections also use only locally available objects. In partial
clones, missing objects can leave optional checkout, branch, or diff facts
unavailable instead of downloading packs during a read. Explicit fetches,
checkout preparation, and requested object repair retain their transfer behavior.

UI preferences and other unrelated configuration writes do not interrupt cleanup.
Changes to cleanup inputs, such as the worktree root or capacity, agent workspaces,
session storage or ownership, and sandbox mode, cancel the current job before its
next mutation. Start a new job to use the updated settings.

Without a running local Gateway, `openclaw worktrees gc` runs cleanup to completion under exclusive local state ownership and returns the completed summary. Offline mode cannot poll Gateway jobs with `--job`. The CLI includes partial results and recovery locations in its output and exits nonzero for partial cleanup.

An empty or offline `--job` selector and an unreadable exact-state request report
their specific input error and exit with code 1 before cleanup or removal.

## Gateway methods

| Method                     | Purpose                                                                                |
| -------------------------- | -------------------------------------------------------------------------------------- |
| `worktrees.list`           | List active and restorable worktree records.                                           |
| `worktrees.sessionOwners`  | Resolve titles and preferred chat or dashboard views for up to 128 exact session keys. |
| `worktrees.branches`       | List local and remote branches of a repository for base-ref pickers.                   |
| `worktrees.create`         | Create or reuse a named managed worktree.                                              |
| `worktrees.remove`         | Snapshot and remove a worktree. Forced removals report `snapshotError`.                |
| `worktrees.restore`        | Restore a snapshot, or a fresh recorded branch/base when no snapshot exists.           |
| `worktrees.gc`             | Queue cleanup and read progress.                                                       |
| `worktrees.recoverRemoval` | Complete an interrupted removal from the exact pending snapshot.                       |
| `worktrees.retireSnapshot` | Retire one redundant snapshot with exact retained-source guards.                       |

`worktrees.list` requires `operator.write` because it returns every session's worktree paths, repository roots, and branches. `worktrees.sessionOwners` also requires `operator.write`, omits incognito sessions, and returns only sessions the caller can read. `worktrees.create` and `worktrees.branches` require `operator.write` for configured agent workspaces and registered projects; arbitrary host paths still require `operator.admin`. All creation disables repository Git hooks; write-scoped creation also skips `.openclaw/worktree-setup.sh`. Removing and garbage-collecting worktrees remain admin-only. Restoring is admin-only, except that a caller with `operator.sessions.write` may restore the worktree of a conversation they started. Branch listing reads existing refs only and never fetches. Unchanged inventories are reused after checking checkout, ref, configuration, and object-storage metadata, including repositories with large pack directories; changed metadata refreshes the inventory. Remote-only branches come back remote-qualified (`origin/feature-a`) so every returned name resolves as a base ref. New Session can also request a typed repository status from this method; a plain directory or unavailable checkout returns no branches instead of forcing the UI to infer Git capability from an error string.

Owner-routed requests require `operator.admin` and the corresponding
[capability](/gateway/protocol/versioning#local-state-owner-routing). Their wire
fields and results are:

| Method                     | Request beyond `expectedOwnerId`                                                                                            | Result                                                                                                                                              |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worktrees.create`         | `repoRoot`; optional `name`, `baseRef`, `profiles`, `expectedRepoIdentity`                                                  | Full worktree record, including any `gcProtection`. The CLI captures the physical repository identity before dispatch.                              |
| `worktrees.remove`         | `id`; optional `retryPreserved` (incompatible with `ifLossless`); mutually exclusive `force`, `ifLossless`, or `exactState` | `removed`, optional `snapshotRef`, `snapshotError`, `recoveryPath`, `recoveryRetainedUntil`, lossless `cleanup`, and terminal `preserved` metadata. |
| `worktrees.restore`        | `id`; optional `recoverExactState`                                                                                          | Full restored worktree record.                                                                                                                      |
| `worktrees.gc`             | Optional `jobId` to poll; `retryDeferred: true` when queuing                                                                | Job receipt.                                                                                                                                        |
| `worktrees.recoverRemoval` | `id`, `snapshot` (the expected pending snapshot OID)                                                                        | `removed: true`, optional `snapshotRef`.                                                                                                            |
| `worktrees.retireSnapshot` | `id`, `expectedSnapshotRef`, `expectedSnapshotOid`, `expectedRemovedAt`, `retainedSourceRef`, `expectedRetainedSourceOid`   | `retired: true`, `id`.                                                                                                                              |

`exactState` and `recoverExactState` carry the validated JSON object, not a file
path: `ownerKind` (`manual`, `session`, or `workboard`), optional `ownerId`,
`createdAt`, `lastActiveAt`, `head`, `branchHead`, and `indexSha256`. Snapshot and
head OIDs accept 40 or 64 lowercase hexadecimal characters; `indexSha256` is 64.
Snapshot retirement also requires an exact removal timestamp and a retained ref
under `refs/heads/` or `refs/remotes/`.

`worktrees.gc` returns immediately with `jobId`, `state` (`queued`, `running`,
`completed`, or `failed`), `startedAt` and `completedAt` (Unix milliseconds or
`null`), and `error` (a failure message or `null`). The same object carries the
cleanup summary: `removed`, `orphansDeleted`, `orphansRetired`,
`retiredCheckoutPaths`, `snapshotsPruned`, `outcome`, `issues`, `issueCount`,
`protectedCount`, `protectionReasons`, `evictions`, `idleSkips`, `removalPressure`, and `limitsSatisfied`. While queued or
running, those fields describe progress so far; inspect `state` to determine
whether the job finished. `outcome` describes cleanup results (`completed`,
`deferred`, or `partial`), not whether background work is still running.

When cleanup fails, `failedCount` counts all failures. If present,
`failuresByStage` breaks that total down by cleanup stage, including failures
beyond the 64 details in `issues`. A stage can fail more than once.
During template cleanup, the job reports each failed removal before it
starts the next template.

During repository housekeeping, `gitMaintenance` names the current or last
`repoRoot` and `stage` (`packs`, `objects`, `maintenance`, `completed`,
`suspended`, or `throttled`). It includes `packsBefore` once inventory is ready
and `packsAfter` when that repository's bounded pass finishes. `packsRemoved`
accumulates completed pack reductions across the job. These counts are separate
from checkout eligibility and removal counts. Maintenance failures appear in
`issues` with stage `git-maintenance`; a running job's initial `outcome` is not
proof of completion.

Poll with `worktrees.gc` and `{ jobId: "<id>" }`. A missing or replaced job returns
an error; only the latest job remains available. Omitting `jobId` queues a new job
or returns the currently queued/running one. `retryDeferred: true` requests fresh
inspection when starting a new job; it does not restart an in-flight job.

Old RPC clients that omit `expectedOwnerId` retain the public record without
`gcProtection`, the original removal fields (`removed`, `snapshotRef`,
`snapshotError`), plus terminal `preserved` metadata. For those clients, a snapshot failure returns `removed: false`
and `snapshotError`. Owner-routed removal instead reports a snapshot failure as
an error. Garbage collection uses the background receipt for **all** clients,
including clients that omit `expectedOwnerId`; it no longer holds a request until
cleanup completes. Clients that relied on the completed-GC response must poll
`jobId` and check `state`. Recovery and retirement methods always require the owner
field. A partial or lost result is not permission to replay the mutation.

## Workboard workspaces

The bundled [Workboard plugin](/plugins/workboard) can materialize a card workspace as a managed worktree:

```json
{
  "kind": "worktree",
  "path": "/absolute/path/to/source-checkout",
  "branch": "main"
}
```

`path` identifies the source git checkout. `branch` is optional and becomes the base ref. For a full-host caller, Workboard creates or reuses `wb-<card-id>`, runs the subagent with the managed checkout as its working directory, and writes the resolved path and branch back to the card. Gateway clients need `operator.admin` for full-host materialization. On run end, Workboard removes the checkout only when it is provably lossless; dirty work or unpushed commits remain available.

A card reuses its retained checkout across dispatches, including its original base
ref and local work. If you re-specify the card with a different explicit base ref
while that checkout still exists, dispatch reports the mismatch before starting a
worker and preserves the checkout. It does not reset or rebase existing work, even
when the checkout is clean. Use the original base ref to continue that work, or
create a new card to start from a different base. Reusing the same ref, or omitting
it, does not refresh the checkout when a branch name advances.

For a workspace-bound caller, `path` and the repository root must exactly match the target agent workspace. Workboard then runs directly in that directory and records a directory workspace instead of host-materializing a managed worktree. The target must use a writable, non-shared Docker sandbox for the same workspace, its live container hash must match the requested mounts and policy, and it must not expose elevated execution, host control, host-wide sessions, persisted host/node execution, or unclassified plugin and MCP tools. If the target policy or live container is broader, dispatch leaves the card unclaimed and reports the incompatible state.

## Shared clone history

Managed project preparation, clone reuse, and refresh warn when the base has
shallow history and continue without automatic repair. The same condition is
visible in `openclaw doctor`. Run `openclaw doctor --fix` during a maintenance
window: fetching full history retains `blob:none` and existing objects, but can
take minutes while holding the project checkout lifecycle lease. Ordinary
preparation never starts that repair. Operator-registered repositories keep
their own history policy.

Doctor fetches the registry's recorded repository URL through the same isolated
transport as managed refresh, ignoring checkout `origin`, URL rewrites, and
credential helpers. It has no admitted Control UI/Gateway credential context and
does not borrow tokens from configuration or the environment. Authentication
failure leaves history shallow and reports that the operator must use an approved
authenticated unshallow under the checkout lifecycle lease. Git cannot prompt;
the explicit maintenance fetch has a 30-minute timeout. The shallow boundary is
removed only after complete history arrives, with Git's shallow lock held for
the maintenance operation. A shallow upstream leaves the original boundary intact.

Linked worktrees share the base's shallow boundary. Do not run `git fetch` or
`git pull` with `--depth`, `--shallow-since`, or `--shallow-exclude` in a managed
base or its linked worktrees. Fetch the required ref without a depth limit;
Git retains the configured blob filter. Git has no repository setting that
prevents an explicit depth fetch, so an already-running agent can still make
the shared clone shallow until an operator repairs it.

## Related

- [Workboard plugin](/plugins/workboard) — cards that materialize a managed worktree
- [Configuration reference](/gateway/config-runtime#worktreeroot) — where `worktreeRoot` is set
