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

Projects cloned by OpenClaw always start new sessions in managed worktrees, even when a saved folder points to the clone root; `worktree: false` does not opt out. The project picker offers **New worktree** for these clones. Registered folders and agent workspaces can also use **Current checkout**. Opening a repository URL also allocates a managed worktree. Do not create task worktrees inside a shared project clone. OpenClaw preserves unregistered nested Git worktrees because it cannot prove who owns them.

## Temporary files

Agent shell commands receive `TMPDIR`, `TMP`, and `TEMP` pointing to the checkout's `.openclaw/tmp/`, including local Codex shells (and Code Mode) and local CLI agent processes. Keep disposable builds and temporary clones there, for example `mktemp -d "$TMPDIR/validation.XXXXXXXX"`. The [scratch cleanup policy](#snapshots-cleanup-and-restore) deletes them, so save durable outputs elsewhere. Explicit command or sandbox environment overrides still apply.

- If scratch creation fails with `EACCES` or `EROFS`, OpenClaw uses its private temporary directory when a safe one exists. That fallback is not snapshotted or cleaned as scratch.
- A deeply nested workspace can make socket creation fail with `AF_UNIX path too long`. Use a short workspace path, or point the temp variables at a short directory and remove it afterward.
- Docker and Podman use private `/tmp`, `/var/tmp`, and `/run` tmpfs mounts. Their commands default to `.openclaw/tmp/` in the workspace mount, or the container's `/tmp` if that is not writable. Remote execution uses the remote host's environment. OpenClaw does not sweep host `/tmp`.

## Start a session in a worktree

Branch pickers show cached local refs while discovery refreshes in the background. Discovery never fetches or scans checkout contents. Session creation validates the selected base before changing a checkout. **Recents** keeps the selected folder rather than the repository root.

A new chat can begin its first model turn while the checkout finishes. Prompt files (project instructions, workspace skills) are prepared from the selected commit first. Workspace tools, including PDF analysis, local attachments, and generation from local references, wait for the checkout; other tools run immediately. A preparation failure ends the turn with a retryable error. If workspace ownership is lost, retry; if your access was revoked, restore it first.

Preparation finishes before the first turn for authorized executable setup scripts, included files, unsupported checkout transforms, or required project configuration; when bootstrap hooks such as `bootstrap-extra-files` are active; for sandboxed projections and required remote-worker placements; and for Codex configurations without native tool-hook admission or plugins that read workspace files while building tools.

Registration waits at most 30 seconds for another Git operation on the same repository, then reports a retryable error.

## Existing folders on devices

