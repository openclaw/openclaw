---
summary: "Manage sandbox runtimes and inspect effective sandbox policy"
title: Sandbox CLI
read_when: "You are managing sandbox runtimes or debugging sandbox/tool-policy behavior."
status: active
---

Manage sandbox runtimes for isolated agent execution: Docker/Podman containers, SSH targets, or OpenShell backends.

[`openclaw agent exec`](/cli/agent#agent-exec) preserves a sandbox selected by the inherited config or `--config`, including its execution routing. Without a configured sandbox, its defaults allow full Gateway-host execution and restrict filesystem tools to `--cwd`. `--isolated` and `--auth-env-only` skip config inheritance and use those defaults.

## Commands

### `openclaw sandbox list`

List sandbox runtimes with status, backend, config match, age, idle time, and associated session/agent.

For configured plugin-provided backends such as OpenShell, the CLI loads the
owning backend plugin before checking live runtime status. Browser-only
operations do not require backend plugin activation. If the Docker command is missing,
registered Docker runtimes and browsers are still listed with unknown status.
Their recorded image is shown; `running` and `imageMatch` are `null` in JSON.
Age and idle time show `unknown` when the registry has no corresponding timestamp.
Listing does not remove entries awaiting cleanup.

```bash
openclaw sandbox list
openclaw sandbox list --browser  # browser containers only
openclaw sandbox list --json
```

### `openclaw sandbox recreate`

Remove sandbox runtimes to force recreation with current config. Runtimes are recreated automatically the next time the agent is used.

```bash
openclaw sandbox recreate --all
openclaw sandbox recreate --runtime openclaw-sbx-shared-a4d26868
openclaw sandbox recreate --agent mybot        # includes agent:mybot:* sub-sessions
openclaw sandbox recreate --session "agent:main:main"
openclaw sandbox recreate --browser --all      # only browser containers
openclaw sandbox recreate --all --force        # skip confirmation
```

Options:

- `--all`: recreate all sandbox containers
- `--runtime <name>`: recreate only this exact registered runtime name from `sandbox list`
- `--session <key>`: recreate the runtime with this exact scope key (as shown by `sandbox list`); no short-name expansion
- `--agent <id>`: recreate runtimes for one agent (matches `agent:<id>` and `agent:<id>:*`)
- `--browser`: only affect browser containers
- `--force`: skip the confirmation prompt

Pass exactly one of `--all`, `--runtime`, `--session`, or `--agent`.

Recreation requires exclusive offline ownership of the selected state directory.
If its Gateway is running, the command refuses before inspecting or removing
runtimes. Stop the Gateway through its service owner, wait for ownership to
release, then rerun the command. Offline ownership stays held through confirmation
and accepted teardown; a starting Gateway waits until cleanup settles. `--force`
does not bypass this ownership check.

See [local state owner routing](/gateway/protocol/versioning#local-state-owner-routing)
for owner discovery, refusal states, and compatibility boundaries.

Scoped recreation selects registry entries before inspecting their backends. An
unrelated runtime on another Podman connection or an unavailable backend does not
block `--runtime`, `--session`, or `--agent`. The selected runtime still requires its recorded
target to be active and reachable; `--force` only skips the confirmation prompt.
Browser-only recreation does not inspect regular sandbox runtimes.

When recorded Podman targets differ, an unscoped `sandbox list` can still fail its
target check. Restore the affected runtime's original connection, use its known
exact scope key with `recreate --session`, and review the preview before confirming.
If you do not know the exact scope, keep the registry intact; do not guess a key,
broaden to `--all`, or rewrite its recorded target to bypass validation.

For `ssh` and OpenShell `remote`, recreate matters more than with Docker: the remote workspace becomes the source of truth after the initial seed, `recreate` deletes that remote workspace for the selected scope, and the next run reseeds it from the current local workspace.

Shared workspaces use their own directory beside agent and session workspaces.
After the Gateway starts, sandbox maintenance prepares older shared workspaces
in bounded batches. Opening Files or using an affected sandbox can also finish
its preparation. `openclaw doctor` reports pending work; `openclaw doctor --fix`
retries it through the same owner.

OpenClaw announces preparation before moving files or stopping an affected old
container. You can follow completed and remaining workspaces in Settings → Updates
or `openclaw gateway call status --admin --json`. Managed updates also record this
work in their update details. The live progress section disappears when
preparation finishes. Doctor and update history keep any file-recovery details.
If preparation cannot finish, Settings → Updates continues to show the affected
workspace and its recovery instructions.
The Gateway can finish starting while preparation continues. `openclaw doctor`
shows pending work and recovery instructions; `openclaw doctor --fix` retries it
with exclusive maintenance ownership.

OpenClaw prepares ordinary files from the old shared root in the new directory
without overwriting existing files. Their paths inside
the sandbox remain unchanged; host-side scripts using the old paths need to use
the new directory. Private workspace directories, setup metadata, conflicting
destination paths, and links whose original file target cannot be preserved remain in
the old root. The migration receipt lists skipped paths for selective recovery.
The migration does not inspect file contents for historical compromise, and a
completed migration is not replayed.

If the old shared root is also an explicitly configured agent checkout, OpenClaw
keeps that checkout in place and uses the new shared directory. It does not move
or copy the checkout's files into that directory. Doctor reports the original
checkout and the destination for any files you want to recover. The existing
migration receipt records `.` as the retained whole root, distinct from ordinary
skipped relative paths.

When an older runtime can still expose the requested workspace, including through
a read-only mount, OpenClaw identifies its registered owner and physical container
on the configured or recorded engine. It waits for admitted work to settle,
disables automatic restart, and stops and retains that exact runtime. The request
then continues with the secure workspace, and the next sandbox use creates a
runtime with current config. The old container's writable layer remains available
through its original engine. Temporary files in `tmpfs` mounts and running process
state are lost when it stops. Bind mounts and volumes stay with their external
owner.

Retained runtimes are excluded from normal use. After retirement completes,
normal workspace access does not contact their old engines again. Keep retained
containers stopped while recovering files. Once the replacement workspace is
ready, the configured sandbox pruning policy governs their eventual removal;
cleanup verifies the original engine and stopped container before deleting it.
Ordinary private and intentionally shared runtimes resume that pruning policy after workspace preparation
establishes separation; an unfinished recovery keeps its original generation protected.
Recover any container-only files you need before that cleanup; external Docker or
Podman pruning can also remove stopped containers. Interrupted preparation resumes
on retry. Only a relevant runtime whose ownership, engine, or safe stopping cannot
be established requires operator intervention.

If a container removes itself when stopped, or its engine cannot disable an
active restart policy, OpenClaw leaves it untouched. Recover any needed data
through its original engine, remove that exact container, and use the named
command below to reconcile its registry entry. This includes older Podman
versions that cannot update restart policies in place.

If automatic preparation identifies a blocker, select the original engine and run
`sandbox recreate --runtime <name>` (add `--browser` for a browser runtime).
The command shows the selected engine and immutable container ID. Confirming that
exact runtime authorizes its retirement;
`--force` supplies the same confirmation without a prompt. If it is already
absent on the confirmed original engine, the command removes only its stale
registry entry. A changed recorded identity still refuses cleanup. Bulk, agent,
and session selectors show the individual recovery commands for legacy runtimes.

Automatic discovery checks the configured sandbox backend and recorded legacy
runtime targets, including browser runtimes. An unrelated unavailable engine or
legacy record does not block another workspace. An unregistered legacy container
whose mounts cannot be proven separate needs its original owner to establish
physical workspace separation or recover it. If an unrecorded older runtime
lives on another engine, select that original engine and remove its obsolete
parent-workspace mount before using the new layout.

Ordinary shared-root files move automatically; do not mount the whole old root,
which can still contain private agent and session directories.
Other runtimes and configured sharing stay intact. Generated workspace
directories cannot be symlinks; a configured `workspaceRoot` alias remains
supported.

### `openclaw sandbox recover`

Local managed sandboxes leave changed regular files larger than 64 MiB in their
sandbox, save other eligible changes, and continue with a notice listing every skipped path.
Open Files, browse to each listed path, and choose Download to save its current
sandbox contents. This also works for an oversized edit whose earlier saved copy
is unchanged. Downloading does not move or remove the sandbox file.

Publication, archiving, and host-to-sandbox imports remain strict. Save skipped
files elsewhere before reducing their size or moving them outside the workspace.
Explicit recovery can move a newly created skipped file out of synchronization
without losing its bytes, including after the other changes have settled.

If eligible changed files and symlink targets together exceed the 768 MiB payload
limit, the pending checkpoint is preserved. Aggregate errors report the actual
byte count, limit, and largest newly created files. When a file qualifies, the
error includes an exact recovery command for a Gateway administrator:

```bash
openclaw sandbox recover --session agent:main:dashboard:example --path artifacts/archive.tgz
```

The command routes to the running Gateway with administrator authorization, or
holds exclusive state ownership when run offline. It pauses the selected local
sandbox while moving the file and leaves other source edits and the pending
checkpoint, if any, intact. Retry the session afterward to settle remaining changes;
repeat for another selected file if the remaining aggregate payload is still too large.

Recovery also works across filesystem mounts: it copies, syncs, and verifies the
file before removing the source when a rename cannot cross the mount boundary.

Only new retained regular files qualify: either larger than 64 MiB individually,
or nonempty files contributing to a currently oversized pending aggregate payload.
Recovery rechecks that aggregate using eligible local changes, excluding individually
oversized files, before moving a smaller file; a stale error is not
relocation authority. Already-admitted source files, excluded caches, Git metadata,
symlinks, and hardlinks are refused. This
command does not increase limits, change ignore rules, delete files, or reset the
workspace. Remote-worker workspaces and already-staged reconciliation receipts
are not supported by this recovery operation.

The checkout-root `.openclaw/tmp/` scratch directory is excluded from workspace
synchronization, including recovery of older pending results. Toolchains and
temporary files there stay in the runtime that created them and do not need this
command. Save files that must synchronize outside that scratch directory.

Project names and Git ignore rules are not proof that files are disposable. In
particular, `.NET` projects may contain authored files or admitted inputs under
`bin/` and `obj/`, and MSBuild can customize its output locations. OpenClaw does
not automatically exclude those directories, including for guest-created projects.
Direct disposable build output into checkout-root `.openclaw/tmp/` where possible;
otherwise explicitly select files for recovery. Other edits and unselected guest
files remain eligible for normal reconciliation. The existing size and inventory
bounds are unchanged.

Recovered files live under
`<state-dir>/workspace-recovery/<worktree-id>/<recovery-id>/<original-path>`,
outside synchronization and automatic worktree cleanup. The command prints the
exact destination; you own its subsequent storage and cleanup. Use the preserved
file directly or move it to storage appropriate for its purpose rather than
copying it back into the synchronized workspace unchanged.

A recovery ID is printed before relocation. If a response is interrupted, inspect
that destination first, then reuse the ID with `--recovery-id <uuid>`. A completed
move is reported again without replacing files. If both source and destination
exist, recovery refuses further mutation so you can inspect both copies.
`--json` returns the destination, byte count, and recovery ID; supply your own
`--recovery-id` when a machine caller must know the ID before dispatch.

### `openclaw sandbox explain`

Inspect the effective sandbox mode/scope/workspace access, sandbox tool policy, and elevated-tool gates (with fix-it config key paths).

The report keeps `workspaceRoot` as the configured sandbox root and separately shows the effective host workspace, backend runtime workdir, and Docker/Podman mount table. For `workspaceAccess: "rw"`, the effective host workspace is the agent workspace rather than a directory below `workspaceRoot`.

For sandboxed Docker and Podman sessions, binds that container creation would refuse are listed separately under **Refused bind mounts** (`sandbox.refusedBinds` in JSON). If an override applies, the refusal names its config key. `openclaw security audit` also warns about out-of-root sources and reserved targets against each agent's configured main-session workspace layout, without loading session-specific workspace overrides. Both commands report Podman bind targets that conflict with `/run/podman-init`.

```bash
openclaw sandbox explain
openclaw sandbox explain --session agent:main:main
openclaw sandbox explain --agent work
openclaw sandbox explain --json
```

Unlike `recreate --session`, this accepts short session names (for example `main`) and channel-prefixed aliases (for example `telegram:slash:123`) and expands them against the resolved agent. The `main` alias uses the configured `session.mainKey`.
An explicit `--agent` is sufficient for multi-agent fleets with no implicit owner; sandbox explanation does not require or guess a default first.
Channel inference describes the applicable elevated-tool configuration; it does not establish sender authorization.

## Why recreate is needed

Updating sandbox config does not affect running containers: existing runtimes keep their old settings, and idle runtimes are only pruned after `prune.idleHours` (default 24h). Regularly used agents can keep stale runtimes alive indefinitely. `openclaw sandbox recreate` removes the old runtime so the next use rebuilds it from current config.

<Tip>
Prefer `openclaw sandbox recreate` over manual backend-specific cleanup. It uses the Gateway's runtime registry and avoids mismatches when scope or session keys change.
</Tip>

## Common triggers

Run `openclaw sandbox recreate --all` after any of these changes:

- Container sandbox image update: `agents.defaults.sandbox.docker.image`
- Sandbox config: `agents.defaults.sandbox.*`
- SSH target/auth: `agents.defaults.sandbox.ssh.{target,workspaceRoot,identityFile,certificateFile,knownHostsFile,identityData,certificateData,knownHostsData}`
- OpenShell source/policy/mode: `plugins.entries.openshell.config.{from,mode,policy}`
- `setupCommand` — `--agent <id>` recreates one agent instead of all

<Note>
Runtimes are automatically recreated when the agent is next used.
</Note>

## Registry migration

Sandbox runtime metadata lives in the shared SQLite state database. Older installs may have legacy registry files that regular reads no longer rewrite:

- `~/.openclaw/sandbox/containers.json`
- `~/.openclaw/sandbox/browsers.json`
- one JSON shard per container/browser under `~/.openclaw/sandbox/containers/` or `~/.openclaw/sandbox/browsers/`

Run `openclaw doctor --fix` to migrate valid legacy entries into SQLite. Invalid legacy files are quarantined so a corrupt old registry cannot hide current runtime entries.

## Configuration

Sandbox settings live in `~/.openclaw/openclaw.json` under `agents.defaults.sandbox` (per-agent overrides go in `agents.entries.*.sandbox`):

```jsonc
{
  "agents": {
    "defaults": {
      "sandbox": {
        "mode": "all", // off, non-main, all
        "backend": "docker", // docker, podman, ssh; openshell is plugin-provided
        "scope": "agent", // session, agent, shared
        "docker": {
          "image": "openclaw-sandbox:trixie-slim",
          "containerPrefix": "openclaw-sbx-",
          // ... more Docker options
        },
        "prune": {
          "idleHours": 24, // auto-prune after 24h idle
          "maxAgeDays": 7, // auto-prune after 7 days
        },
      },
    },
  },
}
```

## Related

- [CLI reference](/cli)
- [Sandboxing](/gateway/sandboxing)
- [Agent workspace](/concepts/agent-workspace)
- [Doctor](/gateway/doctor): checks sandbox setup.
- [OpenShell](/gateway/openshell) — a managed sandbox backend driven through the `openshell` CLI
