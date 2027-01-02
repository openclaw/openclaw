---
summary: "The none, ro, and rw workspace access modes, managed project checkouts, media, and skills in a sandbox"
title: "Workspace access"
read_when: "You are deciding what the sandbox can see of the agent workspace."
---

Decide which files a sandboxed agent can use, and learn how its changes reach your project.

## Workspace access

Set `agents.defaults.sandbox.workspaceAccess`:

| Value            | Behavior                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------ |
| `none` (default) | The sandbox has its own writable workspace under `~/.openclaw/sandboxes`. It cannot see the agent workspace. |
| `ro`             | The agent workspace is at `/agent`, read-only. `write`, `edit`, and `apply_patch` are off.                   |
| `rw`             | The agent workspace is at `/workspace`, read-write.                                                          |

When a role requires the sandbox, `rw` becomes `ro` and a warning is logged, so guests never
change the shared workspace.

<Warning>
With SSH and OpenShell, `workspaceAccess` alone does not make files read-only for shell commands. That depends on the remote host or the OpenShell policy.
</Warning>

### Shared workspaces

With `scope: "shared"` and `none` or `ro` access, sessions share one folder under
`workspaceRoot`. Private workspaces have separate folders. OpenClaw leaves files from older
shared sandboxes at the root. It won't move them into the shared folder automatically.

Before the first shared chat after an upgrade, run `openclaw sandbox explain --session "<session key>"`
for that chat. Check `effectiveHostWorkspaceRoot` and any refused bind mounts. Review
`browser.binds` separately. Keep `workspaceRoot` outside directories mounted into the shared
sandbox, including the agent workspace with `ro` access. Recreating a container with the same
overlapping mounts won't fix the problem.

For Docker and Podman, check which account needs to write to the new folder. With
`none` or `ro` access, the container keeps using `docker.user` if you set it. Otherwise
it uses the owner and group of `workspaceRoot`. Podman still skips root IDs.

Group members can write files without owning the folder. The owner can also
change who has access. When OpenClaw creates or reopens the shared folder, it
checks whether the sandbox account would gain or lose that control. If OpenClaw
can't confirm that ownership stays the same for that account, have the owner or
an administrator match the shared folder's owner, group and permissions to the
parent. Keep the files in place, then reopen the chat.

With rootless Podman, `keep-id` maps the sandbox account to the user running
Podman on the host. Check that host user's access when switching from Docker,
even if `docker.user` stays the same.

OpenClaw leaves permissions on existing folders alone. On Linux, it checks for access
control lists with the system `getfacl` or Python 3 before creating a shared folder.
If OpenClaw can't verify or preserve the parent folder's permissions on Linux or macOS,
have its owner prepare just the new folder.
For a parent with an access control list, check the effective permissions and inheritance
on the new folder before opening a chat. If you create the shared folder
before the first chat, check that both the Gateway and the container account can write
there. For example, if they used the same writable group before the upgrade, have the
folder owner assign that group to the new folder and give it read, write and search
access. Leave the parent and private folders unchanged.

Review files from the old root individually. Copy only team files to the new folder.
Keep the same relative paths so saved absolute links in Files open the restored copies
with `none` access. Files won't read the old folder. Check that the container account
can still edit each file it could edit before. If a copy lost group write access, restore
the original group and write permission on that copy only.

For a separate read-only bind, put reviewed assets in their own directory
under the agent workspace, outside the writable shared folder. Update the source and keep the
destination and `:ro` mode. Files inside a writable shared folder remain writable through
`/workspace` even if you also mount them read-only at `/team`.

Keep agent checkouts outside the shared folder, including paths reached through links.
When a registered Docker or Podman sandbox or a Docker browser still mounts the old root, finish any
active work and open a chat. OpenClaw checks the original runtime and stops it when idle.
It renames the stopped container to `openclaw-recovery-<container ID>` and starts a separate
one for the new folder. Update any scripts that refer to the old container by name. Files can open
the new folder after the check succeeds. Opening Files alone won't stop a container.

