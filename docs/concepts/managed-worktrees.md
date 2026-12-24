---
summary: "Run agent tasks in isolated git checkouts with automatic snapshots and cleanup"
read_when:
  - You want an isolated branch and checkout for an agent task
  - You are configuring Workboard cards with worktree workspaces
  - You want to store managed worktrees on another disk or in a custom folder
  - You need to restore or clean up an OpenClaw-managed worktree
title: "Managed worktrees"
---

A managed worktree gives an agent task its own git branch and checkout, separate from your repository. Before OpenClaw removes one, it saves a snapshot of your changes. If the snapshot fails, it keeps the checkout. Ignored files are not in the snapshot unless you [list them](#provision-ignored-files).

Projects that OpenClaw cloned always use managed worktrees for new sessions. For your own folders and agent workspaces, you can choose **Current checkout** instead.

## Temporary files

Agent shell commands use the checkout's `.openclaw/tmp/` for temporary files (`TMPDIR`, `TMP`, and `TEMP`). OpenClaw deletes entries there after 24 hours unchanged, so save anything you need elsewhere.

If a command fails with `AF_UNIX path too long`, use a shorter workspace path or temp directory.

## Start a session in a worktree

In **New session > Place**, choose a Gateway folder, then **Worktree**. The folder must be a Git checkout with at least one commit. You can name the worktree and enter any branch or commit. Branch suggestions come from local refs and do not fetch.

The chat can start before the checkout is ready. Tools that need the files wait for it. If preparation fails, the turn ends with an error that you can retry.

## Existing folders on devices

A paired session host can also run a session directly in an absolute folder on that device. OpenClaw does not clone, snapshot, or remove that folder. For an isolated workspace, choose **New workspace** or a repository source. See [session hosting](/nodes/session-hosting#work-in-an-existing-device-folder).

## Sandboxed sessions

Docker and Podman project sessions work in a private Git checkout. Accepted changes go back to the managed worktree. Included ignored files are not copied in.

On Btrfs, APFS, and ReFS, projects with a committed `pnpm-lock.yaml` can reuse installed dependencies. These can be older than the lockfile until the agent reinstalls. `worktreeAcceleration: false` turns this off.

To bring in changes from the base branch, the agent uses the `github_publish` action `refresh_base`. If there are conflicts, it resolves them, then repeats the action with `conflictsResolved: true` and the returned `baseCommit`. Sessions that run directly on the host merge with git instead. See [Workspace access](/gateway/sandboxing/workspace-access#managed-project-workspaces).

<Warning>
You cannot open this data with a build older than [shared-state schema 35](/reference/database-schemas/state-schema-history#state-schema-35). To downgrade, you need the backup from before the upgrade and its matching build.
</Warning>

## Choose where worktrees are stored

Three global options in `openclaw.json` control managed worktrees. There are no per-agent overrides.

| Key                    | Default                          | Meaning                                                                      |
| ---------------------- | -------------------------------- | ---------------------------------------------------------------------------- |
| `worktreeRoot`         | `<openclaw-state-dir>/worktrees` | Folder for new checkouts.                                                    |
| `worktreeMaxCount`     | `4096`                           | Limit on live and pending worktrees across the state directory.              |
| `worktreeAcceleration` | `true`                           | Use filesystem cloning when supported. `false` uses Git checkout and copies. |

```json5
{
  worktreeRoot: "/mnt/workspaces/openclaw-worktrees",
  worktreeMaxCount: 8192,
}
```

`worktreeRoot` must be an absolute path on the Gateway host, `~`, or start with `~/`, and the Gateway user must be able to write there. It affects new worktrees only, so keep the old folder available for existing ones.

See [Configuration reference](/gateway/config-runtime#worktreeroot).

## Capacity and eviction

At the `worktreeMaxCount` limit, OpenClaw removes idle worktrees: first branches merged into the default branch, then squash-landed ones, then the least recently used.

- This can include worktrees you made with `openclaw worktrees create`. OpenClaw never removes worktrees you made directly with Git. Each removed worktree gets a snapshot first. Commit or back up work you need.
- Worktrees with active runs are never removed. If nothing can be removed, creation fails. Wait for runs to finish, or raise [`worktreeMaxCount`](/gateway/config-runtime#worktreemaxcount).
- Lowering the setting removes existing worktrees.

A create request can wait up to 30 minutes for a free slot or a busy project. You can cancel it. If it fails, the error shows which commands to run.

## Filesystem acceleration

New managed worktrees use filesystem cloning when supported:

| Platform | Backend                                                      |
| -------- | ------------------------------------------------------------ |
| Linux    | Btrfs snapshots (no `btrfs` command needed) or XFS reflinks. |
| macOS    | APFS directory clones, including under Rosetta.              |
| Windows  | ReFS block clones, including Dev Drive volumes.              |

Other filesystems (such as NTFS, ext4, and HFS+) use normal Git checkout, as do sparse checkouts and files that use Git filters such as Git LFS. The source repository can be on another filesystem.

To turn it off, set `worktreeAcceleration: false`, `FS_SAFE_NATIVE_MODE=off`, or `OPENCLAW_FS_SAFE_NATIVE_MODE=off`.

- **Windows:** point `worktreeRoot` at a ReFS volume, such as `D:\worktrees`. You do not need administrator access. ReFS can be slower than Git for many small files.
- **macOS:** folders with inherited ACLs use normal Git checkout.

Allow space for one more copy of the tracked files, or two on Btrfs.

## Repository source profiles

Worktrees contain full source by default. A repository can define sparse profiles for **new** worktrees:

```bash
openclaw worktrees create /path/to/repo --name gateway-task --source-profile gateway
openclaw worktrees create /path/to/repo --name combined-task --source-profile gateway --source-profile tooling
```

Commit each profile as `.openclaw/worktree-profiles/<name>`, a plain UTF-8 file with one tracked repository-relative directory per line. Comments, globs, absolute paths, and parent traversal are not allowed. Names use up to 64 lowercase letters, digits, and hyphens, and start with a letter or digit. Repeated profiles combine, and root files are always included.

`--source-profile` selects source only. The global `--profile` still selects runtime state:

```bash
openclaw --profile work worktrees create /path/to/repo --name task --source-profile gateway
```

Expand to full source before native work, whole-repository checks, or PR gates:

```bash
git -C /path/to/worktree sparse-checkout disable
```

If sparse checkout fails, the partial checkout is kept. Inspect it and use a new name.

## Layout and names

Each worktree lives at `<worktreeRoot>/<repo-fingerprint>/<name>` on branch `openclaw/<name>`. A name you supply must match `[a-z0-9][a-z0-9-]{0,63}`, and reuses or restores an existing record with that name. Otherwise OpenClaw generates one such as `brisk-lobster-3f9a1c`.

The base ref sets the start point:

| Base ref                                            | Start point                                                                                                                                           |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| None, with `origin`                                 | Fetched remote default branch, even when the source template is older. On fetch failure, the last-fetched default with a warning. Never local `HEAD`. |
| None, no `origin`                                   | Primary checkout's current `HEAD`, even detached. Logs `local HEAD (no origin remote)`.                                                               |
| `origin/<default>`, `refs/remotes/origin/<default>` | Fetched `origin/<default>` tip.                                                                                                                       |
| Bare `<default>` such as `main`                     | Fetched `origin/<default>`, unless the local branch has commits `origin` lacks.                                                                       |
| `refs/heads/<default>` or any other ref             | That exact commit. It must resolve; OpenClaw never substitutes another base.                                                                          |

If no remote default is available, repair `origin` or pass a base ref. A base commit older than seven days gives a warning. If your main checkout is clean, on the default branch, and only behind the remote, OpenClaw fast-forwards it. It leaves other checkouts alone.

## Capacity and disk space

Before it creates a worktree, OpenClaw checks for free space:

- 4 GiB on each volume, plus twice the size of the checkout and included files. Accelerated clones need less.
- With a setup script, at least 4 GiB more.
- To remove a worktree, 128 MiB plus the size of the snapshot. If that does not fit, the checkout is kept.

### Partial clones

Projects that OpenClaw clones have full history but download file contents when needed (`blob:none`). To work offline, use a full clone. If a download fails, restore access to the remote and try again. See [Retry policy](/concepts/retry#managed-git-operations).

### Timeouts

| Operation                                              | Limit       |
| ------------------------------------------------------ | ----------- |
| Worktree registration, checkout, removal, object fetch | 5 minutes   |
| Remote-default discovery / fetch                       | 30 s / 60 s |
| `.openclaw/worktree-setup.sh` and other Git commands   | 2 minutes   |
| Automatic Git maintenance                              | 30 minutes  |

A checkout can run past five minutes while it reports progress.

### Git maintenance

The Gateway maintains shared repositories every hour. Your own repositories keep their Git settings.

If maintenance stops after an error, repair the repository, then run `openclaw worktrees gc --retry-deferred` or restart the Gateway.

#### Repositories a sandbox can write

For safety, OpenClaw does not run Git maintenance on a repository that a Docker or Podman sandbox can write, for example a workspace with `workspaceAccess: "rw"` or a writable bind. The cleanup report shows a deferred `git-maintenance` issue with the reason. `--retry-deferred` does not override this. Maintenance starts again when no sandbox can write the repository. Idle and archived worktrees are still removed.

#### Object store safety

<Warning>
Do not replace a managed project's object store with a fresh clone: you would lose unpublished commits, snapshots, and reflogs. Do not run `maintenance run --task=incremental-repack` on partial clones; Git versions including 2.56 can drop the promisor marker.
</Warning>

## Provision ignored files

Add `.worktreeinclude` at the source repository root to copy ignored, untracked files into new worktrees. It uses gitignore syntax and does not need to be committed:

```gitignore
.env.local
fixtures/generated/**
```

Keep patterns narrow, or you can copy build outputs and caches. Snapshots include these files, except inside `node_modules`. Reinstall dependencies after you restore.

## Run repository setup

An executable `.openclaw/worktree-setup.sh` in the source repository can prepare a new worktree. It runs on the host, so only a directly connected administrator (`operator.admin`) can request it, for trusted repositories:

```bash
openclaw gateway call sessions.create --admin --params '{"worktree":true}'
```

`worktree: true` through `@openclaw/gateway-client`, `openclaw worktrees create`, and **Start in Terminal** (`worktrees.create`) can also run it. These skip it: other Control UI chats, suggested tasks, selecting only a project or `projectGitUrl`, sandboxed sessions, required cloud profiles, and `sessions_spawn` children.

The script runs in the new worktree with:

```text
OPENCLAW_SOURCE_TREE_PATH=<source checkout>
OPENCLAW_WORKTREE_PATH=<managed worktree>
```

It has 120 seconds. A nonzero exit removes the worktree and branch; the error shows recent output and the exit code or signal. Check downloads, services, and interactive prompts. Initialize submodules in the script, even with `submodule.recurse`. There is no config key.

Check the `sessions.create` warnings to confirm that setup ran. OpenClaw can skip it and keep the worktree.

## Session worktrees

A `sessions_spawn` child can use its own worktree:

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

- `projectId`, `worktreeName`, and `worktreeBaseRef` need `worktree: true`. `projectId` cannot be combined with `cwd`. Without either, a same-agent child gets a worktree from the parent's repository or project.
- `cleanup: "delete"` snapshots and removes the worktree. `"keep"` leaves it to idle and archive cleanup.
- Only visible children accept `group`, `projectGitUrl`, or cloud placement. ACP rejects [worktree parameters](/tools/subagents/tool-reference#tool-parameters).

For an empty private repository (**New workspace** on paired devices or cloud), call `sessions.create` with `worktree: true` and `worktreeSource: "empty"`. Do not send `cwd`, a project, a repository, an external catalog, `execNode`, or `worktreeBaseRef`.

### Start from the apps

Use **New session > Place** in the Control UI, Chat actions on iOS, or the control beside New Chat on Android. **Projects** needs [`operator.write`](/gateway/operator-scopes); arbitrary folders need `operator.admin`.

[Cloud setup](/gateway/cloud-workers/dispatching-a-session) can run separately on paired devices and cloud profiles. With `repository.url`, setup on a fresh worker needs profile approval and admin privileges at creation and dispatch.

Suggestions from `suggest_task` expire on restart. The TUI's **Start in a new session** uses the suggested folder directly (`taskSuggestions.accept`, `mode: "local"`). The RPC also supports `worktree` (default), `session`, and `cloud`.

### Ownership and parameters

All runs in a session share its worktree. Creation needs `operator.write`. Git hooks do not run when OpenClaw creates it.

`sessions.create` options:

| Field                       | Notes                                                                                                                                      |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `cwd`                       | Absolute Gateway folder. Inside an agent workspace with `operator.write`; elsewhere needs `operator.admin`.                                |
| `worktree`                  | `true` creates a managed worktree from `cwd` or the workspace.                                                                             |
| `worktreeBaseRef`           | Base ref; must resolve to a commit and stays pinned across retries.                                                                        |
| `worktreeName`              | Branch becomes `openclaw/<name>`. Default: label or generated title (40 characters max) plus a six-character ID, or a crustacean fallback. |
| `repository: { url, ref? }` | Remote-owned repository session without a Gateway path.                                                                                    |

Session rows store `worktree: { id, branch, repoRoot }`.

### Reset, archive, and delete

| Action                          | Worktree                                                                                                                                                                                                        |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/new`, `/reset`, or idle reset | Kept.                                                                                                                                                                                                           |
| Plain **New Chat**              | The old one is left to cleanup.                                                                                                                                                                                 |
| Archive                         | Snapshotted and removed in the background.                                                                                                                                                                      |
| Unarchive                       | Branch and saved changes restored, or a retry prompt while cleanup runs. A channel message also reopens it and [restores its workspace](#restore-a-removed-workspace). After 30 days, uncommitted work is lost. |
| Delete                          | Snapshotted and removed, even with unpushed work. If it cannot be removed, `worktreePreserved` gives the reason.                                                                                                |

`sessions.delete` with `archivedOnly: true` returns before cleanup; check `runEndCleanup` in `worktrees.list`.

To move a conversation from a managed worktree back to its original folder, call `sessions.create` with `parentSessionKey` set to the old key, `cwd` set to the original workspace, `worktree: false`, `emitCommandHooks: false`, and no `key`.

### Restore a removed workspace

Send a message from any app, channel, or the CLI. OpenClaw restores the workspace, then answers. Automations using the conversation (`--session session:<key>`) also restore it. The checkout can take up to five minutes.

- With a snapshot, uncommitted work returns.
- Without one, OpenClaw recreates the branch, or the base if the branch is gone, and tells the agent uncommitted files may be missing.
- If the snapshot is invalid, the storage is offline, or another checkout uses the branch or folder, the reply gives the reason. Fix the cause, then send another message.

Viewing a conversation does not restore it. Administrators can also use **Settings > Worktrees**. The conversation's creator can call `worktrees.restore`. If archiving paused an automation, [turn it on again](/automation/cron-jobs/troubleshooting).

## Troubleshoot creation

| Error                         | Action                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| `git checkout has no commits` | Create an initial commit in the source repository. `git init` alone is not enough.                     |
| `git worktree add failed`     | Read the final Git error lines. `Preparing worktree` and `Updating files` are progress, not the cause. |
| `timed out after 300 seconds` | A checkout hit its five-minute limit. Check repository access and free disk space.                     |
| `timed out after 120 seconds` | Another Git command hit its two-minute limit.                                                          |

A failed creation can leave its checkout and branch behind. Look at `git -C <repo-root> worktree list` and `git -C <repo-root> branch --list 'openclaw/*'`, and check for work before you delete anything.

If a checkout's `.git` link points to missing metadata, restore the original repository metadata, then run `git worktree repair`. Another clone cannot recover unpushed history.

For slow creation, read the `managed worktree preparation` log. It shows how long each step waited.

## Snapshots, cleanup, and restore

Before OpenClaw removes a worktree, it saves a snapshot and keeps it for **30 days**. The snapshot is a commit at `refs/openclaw/snapshots/<id>`, or `refs/openclaw/snapshots/clean-v1/<id>` if there were no changes.

| To                                                | Use                                                                                                                           |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Remove with a snapshot                            | `openclaw worktrees remove <id>`                                                                                              |
| Refuse to remove changed or unpushed work         | `openclaw worktrees remove <id> --if-lossless`                                                                                |
| Remove only after a session ended long enough ago | `--owner-terminal-before <ms>`: an epoch cutoff at least 24 hours old. Implies `--if-lossless` and rechecks session activity. |
| Remove even if the snapshot fails                 | `openclaw worktrees remove <id> --force`. Unsaved work can be lost.                                                           |

`--owner-terminal-before` keeps a worktree with any ignored or untracked files, including `node_modules`. If removal reports a pending integration, finish the `github_publish` action (`prepare_pr` or `refresh_base`) first.

Removal also deletes the branch, and restore recreates it. A worktree whose branch was renamed, moved, or checked out elsewhere is kept as `branch-moved`. Disk space can take a while to come back.

### Cleanup rules

Cleanup runs after startup, hourly, and when a session is archived:

| Rule      | Behavior                                                                                                                                                                                                                                                                                       |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scratch   | Deletes `.openclaw/tmp/` entries after **24 hours** unchanged in worktrees, project checkouts, and agent and sandbox workspaces, plus `node-coverage-*` temp directories. Not configurable. Live or queued runs protect them. Shown as `file expired (scratch cleaned after 24 h)`.            |
| Output    | [Saved tool and command output](/tools#large-tool-results) in the Gateway host's temporary directory is deleted after **7 days** without activity in its conversation, or 7 days after the last write for loose `openclaw-exec-*.log` files. Files of running commands stay. Not configurable. |
| Run end   | Removes the worktree only when `git status --porcelain` and `git log HEAD --not --remotes --oneline` are empty.                                                                                                                                                                                |
| Idle      | After 7 idle days, snapshots and removes Workboard and session worktrees, even with changes. Archived or missing owners qualify immediately. Manual worktrees are exempt.                                                                                                                      |
| Count     | Enforces `worktreeMaxCount` ([eviction](#capacity-and-eviction)).                                                                                                                                                                                                                              |
| Retention | Deletes snapshots after 30 days.                                                                                                                                                                                                                                                               |
| Locks     | Keeps worktrees with foreign Git locks and nested user repositories.                                                                                                                                                                                                                           |

Live or queued work always protects a checkout. If `pending-merge` blocks an archived sandbox session, finish the original `github_publish` action and retry.

### Preserved worktrees

| Cause                                        | Automatic retries                                 |
| -------------------------------------------- | ------------------------------------------------- |
| Git timeout                                  | After 2 hours, doubling up to 24 hours.           |
| Missing objects, `EACCES`, `EPERM`           | After 2 and 4 hours, then stop.                   |
| Nested Git repository                        | None.                                             |
| Rejected sandbox checkpoint or oversize file | None. Files over 64 MiB must be moved or reduced. |
| Unsafe path in a pending guest checkpoint    | None. Rename the entry and checkpoint again.      |

To see the reasons, run `openclaw worktrees list`. Fix the cause, then run `openclaw worktrees gc --retry-deferred`, or `openclaw sandbox recover` if the error suggests it.

If the checkout's parent directory or source repository goes offline, the worktree stays registered. Reconnect the original storage and retry the session.

If a checkout's Git metadata is gone, cleanup keeps the files and lists them in `retiredCheckoutPaths`. You cannot restore that worktree. Copy the work into another checkout.

### Interrupted removal

An interrupted deletion keeps a copy at `refs/openclaw/removals/<id>`. Keep the files, branch, refs, and state database, and do not force or prune. If the worktree was clean, stop editors and terminals, then run:

```bash
openclaw worktrees recover-removal <id> --snapshot <pending-commit> --json
```

It finishes the removal. It refuses if anything changed or still uses the checkout. It works only for clean worktrees without included ignored files or sandbox data.

### Restore

`openclaw worktrees restore <id>` recreates `openclaw/<name>` at the original commit and reapplies saved changes as unstaged edits and untracked files. If a shallow fetch hid the snapshot's parent, run the suggested `git fetch --unshallow`, or recover the parent from the original repository.

## Retire an already removed snapshot early

Use this only when a retained branch or remote-tracking commit has the same content as the snapshot:

```bash
openclaw worktrees retire-snapshot <id> \
  --expected-ref refs/openclaw/snapshots/<id> --expected-oid <snapshot-commit> \
  --removed-at <milliseconds> \
  --retained-ref refs/heads/<retained-branch> --retained-oid <source-commit> --json
```

The retained ref must be a branch outside `openclaw/*` or a remote-tracking ref with an identical tree. The command refuses if the checkout exists, or the snapshot has provisioned files or sandbox data. Success is `{ "retired": true, "id": "<id>" }`. You can no longer restore the record. This is not available in the Control UI.

## Exact-state detached retirement

Ordinary removal refuses a detached HEAD. To retire one and keep its HEAD, branch tip, index, and files:

```bash
openclaw worktrees remove <id> --exact-state /path/to/retirement.json --json
openclaw worktrees restore <id> --json
```

Fill the request with real values from `worktrees list --json`, the HEAD and branch commits, and the SHA-256 of the index file:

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

Omit `ownerId` for a manual worktree. You cannot combine this with `--force` or `--if-lossless`. It does not work on sparse checkouts. Any change or live run keeps the worktree.

**This does not free disk space right away.** The checkout moves to `recoveryPath` until `recoveryRetainedUntil`; do not work there. You can restore it for 30 days. If a restore is interrupted:

```bash
openclaw worktrees restore <id> --recover-exact-state /path/to/retirement.json --json
```

## CLI

```bash
openclaw worktrees list [--json]
openclaw worktrees create <repo-root> [--name <name>] [--base-ref <ref>] [--source-profile <name>]... [--json]
openclaw worktrees remove <id> [--force | --if-lossless [--owner-terminal-before <ms>] | --exact-state <file>] [--retry-preserved] [--json]
openclaw worktrees restore <id> [--recover-exact-state <file>] [--json]
openclaw worktrees gc [--retry-deferred] [--json]
openclaw worktrees gc --job <id> [--json]
openclaw worktrees recover-removal <id> --snapshot <oid> [--json]
openclaw worktrees retire-snapshot <id> --expected-ref <ref> --expected-oid <oid> --removed-at <milliseconds> --retained-ref <ref> --retained-oid <oid> [--json]
```

These commands always act on this machine, never on a remote Gateway. While a Gateway runs here, changes go through it and need `operator.admin`. If the running Gateway is too old for a command, upgrade it, or stop it and try again. See [local state owner routing](/gateway/protocol/versioning#local-state-owner-routing).

- `list` shows missing checkouts as `retirementCandidates`.
- `list --json` adds `cleanup` for failed removals: `state` (`preserved` or `retrying`), `reason`, `attempts`, and `nextAttemptAt` (or `null`).
- `remove` on a preserved worktree exits 1 with `{ "removed": false, "preserved": { ... } }`. After fixing the cause, add `--retry-preserved`, which works with `--force` or `--exact-state` but not `--if-lossless`.
- `remove --if-lossless --json` returns `removed` and `cleanup`. A kept worktree has `removed: false`.
- `gc` starts cleanup and prints `openclaw worktrees gc --job <id>` to follow it. It also deletes orphaned `openclaw/*` branches. When the Gateway is stopped, it runs in the foreground and exits nonzero if some cleanup failed.

In the Control UI, **Sessions → Worktrees** creates, removes, restores, and cleans up worktrees. **Cleanup stopped** explains a kept worktree; **Retry cleanup** retries it. **Automatic base** uses the remote default, or `HEAD` without `origin`.

## Gateway methods

| Method                     | Purpose                                                               | Scope                                                                    |
| -------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `worktrees.list`           | List active and restorable worktrees.                                 | `operator.write`                                                         |
| `worktrees.sessionOwners`  | Resolve titles and preferred views for up to 128 exact session keys.  | `operator.write`                                                         |
| `worktrees.branches`       | List local and remote (`origin/<name>`) branches. Never fetches.      | `operator.write`; arbitrary paths need `operator.admin`                  |
| `worktrees.create`         | Create or reuse a named worktree. Write scope skips the setup script. | `operator.write`; arbitrary paths need `operator.admin`                  |
| `worktrees.remove`         | Snapshot and remove. Forced removals report `snapshotError`.          | `operator.admin`                                                         |
| `worktrees.restore`        | Restore a snapshot, or a fresh branch or base without one.            | `operator.admin`, or `operator.sessions.write` for your own conversation |
| `worktrees.gc`             | Queue cleanup and read progress.                                      | `operator.admin`                                                         |
| `worktrees.recoverRemoval` | Finish an interrupted removal.                                        | `operator.admin`                                                         |
| `worktrees.retireSnapshot` | Retire one redundant snapshot.                                        | `operator.admin`                                                         |

Requests with `expectedOwnerId` need `operator.admin` and the matching [capability](/gateway/protocol/versioning#local-state-owner-routing). Recovery and retirement always need that field:

| Method                     | Request beyond `expectedOwnerId`                                                                                                                                               | Result                                                                                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worktrees.create`         | `repoRoot`; optional `name`, `baseRef`, `profiles`, `expectedRepoIdentity`                                                                                                     | Full worktree record, including any `gcProtection`.                                                                                                 |
| `worktrees.remove`         | `id`; optional `retryPreserved` (incompatible with `ifLossless`); mutually exclusive `force`, `ifLossless` (with optional `ownerCleanup: { terminalBefore }`), or `exactState` | `removed`, optional `snapshotRef`, `snapshotError`, `recoveryPath`, `recoveryRetainedUntil`, lossless `cleanup`, and terminal `preserved` metadata. |
| `worktrees.restore`        | `id`; optional `recoverExactState`                                                                                                                                             | Full restored worktree record.                                                                                                                      |
| `worktrees.gc`             | Optional `jobId` to poll; `retryDeferred: true` when queuing                                                                                                                   | Job receipt.                                                                                                                                        |
| `worktrees.recoverRemoval` | `id`, `snapshot` (the expected pending snapshot OID)                                                                                                                           | `removed: true`, optional `snapshotRef`.                                                                                                            |
| `worktrees.retireSnapshot` | `id`, `expectedSnapshotRef`, `expectedSnapshotOid`, `expectedRemovedAt`, `retainedSourceRef`, `expectedRetainedSourceOid`                                                      | `retired: true`, `id`.                                                                                                                              |

`exactState` and `recoverExactState` carry the JSON object, not a path. `ownerKind` is `manual`, `session`, or `workboard`. OIDs are 40 or 64 lowercase hex characters; `indexSha256` is 64. Retained refs must be under `refs/heads/` or `refs/remotes/`.

`worktrees.gc` returns at once. Poll with `{ jobId: "<id>" }`; without it, the call queues a job or returns the running one. Check `state`, not `outcome`, for completion.

| `worktrees.gc` fields | Values                                                                                                                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Job                   | `jobId`, `state` (`queued`, `running`, `completed`, `failed`), `startedAt`, `completedAt`, `error`                                                                                                 |
| Result                | `outcome` (`completed`, `deferred`, `partial`), `removed`, `orphansDeleted`, `orphansRetired`, `retiredCheckoutPaths`, `retiredCheckoutBacklog`, `snapshotsPruned`, `evictions`, `limitsSatisfied` |
| Problems              | `issues` (up to 64), `issueCount`, `eligibleCount`, `deferredCount`, `failedCount` (every failure), `failuresByStage`, `protectedCount`, `protectionReasons`                                       |
| Skips and waits       | `idleSkips` (`notIdle`, `ownerKind`), `removalPressure` (`waits`, `waitedMs`, `waitingSince`)                                                                                                      |
| `gitMaintenance`      | `repoRoot`, `stage` (`packs`, `objects`, `maintenance`, `completed`, `suspended`, `throttled`), `packsBefore`, `packsAfter`, `packsRemoved`                                                        |

Without `expectedOwnerId`, records omit `gcProtection`, and a failed snapshot returns `removed: false` with `snapshotError` instead of an error. If a result is lost, check `worktrees.list` before repeating a change.

## Workboard workspaces

The bundled [Workboard plugin](/plugins/workboard) can run a card in a managed worktree:

```json
{
  "kind": "worktree",
  "path": "/absolute/path/to/source-checkout",
  "branch": "main"
}
```

`path` is the source checkout; optional `branch` is the base ref. With `operator.admin`, Workboard creates or reuses `wb-<card-id>`, runs the subagent there, and writes the path and branch to the card. At run end it removes the worktree only if nothing would be lost. To change the base ref, use a new card.

A caller limited to one workspace can only run cards in that agent's own workspace, and the agent must run in its own writable Docker sandbox without host access. Otherwise nobody picks up the card.

## Shared clone history

Never run `git fetch` or `git pull` with `--depth`, `--shallow-since`, or `--shallow-exclude` in a managed project or its worktrees. They share one history.

If OpenClaw warns about shallow history, run `openclaw doctor --fix` to fetch the rest. This can take up to 30 minutes. If sign-in fails, run `git fetch --unshallow` yourself.

## Related

- [Workboard plugin](/plugins/workboard) — cards that materialize a managed worktree
- [Configuration reference](/gateway/config-runtime#worktreeroot) — where `worktreeRoot` is set
