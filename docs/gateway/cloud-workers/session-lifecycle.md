---
doc-schema-version: 1
summary: "Dispatch, workspace reconciliation, moves, stop and reclaim, recovery, and what survives a dead machine"
title: "Cloud session lifecycle and durability"
read_when: "You are moving, stopping, or recovering a placed session, or you need to know what survives a lost machine."
---

Dispatch a session to a worker, synchronize its workspace, and move, stop, or recover it. The Gateway retains the conversation and accepted workspace results even when a worker machine is lost.

## Dispatch a session

`sessions.dispatch` rejects a busy session without interrupting its active work. Wait for the current turn to finish, then retry. For an idle session, dispatch:

1. Closes local turn admission and validates the workspace source. Gateway-source inventory is checked before provider allocation; repository-only inventory is checked on the node after fetching the pinned source. Either reports actionable size or entry limits.
2. Provisions the lease and runs setup. With project warm images enabled, it captures any needed image before enrollment.
3. Enrolls the node, installs the pinned Gateway bundle, and applies the workspace.
4. Returns once the placement reaches `active`.

Budget several minutes for the first cloud dispatch. Later dispatches can reuse the image, project seed, and runtime installs. Gateway workspace preflight has a ten-minute budget, and Stop can cancel it before a worker is allocated.

After dispatch, talk to the session as usual. OpenClaw turns route to the worker process; Codex native operations run on the authorized cloud node, paired device, or supported SSH-backed provider.

In the Control UI, your prompt appears immediately and is durably queued until the placement is active. Provisioning progress appears beneath it. You can keep typing, or use **Stop** to cancel the queued turn. If setup fails, the turn reports the setup error and **Retry** starts a fresh attempt.

After a Gateway restart, the first turn needs a new provider confirmation of the lease. If that inspection times out, check provider connectivity, then retry your message.

## Update the Gateway and worker runtime

Gateway updates keep an attached cloud machine and install the new worker bundle in place. The workspace, installed packages, and desktop remain available. The old worker is stopped and its credential revoked before the new build is admitted. A failed installation retains the lease for recovery rather than allocating a replacement. The node must support the current bundle installer and reconnect before recovery can finish.

Reconnected paired hosts with retained sessions normally start installing the new runtime within about a minute. Gateway logs record the start, progress every 30 seconds, interruptions with a reason, and completion. Use the logs to follow a background install, because session RPCs such as `sessions.describe` and `sessions.list` can wait until the reconciliation pass finishes. When a first dispatch or submitted turn performs the install, progress also appears as `workerRuntimeInstall` in the session placement and in the chat notice. Stuck-session diagnostics for a first dispatch report `worker:runtime_install`.

What happens to a message sent around an update or restart:

| Situation                              | Behavior                                                                                                                                                                            |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The worker still runs the old build    | The runtime is refreshed and admission retried once. Work already handed to a worker is never replayed.                                                                             |
| The runtime is installing              | The message waits. Bytes still transferring keep the turn alive. Stop, the turn's timeout, or a Gateway restart cancels the wait.                                                   |
| The node is still reconnecting         | The message waits up to two minutes, capped by the turn's configured timeout. Stop, a replaced session or placement, or another Gateway restart cancels the wait.                   |
| The node runtime is incompatible       | The turn reports that the node needs an update.                                                                                                                                     |
| The Gateway stops or restarts mid-turn | Active worker turns are aborted and interrupted tool calls are not replayed. In-flight provisioning is cancelled and its resources released; the resumed turn can request it again. |

On an exclusively attached, dedicated Linux Crabbox worker with saved runtime identity, admission can also restart the same enrolled node process. This needs a node runtime that supports exact-device resume; older runtimes need an operator restart or a normal node update. Other providers, desktop workers, and environments without saved runtime identity only wait for reconnection.

On startup, local workspace recovery settles before the Gateway reports ready. Provider reconciliation and Git publication recovery continue in the background, so readiness does not mean every retained worker can execute. When a worker reconnects, its pending workspace recovery is retried immediately. The next message can run once the interrupted turn's files are settled.

## Synchronize workspace files

