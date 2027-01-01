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

With `scope: "shared"` and `workspaceAccess: "none"` or `"ro"`, the workspace lives in
`shared-a4d26868` under `sandbox.workspaceRoot`. Private agent and session workspaces have
their own directories alongside it.
Use separate sandbox roots outside any `shared-a4d26868` directory, including directories
from earlier configurations. OpenClaw reserves that name and any spelling the filesystem
treats as the same directory. A spelling such as `SHARED-A4D26868` can be used when it
names a distinct directory. OpenClaw checks both the configured paths and where they resolve.
Keep every symbolic link used to reach an agent workspace or sandbox root outside shared
workspaces. A shared sandbox can redirect a link
inside its writable workspace even when the link points outside it. If a configured sandbox
root is inside the shared workspace, move any private files to a separate root before
updating the configuration and using either workspace.
Stop the Gateway before manually moving or repointing a sandbox root or agent workspace that it
has opened, changing host mounts, or changing the owner or group of those directories. Restart it
after the change so it can check the new layout and account. Files reuses the last verified
ownership until a sandbox prepares the workspace again, the configuration changes, or the Gateway
restarts.

### Recover a previous shared workspace

If shared chats previously used the sandbox root itself, they open `shared-a4d26868` after
the upgrade. OpenClaw creates the directory if needed. Any files already there remain visible.
The old files stay on the computer running OpenClaw. To restore them, copy the shared files
you need into `shared-a4d26868`. Leave the `workspace-*` directories in place.
They hold private workspaces. Update scripts that use the old path. Restore shared files at
their original relative paths so older chat links can open them. Links tied to an unavailable
container may still fail. With `workspaceAccess: "none"`, open restored files from **Files**.
With `ro`, **Files** continues to show the agent workspace.

In a shared `none` workspace, an absolute path can match both the host sandbox root and the
container working directory. For example, with host root `/workspace/sandboxes` and container
working directory `/workspace`, **Files** opens `/workspace/sandboxes/notes.md` as `notes.md`.
Sandbox file tools open it as `sandboxes/notes.md`. Use workspace-relative paths in chat links and
tool calls to select the intended file.

Docker and Podman normally derive the container user from the workspace owner and group.
If the new directory would change that account, shared sandbox turns wait. With `none`,
**Files** also waits. With `ro`, **Files** can open the agent workspace after the Gateway checks
the previous sandboxes. Give the new directory the same owner and group as the sandbox root, or set
`agents.defaults.sandbox.docker.user` and give that account the required access. You can
prepare the directory before upgrading, including any custom permissions needed for shared files.

The Gateway checks the engine serving the request, Docker and Podman engines configured for shared
sandboxes, and the recorded original engines of previous shared sandboxes. A previous Docker or
browser registration without a saved daemon also requires checking the selected Docker daemon.
Shared sandbox defaults also apply to the built-in system agent, even when every listed agent
overrides them. When sandboxing is enabled by default and all agents use the same native engine,
Gateway maintenance starts that engine's check during startup so the first request can reuse it.
The first sandboxed reply may still wait, even without tools. **Files** and **Changes** also wait
when opening a Gateway-local workspace, including with remote sandbox backends. Files in a
node-backed agent workspace remain available. Changes still waits when Git runs on the Gateway.
The Gateway waits for active work in previous shared sandboxes, then stops them, including
shared sandboxes with `workspaceAccess: "rw"`. Their agent workspace files stay in place.
For Podman, select the original connection first. For a sandbox with automatic restart,
use Podman 5.1 or later to let the Gateway stop and retain it. To recover that sandbox on an older version,
stop the Gateway, save any needed files, and run `openclaw sandbox recreate --runtime <name>`.
Subsequent turns use a new sandbox for tools. A text-only reply can finish
before the new sandbox starts. The stopped containers remain available through their original
engine until ordinary sandbox pruning removes them. Save any files
you need from their writable layers before pruning. If they already qualify, save them before
upgrading.

