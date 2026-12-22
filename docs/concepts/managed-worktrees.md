---
summary: "Run agent tasks in isolated git checkouts with automatic snapshots and cleanup"
read_when:
  - You want an isolated branch and checkout for an agent task
  - You are configuring Workboard cards with worktree workspaces
  - You want to store managed worktrees on another disk or in a custom folder
  - You need to restore or clean up an OpenClaw-managed worktree
title: "Managed worktrees"
---

Managed worktrees give an agent task its own git branch and checkout outside the source repository. OpenClaw snapshots tracked and non-ignored untracked files before it removes one, and keeps the checkout if the snapshot fails.

Projects cloned by OpenClaw, including from a repository URL, always start new sessions in managed worktrees; `worktree: false` does not opt out. Registered folders and agent workspaces can also use **Current checkout**. Do not create task worktrees inside a shared project clone: OpenClaw keeps nested Git worktrees it did not register.

## Temporary files

Agent shell commands get `TMPDIR`, `TMP`, and `TEMP` pointing to the checkout's `.openclaw/tmp/`. Use it for disposable builds and clones, for example `mktemp -d "$TMPDIR/validation.XXXXXXXX"`. [Cleanup](#cleanup-rules) deletes entries after 24 hours unchanged, so save durable outputs elsewhere. Explicit environment overrides still apply.

- If the folder cannot be created (`EACCES` or `EROFS`), OpenClaw uses its private temporary directory, which is not snapshotted or cleaned.
- If socket creation fails with `AF_UNIX path too long`, use a shorter workspace path or temp directory.
- Docker and Podman commands use the workspace's `.openclaw/tmp/`, or the container's `/tmp` if that is not writable. Remote execution uses the remote host's environment.

## Start a session in a worktree

In **New session > Place**, choose a Gateway folder, then **Worktree**. The folder must be a Git checkout with at least one commit. You can name the worktree and enter any branch or commit. Branch suggestions come from local refs and do not fetch.

A new chat can start while the checkout finishes. Tools that need the workspace wait for it. Setup scripts, included files, sandboxes, and remote placements finish before the first turn. If preparation fails, the turn ends with a retryable error.

## Existing folders on devices