An existing folder on a device is separate from a managed worktree. A compatible paired session host can run a session directly in an absolute folder on that device. OpenClaw does not clone, snapshot, transfer, reconcile, or remove that folder. Choose **New workspace** or a repository source for an isolated, OpenClaw-managed workspace instead. See [session hosting](/nodes/session-hosting#work-in-an-existing-device-folder).

## Sandboxed sessions

Sandboxed project sessions (Docker and Podman) run in a private Git checkout. The managed worktree remains the source of truth for accepted changes. Host Git metadata and provisioned ignored files are not copied in.

On Btrfs, APFS, and ReFS, private checkouts with a committed `pnpm-lock.yaml` can reuse installed dependencies. OpenClaw installs once in a disposable sandbox, using the sandbox image, network restrictions, and guest path but no credentials, custom bind mounts, or setup commands. It then clones the result per session. Only `node_modules` directories are shared, and repository code never runs on the host. With `network: "none"`, pnpm runs offline. After the Gateway starts, templates for recent repositories are prepared in the background when the host is idle. `worktreeAcceleration: false` disables this.

A template is reused fully only with the same image and build settings, lockfile, package manifests, and pnpm configuration. Otherwise startup clones the newest ready template for the same image and build settings and advances its source to the selected commit; its dependencies can predate the lockfile until the agent reinstalls. With no ready template, or one whose `.gitattributes` differs, the session uses a source-only checkout and requests a template for that commit, as it does for missing lockfiles, unsupported filesystems, unavailable images, failed installs, and pnpm stores outside `node_modules`. If there is a lockfile but no `node_modules`, the turn tells the agent which `pnpm install` command to run. An existing session keeps its own dependencies.

See [Workspace access](/gateway/sandboxing/workspace-access#managed-project-workspaces) for write policy, reconciliation, and conflict recovery. To update a writable sandbox workspace from its base, use `github_publish` action `refresh_base` before tests and Auto Review. For a PR published from this conversation, it follows the PR's current base branch. Resolve conflicts and repeat with `conflictsResolved: true` and the returned `baseCommit`. Direct host sessions do not get this action; merge the base with git before publishing.

This storage format requires [shared-state schema 35](/reference/database-schemas/state-schema-history#state-schema-35). Before downgrading, let pending workspace operations and any `refresh_base` conflicts finish. Older builds refuse the newer schema; rollback requires the verified pre-upgrade backup and its matching build.

## Choose where worktrees are stored

By default, OpenClaw stores managed checkouts under `<openclaw-state-dir>/worktrees`. Set the global `worktreeRoot` option in `openclaw.json` to use another folder or disk:

```json5
{
  worktreeRoot: "/mnt/workspaces/openclaw-worktrees",
}
```

Use an absolute path on the Gateway host, `~`, or a path beginning with `~/`. Relative paths are rejected. The Gateway user must be able to create and write the directory.

The setting applies to all managed worktrees (session, manual, and Workboard); there is no per-agent override. It moves checkouts only: the state database, provisioned-file snapshots, limits, and cleanup stay with the state directory. Changing it affects new worktrees only. Existing worktrees keep and restore to their recorded paths, so keep the old storage available until you no longer need them. In a custom location, cleanup touches only registered worktrees and acceleration templates.

See [Configuration reference](/gateway/config-runtime#worktreeroot).

## Capacity and eviction

`worktreeMaxCount` limits live managed worktrees and pending creations across all agents, repositories, and owners sharing the state directory. The default is **4096**. There is no per-agent or per-repository cap:

```json5
{
  worktreeMaxCount: 8192,
}
```

Eviction prefers branches merged into the default branch, then squash-landed branches, then idle worktrees from least recently used. At the cap, a create or restore tries idle worktrees for up to 8 attempts or about 5 seconds, then reports the cap error.

- Manual worktrees and moved branches can be evicted. A worktree is kept if its recovery snapshot fails or a retry delay or preservation receipt protects it. Commit or back up work you need.
- Active runs are never evicted. If creation would require it, OpenClaw refuses and names the cap and the live owners. Let them finish or raise `worktreeMaxCount`.
- Removed worktrees with retained snapshots do not count.
- With a cap of 32 or more, background cleanup frees 5% of slots (16 to 256) once the cap is reached, when enough idle worktrees qualify.
- Eviction never removes source repositories or Git storage other worktrees need, including `git clone --shared` donors.
- Lowering the setting evicts existing worktrees. Raising it does not bypass [disk-space checks](#capacity-and-disk-space). See [`worktreeMaxCount`](/gateway/config-runtime#worktreemaxcount).

Creation shares one 30-minute contention budget for capacity and a busy registered project, and separately waits up to 30 minutes for another clone of the same GitHub repository. The request stays pending and cancellable, then continues without a resend. After that, it reports the inspection and cleanup commands. If a creator crashes, the next allocation or `openclaw worktrees gc` frees its slot but keeps the unfinished checkout and reports its path for manual recovery.

## Filesystem acceleration

New managed worktrees use filesystem cloning automatically when supported:

| Platform | Backend                                                      |
| -------- | ------------------------------------------------------------ |
| Linux    | Btrfs snapshots (no `btrfs` command needed) or XFS reflinks. |
| macOS    | APFS directory clones, including under Rosetta.              |
| Windows  | ReFS block clones, including Dev Drive volumes.              |

NTFS, ext4, HFS+, and other filesystems use normal Git checkout (parallel by default for 100 or more files), as do failed clones, unavailable native helpers, sparse checkout, and effective checkout filters or external attributes. Installing Git LFS alone doesn't prevent acceleration; a tracked file using a configured filter, or filter usage Git can't determine, selects normal checkout. Accelerated paths never silently fall back to file copies. The source repository can be on another filesystem.

To opt out:

```json5
{
  worktreeAcceleration: false,
}
```

Omitting the option or setting `true` enables automatic selection; `false` uses Git checkout and file copying for new worktrees. `FS_SAFE_NATIVE_MODE=off` or `OPENCLAW_FS_SAFE_NATIVE_MODE=off` also disables the native helpers.

- **Windows:** point `worktreeRoot` at a ReFS volume, such as `D:\worktrees`. No administrator access is needed. Partial file tails and metadata still use space. ReFS can be slower than Git for many small files; set `worktreeAcceleration: false` if latency matters more than storage.
- **macOS:** APFS clones do not apply inherited ACLs, so OpenClaw uses Git checkout when the destination parent has inheritable ACLs or ACL inspection fails. Do not customize ACLs in the template cache.

The first accelerated worktree builds a template through Git; later ones clone it. OpenClaw keeps one template per repository, destination, and checkout mode, and retires templates unused for seven days. A ready template is validated when published or advanced, not before each reuse. Templates never change which revision you get: OpenClaw [selects the base](#layout-and-names) the same way with or without one. If the template is at another commit, Git applies the changes to the private copy before the chat starts. After a successful accelerated create, and again when idle, the Gateway fetches and advances the template in place to the default branch tip; the post-create refresh runs even under load. Creates that arrive during the advance wait for it, and an interrupted advance is rebuilt on the next create. If an idle fetch fails, background refresh stops for that repository until another accelerated create succeeds, and a new refresh waits until two minutes after the previous one began. Templates hold source only. Each worktree applies `.worktreeinclude`. `.openclaw/worktree-setup.sh` runs only when authorized. On Btrfs, the first eligible project chat on the default branch uses a normal Git checkout; after its first turn, the Gateway builds a separate template for later chats when Git filters allow, so allow space for two copies of the tracked files.

## Repository source profiles

Full source remains the default. To select a repository-owned sparse source profile when creating a **new** worktree:

```bash
openclaw worktrees create /path/to/repo --name gateway-task --source-profile gateway
openclaw worktrees create /path/to/repo --name combined-task --source-profile gateway --source-profile tooling
```

Track plain UTF-8 cone-directory lists in `.openclaw/worktree-profiles/<name>` at the checkout commit. Names use lowercase letters, digits and hyphens (up to 64 characters, starting with a letter or digit). Each nonempty line names a tracked repository-relative directory; do not use comments, globs, absolute paths or parent traversal. Repeated profiles combine. Git cone mode also keeps root files. Profiles do not install or build, and cannot shrink reused or restored worktrees.

`--profile` still selects runtime state; `--source-profile` only selects repository source:

```bash
openclaw --profile work worktrees create /path/to/repo --name task --source-profile gateway
```

Expand before native work or whole-repository checks (PR gates still need full source):

```bash
git -C /path/to/worktree sparse-checkout disable
```

If sparse checkout fails after registration, the partial checkout is kept; inspect it and use a new name. Profiles use plain Git checkout. Later full checkouts of the repository can still use acceleration.

## Layout and names

Each worktree lives at:

```text
<worktreeRoot>/<repo-fingerprint>/<name>
```

The fingerprint is the first 16 hex characters of a SHA-256 over the Git common directory and origin URL. A supplied name must match `[a-z0-9][a-z0-9-]{0,63}` and is used as given; only a supplied name reuses or restores an existing record. Otherwise OpenClaw generates a crustacean-themed name such as `brisk-lobster-3f9a1c`, with part of the worktree ID so it is unlikely to collide with old GitHub branches. Names taken locally get a numeric suffix.

OpenClaw creates branch `openclaw/<name>` from the base ref:

| Base ref                                            | Start point                                                                                                                                           |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| None, with `origin`                                 | Fetched remote default branch, even when the source template is older. On fetch failure, the last-fetched default with a warning. Never local `HEAD`. |
| None, no `origin`                                   | Primary checkout's current `HEAD`, even detached. Logs `local HEAD (no origin remote)`.                                                               |
| `origin/<default>`, `refs/remotes/origin/<default>` | Fetched `origin/<default>` tip.                                                                                                                       |
| Bare `<default>` such as `main`                     | Fetched `origin/<default>`, unless the local branch has commits `origin` lacks.                                                                       |
| `refs/heads/<default>` or any other ref             | That exact commit. It must resolve; OpenClaw never substitutes another base.                                                                          |

If no remote default is available, repair `origin` or pass an explicit base ref. A clean primary checkout on a default branch that is strictly behind the remote is fast-forwarded; dirty, diverged, sparse, locked, detached, or mid-rebase checkouts are left alone. Commits older than seven days produce a warning.

For a session from a GitHub URL whose explicit base is missing locally, OpenClaw refreshes the managed clone and retries. Ref inventories over 8 MiB are rejected; choose a base already in the checkout or ask the Gateway administrator.

## Capacity and disk space

After the [count check](#capacity-and-eviction), OpenClaw checks free space on the destination, Git metadata, source, and state volumes:

- A 4 GiB reserve per volume, plus twice the estimated checkout and provisioned-file size. A reusable accelerated template needs only clone metadata space; a clone that writes no new data, such as a Btrfs snapshot of the template commit, still uses capacity admission, records a reserve claim and may wait for peer capacity.
- An executable setup script needs extra room: the larger of 4 GiB or the estimated checkout plus provisioned-file size.
- Snapshot removal needs 128 MiB plus the estimated snapshot writes. If it cannot fit, the checkout is kept.
- An unavailable capacity reading stops allocation with an actionable error.

These are estimates, not a quota. Worktrees created directly with Git are outside the managed lifecycle.

### Partial clones

New Gateway-cloned projects use `blob:none`: full history, with file contents fetched on demand. Existing clones keep their filter. Use full clones if checkout and restore must work offline. Creation and removal fetch missing contents in one batch. A missing promisor remote, failed fetch, or still-missing object stops creation or keeps the checkout; restore remote access and retry, or recover the objects from a trusted source. Transient fetch failures retry once ([Retry policy](/concepts/retry#managed-git-operations)), and a ref whose commit is missing gets one bounded repair attempt that never deletes local branches, tags, or worktree HEADs but can prune `origin` tracking branches deleted upstream.

### Timeouts

| Operation                                              | Limit       |
| ------------------------------------------------------ | ----------- |
| Worktree registration, checkout, removal, object fetch | 5 minutes   |
| Remote-default discovery / fetch                       | 30 s / 60 s |
| `.openclaw/worktree-setup.sh` and other Git commands   | 2 minutes   |
| Automatic Git maintenance                              | 30 minutes  |

A checkout that keeps reporting progress can run past five minutes; five minutes without output stops it.

### Git maintenance

Agent shells on the Gateway host disable Git auto-maintenance and auto-GC. Gateway-cloned projects also store `maintenance.auto=false`, `gc.auto=0`, `pack.threads=1`, and `pack.windowMemory=64m`. Registered repositories keep their own settings. Sandboxes, nodes, and external app-server peers keep their own policy.

Instead, the Gateway maintains shared repositories hourly (and sooner when 512 or more small packs pile up): it consolidates small packs, runs commit-graph and loose-object tasks, and on Linux removes abandoned temporary packs older than 24 hours. It keeps unique objects and reflogs and never runs full GC. A locked commit-graph waits for the next hourly pass. A pack crash or memory refusal defers that repository for 15 minutes; other pack failures suspend it until restart. After a repair, run `openclaw worktrees gc --retry-deferred`.

#### Repositories a sandbox can write

OpenClaw skips host Git maintenance for a repository when a local Docker or Podman sandbox can write its files or Git metadata, or when that access can't be determined. This applies to scheduled and archive-triggered runs, `openclaw worktrees gc`, and `--retry-deferred`; retrying cannot override it. The cleanup receipt lists a deferred `git-maintenance` issue with the repository and reason, and other repositories still get maintenance.

OpenClaw reads each agent's configured mounts without calling Docker. Writable access includes:

- Agent workspaces with `workspaceAccess: "rw"` and generated sandbox workspaces with `workspaceAccess: "none"` (the entire workspace root for shared scope). A generated workspace whose owner can't be identified counts as writable.
- Writable binds, including those of an enabled Docker sandbox browser, where `browser.binds` replaces the shell binds. They also count when a role requires a sandbox despite `mode: "off"`.
- Separate Git directories (`--separate-git-dir`) that a sandbox can write.

Read-only mounts don't count, even nested in a writable one, unless another writable mount exposes the same files. Remote backends such as SSH use an uploaded copy and don't count. When the Gateway runs in a container, a visible writable Docker bind defers maintenance for every repository, and read-only mounts inherited from the Gateway aren't recognized.

Writable repositories also skip automatic orphan-branch cleanup, post-create and idle template refresh, and sandbox dependency templates. New worktrees still use the ready template and the Git-selected revision. Cleanup can still use Git to remove idle and archived worktrees and expire snapshots. Skipped work resumes once no sandbox can write the repository.

If missing objects block your work, repair the repository inside an already authorized isolated environment or recover it from a trusted source; OpenClaw doesn't fall back to host repair. Making a mount read-only doesn't show whether a sandbox already changed the metadata.

#### Object store safety

Do not replace a managed project's object store with a fresh clone: it would lose unpublished commits, snapshots, and reflogs. Do not run `maintenance run --task=incremental-repack` on partial clones; Git versions including 2.56 can drop the promisor marker.

## Provision ignored files

Add `.worktreeinclude` at the source repository root to copy selected ignored, untracked files into a new worktree. It uses gitignore syntax, one pattern per line, with `#` comments:

```gitignore
.env.local
fixtures/generated/**
```

The file does not need to be committed. Without it, nothing is copied. Keep patterns narrow; broad ones can copy build outputs and caches. Only files git reports as ignored and untracked are copied. Existing destination files are not overwritten, symlinked directories are not followed, and modes and timestamps are preserved.

Removal snapshots skip provisioned files inside `node_modules`; reinstall dependencies after restoring. Other provisioned files remain recoverable.

## Run repository setup

Directly connected administrators (`operator.admin`) can request host setup for trusted repositories with `openclaw gateway call sessions.create --admin --params '{"worktree":true}'` or `worktree: true` via `@openclaw/gateway-client`. Selecting a project or `projectGitUrl` alone skips setup, as do sandboxed sessions and required cloud profiles.

OpenClaw rechecks permission before setup. Only the original request can resume setup after restart for that session and repository. Later messages can retry checkout only.

Check `sessions.create` warnings. If verification fails, OpenClaw skips setup but keeps your worktree. Check the repository and Git origin before retrying. While verification is pending, confirm setup before use. Only the requester receives later warnings. Disconnects or restarts can prevent delivery.

When allowed, OpenClaw runs the source repository’s executable `.openclaw/worktree-setup.sh` in the new worktree with these variables.

```text
OPENCLAW_SOURCE_TREE_PATH=<source checkout>
OPENCLAW_WORKTREE_PATH=<managed worktree>
```

A nonzero exit removes the worktree and branch. Failures include recent output and exit code, signal or 120-second timeout. Check downloads, services and interactive prompts. Setup has no config key. Initialize submodules in the script even with `submodule.recurse`.

## Session worktrees

Visible and hidden `sessions_spawn` children skip host setup.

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

The first turn waits for checkout. `cleanup: "delete"` snapshots and removes it. `"keep"` allows idle and archive cleanup. `projectId`, `worktreeName` and `worktreeBaseRef` require `worktree: true`. `projectId` excludes `cwd`. Only visible children accept `group`, `projectGitUrl` or cloud placement. ACP rejects [worktree parameters](/tools/subagents/tool-reference#tool-parameters). Same-agent children without `cwd` get separate worktrees from the parent’s repository or project.

For **New workspace** on paired devices or cloud, `sessions.create` uses `worktree: true` and `worktreeSource: "empty"` for a private repository under `<openclaw-state-dir>/worktree-sources/empty`. Omit `cwd`, project, repository, external catalog, `execNode` and `worktreeBaseRef`.

### Start from the apps

In **New session > Place**, choose a Gateway folder, then **Worktree**. Only Git checkouts with commits qualify. Other folders run directly. Optionally name the worktree and enter any branch or commit. Suggestions include up to 100 local and 100 remote refs. **Projects** needs [`operator.write`](/gateway/operator-scopes). Arbitrary folders require `operator.admin`. Use Chat actions on iOS or look beside New Chat on Android.

Control UI chats skip [host setup](#run-repository-setup) for selected, remembered and automatic worktrees. Project moves and suggested tasks also skip it. **Start in Terminal** can run it for administrators via `worktrees.create`.

Paired devices and cloud profiles use Gateway mirrors. [Cloud setup](/gateway/cloud-workers/dispatching-a-session) can run separately, including for suggested tasks. `repository.url` bypasses mirroring. Setup on fresh workers then needs profile approval and admin privileges at creation and dispatch.

Session and chat report failed commands and exits or timeouts.

Suggestions from `suggest_task` expire on restart. TUI **Start in a new session** uses the suggested folder directly (`taskSuggestions.accept`, `mode: "local"`). RPC also supports `worktree` (default), `session` and `cloud`.

### Ownership and parameters

All runs share the session worktree, preserving repository-relative subdirectories. Creation needs `operator.write`. Git hooks and filesystem monitors stay disabled. `.worktreeinclude` applies to everyone.

`sessions.create` options:

| Field                       | Notes                                                                                                                                      |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `cwd`                       | Absolute Gateway folder. Inside an agent workspace with `operator.write`; elsewhere needs `operator.admin`.                                |
| `worktree`                  | `true` creates a managed worktree from `cwd` or the workspace.                                                                             |
| `worktreeBaseRef`           | Base ref; must resolve to a commit and stays pinned across retries.                                                                        |
| `worktreeName`              | Branch becomes `openclaw/<name>`. Default: label or generated title (40 characters max) plus a six-character ID, or a crustacean fallback. |
| `repository: { url, ref? }` | Remote-owned repository session without a Gateway path.                                                                                    |

Outside incognito, fallback names publish to `openclaw/<label or title>-<worktree ID suffix>`. With initial input, creation returns early. Chat shows progress. Session rows store `worktree: { id, branch, repoRoot }`.

### Reset, archive, and delete

`/new`, `/reset`, and idle resets keep the worktree. Plain **New Chat** leaves it to cleanup.

If an older publication moved a conversation into a managed worktree, continue in the original folder with `sessions.create`: `parentSessionKey` set to the old key, `cwd` set to the original workspace, `worktree: false`, `emitCommandHooks: false`, and no `key`.

Archiving returns at once; cleanup snapshots and removes the checkout in the background. Unarchiving restores the branch and saved changes, or asks you to retry while cleanup runs. A message reopens an archived session only if its workspace still exists. After the 30-day retention, start a new task.

Deleting a session snapshots and removes its worktree, even with unpushed work. If cleanup cannot finish, `worktreePreserved` gives one reason: owner mismatch, active use or competing cleanup, a foreign Git lock, snapshot failure, or another cleanup failure. `sessions.delete` with `archivedOnly: true` returns first; check `runEndCleanup` in `worktrees.list`.

### Restore a removed workspace

A conversation whose worktree was removed shows a restore prompt instead of the composer. **Restore workspace** recovers the snapshot, including uncommitted work. Without a snapshot, **Restore fresh checkout** recreates the branch (or the base) when the path is free and the repository is valid. Otherwise, ask an administrator or start a new conversation. Invalid snapshots report an error instead of falling back.

The button calls `worktrees.restore` and is shown to administrators and the conversation's starter; **Settings > Worktrees** offers it to administrators. Restore has a five-minute budget. Sending a prompt never restores a workspace.

An automation targeting the conversation (`--session session:<key>`) records "Bound automation worktree is missing, retired, or mismatched." until you restore it. Archiving can pause bound automations; [re-enable them](/automation/cron-jobs/troubleshooting) after restoring.

## Troubleshoot creation

| Error                         | Action                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| `git checkout has no commits` | Create an initial commit in the source repository. `git init` alone is not enough.                     |
| `git worktree add failed`     | Read the final Git error lines. `Preparing worktree` and `Updating files` are progress, not the cause. |
| `timed out after 300 seconds` | A checkout hit its five-minute limit. Check repository access and free disk space.                     |
| `timed out after 120 seconds` | Another Git command hit its two-minute limit.                                                          |
| Output-limit error            | The command exceeded its output capture limit.                                                         |

A signal or nonzero exit alone is not a timeout; read the `fatal:` or `error:` detail.

A failed creation may leave its checkout and branch. Before retrying, inspect `git -C <repo-root> worktree list` and `git -C <repo-root> branch --list 'openclaw/*'`, and check for work before deleting anything.

If a checkout's `.git` link points to missing metadata, OpenClaw keeps the files and refuses to reuse it. Restore the original repository metadata before `git worktree repair`; another clone cannot recover the index or unpushed history.

Preparation logs (`managed worktree preparation`) include `errorClass`, `errorPhase`, wait phases (`allocationWait`, `mutationWait`, `capacityWait`, `workspaceWait`), provisioning phases, the private template advance (`templateAdvance`), `copyDetails`, and `templateDetails`. Phase durations overlap; do not add them.

## Snapshots, cleanup, and restore

Before ordinary removal, OpenClaw saves a recovery point:

- Dirty worktrees: a snapshot commit at `refs/openclaw/snapshots/<id>`.
- Clean worktrees: HEAD pinned at `refs/openclaw/snapshots/clean-v1/<id>`.
- Provisioned ignored files (except `node_modules`) and accepted sandbox files are stored with the snapshot.

If the snapshot fails, removal stops unless `--force` allows losing it. Ordinary removal is still a forced Git removal after the snapshot; for a non-force removal that keeps dirty or unpushed work, use `openclaw worktrees remove <id> --if-lossless` (not with `--force`). If removal reports a pending integration, finish the `github_publish prepare_pr` or `refresh_base` action first.

For inventory-based cleanup, `--owner-terminal-before <ms>` implies `--if-lossless` and needs an epoch cutoff at least 24 hours old. A terminal listing alone never authorizes removal: OpenClaw rechecks session status, bindings, and session and checkout activity against the cutoff, and active controllers or live worker placements protect the checkout. This mode keeps any ignored or untracked files, including `node_modules` and `.worktreeinclude` copies.

If the recorded branch has commits HEAD lacks, is checked out elsewhere, or is blocked by a renamed branch, cleanup keeps the worktree as `branch-moved`. Otherwise it deletes the branch with `git branch -d`. Removal never runs `git worktree prune`.

Ordinary removal releases the checkout name first and deletes the files in the background, so disk space can return later. Host I/O pressure, a process still using the files, or high Btrfs metadata reservations can pause deletion. On Linux, retired checkouts and source templates that are Btrfs subvolumes are deleted whole when permissions allow, even under I/O pressure.

### Cleanup rules

- **Scratch:** After **24 hours** unchanged, cleanup deletes `.openclaw/tmp/` entries in worktrees, project checkouts, agent and sandbox workspaces, plus `node-coverage-*` temp directories. Not configurable. Only live or queued runs protect them. Expired items show `file expired (scratch cleaned after 24 h)`. Symlinks are not followed. High state-volume Btrfs metadata reservations defer scratch and automatic manifest cleanup. Host I/O pressure delays scratch, automatic manifest sweeps and paced removals at least five minutes. Other `.openclaw/<name>` paths aren't scratch.
- **Run end:** removes the worktree without force only when `git status --porcelain` is empty and `git log HEAD --not --remotes --oneline` is empty. Otherwise it records why it kept it.
- **Idle:** After 7 idle days (allow an extra hour), cleanup snapshots and removes even dirty workboard and session checkouts. Archived or missing owners qualify immediately. Live or queued work protects checkouts.
- **Pending merges:** If `pending-merge` blocks a local sandbox archive, finish the original `github_publish` action (`prepare_pr` or `refresh_base`), then retry cleanup.
- **Count:** enforces `worktreeMaxCount` ([eviction policy](#capacity-and-eviction)).
- **Retention:** snapshots stay restorable for 30 days.
- **Locks:** foreign Git worktree locks and nested user repositories are kept.

Cleanup runs after startup, hourly and on session archival. Idle cleanup skips checkouts in use, starts at most one removal every four seconds and pauses under Linux I/O pressure. [Gateway suspension](/gateway/external-apps#cooperative-host-suspension) stops cleanup after the current removal. The next pass resumes. Changes to the worktree root, capacity, agent workspaces, session storage, or sandbox mode cancel cleanup. Restart the job.

JSON `idleSkips` counts live checkouts within the idle window (`notIdle`) and exempt owners (`ownerKind`, including manual worktrees). Neither counts as an issue or deferral. `removalPressure` counts five-minute I/O backoffs (`waits`, `waitedMs`, `waitingSince`). After an hour of uninterrupted pressure, each waiting removal logs one error.

Orphan-branch cleanup failures only log a warning and retry while the repository has records. Branch scans and Git maintenance skip repositories under `.openclaw/tmp/`. After two passes without progress while failures or deferrals remain, or an hour of backlog growth, the Gateway logs one error naming the top reason, grouping interrupted creations by cause. When a sweep preserves several checkouts, the Gateway health log shows the count and one example path; the CLI shows every path and listed issue. Scheduled snapshot expiry pauses when its time runs out; a failed expiry check waits 30 minutes, then one hour if the same snapshot fails again. Manual cleanup retries at once. If branch deletion fails, the snapshot still expires and the branch remains.

### Preserved worktrees

| Cause                                        | Automatic retries                                 |
| -------------------------------------------- | ------------------------------------------------- |
| Git timeout                                  | After 2 hours, doubling up to 24 hours.           |
| Missing objects, `EACCES`, `EPERM`           | After 2 and 4 hours, then stop.                   |
| Nested Git repository                        | None.                                             |
| Rejected sandbox checkpoint or oversize file | None. Files over 64 MiB must be moved or reduced. |
| Unsafe path in a pending guest checkpoint    | None. Rename the entry and checkpoint again.      |

Retry counts are per checkout; a failure never pauses siblings in the same repository. A missing checkout with a sandbox projection stays registered as `local-workspace-projection`. See reasons in `openclaw worktrees list` (or `--json`). Fix the cause, then run `openclaw worktrees gc --retry-deferred` (or `openclaw sandbox recover` if the error suggests it). An unsafe guest path can be a directory name with a literal backslash on a POSIX guest. Retries still need a complete snapshot; `--force` does not override them.

If a checkout's Git metadata is gone, cleanup retires the record but keeps the files and lists them in `retiredCheckoutPaths` (exit code 0). Such a record cannot be restored; recover work into a separate checkout.

### Interrupted removal

An interrupted deletion keeps its capture at `refs/openclaw/removals/<id>`. Keep the files, branch, refs, and state database, and do not force or prune. For an interrupted **ordinary clean snapshot** removal:

```bash
openclaw worktrees recover-removal <id> --snapshot <pending-commit> --json
```

It restores missing files from the capture, repairs the Git link, and finishes the removal. Stop editors and terminals first. It refuses changed files, live users, or changed refs or index, and does not handle dirty, provisioned, sandbox, or exact-state captures. Rerun it after fixing the blocker.

### Restore

Restore recreates `openclaw/<name>` at the original commit and reapplies saved changes as unstaged edits and untracked files. If a later shallow fetch hides the snapshot's parent, restore keeps the snapshot and suggests `git fetch --unshallow`. If it is still shallow, recover the parent from the original repository.

## Retire an already removed snapshot early

Use this only when the snapshot is redundant with a retained branch or remote-tracking commit:

```bash
openclaw worktrees retire-snapshot <id> \
  --expected-ref refs/openclaw/snapshots/<id> --expected-oid <snapshot-commit> \
  --removed-at <milliseconds> \
  --retained-ref refs/heads/<retained-branch> --retained-oid <source-commit> --json
```

The retained ref must be a branch outside `openclaw/*` or a remote-tracking ref with an identical tree. Only ordinary snapshots qualify. It refuses if the checkout returns, is still in use, has provisioned files, or has a sandbox projection. It deletes only the snapshot ref and does not report freed bytes. Success is `{ "retired": true, "id": "<id>" }`; the record can no longer be restored. Not available in the Control UI.

## Exact-state detached retirement

Ordinary removal refuses a detached HEAD. To retire one without changing the branch or staging state:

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

Omit `ownerId` for a manual record. Not combinable with `--force` or `--if-lossless`. Any change, live run, or foreign lock keeps the worktree. It requires a full, non-sparse checkout with Git file refs.

The snapshot (`refs/openclaw/snapshots/exact-v1/<id>`, 30-day retention) keeps HEAD, branch tip, index, and files. **Exact retirement is archival, not immediate disk reclamation:** the checkout moves to a private recovery path (`recoveryPath`, `recoveryRetainedUntil`), so do not work there. Restore moves it back, or rebuilds it from Git if it is gone, and refuses if HEAD or index changed. If restore or registry finalization is interrupted:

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

If a Gateway owns the local state directory, mutations go through it with `operator.admin`, never to a remote Gateway. If that Gateway is too old or the reply is uncertain, nothing runs locally: upgrade it, or stop it and retry offline, after checking `worktrees list --json`. See [local state owner routing](/gateway/protocol/versioning#local-state-owner-routing).

- `list` with a running Gateway reports missing checkouts as `retirementCandidates` without changing anything.
- `list --json` adds `cleanup` for failed removals: `state` (`preserved` or `retrying`), `reason`, `attempts`, and `nextAttemptAt` (or `null`). Sweeps can skip `cleanup.state === "preserved"`.
- `remove` on a preserved worktree exits 1 with `{ "removed": false, "preserved": { ... } }`. After fixing it, add `--retry-preserved` (works with `--force` or `--exact-state`, not `--if-lossless`).
- `--if-lossless --json` returns `removed` and `cleanup`; a kept worktree is `removed: false`. `--owner-terminal-before` also returns this attempt's outcome and any caller-only retention `reason`. Cancellation or failure never confirms deletion; reconcile unknown outcomes before retrying.
- `gc` queues cleanup and prints `openclaw worktrees gc --job <id>` for progress. Only the latest job is kept until restart. Offline, `gc` runs synchronously and exits nonzero on partial cleanup.
- `gc` deletes orphaned `openclaw/*` branches unused by worktrees, records, or pending creations.
- `gc --retry-deferred` rechecks deferred worktrees. If ordinary cleanup is underway, retry when it finishes. For [eligible partial clones](#git-maintenance), it fetches up to 4,096 missing index objects per run.

An empty or offline `--job` value or an unreadable exact-state file exits 1.

In the Control UI, **Sessions → Worktrees** creates, removes, restores, and cleans up worktrees, showing path, branch, owner, and last activity. **Cleanup stopped** explains a kept worktree; **Retry cleanup** retries it. **Automatic base** uses the remote default, or `HEAD` without `origin`.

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

`list`, `sessionOwners`, `create`, and `branches` need `operator.write` (arbitrary host paths need `operator.admin`; write-scoped creation skips the setup script). `remove` and `gc` need `operator.admin`. `restore` needs `operator.admin`, or `operator.sessions.write` for the caller's own conversation. `branches` never fetches and returns remote-only branches as `origin/<name>`.

Owner-routed requests require `operator.admin` and the matching [capability](/gateway/protocol/versioning#local-state-owner-routing):

| Method                     | Request beyond `expectedOwnerId`                                                                                                                                               | Result                                                                                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worktrees.create`         | `repoRoot`; optional `name`, `baseRef`, `profiles`, `expectedRepoIdentity`                                                                                                     | Full worktree record, including any `gcProtection`.                                                                                                 |
| `worktrees.remove`         | `id`; optional `retryPreserved` (incompatible with `ifLossless`); mutually exclusive `force`, `ifLossless` (with optional `ownerCleanup: { terminalBefore }`), or `exactState` | `removed`, optional `snapshotRef`, `snapshotError`, `recoveryPath`, `recoveryRetainedUntil`, lossless `cleanup`, and terminal `preserved` metadata. |
| `worktrees.restore`        | `id`; optional `recoverExactState`                                                                                                                                             | Full restored worktree record.                                                                                                                      |
| `worktrees.gc`             | Optional `jobId` to poll; `retryDeferred: true` when queuing                                                                                                                   | Job receipt.                                                                                                                                        |
| `worktrees.recoverRemoval` | `id`, `snapshot` (the expected pending snapshot OID)                                                                                                                           | `removed: true`, optional `snapshotRef`.                                                                                                            |
| `worktrees.retireSnapshot` | `id`, `expectedSnapshotRef`, `expectedSnapshotOid`, `expectedRemovedAt`, `retainedSourceRef`, `expectedRetainedSourceOid`                                                      | `retired: true`, `id`.                                                                                                                              |

`exactState` and `recoverExactState` carry the JSON object, not a path: `ownerKind` (`manual`, `session`, or `workboard`), optional `ownerId`, `createdAt`, `lastActiveAt`, `head`, `branchHead`, and `indexSha256`. OIDs are 40 or 64 lowercase hex characters; `indexSha256` is 64. Retained refs must be under `refs/heads/` or `refs/remotes/`.

`worktrees.gc` returns at once with `jobId`, `state` (`queued`, `running`, `completed`, or `failed`), `startedAt`, `completedAt`, and `error`, plus the summary so far: `removed`, `orphansDeleted`, `orphansRetired`, `retiredCheckoutPaths`, `snapshotsPruned`, `outcome` (`completed`, `deferred`, or `partial`), `issues` (up to 64), `issueCount`, `eligibleCount`, `deferredCount`, `failedCount`, `failuresByStage`, `protectedCount`, `protectionReasons`, `evictions`, `idleSkips`, `removalPressure`, `limitsSatisfied`, `retiredCheckoutBacklog`, and `gitMaintenance` (`repoRoot`, `stage`, `packsBefore`, `packsAfter`, `packsRemoved`). `failedCount` counts every failure, including those beyond the 64 in `issues`; `failuresByStage`, when present, breaks it down by cleanup stage, and a stage can fail more than once. Template removal failures are reported before the next template starts. `gitMaintenance.stage` is `packs`, `objects`, `maintenance`, `completed`, `suspended`, or `throttled`. Check `state`, not `outcome`, for completion. Poll with `{ jobId: "<id>" }`; omitting it queues a job or returns the running one.

Clients without `expectedOwnerId` get the record without `gcProtection`, plus `removed`, `snapshotRef`, `snapshotError`, and `preserved`; a failed snapshot returns `removed: false`. Owner-routed removal reports it as an error. Recovery and retirement always need the owner field. A lost result is not permission to retry a mutation blindly.

## Workboard workspaces

The bundled [Workboard plugin](/plugins/workboard) can materialize a card workspace as a managed worktree:

```json
{
  "kind": "worktree",
  "path": "/absolute/path/to/source-checkout",
  "branch": "main"
}
```

`path` is the source checkout; optional `branch` is the base ref. With `operator.admin`, Workboard creates or reuses `wb-<card-id>`, runs the subagent there, and writes the path and branch back to the card. At run end it removes the worktree only if nothing would be lost. Later dispatches reuse the worktree. Changing the card's base ref while it exists is refused, never reset or rebased; use a new card for a new base.

For a workspace-bound caller, `path` must match the target agent workspace, and Workboard runs there directly. The target needs a writable, non-shared Docker sandbox matching the requested mounts and policy, without elevated execution, host control, host-wide sessions, persisted host/node execution, or unclassified plugin and MCP tools. Otherwise the card stays unclaimed.

## Shared clone history

OpenClaw warns when a managed base has shallow history; `openclaw doctor` shows it too. Run `openclaw doctor --fix` in a maintenance window to fetch full history (keeping `blob:none`, 30-minute timeout). It uses no stored credentials; if authentication fails, an operator must unshallow manually.

Linked worktrees share the shallow boundary. Never run `git fetch` or `git pull` with `--depth`, `--shallow-since`, or `--shallow-exclude` in a managed base or its worktrees.

## Related

- [Workboard plugin](/plugins/workboard) — cards that materialize a managed worktree
- [Configuration reference](/gateway/config-runtime#worktreeroot) — where `worktreeRoot` is set
