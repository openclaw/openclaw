---
doc-schema-version: 1
summary: "Dispatch, workspace reconciliation, moves, stop and reclaim, recovery, and what survives a dead machine"
title: "Cloud session lifecycle and durability"
read_when: "You are moving, stopping, or recovering a placed session, or you need to know what survives a lost machine."
---

Dispatch a session to a worker, synchronize its workspace, and move, stop, or recover it. The Gateway retains the conversation and accepted workspace results even when a worker machine is lost.

If a disposable cloud worker disconnects during Stop, OpenClaw waits up to 45 seconds for its node to reconnect. One provider inspection can end that wait sooner if the lease is gone. If the node stays offline, OpenClaw retires the lease even when inspection still reports it active.

The conversation and saved workspace stay intact, and staged results remain available for recovery. Send another message to continue from the last saved workspace. Paired devices and retained disks keep their existing recovery requirements.

## Retained-disk lifecycle integration

Repository-only cloud profiles may opt in with
[`workspaceDurability.mode: "retained-disk"`](/gateway/config-cloud-workers#repository-workspace-durability)
and a finite compute window. Mirroring remains the default. The selected allocation
commits its policy before provisioning, hydrates its pinned source and any accepted
checkpoint once, then atomically publishes active placement and exact disk authority.
It does not consume fixed-lease prepared reserves or adopt a new Crabbox release.

Ordinary turns keep their files and private Git state on that disk. Result acceptance,
tool settlement, transcript ownership, and claim release remain durable, but the
Gateway does not capture/upload a workspace checkpoint after every turn. Explicit
publication and Move still capture fresh immutable exports. The first hydration
checkpoint is only initialization history, never a current recovery fallback.

Acquisition policy is committed before allocation. Each lifecycle operation records
its ID, action, and expected provider claim revision before effects. Restart and
lost-reply recovery keep that operation and resource; uncertain observations never
authorize deletion or replacement. For a disk-bound repository, use **Move to Gateway**
for the fresh export and confirmed exact-resource retirement. Unsupported Stop,
archive/delete cleanup, and other Move targets refuse before draining the disk.
Retained compute closes through its finite window owner, not legacy idle reclaim.

Compute windows are finite and never renewed by activity. Maintenance may close
expired compute, but new compute requires an explicit authorized wake. New execution
admission rejects expired or unfinished windows; accepted transcript/result
settlement keeps its existing owner. The internal **ensureRetainedRunning** operation
checks resource identity, environment epoch, and current caller authority, waits for
the original enrolled node, and verifies runtime admission through the existing
supervisor and bundle installer. Provider resume alone is not usable readiness.
If initial provisioning stopped after recording the resource receipt but before
node enrollment, retry the original creation request with the same idempotency key
and retention policy. The fresh request revalidates caller and source authority,
recovers compute against the same receipt and operation, and resumes normal
provisioning admission. Background reconciliation cannot reopen that window.
Pending provider readiness is polled without starting or renewing compute; closed
windows still require explicit recovery.

Crabbox checks Linux Azure Sandbox retention capabilities, owner binding, policy,
window, and independent lifecycle readback. One unavailable provider cannot prevent
unrelated environments from recovering. Cold-boot reconnect requires a separately
qualified node/controller release; Crabbox 0.80.0 capability metadata is not that proof.

Shared-state schema 39 adds nullable lifecycle custody after disk-authority schema 38.
Older environments remain unretained. Package-only downgrade is refused; restore the
matching pre-upgrade backup and binary only after settling retained operations and cleanup.

On Gateway restart, local workspace recovery journals settle before readiness.
Remote provider reconciliation and Git publication recovery run in the background,
so an unavailable cloud provider does not block the Gateway from becoming ready.
Restart recovery may interrupt only placement turn claims captured before startup;
newly admitted or replaced claims keep their live execution ownership. Gateway
shutdown drains accepted recovery work before stopping the environment service.
Gateway readiness does not imply that every retained worker is ready to execute.
When a worker reconnects, the Gateway retries pending workspace recovery for that
worker without waiting for the next periodic sweep. If the connection drops during
final workspace verification, OpenClaw drains outstanding work and releases the old
workspace lock before recovery verifies the result again. A new message can run once
the interrupted turn's files are settled; reconnecting does not replay the old turn.
Stop also retries a result already handed to recovery before waiting for its turn
to end. If recovery remains blocked, Stop reports that error and preserves the saved result.

## Dispatch a session

`sessions.dispatch` rejects a busy session without interrupting its active work. Wait for the current turn to finish, then retry. For an idle session, dispatch closes local turn admission, validates the workspace source, provisions the lease for the selected execution mode, and runs setup. With project warm images enabled, it prepares the committed checkout and node runtime and captures any needed image before enrollment. It then enrolls the node, installs the required pinned Gateway bundle, applies the session workspace, and returns once the placement reaches `active` ownership. Gateway-source inventory validation happens before provider allocation. Repository-only inventory is captured on the enrolled node after fetching the pinned source; either path reports actionable size or entry limits. Budget several minutes for the first cloud dispatch, including capture when needed; later dispatches can reuse the image, project seed, and runtime installs. After that, talk to the session as usual. OpenClaw turns route to the worker process; Codex native operations run on the authorized cloud node, paired device, or supported SSH-backed provider.

Gateway workspace preflight has a ten-minute budget covering both Git enumeration and file inspection. Stop cancels that preparation before allocating a worker; already-started filesystem operations settle before temporary inventory files are removed.

Starting a cloud session in the Control UI shows your submitted prompt immediately and keeps it visible while the worker starts. Provisioning and workspace preparation appear beneath it in the chat. Once dispatch records its destination, the Gateway durably queues your prompt before acknowledging it. The turn waits for active placement. You can keep typing and use **Stop** to cancel the queued turn while the device starts. Provider-reported allocation, boot, repository preparation, enrollment, runtime startup, and snapshot saving appear in the conversation when observed.

Queued input also waits while a prepared device is claimed or refreshed. If setup fails, the turn reports that setup error. **Retry** starts a fresh elapsed timer and keeps the original prompt timestamp. Reconnecting to the same attempt keeps its elapsed timer.

Once a dedicated cloud device is active, turn admission reuses the provider confirmation recorded during provisioning or reconciliation. New turns don't wait for another provider inspection or an ongoing maintenance inspection. After a Gateway restart, admission needs a new confirmation. If that inspection times out, check provider connectivity, then retry your message. Background reconciliation still detects lost leases and stops their execution authority.

Session lifecycle admission refreshes its maintenance inventory once if another session's worker placement changes during preparation. A change to the admitting session's placement, or another inventory change during the retry, still rejects admission. This requires only a Gateway update and changes no stored data or worker protocol.

## Update the Gateway and worker runtime

Gateway updates retain an attached cloud machine and install the new worker bundle in place. The Gateway stops the old worker and revokes its credential before admitting the new build. The machine's workspace, installed packages, and desktop remain available. Failed installation retains the lease for recovery rather than allocating a replacement. The node must support the current bundle installer and reconnect before recovery can finish. Node bundle cleanup keeps the Gateway's current build until every live environment on that node has recorded it, so cleanup that runs while provisioning or an in-place update is finishing cannot remove the bundle the next turn launches.

Node cleanup prepares placement inventory in a database worker. Dispatch and result authorization reuse the selected sessions' prepared placement facts; a placement change revokes those facts immediately, so stale cleanup waits for the next retention publication. This requires only a Gateway update and changes no stored data or worker protocol.

Workspace retention reuses an installed worker-bundle status for the current node connection and target bundle. A reconnect, changed target, or missing bundle status requires inspection again. This avoids rewalking an unchanged, content-addressed bundle during cleanup; explicit bundle inspection and installation still validate its contents. Workspace verification still gates acceptance and the next turn.

Capacity-only updates do not start workspace or worker-bundle cleanup. Cleanup still runs when a node becomes available, after placement activation, and during normal periodic reconciliation.

When OpenClaw stops a worker execution for runtime refresh or Gateway shutdown, its native workspace commands must finish cleanup before fresh commands reuse the retained workspace. Failed cleanup keeps admission closed until recovery succeeds; a queued command from the stopped execution cannot resume with the new one.

After a Gateway update, background reconciliation starts installing the new runtime on reconnected paired hosts with retained sessions, normally within about a minute of reconnect. Gateway logs record the start, progress every 30 seconds, interruptions with a reason, and completion; use them to follow this background install, because session RPCs such as `sessions.describe` and `sessions.list` can wait until the reconciliation pass finishes. When a first dispatch or a submitted turn performs the install, its progress also appears as `workerRuntimeInstall` in provisioning and active session placements and in the Control UI chat notice. While a first dispatch performs the install, stuck-session diagnostics report `worker:runtime_install` as bytes flow.

If a submitted turn encounters the old build before execution starts, OpenClaw releases that unstarted claim, refreshes the runtime, and retries admission once with fresh authority. This also retries an earlier failed update, so a reconnected worker can handle the submission without waiting for periodic recovery. The session and original submission stay intact. Work already handed to a worker is never replayed through this admission retry.

If the node is still reconnecting after a Gateway restart or update, that same submission waits for its current node connection before retrying admission. A current worker build reconnects without a runtime refresh. The wait uses the existing two-minute worker admission window, capped by the turn's configured timeout. Stop, a replaced session or placement, and another Gateway restart cancel the wait. An incompatible node runtime still reports that it needs an update.

For an exclusively attached, dedicated Linux Crabbox worker with saved runtime identity, admission can restart the same enrolled node process before waiting for reconnect. The provider verifies the existing lease, runtime, device identity, and process receipt; a live process is left to reconnect on its own. Recovery reuses the saved node configuration and paired credential. It does not allocate, download a runtime, pair again, run setup, change repository files, or replay interrupted work. Missing or changed identity and uncertain process ownership refuse restart while retaining the machine and workspace. Other providers, desktop workers, and environments without saved runtime identity retain reconnect-only behavior. This requires a retained node runtime that supports exact-device resume; older runtimes need an operator restart or normal node update, not automatic replacement.

A message that arrives while the Gateway is installing an updated worker runtime on its machine waits for that installation before admission instead of interrupting it. Bytes still transferring to the node keep the turn alive; Stop, the turn's timeout, or a Gateway restart cancels the wait. After installation, the turn runs on the updated runtime; a failed update follows the existing pending-update recovery.

Graceful Gateway stop and restart mark running root sessions and abort active
worker turns promptly. They do not preserve execution claims for startup replay.
In-flight provisioning is cancelled and its resources released; the resumed root
turn can request provisioning again if needed.

Resource and file integrity remain separate responsibilities. Recorded leases,
staged workspace results, move journals, and orphan cleanup remain durable. Their
owners can finish reconciliation or release resources without restarting an agent
turn. The next admitted input uses fresh authority and does not mechanically replay
an interrupted tool call. Explicit Stop, Move, and failed-provider cleanup keep
their normal teardown behavior.

## Synchronize workspace files

Workspace inspection and hashing run off the main thread; the host retains
workspace mutations and acceptance authority. Cancellation waits for outstanding
work before cleanup. See [workspace computation](https://github.com/openclaw/openclaw/blob/main/contributing/reference/test/performance.md#workspace-computation)
for implementation and benchmarking details.

Workspace manifest downloads use gzip when the node supports it and remain compatible with uncompressed transfers. Both the compressed response and its decoded manifest stay within the 64 MiB safety limit; the node verifies the decoded manifest before changing the workspace.

For a Gateway-source worktree, OpenClaw sends a fresh eligible inventory at dispatch. Files created only on the Gateway afterward remain local until explicitly staged with `git add`. Before the next worker turn executes, reconciliation admits those staged paths, preserves independent worker edits, and retains conflicting worker bytes for inspection. Completed turns also reconcile workspace changes. Unstaged new inputs require a fresh dispatch.

Each dispatch chooses which ignored files to send from the session worktree's current `.gitignore` and `.worktreeinclude`. That includes changes a worker made to those files and synced back, which take effect at the next dispatch, such as the one after a reclaim. Keep secrets such as `.env` outside the session worktree: ignore rules alone do not keep a file there private, because a changed `.gitignore` or `.worktreeinclude` can make it eligible.

Git-backed worker captures use Git's standard ignore rules (`.gitignore`,
`.git/info/exclude`, and global excludes). Tracked files, marker-authenticated
staged inputs, explicit `.worktreeinclude` inputs, and exact previously captured
paths remain eligible. Result capture also retains ordinary `.artifacts/` reports
and screenshots referenced by saved messages, even when ignored. Other unselected
ignored files stay worker-local, including new `dist/` and `.cache/openclaw-bun/`
outputs. Initial source admission and prepared-project completion verification
use Git eligibility, even when reusing prior captures. The declared disposable
runtime and build-cache roots remain excluded. Plain workspaces retain their
filesystem capture policy. Local managed sandboxes retain their broader authored
file custody; see [workspace access](/gateway/sandboxing/workspace-access).

### Deliver skills to the worker

Remote-exec skill bundles are private, read-only turn inputs inside the execution workspace. Transfer groups their files into bounded batches to avoid a separate network round trip for every small file. They are ignored by ordinary Git staging and excluded from workspace synchronization and reconciliation. Normal turn cleanup removes them; cleanup failures are reported. Before preparing the next turn, OpenClaw removes leftover private skill copies from that workspace, including copies whose initialization response was lost. This also runs when the new turn selects no skills. Recovery preserves attachments and unrelated directories, and a cleanup failure stops preparation with retry guidance.

The skill catalog and explicit skill references point to the current turn's worker copy. Instructions and relative scripts use that same location; edits to the Gateway source apply to later turns.

File-backed skills may use file symlinks such as `CLAUDE.md` pointing to `AGENTS.md`. Worker delivery copies the target's exact bytes and executable flag into a regular file at the alias path. Targets must stay inside the same skill and belong to its included files; links into excluded Git or dependency trees, directory links, broken links, and cycles are rejected.

Worker delivery accepts package-manager hardlinks in bundled skills, bundled-plugin skill trees, and the Nix store in Nix mode. Other file-backed skill trees reject hardlinks. Managed skill library imports and published revisions remain link-free.

Disconnected workers have no cleanup deadline. Nodes also reclaim copies when the authoritative retention snapshot releases their workspace generation, including after restart; SSH-backed copies follow workspace/provider teardown. Restarting a node alone does not delete a retained generation. Skill-copy paths last only for their turn, so background commands must not depend on them remaining available afterward.

### Accept a completed turn

Worker-turn replies are delivered as soon as the worker is terminal and its final assistant message is durable on the Gateway. Chat final events and `agent.wait` completion mean the reply is done; workspace reconciliation continues in the background under the existing pending-result fence and turn claim. The next turn still waits for reconciliation. Use the existing session placement state to follow workspace settlement.

For Gateway-source workspaces on nodes, local journal recovery runs alongside the remote snapshot upload. Both remain bound to the current result claim and settle before uploaded staging is consumed or cleaned up. Final verification still checks the remote workspace first, then the local workspace, so local edits made during the remote check are detected before acceptance.

When both node and Gateway workspaces still match the accepted base, reconciliation
skips applying files. It verifies both after the final quiescence renewal, rechecks
the live owner before acceptance, and preserves result refs for restart recovery.
A change on either side uses the full reconciliation path, including conflict handling.

If the final check fails after worker files have been applied, the Gateway can
finish acceptance on retry when the worker and the managed worktree still match
the applied result. It verifies both again without undoing the files.

Completed cloud turns preserve eligible, size-bounded workspace files before the turn claim is released. Repository-only sessions accept a cumulative immutable checkpoint in the Gateway's bare artifact repository. Gateway-source sessions apply those changes to their managed worktree. Worker-turn uses its terminal worker event to create the durable pending-result fence. Remote-exec waits for workspace quiescence and enters the same reconciliation flow after the local Codex attempt. Before applying the result, the Gateway stages complete authenticated base/current manifests plus each changed resulting blob as a Git ref under `refs/openclaw/worker-results/`; deletions are represented by the manifests and need no blob. This keeps the cloud delta recoverable even if the Gateway stops during the apply without duplicating unchanged baseline content. Workspace results use Git file semantics: regular files, executable bits, symlinks, additions, changes, and deletions are retained, while empty directories and other directory modes are not. Gateway-source changes remain in the managed worktree for normal review and commit; repository-only changes remain on the node and in the accepted checkpoint.

At the checkout root, `.cache/vitest/`, `.cache/openclaw/bun/`, `.cache/ms-playwright/`, `.local/share/pnpm/store/`, and `artifacts/task-environment/local/share/pnpm/store/` are derived caches, `.artifacts/vitest-workers/` contains generated compiler outputs, and `.artifacts/dist-artifacts.lock/` contains runtime ownership files. Workspace capture, transfer, and reconciliation exclude these exact roots. Recovery applies the same rule to previously retained results without changing their authenticated receipts. Other files under `.cache/`, `.local/`, `.artifacts/`, and `artifacts/`, nested paths, and explicit staged inputs remain subject to the normal workspace eligibility and size limits; genuine concurrent source edits still produce conflicts.

### Retain idle workers

OpenClaw worker-turn sessions may keep a settled worker process idle for up to
two minutes, with at most two idle workers per node. Follow-up turns reuse the
loaded runtime with fresh turn authority; placement activation does not start a
worker. Idle workers inherit the existing background-retention reconciliation
contract: the process stays alive in both process and container mode, and the
capture/renew/verify manifest fences detect concurrent workspace changes.
Turn connections and temporary profiles are disposed before idle readiness.
Idle workers are evictable for capacity, updates, and disconnect cleanup;
background commands are not. See [node session hosting](/nodes/session-hosting)
for compatibility and memory costs.

### Quiescence and platform compatibility

Workspace quiescence retries slow process checks within one 30-second budget. The recovery watchdog keeps unfinished processes across at most four passes, with up to seven seconds of backoff between them, so recovery has a total check and backoff budget of 127 seconds. Slow checks cannot repeatedly resume the same workers and starve the rest. Each check starts with a two-second allowance and gets more time after a timeout. Exhaustion retains the unfinished PID/start references and reason in the lease for the Gateway's next recovery attempt; check host load and `ps` availability, then retry workspace recovery. Failed reconciliation retains the recoverable workspace result and reports the reason through the normal recovery flow.

On supported Linux and Windows node hosts, the Gateway negotiates workspace quiescence and foreground process ownership together through the reconnect-scoped node inventory. The node-host workspace runtime owns the quiescence helper independently of individual commands and environment-owned preview processes. Acquisition, renewal, and release use its retained connection. Exact-nonce cleanup settles before releasing workspace protection; failed cleanup retains custody. At most one idle helper stays bound to its workspace owner for later turns, each with a fresh lease nonce. A different workspace owner or node-host shutdown joins idle helper retirement. Refreshing only the portable worker bundle does not update this native host capability.

The native Linux helper supports root-owned container sessions, including RunPod workers. Its shared-host lease uses manifest fences with an empty process scope; it never freezes or resumes other root processes. The older detached script still refuses root-owned sessions because its recovery can resume recorded processes. Update the node host as well as the Gateway to receive the native helper fix.

Older Gateways and node hosts retain the existing script and command route during staggered updates. macOS and Bun do not advertise the capability. Windows keeps its shared-host SQLite lease and manifest fences without freezing processes; its retained helper avoids starting a separate command for every control operation. Update and restart the Windows node host to enable this improvement. Capability selection is automatic, not an operator setting. A lease keeps its selected dialect until release, and loss of support rejects native operations before dispatch rather than silently changing ownership. This compatibility path preserves the existing platform limits; restrictive Linux hosts still need matching native host/worker support for the process-ownership repair.

Result staging and rollback preserve exact supported filenames and file bytes, independently of Git attributes and checkout encodings.

If workspace transfer ownership closes during an upload, the Gateway disconnects the uploader promptly, including while it waits for validation after sending all bytes. The cancelled upload cannot become an accepted workspace result.

For repository-only sessions, checkpoints also retain bounded worker Git deltas. Replacement workers, forks, and Gateway Move fetch the pinned base, verify and import the retained pack, and adopt the worker head when the managed branch still matches that base. Dirty files remain available for review; merge stages and partial staging are not restored. Missing, oversized, non-descending, or unverifiable history keeps the file result and records a "Cloud worker commits were not adopted" note. After a recorded cloud publication, Gateway Move continues the local branch from that verified pushed commit; worker history never overwrites a branch that moved. Review recovered conflict-marker files before continuing. When a publishable checkpoint is available, restoration marks its added files as intent-to-add, keeping added and edited contents unstaged for review. Accepted publication deletions are restored as staged index removals; any recovered file bytes remain available. Ignored recovery-only files and attachments are not enrolled for publication. If publication capture was unavailable, recovered ignored files need an explicit `git add -f` before publishing.

### Publish worker changes

For each OpenClaw `worker-turn`, the Gateway binds its effective shared GitHub identity into the worker's `exec` launches, using the same [`tools.github`](/gateway/config-tools#tools-github) selection as ordinary Gateway-host exec. When that identity is available, `gh` is authenticated and HTTPS `git push` uses the `gh auth git-credential` helper. The worker checkout carries the session-owned branch name and, for GitHub repositories, an HTTPS `origin`. The agent commits and pushes directly from the worker. At every turn start, the worker fast-forwards its checkout to the session branch on `origin` when the local branch is behind, bringing in history pushed by an earlier worker; a diverged local branch is left untouched. Before advancing, the worker checks whether incoming file paths are blocked by local files or directories, including filesystem aliases. Any file-versus-directory obstruction skips the whole fast-forward and records a warning, preserving the local branch, index, and working-tree bytes even when the blocking path is tracked and clean.

GitHub preparation starts from the authorized launch assignment, overlapping the Gateway connection and handshake. The turn waits for admission and checkout recovery before running tools. Failed startup cancels and joins preparation before removing temporary state.

For Gateway-source worktrees, Stop and reclaim also adopt worker commits when the worker history descends from the dispatch base and the Gateway's managed branch is still at that base. Reclaim fast-forwards the branch with an expected-old-value check; it never force-updates a branch that moved. Uncommitted changes on top of worker commits remain working-tree changes, and unrelated staged changes are preserved. If the worker history diverged, the Gateway branch moved, or staged Gateway changes conflict with worker commits, OpenClaw keeps file-content reconciliation and records a visible transcript note explaining why it did not adopt commits.

Commit transfer uses a Git pack limited to 256 MiB in workspace-result upload v2, selected only when both peers advertise support. Older workers and Gateways continue using v1 file-content reconciliation without adopting worker commits. Repository sessions report unavailable history and retain their file checkpoints. Normal turn reconciliation continues to apply file contents; Gateway-source commit adoption happens during reclaim, and repository-session adoption happens when restoring a checkpoint.

Codex `remote-exec` sessions and the Control UI **Publish PR** action use the Gateway publication broker; remote-exec agents request publication with `github_publish`. Repository-only publication uses an accepted Git-normalized checkpoint without creating a Gateway checkout. Shared or explicitly selected personal publication can use that checkpoint after Stop; personal credentials remain on the Gateway. See [Publish with your account](/concepts/user-model#publish-with-your-account).

### Resolve conflicts and queued follow-ups

Stage new Gateway files with `git add` to include them in the next worker reconciliation. During a placement, unstaged local-only files remain outside the worker workspace, including files selected by worker changes to ignore rules. The next dispatch applies the current rules, as described in [Synchronize workspace files](#synchronize-workspace-files). Creating a file on the device does not make an existing local-only Gateway file eligible. Stage that Gateway file explicitly if you want to share it.

Recovery of an already accepted result preserves its accepted workspace baseline while inspecting local conflicts. A later worker deletion of a previously synchronized Gateway file still applies after recovery; staging another Gateway file does not retroactively include it in that accepted result.

For Gateway-source worktrees, apply uses the latest accepted manifest as the merge base, initialized at dispatch and advanced after each accepted reconciliation. Cloud-only changes are applied, local-only changes stay in place, and paths changed on both sides use a three-way keep-local policy. When reconciliation finishes with conflicts, a separate transcript notice follows the final reply with the bounded path summary and staged result ref. This notice is not a new agent turn. The placement exposes the same conflict for the Control UI, and non-conflicting cloud changes remain applied. The notice includes `git show <ref>:<path>` to inspect a present cloud file and a top-level literal-pathspec `git checkout <ref> -- <path>` command to take it from any workspace directory. Run the commands in Bash or zsh (Git Bash on Windows). If inspect says the path does not exist, the cloud result deleted it; verify and remove the retained local path manually. If checkout reports a file/directory obstruction, move or remove the blocking local path and retry. If the staged ref itself is gone, treat the notice as stale and do not change the local path. Conflicted staged refs remain available after the normal turn fence is released; a later clean result clears the notice and retires the old ref, while explicit fence removal is the final cleanup boundary.

While a fenced result is still reconciling, the Control UI accepts a follow-up into durable custody and shows that it is waiting for workspace synchronization. The Gateway starts the follow-up automatically after the prior claim releases; do not resend it. If reconciliation fails after the reply, a separate transcript notice and the placement report the recovery error. The queued input stays available for the existing recovery flow. On restart, recovery discovers pending and staged results before stale-claim cleanup, completes checkpoint acceptance or local apply, and reclaims dead environments only after preserving the result. An accepted Stop result can finish cleanup after restart even when its cloud environment is already destroyed; this does not restore the old turn's live authority. For Gateway-source worktrees, the bounded SQLite rollback journal makes an interrupted filesystem apply recoverable without replaying already accepted mutations.

Each recovery attempt binds the current session store once and keeps that source for its conflict reports and result settlement. Changing session-store routing during recovery cannot redirect those writes to another store, even if both stores contain the same session ID. A missing or replaced source, session generation, or recovery owner leaves pending results, staged refs, and unfinished journals available for a later authorized recovery attempt. Archived sessions can finish retained result recovery without becoming active again.

## Move a session

Right-click an eligible session in the sidebar or Sessions page, or open its chat-header menu. Choose **Move to cloud…** for an idle local workspace or **Move session…** for an active worker. While a completed worker reply is still saving its workspace, ordinary Move is temporarily disabled with **Finalizing worker workspace**; it becomes available after settlement. The explicit, destructive offline-device recovery described below remains separate.

To continue the same session somewhere else, open the **Runs on Cloud** chip and choose **Move session…**. An operator with `operator.write` can select the Gateway or an eligible paired device; selecting a configured cloud profile requires `operator.admin`. Profiles may also offer operating systems and machine classes, with the machine list filtered to the selected system. Moving to the current profile with a different effective operating system or class replaces its worker; it is not an in-place resize, and native size overrides may take precedence over classes. The Gateway closes new admission, interrupts any active turn, reconciles the source workspace, destroys the old environment, and then activates the destination. An interrupted turn is never replayed: partial output may disappear, and you send the next turn again after the move. The exact target, including operating-system and machine overrides, and bounded errors are durable, so the Control UI shows **Moving to…** or the recovery error after a reconnect. If the Gateway restarts before the destination becomes active, request-bound authority is lost: recovery finishes safe source cleanup, marks the placement failed with a retry message, and does not provision the destination. Reconnect, then choose **Move session…** again.

If the source device disconnects during a move, the Control UI shows a failed move with reconnect guidance. Reconnect the original device to the Gateway, update OpenClaw on that device if needed, then choose **Retry move**. The retry keeps the original source and destination. The placement retains `draining` ownership until the move can finish saving the workspace and handing off the source. A failed move does not confirm local execution or release of the cloud machine.

An active paired-device placement stays `active` when its runner disconnects.
Control UI shows **Device offline** and **Waiting for device to reconnect; retry
after it returns**. Waiting is the default and keeps the remote owner and
workspace intact. Any in-flight Codex `remote-exec` attempt fails visibly, its
node exec-server and child processes are terminated, and reconnecting the same
paired device allows a fresh attempt only; the disconnected stdio session is
never resumed. **Continue on Gateway…** is explicitly destructive: after a
data-loss confirmation, it abandons the exact offline device owner and resumes
from the last Gateway-synced workspace without replay. Unsynced device files
and in-flight work may be lost. This explicit abandonment also fences an active
local Codex turn claim without waiting for an acknowledgment from the offline
node. The Gateway revokes the abandoned worker's credentials, tools, and result
authority before returning the session to local ownership. It retains the exact
old device cleanup scope until reconnection confirms physical worker shutdown;
this cleanup cannot stop or revoke a later session owner, including after a
Gateway restart. Continue on Gateway does not claim that the offline process has
already stopped. If the device is already available, use the
ordinary reconcile-first move instead.

## Stop, reclaim, or remove a session

To stop a running turn in the Control UI, use **Stop** on **Chat** or `/stop` first. Once no turn is running, choose **Stop cloud device…** from the placement chip. The Gateway performs one final workspace reconciliation before it destroys the environment. A placement already in `draining` or `reconciling` is finishing teardown; wait for its badge to become `reclaimed` before resetting or deleting the session. An environment in `draining` or `destroying` has not yet confirmed release: teardown errors remain visible, and Stop can be retried. Starting another turn after reclaim provisions a replacement worker only while its original cloud profile remains configured for the same provider; deleting that profile prevents new cloud allocation.

Stop and idle suspension retain this final-save obligation across Gateway restarts, even when capture failed before a workspace result was staged. Startup resumes reconciliation before releasing the machine. If Stop is interrupted after the placement enters `draining` but before its final-save claim is recorded, background recovery enrolls the save on the same attached worker without requiring a Gateway restart. It leaves active claims and moves with their existing owners; an offline worker waits for reconnection without replaying input or allocating a replacement. If a Gateway update changed the worker bundle, recovery stops the old process, installs the current bundle on that exact draining placement, and finishes the save and teardown without restarting a turn. Failed capture or installation retains the machine for another recovery attempt. If the machine is gone, only the last accepted workspace survives and the session records the failure, as described below.

While a replacement worker is being prepared, the turn remains queued for admission and uses the setup operation's existing timeouts. It is not treated as a stalled model turn. Chat **Stop** also cancels replacement setup; the Gateway waits for any started provisioning work to settle and clean up before releasing its ownership. A stopped or superseded turn cannot launch a replacement later when a setup wait finishes.

### Recover a failed placement

A failed placement does not always mean its worker has stopped. The sidebar, session list, and placement chip keep **Stop cloud device…** available when cleanup is still needed. Once a previously active worker is confirmed gone, send another message to continue in the same conversation. The Gateway restores its last saved workspace on the original device or cloud profile with fresh execution authority. Pending workspace results, unfinished recovery, and placement moves must settle before a replacement starts. Stop or a changed session cancels pending recovery; the interrupted turn is not replayed.

For a saved repository session, continuation can adopt a ready cloud device with the same profile, pinned source commit, and previously authorized setup recipe. OpenClaw admits the repository source again and overlays your accepted checkpoint onto that prepared workspace. Prepared dependency directories such as `node_modules` survive that overlay. If no matching prepared device can be adopted, continuation keeps the ordinary checkout and checkpoint restore path without running setup again. Excluded dependencies may then be missing.

The placement chip also offers **Restart session…** to choose **Gateway · local**, an eligible paired device, or a configured cloud profile. This choice is required when initial setup never completed or the original destination is unavailable. Local recovery restores the last accepted workspace checkpoint before enabling local turns, including creating a managed worktree for a repository-only session. Unsynced changes from a lost worker may be unavailable. The previous failure clears when restart begins; a failed restart reports its new error. An archived session must be unarchived before continuing.

### Archive or delete a session

Archiving hides the session immediately in the Control UI while the Gateway records the archive. Active session work must still stop, and running or provisioning workers retain the normal Stop and workspace-reconciliation flow. An already-failed worker without a live turn does not block archiving: the Gateway retains its placement, environment, worktree, and recovery artifacts while the existing cleanup owner retries teardown. A provider cleanup failure does not need to be repaired just to archive that failed session.

Undo can restore visibility while failed-worker cleanup remains pending when the retained checkout needs no reconstruction. This does not restart the worker or discard its cleanup state. Actual checkout restoration and session deletion keep their stronger cleanup requirements. After an archive is recorded, a worktree-cleanup failure is deferred and logged; it does not turn the saved archive into a failed request. Garbage collection preserves worktrees with unresolved worker ownership and retries eligible cleanup later.

Deleting a non-main cloud-worker session still stops and reclaims its worker before removing session or recovery state. Active workers receive final workspace reconciliation, and pending provisioning or failed-worker cleanup must settle before deletion succeeds. Restoring a reclaimed session retains placement metadata so the next turn can dispatch a fresh worker with the same workspace profile.

When a single-session Delete or Archive is blocked by unsynced work on an offline device, the Control UI offers a separate loss confirmation. Reconnect the device to preserve its changes, or explicitly discard the unsynced device files and in-flight work. After confirmed recovery to the Gateway, the UI retries the requested removal once. Cancel keeps the pending result intact. Batch actions never confirm loss for the whole selection; recover each affected session separately before retrying the selection.

### Reclaim through the API

For a broken or runaway cloud environment, an administrator can call the admin-only `environments.destroy` method with `{ "force": true }` as a last resort. Forced teardown durably marks the placement failed and abandons any unreconciled remote result before destroying the environment. Delayed cleanup remains bound to the placement and turn claim captured for abandonment; it preserves a replacement owner and its pending workspace result. For an unreachable paired device, forced destroy succeeds without waiting for reconnection and discards unsynced device changes.

The equivalent write-scoped session RPC is:

```bash
openclaw gateway call sessions.reclaim \
  --timeout 600000 \
  --params '{"key":"agent:main:big-refactor"}'
```

Calling `sessions.reclaim` while a turn is active cancels running and pending work and records the active turn’s stopped outcome before workspace reconciliation and teardown. Inputs already waiting, or submitted while reclaim is in progress, do not restart the worker when reclaim completes. Send a new message after reclaim finishes to start new work.

`sessions.reclaim` also cancels a dispatch that is still preparing or provisioning, including project snapshot and transfer work before enrollment. The UI exposes **Stop cloud device…** once a requested or provisioning placement appears. Crabbox stops the active acquisition/setup command, readiness wait, or enrollment wait, then the Gateway completes authoritative lease cleanup before reporting success. The initial prompt remains **Not sent**; only an explicit retry sends it later. A provider that cannot interrupt an operation still retains its cleanup ownership until that operation settles. Cancellation never reports a caller timeout as proof of release.

Cancellation and drain preparation begin immediately, outside the placement queue, so targeted recovery can finish a terminal workspace result and release its turn claim. A pending result for a Gateway Move rejected by the current required worker profile can settle its accepted checkpoint and release its turn claim without materializing a Gateway checkout or tearing down its drained source. The Move remains inspectable until policy permits it or Stop safely reclaims the source. If recovery observes that source destruction already committed, or required-worker policy activates during destruction or final placement admission, its accepted result settles as reclaimed without authorizing the rejected destination. A Gateway checkout prepared while policy allowed the Move remains available, but settlement does not enable local turns after policy revocation. Successful Stop retires only that source’s obsolete Move. Only entered cleanup joins the session queue. Final workspace reconciliation and machine release wait for earlier placement operations for the same session, including admitted recovery and forced destruction of its environment. A later dispatch or move of that session waits for the whole Stop, so it cannot replace the worker before Stop finishes.

Dispatch, Move, Stop, and provisioning recovery are ordered per session. Slow provider inspection, teardown, or provisioning for another session does not delay them. Operations sharing an environment still use that environment's provider and workspace ordering. Forced destruction reserves attached sessions and live placement operations before loading durable owners and waits for their earlier queued work, so a later dispatch or Move cannot overtake destruction during that read. Additional durable owners are reserved only when idle; busy owners retain the environment and workspace ordering without introducing a second queue wait that could deadlock overlapping destroys. A failed owner read releases those reservations and reports the failure.

Dispatch and reconcile-first Move validate and record their durable decision before interrupting active work. While interrupting admitted session work and waiting for its turn claim to release, they lend their session admission to targeted recovery for that same session, including recovery already queued behind the operation. That recovery only settles pending workspace results; it cannot resume the admitted Move or run subsequent placement repair. The operation waits for every lent recovery to settle before continuing, including when either release wait fails or the claim wait is canceled. Full recovery sweeps still skip busy sessions, and Stop cleanup, forced destruction, provisioning recovery, and later placement operations retain their normal queue order.

The result placement is `reclaimed` after an active worker is safely stopped. Reclaim also waits for an in-flight dispatch and retries pending teardown for a failed placement before returning `local`. No other placement states are successful reclaim results.

Crabbox lease teardown reserves time for the CLI's full bounded release attempts, retries, cleanup observation, and process settlement. Inspection keeps its shorter timeout. Failed node enrollment also reserves time for diagnostics before teardown; optional image capture has its own additional budget.

On a dedicated cloud machine, each desktop cleanup phase gets up to one minute to finish in-flight computer actions and close the driver. If it fails or times out, OpenClaw logs a warning and continues provider teardown, including forced destruction. Check the provider's lease status and retry Stop if the machine remains running. Shared or unknown hosts still require confirmation that their specific worker stopped.

When a dedicated cloud device is disconnected or cannot negotiate the supervisor dialect, reclaim waits for confirmed provider destruction and then completes successfully.

If provider teardown fails or times out during stop or move, the request reports the bounded, redacted provider cause even if recovery subsequently finishes cleanup. Retrying Stop on a failed placement reports that cleanup attempt's cause, which can differ from the original session failure. Follow the reported recovery guidance and check the current placement before retrying. A dedicated cloud worker can remain recorded as attached while destruction is uncertain, but its closed authority cannot resume remote workspace processes.

While cleanup remains pending, the placement keeps the original failure and the latest cleanup cause. Repeated recovery checks do not append another copy of the same error, and long diagnostics retain the final provider cause.

Before accepting a fresh worker or remote-exec turn, OpenClaw checks the exact attached provider lease. An unavailable observation rejects admission without replacing or releasing the worker; retry after provider connectivity returns. A dormant paired device keeps its lease and follows the existing reconnect path. Confirmed lease loss enters the same cleanup path as background recovery before any new input is claimed; this check never allocates a replacement or replays input.

An ended or unusable provider lease is not proof that its machine was deleted. OpenClaw fences that worker, stops renewing the lease, and requests explicit provider teardown. Failed teardown stays retryable; a missing local claim or an earlier “not found” warning does not turn a failed stop into success.

## Move through the API

For automation, read the active placement's `generation`, `environmentId`, and `activeOwnerEpoch` from `sessions.describe`, then supply those exact source facts to `sessions.move`:

```bash
openclaw gateway call sessions.move \
  --timeout 1500000 \
  --params '{"key":"agent:main:big-refactor","expected":{"generation":5,"environmentId":"worker:source","ownerEpoch":2},"target":{"kind":"gateway"}}'
```

A failed Move projects its original request facts in `placementMove.retry`: `expected`, `target`, and `abandonSource: true` when the original decision abandoned its source. For a failed move still in `draining`, retry by adding the session `key` and optional `agentId` to that descriptor. Do not substitute the draining placement's newer generation or choose a different target for the outstanding Move. The descriptor grants no authority: the Gateway still validates session access, the exact source, and current policy. Recovery may finish before the retry arrives; refresh the placement after a refusal.

Worker targets use `{"kind":"profile","profileId":"aws","os":"linux","machineClass":"tiny"}` or `{"kind":"device","deviceId":"paired-device-id"}`. Omit `os` or `machineClass` to use the corresponding profile default. Moving to the same profile with a different operating system or class replaces the worker. A stale source is rejected rather than moving a newer placement. Successful results end in `local` for the Gateway target or `active` for a worker target.

An explicit Gateway move or local recovery of a repository-only session fetches its pinned source into a managed project, creates a managed worktree, and restores its accepted checkpoint before enabling local turns. Ordinary creation, Stop, restarts on a worker, and publication do not materialize this checkout. The configured GitHub host must match the recorded repository host; restore that configuration before retrying a move after switching hosts. Local restoration requires upstream access to the pinned commit, any recorded publication commit, and enough Gateway disk space for the normal managed-worktree flow. It requires in-flight publication to settle and rejects a remote branch that differs from the recorded push; it never adopts an unrelated remote tip. Fetching uses the shared repository identity, so a prior personal publication does not require reconnecting that personal account to move or recover locally.

Automation may explicitly abandon an offline paired-device source by adding
`"abandonSource":true` to the exact-source Gateway request above. The field is
rejected for profile or device targets and when the source runner is available
or cannot be proven to be the exact device binding. This path has the same
unsynced-file and in-flight-work loss boundary as the Control UI confirmation.

## Recover after an interruption

Placement moves through a durable state machine (`local → requested → provisioning → syncing → starting → active`), with durable resource cleanup so interruption does not justify guessing or leaking a machine. In-flight provisioning is cancelled at graceful shutdown rather than replayed as execution at startup. A failed model turn keeps the active placement available for a retry. In Gateway-source worktrees, workspace path conflicts keep the local version, apply the rest of the cloud result, and preserve the staged cloud ref for inspection; other reconciliation or lifecycle failures retain their durable recovery fence and diagnostic tail until recovery can safely retry or reclaim the environment.

If final workspace verification fails after local files have been applied, OpenClaw keeps the staged result for recovery. Recovery inspects those applied files and accepts the result before releasing the interrupted turn, allowing queued input to proceed.

Recovery requested for one worker inspects that environment and resumes only its associated workspace results and moves, waiting for earlier operations on those sessions. Regular background sweeps reconcile all environments, then recover interrupted or unhealthy sessions one at a time. Healthy active placements without pending workspace results, moves, or journals use their committed placement and environment facts without loading workspace recovery projections. Session identity evidence refreshes after identity, placement, or store/config changes; environment-only diagnostics do not rebuild it. Sweeps skip sessions with an unfinished placement operation and retry them on the next sweep. Orphan workspace cleanup also waits until every session sharing that workspace is idle. A targeted recovery does not wait for an unrelated background sweep. These queues exist only in the running Gateway; updates do not change persisted placement state or configuration.

If a turn reports `Cloud worker finished, but its workspace result could not be reconciled`, inspect the cause after the colon. A failed node manifest capture includes its bounded, redacted stderr, or its termination status when stderr is empty. Node cleanup preserves manifests needed between upload and verification, including when other workers finish simultaneously; increasing transfer timeouts does not repair a missing manifest.

Reconciliation compares files with the last synchronized workspace, not the worker's current Git `HEAD`. A rebase can therefore return many upstream changes even when `git status` is clean. New results support up to 50,000 changed paths (including deletions and directories) across the two 250,000-entry inventories, 64 MiB per changed file, and 768 MiB of changed content or generated patch. A result above the changed-path limit reports the count and asks you to exclude generated output or split the work. Add unwanted output to `.gitignore`; files already tracked by Git must also be removed from the index. Unapplied saved results pass the same admission limits during local reconciliation; oversized results are recorded as rejected instead of being retried automatically. Their saved files and Git result remain available for inspection. Previously applied receipts and rollback journals remain recoverable under their original record limits. Patch construction runs in the Git worker so large results do not run synchronous Git-output writes on the Gateway thread. The compressed SQLite rollback snapshot remains limited to 256 MiB. Git import preparation uses temporary files so it does not buffer the entire result twice. These result limits are separate from the 4 GiB dispatch inventory and the attachment limits.

For a rejected local sandbox checkpoint, move disposable output to checkout-root `.openclaw/tmp/` or remove it, then checkpoint the corrected sandbox workspace. If rejection happened while importing canonical changes into the sandbox, correct the canonical workspace and retry workspace preparation. Unchanged rejected inputs stay parked, and the saved Git result remains available.

## What survives a dead machine

An active worker turn keeps the session store selected when the Gateway admitted it. Changing session routing does not redirect that turn's transcript, live diagnostics, or auth-profile updates to another store. A replaced session or closed turn loses write authority; reconnecting a worker does not select a new store for the old turn.

The Gateway owns the stored session transcript in both modes. Worker-turn commits each complete user, assistant, and tool-result message before the worker's session write settles; remote-exec uses the normal local harness transcript path because the Codex app-server stays on the Gateway. If a native worker disappears mid-message while the Gateway remains running, the Gateway saves its uncommitted assistant text as an interrupted reply before releasing the turn. Text and tool progress not yet received by the Gateway can still be lost.

For chat turns using OpenClaw worker-turn mode, the Gateway also records an error result for each unfinished tool call when the node is lost: the node disconnected, its outcome is unknown, and the model must verify state before retrying actions with side effects. OpenClaw never replays the interrupted tool call. A command may already have completed before the node died, so repeating it could duplicate its effects. The model must check files, processes, or other affected state before retrying.

The Gateway records interrupted workspace recovery and waits for the node within the normal two-minute worker admission window. Once the worker becomes available and workspace recovery settles, an admitted chat turn whose transcript was saved hands off one automatic follow-up through its own reply owner. It continues the same session from that transcript, before newer queued input. A second node loss during this follow-up does not schedule another continuation. If the worker remains unavailable, saving fails, recovery cannot finish safely, or this execution has no matching continuation owner, the error states that this turn will not be continued automatically. The session remains available for another message after its normal placement recovery.

Worker-turn transcript commits validate the session in their existing database worker, avoiding a separate session-entry read before each commit. The captured session revision is checked again before writing and retained through publication. Final replies follow durable transcript completion; workspace reconciliation and its separate conflict or recovery notices finish in the background. This optimization needs only a Gateway update; transcript storage and the worker protocol are unchanged.

Cloud device turns send their initial chat-history commit and first model request together. The Gateway processes the commit first and rejects inference if that commit fails. The device waits for confirmation before exposing model output or running tools, and aborts any in-flight inference on failure. Later chat-history writes retain their normal confirmation boundary. Update the Gateway and installed worker bundle together; the protocol is unchanged.

Worker-turn live previews are snapshots of the current assistant message. Corrections, shorter previews, and empty replacements update that message without replaying or erasing earlier messages in the turn. Explicit commentary is kept out of answer text, including when its phase arrives at message completion. Live previews are bounded and can be dropped after stream degradation; the committed transcript remains authoritative.

With default mirrored durability, workspace state has a wider loss window. A completed turn reconciles cloud files before releasing its claim, and **Stop cloud device…**, archiving, or deleting a session performs final reconciliation before destroying an active worker. Changes made between reconciliations exist only on the box and can be lost if that box disappears. Deletion proceeds only after safe reclaim succeeds. For a Gateway-source session it snapshots the managed worktree under `refs/openclaw/snapshots/` before removing it; for a repository-only session it deletes the source owner and retained checkpoint artifacts. A failed safe reclaim retains the session and unsynced recovery state and reports an error.

For repository-only sessions, the Gateway retains complete base/current file manifests, changed file contents, and bounded worker Git delta packs in immutable checkpoints. The packs exclude the pinned base and its ancestors: the Gateway does not keep a full copy of upstream Git history or unchanged base files. Replacement workers therefore need the pinned upstream commit to be fetchable or already present in the node's verified seed cache. An explicit Gateway move needs that commit available to its project clone. A moved or deleted remote branch does not change the pinned commit, but losing access to that commit can prevent restoration.

Exact-commit snapshot forks for repository-only sessions reuse a prepared recovery checkpoint and publication pair when the first-claim scan matches its prepared manifest. The pair is keyed by the provider snapshot, pinned commit, and source/prepared manifests. It survives the capture source's teardown and retires through provider maintenance after the snapshot and its allocation holds end. Each session imports independent immutable refs before activation. Older snapshots or missing pairs use normal capture once; changed commits keep the normal startup path.

The initial repository checkpoint is accepted before activation, including when adopting a prepared worker, so eligible setup output survives a lost machine before the first turn. Recovery and publication uploads overlap while the workspace is quiesced. Each upload retains its own transfer and cleanup owner. Checkpoint capture verifies the uploaded files at the transfer boundary, then checks the remote workspace and Git HEAD before accepting the staged result. It does not rescan the remote workspace between upload and staging. Gateway phase timings report their combined wait as `repositoryCheckpointUploads`; the Gateway log records each upload's elapsed time.

After the first repository checkpoint, node transfers use the last accepted manifest as their baseline. The Gateway reuses unchanged checkpoint blobs while retaining the original pinned source in recovery metadata. An unchanged file manifest reuses the accepted checkpoint only when its publication snapshot and Git lineage also match; empty commits and changed publication bytes still create a new checkpoint. Stale or missing accepted parents are rejected.

Checkpoint history stays until session deletion; the managed-worktree seven-day idle cleanup and thirty-day snapshot expiry do not apply. Back up the [state database and repository artifacts](/reference/database-schemas#cloud-repository-workspaces) together. This saves Gateway checkout space, not all storage used by a session's accepted changes.

While the worker is active, **Files**, file editing, and diffs inspect its actual checkout through the authenticated node connection. After Stop, retained changed-file previews and change paths remain available, but unchanged upstream files, editing, and full diffs require a running worker. The diff panel explains that the workspace is stopped. Opening these views never substitutes the agent's Gateway workspace.

For mirrored workspaces, after a reclaimed placement or a previously active failed placement, the next message starts a replacement on the original destination once cleanup and workspace recovery are complete. If initial setup never completed or the original destination is unavailable, use **Restart session…** to choose where to continue. The next turn rebuilds model context from the Gateway transcript, so it continues from the messages that crossed the durability boundary.

## Exact provider-resource receipts

New Linux Azure Sandbox allocations made through Crabbox record their observed
resource identity in the existing environment store before setup or node enrollment.
The original provision operation remains the allocation recovery key. Restart
recovery reuses that operation and refuses a different resource; an unavailable
observation does not prove that the original resource was deleted.

Stop still performs the existing final workspace save. Provider teardown then
uses the saved exact resource identity and remains pending until the provider
confirms deletion. A missing local claim, timeout, or failed observation cannot
complete cleanup. Existing environments without a receipt retain their original
fixed-lease cleanup behavior; they are not silently rebound to a newly observed
resource. Providers without receipt support remain unchanged, but cannot operate
on an environment that already has a receipt.

A receipt alone does not change durability. Existing and unselected profiles retain
mirrored recovery; the explicit retained-disk selection above binds repository
authority only after initialization and exact runtime admission. Old pending
mirrored results must settle first and keep their recorded semantics across upgrades.

<a id="explicit-current-disk-consumers-not-activated" />

### Explicit current-disk consumers

For an opted-in disk binding, file reads, edits, downloads, and incoming
attachments use the original attached node. Editor writes settle their existing
result custody without updating an older Gateway mirror.

Explicit publication captures a fresh immutable snapshot under the existing session
reservation and node quiescence. All requests selected for the same accepted turn
reuse that snapshot, including a retry after artifact capture but before receipt
binding. An already selected publication never includes later disk edits.

Gateway export preparation also requires the original attached disk and a fresh
snapshot, preserving private Git history and working files. It verifies the source
again before binding the local worktree. Staged changes and unavailable history
fail closed rather than silently losing index contents or commits. This preparation
also serves an explicit **Move to Gateway** for an already-bound, active disk.
The existing pending-result record retains the immutable export and original
resource receipt. Only after the verified managed worktree is bound to the session
does the repository owner retire disk custody; the existing environment owner
then settles exact-resource cleanup before the placement finishes locally.

An interrupted Move before local binding captures the original disk again rather
than restoring an old mirror. After local binding, recovery keeps that worktree
and finishes custody retirement and cleanup without reapplying an export. Missing
exports, replaced disks, or changed session ownership keep recovery held. Existing
mirrored pending results keep their original acceptance semantics. This uses the
existing schema and cleanup owners; activation adds no further schema version.
For an already-bound retained disk, explicit file reads, edits, downloads, and new
publication snapshots request readiness from the retained lifecycle owner. That
owner waits for the original node and current bundle; provider resume alone does
not admit file I/O. Editor preparation runs inside the existing session mutation
and workspace exclusion, before result custody is claimed. Downloads retain their
current read authority across preparation and each byte window.

Move records its intent and exact result custody before preparing its source and
taking node quiescence. A runtime update may preserve the draining Move only for
its exact original disk and retained result, including after interruption. An
unavailable wake leaves that durable Move held for retry, without replacing its
source. Both host admission and the native writer check that custody;
caller revocation during installation refuses the refreshed receipt. This grants
no new turn and does not replay input. Capture inside Move quiescence never wakes
or refreshes the runtime again. Publication retries with
an immutable snapshot reuse it without waking or recapturing the disk. Explicit
new turns wait for pending results, then prepare the original retained worker before
claiming execution. Passive result recovery never authorizes another compute window.
Ordinary mirrored sessions keep their existing admission and settlement behavior. Missing or replaced disks
never fall back to a stored mirror or source-only reconstruction.

The shared-state schema upgrade preserves old rows with an absent receipt and
fences older binaries that cannot honor recorded identities. To roll back, first
settle the new environments and their pending cleanup, then restore the matching
pre-upgrade state backup with its binary. Do not perform a package-only downgrade
or erase receipt metadata to force cleanup.