A paired session host can also run a session directly in an absolute folder on that device. OpenClaw does not clone, snapshot, or remove that folder. For an isolated workspace, choose **New workspace** or a repository source. See [session hosting](/nodes/session-hosting#work-in-an-existing-device-folder).

## Sandboxed sessions

Docker and Podman project sessions run in a private Git checkout. Accepted changes go back to the managed worktree. Host Git metadata and provisioned ignored files are not copied in.

On Btrfs, APFS, and ReFS, checkouts with a committed `pnpm-lock.yaml` can reuse installed dependencies. OpenClaw installs them once in a disposable sandbox without credentials, custom bind mounts, or setup commands, then clones `node_modules` for each session. With `network: "none"`, pnpm runs offline. `worktreeAcceleration: false` turns this off. Reused dependencies can be older than the lockfile until the agent reinstalls. If `node_modules` is missing, the turn tells the agent which `pnpm install` command to run.

To update a writable sandbox workspace from its base, use `github_publish` action `refresh_base` before tests and review. It follows the PR's base branch when the conversation published one. Resolve conflicts, then repeat with `conflictsResolved: true` and the returned `baseCommit`. Direct host sessions do not get this action; merge the base with git. See [Workspace access](/gateway/sandboxing/workspace-access#managed-project-workspaces) for write policy and conflict recovery.

<Warning>
This storage format needs [shared-state schema 35](/reference/database-schemas/state-schema-history#state-schema-35). Before downgrading, let pending workspace operations and `refresh_base` conflicts finish. Older builds refuse the newer schema; rollback needs the verified pre-upgrade backup and its matching build.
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

`worktreeRoot` must be an absolute path on the Gateway host, `~`, or start with `~/`, and the Gateway user must be able to write there. It affects new worktrees only. Existing ones keep their recorded paths, so keep the old storage available. The state database and snapshots stay in the state directory.

See [Configuration reference](/gateway/config-runtime#worktreeroot).

## Capacity and eviction

At the `worktreeMaxCount` limit, OpenClaw removes idle worktrees: first branches merged into the default branch, then squash-landed ones, then the least recently used.

- Manual worktrees and moved branches can be evicted. Each gets a recovery snapshot first and is kept if that fails. Commit or back up work you need.
- Active runs are never evicted. If nothing else can go, creation is refused with the cap and the live owners. Let them finish or raise [`worktreeMaxCount`](/gateway/config-runtime#worktreemaxcount).
- Removed worktrees with retained snapshots do not count.
- Lowering the setting evicts existing worktrees. Raising it does not bypass [disk-space checks](#capacity-and-disk-space).

A create request waits up to 30 minutes for capacity or a busy project, and separately up to 30 minutes for another clone of the same GitHub repository. You can cancel it while it waits. After that, the error shows the inspection and cleanup commands. If a creator crashes, `openclaw worktrees gc` frees its slot and reports the path of the unfinished checkout.

## Filesystem acceleration

New managed worktrees use filesystem cloning when supported:

| Platform | Backend                                                      |
| -------- | ------------------------------------------------------------ |
| Linux    | Btrfs snapshots (no `btrfs` command needed) or XFS reflinks. |
| macOS    | APFS directory clones, including under Rosetta.              |
| Windows  | ReFS block clones, including Dev Drive volumes.              |

Other filesystems (such as NTFS, ext4, and HFS+) use normal Git checkout, as do sparse checkouts and files that use Git filters such as Git LFS. The source repository can be on another filesystem.

To opt out, set `worktreeAcceleration: false`. `FS_SAFE_NATIVE_MODE=off` or `OPENCLAW_FS_SAFE_NATIVE_MODE=off` also disables the native helpers.

- **Windows:** point `worktreeRoot` at a ReFS volume, such as `D:\worktrees`. No administrator access is needed. ReFS can be slower than Git for many small files; opt out if latency matters more than space.
- **macOS:** a destination parent with inheritable ACLs uses Git checkout.

The first accelerated worktree builds a source template; later ones clone it. Templates never change which revision you get. Allow space for one more copy of the tracked files, or two on Btrfs. Templates unused for seven days are removed.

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

If no remote default is available, repair `origin` or pass an explicit base ref. Commits older than seven days produce a warning. A clean primary checkout on the default branch that is only behind the remote is fast-forwarded; other checkouts are left alone. If a repository's refs exceed 8 MiB, choose a base already in the checkout or ask the Gateway administrator.

## Capacity and disk space

OpenClaw checks free space on the destination, Git metadata, source, and state volumes before it creates a worktree:

- 4 GiB per volume, plus twice the estimated checkout and provisioned-file size. Accelerated clones need less; a clone that writes no new data, such as a Btrfs snapshot of the template commit, still uses capacity admission, records a reserve claim and may wait for peer capacity.
- With an executable setup script, an extra 4 GiB or the estimated checkout and provisioned-file size, whichever is larger.
- Removal needs 128 MiB plus the estimated snapshot size. If that does not fit, the checkout is kept.

If free space cannot be read, creation stops with an error. These are estimates, not a quota. OpenClaw does not manage worktrees you create directly with Git.

### Partial clones

New Gateway-cloned projects use `blob:none`: full history, with file contents fetched on demand. If checkout and restore must work offline, use full clones. If a needed object cannot be fetched, creation stops or the checkout is kept. Restore remote access and retry, or recover the objects from a trusted source. Automatic repair of a missing commit never deletes local branches, tags, or worktree HEADs, but can prune `origin` tracking branches deleted upstream. See [Retry policy](/concepts/retry#managed-git-operations).

### Timeouts

| Operation                                              | Limit       |
| ------------------------------------------------------ | ----------- |
| Worktree registration, checkout, removal, object fetch | 5 minutes   |
| Remote-default discovery / fetch                       | 30 s / 60 s |
| `.openclaw/worktree-setup.sh` and other Git commands   | 2 minutes   |
| Automatic Git maintenance                              | 30 minutes  |

A checkout can run past five minutes while it reports progress.

### Git maintenance

The Gateway maintains shared repositories hourly and never runs full GC. It keeps unique objects and reflogs. Agent shells on the Gateway host turn off Git auto-maintenance and auto-GC, and Gateway-cloned projects store `maintenance.auto=false`, `gc.auto=0`, `pack.threads=1`, and `pack.windowMemory=64m`. Your registered repositories keep their own settings.

If a pack failure suspends maintenance, repair the repository and run `openclaw worktrees gc --retry-deferred`, or restart the Gateway.

#### Repositories a sandbox can write

OpenClaw skips host Git maintenance when a local Docker or Podman sandbox can write the repository's files or Git metadata, or when it cannot tell. `--retry-deferred` does not override this. The cleanup report lists a deferred `git-maintenance` issue with the repository and reason.

These count as writable:

- Agent workspaces with `workspaceAccess: "rw"`, and generated sandbox workspaces with `workspaceAccess: "none"`.
- Writable binds, including `browser.binds` of an enabled sandbox browser. They count even with `mode: "off"` if a role requires a sandbox.
- Separate Git directories (`--separate-git-dir`) that a sandbox can write.
- Every repository, when the Gateway itself runs in a container and has a visible writable Docker bind.

Read-only mounts and remote backends such as SSH do not count. Writable repositories also skip orphan-branch cleanup and template refresh. Idle and archived worktrees are still removed. Skipped work resumes once no sandbox can write the repository.

If missing objects block your work, repair the repository in an authorized isolated environment or recover it from a trusted source. A sandbox may already have changed the metadata, even if you make the mount read-only now.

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

Keep patterns narrow; broad ones can copy build outputs and caches. Existing destination files are not overwritten, and symlinked directories are not followed. Removal snapshots include these files except those inside `node_modules`; reinstall dependencies after restoring.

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

Check the `sessions.create` warnings. If OpenClaw cannot verify the request, it skips setup but keeps the worktree. Check the repository and Git origin before retrying. A disconnect or restart can hide a later warning, so confirm setup before you rely on it.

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

For an empty private repository (**New workspace** on paired devices or cloud), call `sessions.create` with `worktree: true` and `worktreeSource: "empty"`. Omit `cwd`, project, repository, external catalog, `execNode`, and `worktreeBaseRef`. These are stored under `<openclaw-state-dir>/worktree-sources/empty`.

### Start from the apps

Use **New session > Place** in the Control UI, Chat actions on iOS, or the control beside New Chat on Android. **Projects** needs [`operator.write`](/gateway/operator-scopes); arbitrary folders need `operator.admin`.

[Cloud setup](/gateway/cloud-workers/dispatching-a-session) can run separately on paired devices and cloud profiles. With `repository.url`, setup on a fresh worker needs profile approval and admin privileges at creation and dispatch.

Suggestions from `suggest_task` expire on restart. The TUI's **Start in a new session** uses the suggested folder directly (`taskSuggestions.accept`, `mode: "local"`). The RPC also supports `worktree` (default), `session`, and `cloud`.

### Ownership and parameters

All runs in a session share its worktree. Creation needs `operator.write`. Git hooks and filesystem monitors stay disabled.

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

| Action                          | Worktree                                                                                                                                                                                         |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/new`, `/reset`, or idle reset | Kept.                                                                                                                                                                                            |
| Plain **New Chat**              | The old one is left to cleanup.                                                                                                                                                                  |
| Archive                         | Snapshotted and removed in the background.                                                                                                                                                       |
| Unarchive                       | Branch and saved changes restored, or a retry prompt while cleanup runs. A message reopens an archived session only if its workspace still exists. After the 30-day retention, start a new task. |
| Delete                          | Snapshotted and removed, even with unpushed work. If it cannot be removed, `worktreePreserved` gives the reason.                                                                                 |

`sessions.delete` with `archivedOnly: true` returns before cleanup; check `runEndCleanup` in `worktrees.list`.

To move a conversation from a managed worktree back to its original folder, call `sessions.create` with `parentSessionKey` set to the old key, `cwd` set to the original workspace, `worktree: false`, `emitCommandHooks: false`, and no `key`.

### Restore a removed workspace

A conversation whose worktree was removed shows a restore prompt instead of the composer:

- **Restore workspace** recovers the snapshot, including uncommitted work. An invalid snapshot reports an error.
- **Restore fresh checkout** appears when there is no snapshot. It recreates the branch, or the base.

Administrators and the person who started the conversation can restore it (`worktrees.restore`, five-minute limit). Administrators can also use **Settings > Worktrees**. If neither option works, ask an administrator or start a new conversation. Sending a prompt never restores a workspace.

An automation that targets the conversation (`--session session:<key>`) records "Bound automation worktree is missing, retired, or mismatched." until you restore it. Archiving can pause bound automations; [re-enable them](/automation/cron-jobs/troubleshooting) after restoring.

## Troubleshoot creation

| Error                         | Action                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| `git checkout has no commits` | Create an initial commit in the source repository. `git init` alone is not enough.                     |
| `git worktree add failed`     | Read the final Git error lines. `Preparing worktree` and `Updating files` are progress, not the cause. |
| `timed out after 300 seconds` | A checkout hit its five-minute limit. Check repository access and free disk space.                     |
| `timed out after 120 seconds` | Another Git command hit its two-minute limit.                                                          |
| Output-limit error            | The command exceeded its output capture limit.                                                         |

If a Git operation on the same repository blocks registration for 30 seconds, retry.

A failed creation may leave its checkout and branch. Before retrying, inspect `git -C <repo-root> worktree list` and `git -C <repo-root> branch --list 'openclaw/*'`, and check for work before deleting anything.

If a checkout's `.git` link points to missing metadata, OpenClaw keeps the files and refuses to reuse it. Restore the original repository metadata before `git worktree repair`; another clone cannot recover the index or unpushed history.

For slow creation, read the `managed worktree preparation` log. It has `errorClass`, `errorPhase`, and the wait phases `allocationWait`, `mutationWait`, `capacityWait`, and `workspaceWait`. Phases overlap, so do not add them.

## Snapshots, cleanup, and restore

Before ordinary removal, OpenClaw saves a snapshot, kept for 30 days:

- Changed worktrees: a commit at `refs/openclaw/snapshots/<id>`.
- Clean worktrees: HEAD at `refs/openclaw/snapshots/clean-v1/<id>`.
- Provisioned ignored files (except `node_modules`) and accepted sandbox files, stored with the snapshot.

| To                                                | Use                                                                                                                           |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Remove with a snapshot                            | `openclaw worktrees remove <id>`                                                                                              |
| Refuse to remove changed or unpushed work         | `openclaw worktrees remove <id> --if-lossless`                                                                                |
| Remove only after a session ended long enough ago | `--owner-terminal-before <ms>`: an epoch cutoff at least 24 hours old. Implies `--if-lossless` and rechecks session activity. |
| Remove even if the snapshot fails                 | `openclaw worktrees remove <id> --force`. Unsaved work can be lost.                                                           |

`--owner-terminal-before` keeps a worktree with any ignored or untracked files, including `node_modules`. If removal reports a pending integration, finish the `github_publish` action (`prepare_pr` or `refresh_base`) first.

Cleanup keeps a worktree as `branch-moved` when its branch has commits HEAD lacks, was renamed, or is checked out elsewhere. Otherwise removal also deletes the branch, and restore recreates it. Files are deleted in the background, so disk space can return later.

### Cleanup rules

Cleanup runs after startup, hourly, and when a session is archived:

| Rule      | Behavior                                                                                                                                                                                                                                                                            |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scratch   | Deletes `.openclaw/tmp/` entries after **24 hours** unchanged in worktrees, project checkouts, and agent and sandbox workspaces, plus `node-coverage-*` temp directories. Not configurable. Live or queued runs protect them. Shown as `file expired (scratch cleaned after 24 h)`. |
| Run end   | Removes the worktree only when `git status --porcelain` and `git log HEAD --not --remotes --oneline` are empty.                                                                                                                                                                     |
| Idle      | After 7 idle days, snapshots and removes Workboard and session worktrees, even with changes. Archived or missing owners qualify immediately. Manual worktrees are exempt.                                                                                                           |
| Count     | Enforces `worktreeMaxCount` ([eviction](#capacity-and-eviction)).                                                                                                                                                                                                                   |
| Retention | Deletes snapshots after 30 days.                                                                                                                                                                                                                                                    |
| Locks     | Keeps worktrees with foreign Git locks and nested user repositories.                                                                                                                                                                                                                |

Live or queued work always protects a checkout. If `pending-merge` blocks an archived sandbox session, finish the original `github_publish` action and retry. Heavy disk I/O can delay removals.

[Gateway suspension](/gateway/external-apps#cooperative-host-suspension) pauses cleanup. Changing the worktree root, capacity, agent workspaces, session storage, or sandbox mode cancels a running job; start it again. When cleanup makes no progress, the Gateway logs one error with the top reason.

### Preserved worktrees

| Cause                                        | Automatic retries                                 |
| -------------------------------------------- | ------------------------------------------------- |
| Git timeout                                  | After 2 hours, doubling up to 24 hours.           |
| Missing objects, `EACCES`, `EPERM`           | After 2 and 4 hours, then stop.                   |
| Nested Git repository                        | None.                                             |
| Rejected sandbox checkpoint or oversize file | None. Files over 64 MiB must be moved or reduced. |
| Unsafe path in a pending guest checkpoint    | None. Rename the entry and checkpoint again.      |

Read the reasons with `openclaw worktrees list` (or `--json`). Fix the cause, then run `openclaw worktrees gc --retry-deferred`, or `openclaw sandbox recover` if the error suggests it. Retries still need a complete snapshot.

If a checkout's Git metadata is gone, cleanup drops the record but keeps the files and lists them in `retiredCheckoutPaths` (exit code 0). You cannot restore that record; recover the work into a separate checkout.

### Interrupted removal

An interrupted deletion keeps a copy at `refs/openclaw/removals/<id>`. Keep the files, branch, refs, and state database, and do not force or prune. If the worktree was clean, stop editors and terminals, then run:

```bash
openclaw worktrees recover-removal <id> --snapshot <pending-commit> --json
```

It restores missing files and finishes the removal. It refuses if files, refs, or the index changed, or if something still uses the checkout; fix that and run it again. It does not handle changed, provisioned, sandbox, or exact-state worktrees.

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

Omit `ownerId` for a manual worktree. You cannot combine this with `--force` or `--if-lossless`. Any change, live run, or foreign lock keeps the worktree. It needs a full, non-sparse checkout with Git file refs.

**This archives the worktree; it does not free disk space right away.** The checkout moves to `recoveryPath` until `recoveryRetainedUntil`; do not work there. The snapshot is at `refs/openclaw/snapshots/exact-v1/<id>` for 30 days. Restore refuses if HEAD or the index changed. If a restore is interrupted:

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

When a local Gateway is running, changes go through it with `operator.admin`, never to a remote Gateway. If it is too old or the reply is uncertain, check `worktrees list --json`, then upgrade it, or stop it and retry offline. See [local state owner routing](/gateway/protocol/versioning#local-state-owner-routing).

- `list` shows missing checkouts as `retirementCandidates`.
- `list --json` adds `cleanup` for failed removals: `state` (`preserved` or `retrying`), `reason`, `attempts`, and `nextAttemptAt` (or `null`).
- `remove` on a preserved worktree exits 1 with `{ "removed": false, "preserved": { ... } }`. After fixing the cause, add `--retry-preserved`, which works with `--force` or `--exact-state` but not `--if-lossless`.
- `remove --if-lossless --json` returns `removed` and `cleanup`. A kept worktree has `removed: false`.
- `gc` queues cleanup and prints `openclaw worktrees gc --job <id>` for progress. Only the latest job is kept, until restart. It also deletes orphaned `openclaw/*` branches. Offline, it runs in the foreground and exits nonzero on partial cleanup.
- An empty or offline `--job` value, or an unreadable exact-state file, exits 1.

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

For a workspace-bound caller, `path` must match the target agent workspace, and the card runs there directly. The target needs a writable, non-shared Docker sandbox that matches the requested mounts and policy, without elevated execution, host control, host-wide sessions, persisted host/node execution, or unclassified plugin and MCP tools. Otherwise the card stays unclaimed.

## Shared clone history

OpenClaw and `openclaw doctor` warn when a managed base has shallow history. Run `openclaw doctor --fix` in a maintenance window to fetch full history (30-minute timeout). It uses no stored credentials; if authentication fails, unshallow the clone manually.

Never run `git fetch` or `git pull` with `--depth`, `--shallow-since`, or `--shallow-exclude` in a managed base or its worktrees. They share one history.

## Related

- [Workboard plugin](/plugins/workboard) — cards that materialize a managed worktree
- [Configuration reference](/gateway/config-runtime#worktreeroot) — where `worktreeRoot` is set