For a Gateway-source worktree, OpenClaw sends a fresh eligible inventory at dispatch. Files created on the Gateway afterward stay local until you stage them with `git add`; the next worker turn then includes them, preserves independent worker edits, and retains conflicting worker bytes for inspection. Unstaged new inputs require a fresh dispatch. Completed turns also reconcile workspace changes.

Each dispatch selects ignored files from the session worktree's current `.gitignore` and `.worktreeinclude`, including changes a worker made and synced back.

<Warning>
Keep secrets such as `.env` outside the session worktree. Ignore rules alone do not keep a file private, because a changed `.gitignore` or `.worktreeinclude` can make it eligible.
</Warning>

Captures from a Git-backed worker follow Git's standard ignore rules (`.gitignore`, `.git/info/exclude`, and global excludes):

- **Captured:** tracked files, staged inputs, `.worktreeinclude` inputs, previously captured paths, and ordinary `.artifacts/` reports and screenshots referenced by saved messages.
- **Left on the worker:** other ignored files, including new `dist/` and `.cache/openclaw-bun/` outputs.
- **Always excluded at the checkout root:** `.cache/vitest/`, `.cache/openclaw/bun/`, `.cache/ms-playwright/`, `.local/share/pnpm/store/`, `artifacts/task-environment/local/share/pnpm/store/`, `.artifacts/vitest-workers/`, and `.artifacts/dist-artifacts.lock/`.

Plain workspaces use filesystem capture. Local managed sandboxes keep more authored files; see [workspace access](/gateway/sandboxing/workspace-access). Workspace manifests, compressed or decoded, are limited to 64 MiB.

### Deliver skills to the worker

Each turn receives private, read-only copies of its selected skills. They are excluded from Git staging and workspace synchronization, and are removed after the turn. Skill-copy paths last only for their turn, so background commands must not depend on them. Edits to the Gateway source apply to later turns. If cleanup of leftover copies fails, the next turn stops with retry guidance.

| Link type in a skill | Worker delivery                                                                                                                                                   |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| File symlink         | Copied as a regular file when the target is an included file in the same skill, such as `CLAUDE.md` pointing to `AGENTS.md`.                                      |
| Other symlinks       | Rejected: directory links, broken links, cycles, and links into excluded Git or dependency trees.                                                                 |
| Hardlink             | Accepted only in bundled skills, bundled-plugin skill trees, and the Nix store in Nix mode. Managed skill library imports and published revisions stay link-free. |

### Accept a completed turn

Chat final events and `agent.wait` completion mean the reply is done. Workspace reconciliation continues in the background, and the next turn waits for it. Follow the session placement state to see when the workspace settles.

Before applying a result, the Gateway stages it as a Git ref under `refs/openclaw/worker-results/`, so the changes are recoverable if the Gateway stops during the apply. Results retain regular files, executable bits, symlinks, additions, changes, and deletions. Empty directories and other directory modes are not retained.

- **Gateway-source sessions** apply changes to their managed worktree for normal review and commit.
- **Repository-only sessions** keep changes on the node and in an accepted checkpoint on the Gateway.

If the final check fails after files were applied, retry can finish acceptance without undoing them, provided both workspaces still match the applied result.

### Quiescence and platform compatibility

OpenClaw pauses workspace activity while it verifies files. Process checks retry within a 30-second budget, and recovery within 127 seconds. If recovery runs out of time, check host load and `ps` availability, then retry workspace recovery.

Update the node host as well as the Gateway: refreshing only the portable worker bundle does not update the native helper. Capability selection is automatic, and older peers keep the script route during staggered updates.

| Node host     | Behavior                                                                                                                                                                          |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux         | Uses the native helper. It supports root-owned container sessions, including RunPod workers, without freezing other root processes. The older script refuses root-owned sessions. |
| Windows       | Uses the native helper and does not freeze processes. Update and restart the node host to enable it.                                                                              |
| macOS and Bun | Use the script route.                                                                                                                                                             |

### Publish worker changes

