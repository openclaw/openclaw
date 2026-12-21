---
summary: "The none, ro, and rw workspace access modes, the role-required cap, and skill mirroring"
title: "Workspace access"
read_when: "You are deciding what the sandbox can see of the agent workspace."
---

What `workspaceAccess` exposes to the sandbox, how a role-required sandbox caps it, and how skills are mirrored into the sandbox workspace.

## Workspace access

`agents.defaults.sandbox.workspaceAccess` controls what the sandbox can see:

| Value            | Behavior                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `none` (default) | Tools can read and write an isolated sandbox workspace under `~/.openclaw/sandboxes`; the agent workspace is not exposed. |
| `ro`             | Mounts the agent workspace read-only at `/agent` (disables `write`/`edit`/`apply_patch`).                                 |
| `rw`             | Mounts the agent workspace read/write at `/workspace`.                                                                    |

For a role-required sandbox, OpenClaw caps `rw` at `ro` and logs an `agent/sandbox`
warning, so guests never share the writable agent workspace. Other sessions keep their
configured access.

With the OpenShell backend, `mirror` mode uses the local workspace as the source of
truth between exec turns, and `remote` mode uses the remote workspace after the initial
seed. `none` permits private workspace writes, and `ro` disables writes.

### Files and Changes

- With local Docker or Podman and `workspaceAccess: "none"`, the session Files browser uses the session's private sandbox workspace. It never falls back to the shared agent workspace.
- Viewing a shared session shows that session's workspace, not the viewer's. A sandbox-required reader cannot browse an unsandboxed shared host workspace.
- File references in chat can use absolute paths under the sandbox's workspace mount. They can fail when the original container is gone; use a workspace-relative reference instead.
- Unmanaged private sandboxes support Files. Changes returns `not_git`.
- Changes and PR details follow symlinks to the nearest `.git` marker, so include the worktree root in the sandbox. Without a marker, pair `GIT_DIR` with `GIT_WORK_TREE` in the Gateway environment, or set repository-local `core.worktree` to the absolute worktree root.
- In older sessions, deletions or renames may reappear in Changes until reset.

## Managed project workspaces

A sandboxed session with a session-owned managed worktree uses a private Git checkout
on Docker and Podman. A registered project may be outside the agent's configured
workspace when it is selected with `worktree: true`; this does not give the sandbox
direct access to that host directory. Arbitrary external `cwd` values and direct project
bindings remain restricted. Other sandbox backends fail with an explanation instead of
running on the host.

The private checkout is writable with `none` or `rw`; explicit `ro` stays read-only.
The managed worktree on the host remains the source of truth for files, snapshots, and
publication. Changes from a completed command are saved to it automatically.

### What enters the sandbox

- The selected source commit. Host Git configuration, credential helpers, other branches, and ignored files selected by `.worktreeinclude` stay out, and the repository's host setup script does not run.
- Files created later on the host enter only after you stage them with `git add`. Changing an ignore rule does not admit host files.
- Source filenames must be valid UTF-8. Rename invalid Git paths before retrying preparation.
- If the source is incomplete, fetch its objects through the trusted host workflow and retry.
- Changes in submodule worktrees cannot be staged on the host. Publish them inside the sandbox or from a trusted local checkout.
- Host credentials are never copied in. Use the session's managed GitHub publication action to publish.

On copy-on-write filesystems, OpenClaw can clone a prepared pnpm dependency tree. The
default store is in the container's disposable `/tmp/openclaw-deps`. An explicit
`PNPM_CONFIG_STORE_DIR` (or the older `npm_config_store_dir`) or command-line store
takes precedence. Package lifecycle scripts still run.

### What is saved back

Source edits and guest-created files are saved, including ignored reports and
attachments. These paths stay in the sandbox and are not synchronized, recovered, or
published:

- Git metadata (`.git`) at the root or in nested repositories
- ignored build outputs under root `dist/` and `.cache/openclaw-bun/`; tracked or previously accepted files stay protected
- `.openclaw/tmp/`, `.openclaw/tools/`, `.openclaw/.pnpm-store/`, `.openclaw/sandbox-skills`
- `.cache/vitest/`, `.cache/bun-transpiler/`, `.cache/openclaw/bun/`, `.cache/ms-playwright/`
- `.local/share/pnpm/store/`, `artifacts/task-environment/local/share/pnpm/store/`
- `.artifacts/vitest-workers/`, `.artifacts/vitest-worker-cache/`, `.artifacts/vitest-shard-timings.json`, `.artifacts/dist-artifacts.lock/`, `.artifacts/build-all-cache/`, `.artifacts/build-cache-inputs/`

Save durable reports outside these paths; other `.artifacts/` files are kept. Use
`.openclaw/tmp/` for disposable files that file tools need later. Keep `TMPDIR`,
`TMP`, and `TEMP` at their inherited values, because tools such as Chromium need short
paths for Unix sockets.

In local managed sandboxes, a changed regular file larger than 64 MiB is left out of the
saved result, and a notice lists each skipped path. Open Files, browse to the path, and
choose Download to save it, or reduce it to 64 MiB or less. The aggregate result limit
is 768 MiB. Remote-worker results, host-to-sandbox imports, and GitHub publication
reject oversized files instead.

