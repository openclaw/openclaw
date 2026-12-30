---
doc-schema-version: 1
summary: "Dispatch, workspace sync, moves, stop and reclaim, recovery, and what survives a dead machine"
title: "Cloud session lifecycle and durability"
read_when: "You are moving, stopping, or recovering a placed session, or you need to know what survives a lost machine."
---

How a cloud session starts, saves its files, moves, stops, and recovers. The Gateway keeps the conversation and the last saved workspace, even if the machine is lost.

## Dispatch a session

A session must be idle before you dispatch it. The first cloud dispatch takes several minutes; later ones are faster.

In the Control UI, your message is queued and progress appears beneath it. Use **Stop** to cancel. If setup fails, choose **Retry**.

After a Gateway restart, the first turn checks that the machine still exists. If that check times out, check your provider connection and send the message again.

## Update the Gateway and worker runtime

This section covers cloud machines. A [paired device](/nodes/session-hosting#node-and-gateway-versions) keeps its own OpenClaw install and needs no update from the Gateway.

A Gateway update keeps the cloud machine and updates OpenClaw on it. The workspace, installed packages, and desktop stay. If the update fails, the machine is kept so you can recover it.

| Situation                              | What happens to your message                                                              |
| -------------------------------------- | ----------------------------------------------------------------------------------------- |
| The worker is updating                 | It waits. **Stop**, the turn's timeout, or a Gateway restart cancels the wait.            |
| The node is still reconnecting         | It waits up to two minutes.                                                               |
| The node is too old                    | The turn says the node needs an update.                                                   |
| The Gateway stops or restarts mid-turn | The turn is aborted. Interrupted tool calls are not repeated; send a message to continue. |

Follow a background update in the Gateway log. `sessions.list` and `sessions.describe` can be slow until it finishes.

## Synchronize workspace files

A session from a Gateway checkout copies its files to the worker at dispatch. If you add a file on the Gateway later, run `git add` on it; the next turn then includes it. Changes made on the worker come back after each turn.

<Warning>
Keep secrets such as `.env` outside the session worktree. A changed `.gitignore` or `.worktreeinclude` can make an ignored file eligible for copying.
</Warning>

What comes back from the worker:

- **Included:** tracked files, staged files, `.worktreeinclude` files, and `.artifacts/` reports or screenshots that messages refer to.
- **Left on the worker:** other ignored files, such as new `dist/` output.
- **Never included, at the checkout root:** `.cache/vitest/`, `.cache/openclaw/bun/`, `.cache/ms-playwright/`, `.local/share/pnpm/store/`, `artifacts/task-environment/local/share/pnpm/store/`, `.artifacts/vitest-workers/`, and `.artifacts/dist-artifacts.lock/`.

Empty directories are not kept.

### Deliver skills to the worker

Each turn gets read-only copies of its skills, removed afterward. Background commands must not depend on those paths.

Links inside a skill are limited. A file symlink works when its target is in the same skill. Directory links, broken links, and links into Git or dependency folders are rejected. Hardlinks work only in bundled skills and the Nix store.

### Accept a completed turn

The reply appears first; files finish saving in the background, and the next turn waits for them.

- **Gateway checkout:** changes appear in the session's managed worktree. Review and commit them as usual.
- **Repository-only session:** changes stay on the worker and in a checkpoint on the Gateway.

<a id="quiescence-and-platform-compatibility" />

If saving fails on a paired device, also after a Gateway restart, the session stays on the device. A notice in the chat gives the reason. Fix the cause, such as an unreadable file or a full disk, then send a message: it saves what is missing before it runs. Until the cause is fixed, messages to that session fail with the same reason.

If saving fails with a timeout, check the worker's load, then retry. The [`gateway.workspace.transfer` timeout](/gateway/configuration-reference#operation-timeouts) controls the Gateway's I/O wait. Each upload or download has a separate ten-minute transfer credential. Expiry blocks new requests and can stop an active transfer, even with a longer I/O timeout. The worker's session credential is separate. If it reports `workspace quiescence refuses root-owned worker sessions`, update the node host as well as the Gateway.

### Publish worker changes

Workers do not receive the Gateway's GitHub credentials. Publish with the `github_publish` tool or **Publish PR** in the Control UI. See [GitHub identity](/gateway/config-tools/github-identity) and [Publish with your account](/concepts/user-model#publish-with-your-account).

Stop also brings back commits made on the worker, when the managed branch has not moved. Otherwise only the files come back, and a note says "Cloud worker commits were not adopted". Transferred commits are limited to 256 MiB.

When you restore a repository-only session, partial staging and merge state are lost. Check files with conflict markers. Ignored files may need `git add -f` before you publish.

### Resolve conflicts and queued follow-ups

If a file changed in both places, the Gateway's version is kept. A notice in the chat lists the files and a Git ref with the worker's version. The copied save command puts that version in a new folder beside your file, such as `plan.md.cloud-1a2b3c4d`, and leaves your file unchanged. To use it, replace your file with it and delete that folder. If saving is interrupted, delete the folder and run the command again. Run commands in Bash or zsh (Git Bash on Windows):

- `git show <ref>:<path>` shows the worker's version. If the path does not exist, the worker deleted the file.
- `git checkout <ref> -- <path>` replaces the Gateway's file with the worker's version. Changes made to that file since the conflict are lost.
- After a later message, the worker's version is kept for at least 30 more days. If the ref is gone, do not change the file.

A message you send while files are still saving is queued. Do not send it again.

## Move a session

Open the session's menu, or the **Runs on Cloud** chip. Choose **Move to cloud…** for a local session or **Move session…** for one on a worker.

| Target                               | Required scope   |
| ------------------------------------ | ---------------- |
| Gateway or an eligible paired device | `operator.write` |
| Configured cloud profile             | `operator.admin` |

A move interrupts the current turn, saves the workspace, and removes the old machine. The interrupted turn is not repeated; send it again. Choosing another operating system or machine class also replaces the machine.

- **The Gateway restarted during the move:** choose **Move session…** again.
- **The source device disconnected:** reconnect it, update OpenClaw on it if needed, then choose **Retry move**. A failed move does not prove that the cloud machine was released.

### Continue without an offline device

If a paired device goes offline, the session shows **Device offline** and waits. Your files on the device are safe.

<Warning>
**Continue on Gateway…** abandons the device and resumes from the last saved workspace. Unsaved files and work on the device can be lost. It does not confirm that the device has stopped working.
</Warning>

## Stop, reclaim, or remove a session

Stop a running turn first with **Stop** or `/stop`. Then choose **Stop cloud device…** from the placement chip. The Gateway saves the workspace before it removes the machine.

| State                                  | What to do                                                            |
| -------------------------------------- | --------------------------------------------------------------------- |
| Placement `draining` or `reconciling`  | Wait for `reclaimed` before you reset or delete the session.          |
| Environment `draining` or `destroying` | The machine may still exist. Errors stay visible; you can retry Stop. |
| Placement `reclaimed`                  | Your next message starts a replacement, if the profile still exists.  |

If a paired device can't save its files when you confirm Stop, which warns that unsaved files are discarded, the session still stops and those files are discarded. Your next message continues from the last saved workspace. A Stop without that confirmation, such as an automatic cleanup, keeps the session running on the device instead. If the device is offline, reconnect it before you retry Stop.

If a cloud machine disconnects during Stop, OpenClaw waits up to 45 seconds, then releases it. Your next message continues from the last saved workspace.

### Recover a failed placement

1. If **Stop cloud device…** is still available, choose it. The machine may still be running.
2. When the machine is gone, send a message. The session continues from the last saved workspace. The interrupted turn is not repeated.
3. If setup never finished or the original destination is unavailable, choose **Restart session…** and pick a new destination.

Installed dependencies such as `node_modules` may be missing on a replacement. Unarchive an archived session first.

### Archive or delete a session

Archiving hides the session at once, then stops its worker. A worker that already failed does not block archiving.

Deleting stops the worker first. If that fails, the session is kept and shows an error. Deleting a session from a Gateway checkout first saves its worktree under `refs/openclaw/snapshots/`. Deleting a repository-only session also deletes its checkpoints.

If a device is offline with unsaved work, reconnect it, or confirm the prompt to discard that work. Batch actions never discard unsaved work.

### Reclaim through the API

```bash
openclaw gateway call sessions.reclaim \
  --timeout 600000 \
  --params '{"key":"agent:main:big-refactor"}'
```

This needs `operator.write`. It cancels running and pending work, saves the workspace, and removes the machine. It returns `reclaimed`, or `local` if no active worker had to be stopped. Send a new message to continue. A client timeout does not prove that the machine was released.

As a last resort, an administrator can call `environments.destroy` with `{ "force": true }`.

<Warning>
Forced removal marks the placement failed and discards unsaved work on the machine or device.
</Warning>

### Diagnose teardown failures

The error includes the provider's reason. Check the current placement before you retry Stop.

A missing lease, a missing local claim, or a "not found" message does not prove that the machine was deleted. If it keeps running, check the lease in your provider and retry Stop.

## Move through the API

Read `generation`, `environmentId`, and `activeOwnerEpoch` from `sessions.describe`, then pass them to `sessions.move`:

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

A successful move ends in `local` for the Gateway or `active` for a worker. If the values are out of date, the call is rejected.

**Retry a failed move.** Send the `expected` and `target` values from `placementMove.retry`, with the session `key` and optional `agentId`. Include `abandonSource` if it is there. Do not use newer values or another target. If the retry is refused, read the placement again; recovery may have finished.

**Abandon an offline device.** Add `"abandonSource":true` to a Gateway-target request. This can lose work, as with [Continue on Gateway](#continue-without-an-offline-device).

**Move a repository-only session to the Gateway.** You need:

- A GitHub host in your config that matches the repository.
- Access to the original commit with the shared GitHub identity.
- Enough disk space for a worktree.
- No unfinished publication.

## Recover after an interruption

A placement moves through `local → requested → provisioning → syncing → starting → active`. If a turn fails, you can retry it on the same worker.

If you see `Cloud worker finished, but its workspace result could not be reconciled`, read the cause after the colon. Workspace results have these limits:

| Limit                                              | Value   |
| -------------------------------------------------- | ------- |
| Changed paths, including deletions and directories | 50,000  |
| Entries in each compared inventory                 | 250,000 |
| Size per changed file                              | 64 MiB  |
| Changed content or generated patch                 | 768 MiB |
| Compressed SQLite rollback snapshot                | 256 MiB |
| Workspace manifest                                 | 64 MiB  |

The first copy to a worker is limited to 4 GiB. If a result has too many changes, add generated output to `.gitignore`, remove tracked output from Git, or split the work. A rebase can also count as many changes.

If a local sandbox checkpoint is rejected, move temporary output to `.openclaw/tmp/` at the checkout root, or delete it, then try again.

## What survives a dead machine

| Data                                                 | After the machine is lost                                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Transcript                                           | Kept.                                                                                       |
| Saved workspace results and checkpoints              | Kept.                                                                                       |
| Changes since the last save                          | Can be lost. Each completed turn, Stop, archive, and delete saves the workspace.            |
| Unchanged upstream files of repository-only sessions | Not stored on the Gateway. Restoring needs access to the original commit in the repository. |

If the machine disconnects during a tool call, the call fails and is not run again. If it is offline when a turn starts, the turn stops with "The device runner is offline". Send another message when it reconnects.

Checkpoints of repository-only sessions are kept until you delete the session. Back up the [state database and repository artifacts](/reference/database-schemas#cloud-repository-workspaces) together.

After Stop, you can preview changed files. Unchanged files, editing, and full diffs need a running worker.

<a id="exact-provider-resource-receipts" />

## Retained-disk lifecycle integration

Repository-only cloud profiles can keep the machine's disk between turns with [`workspaceDurability.mode: "retained-disk"`](/gateway/config-cloud-workers#repository-workspace-durability).

- Files and Git state stay on the disk. The Gateway does **not** save a copy after each turn, so a lost disk loses its work.
- When the compute window expires, the machine may stop. A new turn, file access, publication, or move wakes it.
- To retire the disk, use **Move to Gateway**. Stop, archive, delete, and other move targets are refused.

<Warning>
You cannot go back to an older OpenClaw version while these environments or their cleanup are unfinished. To roll back, finish them first, then restore the matching pre-upgrade state backup together with its binary.
</Warning>

<a id="explicit-current-disk-consumers-not-activated" />

### Explicit current-disk consumers

File reads, edits, downloads, and attachments use the original disk and wait for the machine to be ready. Each publication uses the files as they were when its turn completed.

**Move to Gateway** keeps Git history and working files. Commit or unstage staged changes first, or the move fails.

## Related

- [Cloud workers](/gateway/cloud-workers)
- [Troubleshooting](/gateway/cloud-workers/troubleshooting)
- [Managed worktrees](/concepts/managed-worktrees)