If OpenClaw can't verify that a previous shared runtime has stopped, sandboxed chats and
Gateway-local Files and Changes may wait for recovery. This includes a missing runtime whose
original Docker daemon or Podman store is unconfirmed. A runtime on the original engine could
still access the old sandbox root and the agent and session workspace files under it.
Restore the original engine or store and complete recovery. Files served by a node remain
available.
Chat replies that need recovery ask for administrator help, including when verbose output is on.
An administrator can see the runtime names and recovery instructions in the Gateway log or in
**Files** or **Changes** when the view needs the affected workspace. OpenClaw
continues stopping other previous shared runtimes whose ownership it can verify. It
retains shared Docker and Podman runtimes until the check succeeds. Their registrations can identify
other runtimes that still use the old workspace. Private sandboxes remain eligible for ordinary
pruning while the Gateway waits for recovery or active shared work.

Previous shared browsers and Docker sandboxes with no recorded daemon require named recovery
before sandboxed work can resume, even when the Docker connection is unchanged. This includes shared browsers and
shared Docker sandboxes created through TCP or SSH. Stop the Gateway, select the original Docker
connection for each runtime, and verify the daemon's ID with `docker info --format '{{.ID}}'`. The
recovery notice lists all known runtimes that need this confirmation. For each one, run
`openclaw sandbox recreate --runtime <name> --original-docker-daemon <id>`, adding `--browser`
for a browser. The named command also requires the daemon ID for current shared browsers and
Docker sandboxes without a recorded daemon. Save any needed files from the runtime before
recreating it. You can run all the listed commands before restarting the Gateway.

If several Gateways share an engine, give each one distinct Docker and browser container prefixes
and nonoverlapping workspace roots. Retire any unregistered shared sandboxes through their original
engine before changing engines or prefixes, removing the last shared sandbox configuration on that
engine, or removing the last registration for an earlier engine. If you already made one of
these changes, retire those sandboxes before upgrading. Stop the Gateway before restoring old
containers or changing the selected engine connection. Restore containers with their original
identities, names, and labels. Before restarting, retire any restored previous shared runtime whose
original engine OpenClaw can no longer identify from a matching registration or shared configuration.
Retire previous shared containers that you recreated, renamed, or relabeled outside OpenClaw through
their original engine.
Before changing the local Podman account or storage configuration, retire previous shared runtimes in
the original store, including registered runtimes. If you already changed either, restore the original
configuration before upgrading. If a registered Podman sandbox is missing, restore its original
account and complete storage configuration before recovery. For a previous shared local Podman
runtime still missing there, confirm the graph-root path from
`podman info --format '{{.Store.GraphRoot}}'` with `--original-podman-store <path>` on the named
recovery command. If the runtime is present and can be retained, restart the Gateway. If the connection
changed, follow the [Podman connection recovery steps](/gateway/sandboxing/podman-backend#changing-connections-and-upgrading-existing-sandboxes).
If another runtime has the same name, follow the [named recovery steps](/cli/sandbox#openclaw-sandbox-recreate).
Use separate, nonoverlapping directories for managed sandboxes and agent workspaces, including
the default workspace selected by `agents.defaults.workspace` or `OPENCLAW_WORKSPACE_DIR`
when individual agents use other directories. Files inside an
agent workspace are visible to sandboxes with `ro` or `rw` access
to that workspace, including any sandbox directories you put there. A generated workspace
directory must be a real directory.

An existing Crabbox lease can also require recovery. If you previously shared an agent
workspace read-write, open that workspace once to confirm it. Otherwise, save any remote
work and use the named sandbox recreation command. SSH and OpenShell remote workspaces can
still contain files uploaded before the upgrade. Remove those copies on the remote host if
needed.

<Warning>
With SSH and OpenShell, `workspaceAccess` alone does not make files read-only for shell commands. That depends on the remote host or the OpenShell policy.
</Warning>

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