Commands on a paired device or cloud worker don't receive the Gateway's GitHub credentials. Publish accepted changes through the Gateway with the `github_publish` tool or the Control UI **Publish PR** action; see [GitHub identity](/gateway/config-tools/github-identity). Repository-only sessions publish from an accepted checkpoint, including after Stop. Personal credentials remain on the Gateway; see [Publish with your account](/concepts/user-model#publish-with-your-account).

For Gateway-source worktrees, Stop and reclaim also adopt worker commits when they descend from the dispatch base and the managed branch is still at that base. Reclaim fast-forwards the branch and never force-updates it. Uncommitted changes and unrelated staged changes are preserved. If histories diverged, the branch moved, or staged changes conflict, only file contents are reconciled and a transcript note explains why commits were not adopted.

Repository-only checkpoints also retain bounded worker Git history. Replacement workers, forks, and Gateway Move adopt it when the managed branch still matches the pinned base, or continue from the last verified published commit. Missing, oversized, non-descending, or unverifiable history keeps the files and records "Cloud worker commits were not adopted". When reviewing a restored checkout:

- Dirty files remain available, but merge stages and partial staging are not restored. Review recovered conflict-marker files before continuing.
- Added files are marked intent-to-add, and accepted publication deletions are staged as index removals.
- If publication capture was unavailable, recovered ignored files need an explicit `git add -f` before publishing.

Commit transfer is limited to 256 MiB and requires workspace-result upload v2 on both peers. Older peers use v1 file reconciliation without adopting commits.

### Resolve conflicts and queued follow-ups

Cloud-only changes are applied and local-only changes stay in place. When both sides changed a path, the local version is kept. A transcript notice then lists the conflicting paths and the staged result ref; it is not a new agent turn.

Run the commands from the notice in Bash or zsh (Git Bash on Windows):

- `git show <ref>:<path>` inspects the cloud version. If the path does not exist, the cloud result deleted it; verify, then remove the local path manually.
- `git checkout <ref> -- <path>` takes the cloud version. Changes made to that file since the conflict are lost. If a file or directory obstructs checkout, move or remove it and retry.
- If the ref itself is gone, the notice is stale. Do not change the local path.

After a later message, the cloud version is kept for at least 30 more days.

While a result is still reconciling, a follow-up message is queued and starts automatically; do not resend it. If reconciliation fails, the transcript and placement report the error and the queued input stays available. After a restart, recovery preserves pending results before cleaning up dead environments. Archived sessions can finish retained result recovery without becoming active again.

## Move a session

Right-click an eligible session in the sidebar or Sessions page, open its chat-header menu, or open the **Runs on Cloud** chip. Choose **Move to cloud…** for an idle local workspace or **Move session…** for an active worker. Move is disabled with **Finalizing worker workspace** while a completed reply is still saving its workspace.

| Target                               | Required scope   |
| ------------------------------------ | ---------------- |
| Gateway or an eligible paired device | `operator.write` |
| Configured cloud profile             | `operator.admin` |

Profiles may also offer operating systems and machine classes. Choosing a different effective system or class on the current profile replaces the worker; it is not an in-place resize. Native size overrides may take precedence over classes.

A move interrupts any active turn, reconciles the source workspace, destroys the old environment, and then activates the destination. An interrupted turn is never replayed: partial output may disappear, and you send the turn again after the move. The Control UI shows **Moving to…** or the recovery error, including after a reconnect.

- **Gateway restarts before the destination is active:** recovery cleans up the source, marks the placement failed, and does not provision the destination. Choose **Move session…** again.
- **Source device disconnects during a move:** reconnect the original device, update OpenClaw on it if needed, then choose **Retry move**. The placement stays `draining` until the workspace is saved. A failed move does not confirm that the cloud machine was released.

### Continue without an offline device

A paired-device placement stays `active` when its runner disconnects. The Control UI shows **Device offline** and **Waiting for device to reconnect; retry after it returns**. Waiting is the default and keeps the workspace intact. An in-flight Codex `remote-exec` attempt fails and its processes are terminated; after reconnecting, only a fresh attempt is possible.

<Warning>
**Continue on Gateway…** abandons the offline device and resumes from the last Gateway-synced workspace without replay. Unsynced device files and in-flight work may be lost.
</Warning>

It revokes the abandoned worker's credentials, tools, and result authority, but does not confirm that the offline process has stopped. Cleanup finishes when the device reconnects. If the device is already available, use an ordinary move instead.

## Stop, reclaim, or remove a session

Stop a running turn first with **Stop** on **Chat** or `/stop`. Then choose **Stop cloud device…** from the placement chip. The Gateway performs one final workspace reconciliation before destroying the environment.

| State                                  | What to do                                                                                                     |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Placement `draining` or `reconciling`  | Wait for the badge to become `reclaimed` before resetting or deleting the session.                             |
| Environment `draining` or `destroying` | Release is not confirmed. Teardown errors remain visible, and you can retry Stop.                              |
| Placement `reclaimed`                  | The next turn provisions a replacement if the original cloud profile remains configured for the same provider. |

Stop and idle suspension keep the final-save obligation across Gateway restarts and updates. Failed capture or installation retains the machine for another attempt, and an offline worker waits for reconnection. If the machine is gone, only the last accepted workspace survives and the session records the failure.

If a disposable cloud worker disconnects during Stop, OpenClaw waits up to 45 seconds for its node to reconnect, or less if the provider reports the lease gone. It then retires the lease. The conversation, saved workspace, and staged results remain; send another message to continue from the last saved workspace. Paired devices and retained disks keep their own recovery requirements.

Chat **Stop** also cancels a replacement worker that is still being prepared.

### Recover a failed placement

A failed placement does not always mean its worker has stopped. **Stop cloud device…** stays available when cleanup is still needed. Once a previously active worker is confirmed gone, send another message to continue the conversation. The Gateway restores the last saved workspace on the original device or cloud profile after pending results and moves settle. The interrupted turn is not replayed.

A repository session can continue on a ready prepared device with the same profile, pinned commit, and authorized setup recipe, which keeps prepared dependency directories such as `node_modules`. Otherwise the checkout and checkpoint are restored without running setup again, and excluded dependencies may be missing.

Use **Restart session…** on the placement chip to choose **Gateway · local**, an eligible paired device, or a configured cloud profile. This choice is required when initial setup never completed or the original destination is unavailable. Local recovery restores the last accepted checkpoint; unsynced changes from a lost worker may be unavailable. Unarchive an archived session before continuing.

### Archive or delete a session

Archiving hides the session immediately. Running or provisioning workers still go through Stop and workspace reconciliation. An already-failed worker without a live turn does not block archiving, so you do not need to repair a provider cleanup failure first; the Gateway keeps its recovery artifacts and retries teardown. Undo can restore visibility while that cleanup is pending.

Deleting a non-main cloud session stops and reclaims its worker before removing session or recovery state. Pending provisioning or failed-worker cleanup must settle first. Restoring a reclaimed session lets the next turn dispatch a fresh worker with the same profile.

If unsynced work on an offline device blocks a single-session Delete or Archive, reconnect the device to preserve its changes, or confirm the separate loss prompt to discard unsynced files and in-flight work. Cancel keeps the pending result intact. Batch actions never confirm loss; recover each affected session separately.

### Reclaim through the API

The write-scoped session RPC is:

```bash
openclaw gateway call sessions.reclaim \
  --timeout 600000 \
  --params '{"key":"agent:main:big-refactor"}'
```

- It cancels running and pending work, then reconciles and tears down. Inputs already waiting, or submitted during reclaim, do not restart the worker. Send a new message afterward.
- It cancels a dispatch that is still preparing or provisioning. The initial prompt remains **Not sent** until you explicitly retry it. A caller timeout is not proof of release.
- It returns `reclaimed` after an active worker is safely stopped, or `local` after it waits for an in-flight dispatch or cleans up a failed placement. No other placement state is a successful result.

Dispatch, Move, and Stop are ordered per session. A later dispatch or move of the same session waits for the whole Stop.

For a broken or runaway environment, an administrator can call the admin-only `environments.destroy` method with `{ "force": true }` as a last resort.

<Warning>
Forced teardown marks the placement failed and abandons any unreconciled remote result. For an unreachable paired device, it succeeds without waiting for reconnection and discards unsynced device changes.
</Warning>

### Diagnose teardown failures

If provider teardown fails or times out, the request reports the bounded, redacted provider cause, even if recovery later finishes cleanup. The placement keeps the original failure and the latest cleanup cause. Check the current placement before retrying Stop.

An ended or unusable lease, a missing local claim, or a "not found" warning is not proof that the machine was deleted. OpenClaw stops renewing the lease and requests explicit teardown, which stays retryable until the provider confirms it.

On a dedicated cloud machine, each desktop cleanup phase gets up to one minute, then logs a warning and continues teardown. If the machine remains running, check the provider's lease status and retry Stop. Shared or unknown hosts require confirmation that their specific worker stopped.

Before each fresh worker or remote-exec turn, OpenClaw checks the attached provider lease. If the provider is unavailable, the turn is rejected and the worker is kept; retry after connectivity returns.

## Move through the API

Read the active placement's `generation`, `environmentId`, and `activeOwnerEpoch` from `sessions.describe`, then pass those exact values to `sessions.move`:

```bash
openclaw gateway call sessions.move \
  --timeout 1500000 \
  --params '{"key":"agent:main:big-refactor","expected":{"generation":5,"environmentId":"worker:source","ownerEpoch":2},"target":{"kind":"gateway"}}'
```

| Target        | `target` value                                                                                                                     |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Gateway       | `{"kind":"gateway"}`                                                                                                               |
| Cloud profile | `{"kind":"profile","profileId":"aws","os":"linux","machineClass":"tiny"}`. Omit `os` or `machineClass` to use the profile default. |
| Paired device | `{"kind":"device","deviceId":"paired-device-id"}`                                                                                  |

A stale source is rejected. Successful results end in `local` for the Gateway target or `active` for a worker target.

**Retry a failed Move.** `placementMove.retry` holds the original `expected`, `target`, and, when used, `abandonSource: true`. For a failed move still in `draining`, send that descriptor with the session `key` and optional `agentId`. Do not substitute the draining placement's newer generation or a different target. The Gateway still checks session access, source, and policy. After a refusal, refresh the placement, because recovery may already have finished.

**Abandon an offline device.** Add `"abandonSource":true` to a Gateway-target request. Unsynced files and in-flight work may be lost, as with [Continue on Gateway](#continue-without-an-offline-device). The field is rejected for profile or device targets, and when the source runner is available or cannot be proven to be the exact device binding.

**Move a repository-only session to the Gateway.** This creates a managed worktree from the pinned source and restores the accepted checkpoint. It requires:

- A configured GitHub host that matches the recorded repository host.
- Upstream access to the pinned commit and any recorded publication commit. Fetching uses the shared repository identity, not a personal account.
- Enough Gateway disk space for a managed worktree.
- Settled publications, and a remote branch that matches the recorded push.

## Recover after an interruption

A placement moves through `local → requested → provisioning → syncing → starting → active`. A failed model turn keeps the active placement available for a retry. Workspace path conflicts keep the local version, apply the rest, and preserve the staged cloud ref. Other failures keep their recovery state and diagnostics until the Gateway can safely retry or reclaim the environment. Background sweeps skip busy sessions and retry them on the next sweep.

If a turn reports `Cloud worker finished, but its workspace result could not be reconciled`, inspect the cause after the colon. Increasing transfer timeouts does not repair a missing manifest.

Workspace results have these limits:

| Limit                                              | Value   |
| -------------------------------------------------- | ------- |
| Changed paths, including deletions and directories | 50,000  |
| Entries in each of the two compared inventories    | 250,000 |
| Size per changed file                              | 64 MiB  |
| Changed content or generated patch                 | 768 MiB |
| Compressed SQLite rollback snapshot                | 256 MiB |

These are separate from the 4 GiB dispatch inventory and the attachment limits. Results are compared with the last synchronized workspace, not the worker's current Git `HEAD`, so a rebase can return many changes even when `git status` is clean. For a result over the changed-path limit, exclude generated output or split the work. Add unwanted output to `.gitignore`, and remove files already tracked by Git from the index. Oversized saved results are recorded as rejected instead of being retried, and their files remain available for inspection.

For a rejected local sandbox checkpoint, move disposable output to checkout-root `.openclaw/tmp/` or remove it, then checkpoint again. If rejection happened while importing canonical changes into the sandbox, correct the canonical workspace and retry workspace preparation.

## What survives a dead machine

| Data                                                 | After the machine is lost                                                                                           |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Transcript                                           | Kept on the Gateway. The next turn rebuilds model context from it.                                                  |
| Accepted workspace results and checkpoints           | Kept on the Gateway, including eligible setup output from before the first turn.                                    |
| Changes since the last reconciliation                | Can be lost. Completed turns, Stop, archive, and delete reconcile an active worker.                                 |
| Unchanged upstream files of repository-only sessions | Not stored on the Gateway. Restoring needs access to the pinned upstream commit, or the node's verified seed cache. |

A moved or deleted remote branch does not change the pinned commit, but losing access to that commit can prevent restoration.

If the node disconnects while a tool is running, that call fails and the turn continues on the Gateway. The command is not run again, and later tool calls on the device fail until it reconnects. If the node is offline when a turn starts, the turn stops with "The device runner is offline"; send another message once it reconnects.

Deletion proceeds only after safe reclaim succeeds; a failed reclaim retains the session and reports an error. For a Gateway-source session, deletion snapshots the managed worktree under `refs/openclaw/snapshots/` first. For a repository-only session, it deletes the retained checkpoints.

Repository checkpoint history stays until session deletion; the managed-worktree seven-day idle cleanup and thirty-day snapshot expiry do not apply. Back up the [state database and repository artifacts](/reference/database-schemas#cloud-repository-workspaces) together.

While the worker is active, **Files**, file editing, and diffs use its actual checkout. After Stop, changed-file previews and change paths remain available, but unchanged upstream files, editing, and full diffs require a running worker.

To continue after a lost machine, see [Recover a failed placement](#recover-a-failed-placement).

## Retained-disk lifecycle integration

Repository-only cloud profiles can opt in to [`workspaceDurability.mode: "retained-disk"`](/gateway/config-cloud-workers#repository-workspace-durability) with a finite compute window. Mirroring remains the default, and existing profiles keep it.

With a retained disk:

- Files and private Git state stay on the original disk between ordinary turns. The Gateway does **not** upload a workspace checkpoint after every turn, and the first checkpoint is never a recovery fallback.
- Explicit publication and Move capture fresh immutable exports.
- Activity never renews a compute window. Expired compute may be closed and needs an explicit authorized wake, such as a new turn, file access, publication, or Move.
- Use **Move to Gateway** to export the workspace and retire the disk. Stop, archive or delete cleanup, and other Move targets are refused before draining the disk.
- A missing or replaced disk never falls back to a stored mirror.

If initial provisioning stopped before node enrollment, retry the original creation request with the same idempotency key and retention policy. Background reconciliation cannot reopen that window.

Crabbox checks Linux Azure Sandbox retention support before allocation. Cold-boot reconnect requires a separately qualified node/controller release; Crabbox 0.80.0 capability metadata is not that proof.

<a id="explicit-current-disk-consumers-not-activated" />

### Explicit current-disk consumers

File reads, edits, downloads, and incoming attachments use the original attached node and wait for it to be ready. Publication captures a fresh snapshot once per accepted turn; retries reuse it, and a selected publication never includes later disk edits.

**Move to Gateway** preserves private Git history and working files. Staged changes and unavailable history make it fail rather than lose index contents or commits. An unavailable wake, missing export, replaced disk, or changed session ownership holds the Move for retry. After the local worktree is bound, recovery keeps it and finishes cleanup.

## Exact provider-resource receipts

New Linux Azure Sandbox allocations made through Crabbox record their exact resource identity before setup. Restart recovery refuses a different resource, and teardown stays pending until the provider confirms deletion. Environments without a receipt keep their original fixed-lease cleanup. Providers without receipt support are unchanged, but cannot operate on an environment that already has a receipt.

<Warning>
Shared-state schema 39 (retained lifecycle) follows schema 38 (disk authority). These upgrades keep old rows without a receipt and block older binaries. Package-only downgrade is refused. To roll back, first settle the new environments, retained operations, and pending cleanup, then restore the matching pre-upgrade state backup together with its binary. Do not erase receipt metadata to force cleanup.
</Warning>