Leave the old container stopped. Restarting it can give it access to private folders.
Recover container-only files with `docker cp` or `podman cp` from the stopped container.
Automatic cleanup skips retained containers. [Recreating them](/cli/sandbox#openclaw-sandbox-recreate)
can delete those files, including when you select `--all`. If you roll back to an older
version, `openclaw sandbox list` may omit retained containers. Use `docker ps -a` or
`podman ps -a` to find them without starting them.

If OpenClaw reports an **unregistered** shared container, it leaves that container alone.
Ask the host administrator to check the full ID, owner and mounts on the original engine.
Finish active work and check for persistent commands and automatic removal before stopping
anything. Once the owner has verified the container and saved its files, disable automatic
restart and keep it stopped. Retry the chat or reopen Files. If you're unsure which
container it is, leave it alone and contact its owner.

Older releases can mount the entire root when you open a shared chat. Before rolling back,
finish active work and keep shared chats off any root that contains private workspaces.
Use a separate root for shared use on that release. On upgrade, compare edits made at
the old root with files in the shared folder. Keep both copies until you've reviewed them.
OpenClaw won't merge them or replace a newer file automatically. If the transition was
interrupted, restore the original engine and retry on the updated version before rolling back.

If OpenClaw can't verify the original, restore the original connection and check for active
commands, a paused container, automatic removal or an automatic restart policy. If the
original Docker sandbox or browser predates daemon tracking, a host administrator can
[bind the original runtime](/cli/sandbox#openclaw-sandbox-bind-original) without deleting it.

If the original is permanently gone and OpenClaw has no recorded Docker origin, the host
administrator can [retire that local registration](/cli/sandbox#openclaw-sandbox-retire-orphan)
after preventing future access from the old runtime, including after a restore.

For slow connections, set `timeouts["sandbox.inspect"]` for runtime inspection and
`timeouts["sandbox.idle-stop"]` for unpausing and stopping an idle sandbox. Both default
to 30000 milliseconds. Workspace mount checks use `agents.defaults.timeoutSeconds`
when set (including zero for no agent deadline), otherwise five seconds.

If you installed OpenShell separately, update it to match OpenClaw and restart the Gateway
before using shared sandboxes.

For SSH and OpenShell, restore the original destination, workspace paths and access mode
before reusing a shared sandbox. With `ro`, use the same agent workspace. If the local
record predates these checks, OpenClaw can start fresh when the remote runtime is absent.
If the runtime still exists, back up its files and verify the backup. Have its owner move
the SSH runtime directory aside or archive the OpenShell sandbox before retrying. Leave
unrelated remote files and private folders in place.

For shared SSH sandboxes, keep the entire runtime directory, including its hidden files.
If the directory goes missing or another directory takes its place, OpenClaw keeps the
registration and leaves the remote files alone. Have the owner restore the original
directory before reopening the chat.

If the connection drops during a verified removal, retry
`openclaw sandbox recreate --session shared --runtime "<name>"` with the same settings.
OpenClaw finishes removing the original directory or confirms it is already gone.
If another directory has taken its place, OpenClaw leaves it alone.

OpenClaw checks the OpenShell instance before replacing files or removing a shared sandbox.
If the name now belongs to another instance, leave its files in place and contact its owner.
If deletion is pending, wait for the original gateway to confirm removal before reopening the chat.

If OpenClaw reports a retired OpenShell name, select the original gateway and workspace.
After archiving the sandbox, run `openclaw sandbox recreate --session shared --runtime "<name>"`
with that exact name. OpenClaw checks that the old sandbox is gone before retiring its
record. The next shared chat creates a sandbox with a current name.

A saved Docker stream still refers to the workspace its creator approved. If it stops after
the switch, open the original conversation. Ask the agent to disable the watcher, then
re-enable that same watcher. Review its command, working directory and new sandbox before
approving. Cancel to leave the watcher disabled. Recreating the container alone doesn't
authorize a changed workspace.

An older shared container can still mount the parent folder even after you switch
to agent or session scope. Keep the selected Docker or Podman engine available when
opening a private sandbox with `none` or `ro` access. With `none`, **Files** also needs
that connection to preview files in the sandbox. If OpenClaw can't check a mount,
restore the original engine connection and retry.

A private workspace can stay on a separate disk through a symbolic link or junction.
Keep its target outside sandbox roots and agent workspaces. If the link breaks, restore
the original target so the chat keeps its files. The shared folder itself must be a
directory. Move a link at that location aside before reopening the shared chat.

### Files and Changes

- **Files** shows the session's own workspace, also when you view someone else's shared session. If your role requires a sandbox, you cannot browse a session that runs on the host.
- **Changes** needs a Git repository. Otherwise it returns `not_git`. If the `.git` directory is outside the sandbox, set `GIT_DIR` and `GIT_WORK_TREE` in the Gateway environment, or `core.worktree` in the repository.
- If a file link in chat stops working after its container is gone, use a path relative to the workspace.

## Managed project workspaces

When a sandboxed session uses a managed worktree (`worktree: true`), the agent works in a
private copy of the repository, and OpenClaw saves the changes to the worktree on the host. This
works with Docker and Podman; other backends show an error. The private copy is writable unless
`workspaceAccess` is `ro`.

### When changes are saved

- With the built-in agent, changes are saved while it works, by default half a second after its last command or file change. A long command can be saved halfway. **Changes** can show them a few seconds later.
- Commands and tools that use the worktree on the host, and replies with an attached file, wait until all earlier changes are saved.
- At the end of the turn, all changes are saved.
- With other agent runtimes, such as Codex, and commands you start yourself, changes are saved after each command.
- If a save fails, the changes stay in the private copy and OpenClaw tries again. The agent gets the error and can still work in the sandbox, send replies with its files and stop subagents. Tools that use the worktree on the host stay blocked until a save works. If it still fails at the end of the turn, you get a note in the chat.

### What enters the sandbox

- When the private copy is first made: the selected commit, plus uncommitted edits in the session's worktree and new files there that Git does not ignore.
- Later: your edits to files that are already in the sandbox, and files that Git starts to track, for example after `git add`. Other files that you create on the host stay out.
- Kept out: untracked files that Git ignores from the start, even if `.worktreeinclude` lists them. Your Git configuration, credential helpers, and other branches also stay out, and the repository's setup script does not run.
- Changes in submodules cannot be staged on the host. Publish them from inside the sandbox or from another checkout.
- File names must be valid UTF-8. Rename others, then retry.
- If the source is incomplete, fetch the missing objects on the host, then retry.

<Warning>
Keep secrets outside the worktree. An ignore rule does not keep out a file that is in the selected commit, that Git tracks, or that is already in the sandbox.
</Warning>

To publish, use the session's managed GitHub action.

### What is saved back

Edits and new files are saved, including ignored reports. These paths stay in the sandbox and
are lost with it:

- `.git` directories
- ignored files in `dist/` and `.cache/openclaw-bun/`
- `.openclaw/tmp/`, `.openclaw/tools/`, `.openclaw/.pnpm-store/`, `.openclaw/sandbox-skills`
- `.cache/vitest/`, `.cache/bun-transpiler/`, `.cache/openclaw/bun/`, `.cache/ms-playwright/`
- `.local/share/pnpm/store/`, `artifacts/task-environment/local/share/pnpm/store/`
- `.artifacts/vitest-workers/`, `.artifacts/vitest-worker-cache/`, `.artifacts/vitest-shard-timings.json`, `.artifacts/dist-artifacts.lock/`, `.artifacts/build-all-cache/`, `.artifacts/build-cache-inputs/`
- [package caches and build output](/gateway/sandboxing/docker-backend#shell-environment)

Use `.openclaw/tmp/` for temporary files. Do not change `TMPDIR`, `TMP`, or `TEMP`.

<Warning>
A changed file larger than 64 MiB is not saved. A notice lists it. Download it from **Files**, or make it smaller. The limit for all changes together is 768 MiB. On remote workers, and when you publish to GitHub, large files cause an error instead.
</Warning>

A workspace with unsaved changes is not removed. An administrator can rescue a new file with
[`openclaw sandbox recover`](/cli/sandbox#openclaw-sandbox-recover). For node and SSH
workspaces, see
[synchronize workspace files](/gateway/cloud-workers/session-lifecycle#synchronize-workspace-files).

### Git history in private checkouts

Private copies have a short history: fetches use `--depth=64`, and GitHub fetches also use
`--filter=blob:none`. File contents and `git diff <base> <branch>` are complete, but
`git log <base>..<branch>` can be wrong. For the full history, fetch the base from `origin` and
deepen both branches. Your own `--depth`, `--filter`, and similar options take precedence.

To continue a pull request, use `github_publish` with `action: "prepare_pr"`.

### Update from the target branch

A guest can ask the agent:

> Bring this workspace up to date with the latest project changes, keeping my
> edits. Resolve any conflicts, rerun the relevant checks and Auto Review, and
> update the same PR. Do not merge it.

The agent uses `github_publish` with `action: "refresh_base"`. This merges the pull request's
target branch into the workspace. It does not change the pull request.

1. Commit staged changes to files that also have unstaged edits, and finish any `prepare_pr`.
2. Run `refresh_base`. It returns `baseCommit` and the changed and conflicting files.
3. Resolve any conflicts, then run it again with `conflictsResolved: true` and that `baseCommit`.
4. Run tests, and run Auto Review with the returned `review` target.
5. Publish. Publishing is refused until the refresh is finished.

<Warning>
Finish the refresh before you downgrade OpenClaw. Older versions cannot complete it.
</Warning>

### Waiting, conflicts, and recovery

| What you see                                        | What to do                                                                                            |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Busy-file error after three minutes                 | Retry later or work on another file. If it stays busy, restart the Gateway.                           |
| Workspace wait timeout after 60 seconds             | Retry.                                                                                                |
| Conflicting edits                                   | Both versions are kept. Resolve the conflict to continue saving and publishing.                       |
| Checkpoint failure for a file name with a backslash | Rename the file in the same session.                                                                  |
| Preparation expired during cleanup                  | Retry the session.                                                                                    |
| Error naming two preserved paths                    | Keep both directories and ask an administrator to recover them. Recreating the sandbox does not help. |
| Retry message while preparing or refreshing a PR    | The workspace changed. Retry.                                                                         |

If you stop a run, changes it already made are still saved. Archive, reset, and delete save
changes first. Older OpenClaw versions do not restore ignored files from an archived session.

The sandbox can pause briefly while changes are saved. To see why, look for
`sandbox/quiescence` in the logs.

## Media

Files that you send go to `media/inbound/` in the sandbox workspace. If an earlier image is no
longer available, send it again.

Generated images, videos, and music are also copied there, up to 50 MiB each or your media size
limit if it is lower. If a copy fails, the file is still delivered to you.

## Skills

Sandboxes get read-only copies of the skills the agent can use:

| Access | Location                                                                                                    |
| ------ | ----------------------------------------------------------------------------------------------------------- |
| `none` | `skills` in the sandbox workspace                                                                           |
| `rw`   | `/workspace/skills` for workspace skills, and `/workspace/.openclaw/sandbox-skills/skills` for other skills |