Archive and expiry refuse to remove a workspace with uncopied changes. A Gateway
administrator can use [`openclaw sandbox recover`](/cli/sandbox#openclaw-sandbox-recover)
to preserve a newly created sandbox file.

For Git-backed native-node and SSH workspaces, captures include tracked and non-ignored
files, staged inputs, ignored files selected by `.worktreeinclude`, and ordinary
`.artifacts/` reports. Other ignored files stay private. Unreadable eligible files fail
the capture. See
[synchronize workspace files](/gateway/cloud-workers/session-lifecycle#synchronize-workspace-files).

### Git history in private checkouts

Private checkouts are shallow, and GitHub.com fetches default to `blob:none`, so missing
file contents arrive on demand. Fetches from a single remote default to `--depth=64`.
The agent's `git` command applies the same filter to GitHub fork URLs. Explicit
`--filter`, `--no-filter`, `--depth`, `--deepen`, `--shallow-since`,
`--shallow-exclude`, `--unshallow`, and `--update-shallow` options take precedence.

Checkout and `git diff <base> <branch>` are complete, but `git log <base>..<branch>`
can omit older commits or include shared ancestors. Fetch the base from `origin` and
deepen the relevant tips when you need a complete range or merge base. To inspect
single commits, use `git fetch --no-tags --depth=1 <url> <commit>...`. Use
`--filter=blob:none` when you need history outside these defaults. Prefer
`github_publish` with `action: "prepare_pr"` to continue a PR and `refresh_base` to
update from the base.

### Update from the target branch

Guests can ask the agent:

> Bring this workspace up to date with the latest project changes, keeping my
> edits. Resolve any conflicts, rerun the relevant checks and Auto Review, and
> update the same PR. Do not merge it.

`github_publish` with `action: "refresh_base"` merges the current target branch of the
PR, or the selected repository base, into the session's managed workspace. It is offered
only with a writable managed sandbox; sessions on the host merge with git directly. It
returns `baseCommit`, changed paths, and conflicting paths, and does not publish or
change the PR. It accepts no repository, URL, ref, session, or pull-request selector.

1. Commit staged changes before refreshing a file that also has unstaged edits, and finish any pending `prepare_pr`.
2. Run `refresh_base`. A content-fetch failure leaves saved work in place for a retry.
3. Resolve any conflicts in the same workspace, then repeat with `conflictsResolved: true` and the returned `baseCommit`. Remaining text conflict markers block completion.
4. Run tests and Auto Review against the returned `review: { mode: "local", base: "<commit>" }` target. The guest HEAD does not move, so a review against it would include upstream changes.
5. Publish to update the same PR. Publication refuses, and worktree removal waits, while a refresh is pending.

Existing privileged PR actions still require full operator write access.

<Warning>
Finish refresh and conflict resolution before downgrading. Earlier Gateways reject the
pending result; return to a version that supports `refresh_base` to finish it.
</Warning>

### Waiting, conflicts, and recovery

| What you see                                                   | What to do                                                                                                                                                 |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Busy-file error after three minutes                            | Another operation holds the file. Retry later or work on another file; if it stays busy, ask the operator to restart the Gateway.                          |
| Workspace wait timeout after 60 seconds                        | Retry after the current checkpoint or reconciliation finishes.                                                                                             |
| Conflicting edits                                              | Both versions are kept. Further saves, publication, rewind, and branch switching are blocked until you resolve the conflict.                               |
| Checkpoint failure for a new filename with a literal backslash | Rename the file in the same session. Its contents are preserved.                                                                                           |
| Preparation reports that it expired during cleanup             | Retry the session. Both workspaces remain intact.                                                                                                          |
| Error naming two preserved paths and a compare command         | Keep both directories and ask a Gateway administrator to recover the saved baseline. The command only inspects; recreating the sandbox does not repair it. |
| Retry message during PR preparation or refresh                 | The workspace changed during the download. Retry; saved work is preserved.                                                                                 |

Stopping a run blocks new commands and file operations but lets accepted changes finish
saving. Archive, reset, and deletion save changes first. Accepted ignored files and empty
directories survive archive and restore; older versions do not restore them, so return to
a supporting version before continuing guest work. Rewind and branch switching keep the
workspace and its accepted edits.

The sandbox can pause briefly while changes are saved. Each pause logs a
`sandbox/quiescence` entry with its `reason` (`checkpoint`, `preparation`,
`publication`, `retirement`, `restore`, or `reconcile`), and `Local workspace unpause`
reports `durationMs` and `dominantPhase`. A save does not flush application buffers, so
it is not a transaction across background writes.

## Media

Inbound media is copied into the active sandbox workspace (`media/inbound/*`), or the
private checkout for a managed project session. If an earlier image becomes unavailable,
resend it as a new attachment.

`image_generate`, `video_generate`, and `music_generate` also copy locally saved outputs
into a private, Git-ignored directory under `media/inbound/` and report a `Sandbox file`
path. Each copy is limited to the smaller of the configured media size limit and 50 MiB.
Remote-only video URLs are not copied. If the workspace is read-only or the copy fails,
the result says so; generation and delivery still succeed.

## Skills

The `read` tool is sandbox-rooted, so OpenClaw provides eligible skills as read-only
copies:

| Access | Skill location                                                                                                                        |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `none` | Mirrored into the sandbox workspace (`.../skills`). Other private files stay writable.                                                |
| `rw`   | Workspace skills at `/workspace/skills`; eligible managed, bundled, or plugin skills at `/workspace/.openclaw/sandbox-skills/skills`. |

<Warning>
With SSH and OpenShell, shell execution relies on the remote host or OpenShell policy
for filesystem restrictions. `workspaceAccess` alone does not make remote shell paths
read-only.
</Warning>
