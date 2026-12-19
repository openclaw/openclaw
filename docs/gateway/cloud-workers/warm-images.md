---
summary: "Capture, reuse, refresh, and recover prepared cloud-worker images"
title: "Cloud worker warm images"
read_when: "You want later cloud dispatches to start from a prepared image, or you are recovering a paused capture."
doc-schema-version: 1
---

OpenClaw saves a prepared repository as a snapshot so later cloud sessions can reuse its dependencies and tools. The first session prepares its own machine; later sessions fork the snapshot or adopt an already-running ready worker.

## Warm images

Snapshots are enabled by default for Linux when the profile or session selects a machine class. Setup secrets do not disable them. Without a class, automatic selection stays cold; explicit `settings.warmImage: true` requires a class. Set `false` to disable capture and reuse. macOS and Windows always start cold. Snapshots incur provider storage charges and retain repository content and machine caches, so share them only between mutually trusted workloads.

### First session for a repository

For an eligible repository with committed content, OpenClaw:

1. Provisions the session's machine and runs optional profile setup.
2. Prepares the selected commit and its [repository environment recipe](/gateway/cloud-workers/environment-file), with a verified Node toolchain and the current OpenClaw runtime.
3. Removes worker identity and session state, then fixes the snapshot capture point before node enrollment.
4. Enrolls the node, binds the session workspace, runs post-create/start commands, and starts the first turn.

With Crabbox 0.79.0 or newer on AWS, the first session continues to enrollment once Crabbox confirms the capture point is fixed. The snapshot upload finishes in the background; later sessions start cold until it is available. Older Crabbox, refresh captures, reserves, and other backends still wait for completion. Daytona may stop and restore the source machine during capture.

This works for both Gateway checkouts and repository-only GitHub sessions. Only committed repository content enters preparation. Session edits and enrollment credentials arrive after the capture point is fixed. Private repository preparation transfers Git content without putting GitHub credentials in worker files or snapshots; it needs temporary Gateway disk space, and the outgoing pack is limited to 4 GiB.

Setup-generated dependencies and build output survive into the session. Session changes are applied over that prepared content, with session edits taking precedence. Explicit checkpoint restores and accepted reconciliation snapshots retain their exact contents, including deletions.

An empty committed workspace uses the profile's shared runtime image instead of a repository snapshot. With no prepared project, capture happens at eligible worker teardown. A failed detected dependency install skips capture and lets the session start cold; a failed declared recipe stops dispatch. Explicitly skipped setup has a separate snapshot identity.

Before capture, scrubbing tolerates recorded node processes that have exited or whose process metadata is no longer accessible. A readable live process whose working directory, environment, or process group does not match the worker still blocks capture.

Environment status reports `stopping` while teardown is pending. Stop cloud worker can finish after session shutdown and a claimed warm-image capture, while the environment remains `destroying`. Capture and confirmed lease release continue under the environment lifecycle owner; only confirmed release changes the environment to `destroyed`. Failures remain visible and retryable. If the Gateway exits mid-capture, Crabbox's idle timeout or TTL can reap the lease, and the next Gateway reconciles the retained cleanup request.

### Later sessions and refresh

A matching ready worker skips provisioning, even when the repository has advanced. Exact-commit workers are preferred; otherwise, OpenClaw refreshes the unbound workspace to the requested commit before session binding, using the same content preparation as snapshot forks. When no ready worker is available, a compatible snapshot starts a new machine and New Session shows **Starting from snapshot…**. The fork updates its checkout to the requested commit and installs the current runtime when needed before enrollment. Profile setup is already captured; post-create/start commands run after session binding.

When the running Gateway has already confirmed a ready worker's dedicated lease, claiming it takes precedence over a repeat background inspection. After a Gateway restart or provider replacement, adoption still confirms the lease before use.

A ready worker also needs a connected device to accept a session. Disconnected reserves appear as unavailable and stop counting as ready supply until they reconnect. They still count toward pool limits while their machines exist. Dispatch skips them without waiting for reconnection and records up to 16 rejected candidates in the debug log, with one bounded reason per candidate.

For pinned public GitHub commits, the Gateway reuses admitted repository metadata and recipe facts within the same configuration generation. Machine class and operating system selections share these source facts. Profiles, agent lifecycles, repositories, commits, and credential scopes have separate entries. Each dispatch still admits its own caller and credentials. Resolving a branch again, replacing configuration, or rotating credentials requires fresh source admission. Private and enterprise repositories keep their current access checks.

Workspace verification reuses content hashes saved with the snapshot when file identity, size, and timestamps still match. Registration admits the saved manifests once and verifies workspace contents before READY, after checkpoint capture and its command cleanup finish. A dedicated node can reuse that verification at first binding when its execution owner records no intervening workspace-capable launch and the prepared generation is unchanged. Node-owned service inspection and bundle-only prewarm do not invalidate it. Active workspace-capable processes, unknown execution history, refresh, or restart require full verification. A debug log names the fallback reason when a claim needs full verification. Direct root edits on an idle dedicated box are outside this observation boundary.

Full verification checks workspace metadata and Git path selection. Changed files, added paths, or a missing witness take the full capture path. Exact-commit preparation reuses the completed manifests without rescanning the tree. Missing or unreadable hash memos, or providers that change filesystem identities when restoring a snapshot, fall back to hashing. These witnesses contain filesystem metadata and hashes, not file contents or setup secrets. They share the node's trusted OS/user boundary; they don't protect against code that can rewrite the node's own state.

Snapshot compatibility covers the repository and source-access scope, backend, exact machine class, operating system, desktop setting, profile setup command, setup-secret names and store references, repository recipe, and whether setup was skipped. Linked worktrees of one local repository share snapshots; separate clones do not. Repository-only sources also bind their repository instance, agent and selected GitHub identity. A changed recipe, machine configuration, or source-access scope needs compatible preparation, usually a cold build. Secret values and temporary sentinels never participate in the key.

The OpenClaw runtime is separate from snapshot compatibility. Gateway updates, runtime archives, enabled plugins, execution mode, profile names, lease durations, and reserve limits do not invalidate an otherwise compatible snapshot. Ready workers must match the current runtime, profile, repository identity, and setup recipe. A different commit alone does not invalidate a ready worker.

Worker-turn node runtimes contain core code and reuse their prepared artifacts across plugin registry refreshes. Remote-exec node runtimes include harness plugins and refresh with their plugin generation.

Content refresh reuses a pristine retained Git seed and transfers the changed objects. Public repositories combine inspection, transfer, and setup in one provider command; private repositories inspect first, then combine the uploaded pack and setup. Repository setup keeps the provisioning owner’s command budget and setup environment. It preserves unchanged files and reuses their verified hashes. A missing or unusable seed falls back to fresh preparation. Matching Node requirements and package-manager identity reuse the captured toolchain when its executable links are intact; older images prepare it once before reuse.

Detected dependency installation is skipped when no package manifest, lockfile, package-manager configuration, tracked Yarn plugin or release, Node declaration, or `patches/` path changes, including nested packages. The preparation note records this skip. A root install lifecycle script that depends on other tracked content will not rerun for those content-only refreshes. Declared scripts and devcontainer content-update commands keep running as before. Devcontainer `onCreateCommand` outputs are retained; dependencies installed only there can remain stale unless `updateContentCommand` refreshes them. If a ready-worker refresh fails, OpenClaw retires that reserve, logs the cause, and provisions normally. Cancellation and revoked request authority still stop dispatch.

A foreground fork can refresh a changed commit or top up its runtime without capturing a replacement just for that change. Background reserves and explicit builds can publish refreshed snapshots. Initial capture, interrupted capture recovery, required setup repair, and age refresh still use the capture boundary. Unpinned images become eligible for refresh after `refreshAfter` (24 hours by default); runtime-only images refresh at eligible teardown. Disabling reserves also disables automatic background refresh.

When the capture owner confirms an advanced foreground fork can skip capture, refresh and enrollment overlap. Exact-commit forks inspect completion metadata and conditionally enroll in the same provider command, skipping the redundant refresh when it matches. Missing or mismatched completion metadata returns to preparation and capture before remote enrollment starts. Reserves, capture recovery, and expired images keep their capture boundary. Started commands settle before a failed lease is stopped.

After enrollment, repository registration and its initial checkpoint transfers overlap worker bundle installation. This also applies to advanced forks that don't capture a replacement snapshot. Checkpoint and publication uploads share the workspace's quiescence window and finish before final verification. OpenClaw waits for both registration and installation before marking the cloud device ready or cleaning up a failed start.

Retries and Gateway restarts keep the originally selected cold allocation or checkpoint. A failed fork reports an error rather than silently allocating another machine. Missing, retiring, or incompatible snapshots cause new allocations to start cold. A failed fork that finds its snapshot missing retires it, so later allocations start cold.

If the backend definitively refuses native capture, OpenClaw records the reason and continues enrollment on the prepared machine. Existing compatible snapshots remain usable. Capture is retried after `refreshAfter`; a successful capture clears the refusal. An uncertain capture instead pauses further capture and blocks enrollment on its source until [recovery](/gateway/cloud-workers/warm-images#recover-a-paused-capture).

### Capture lifetime

A 45-minute checkpoint wait is an operation budget, not extra lease lifetime. Before source-dependent capture, OpenClaw checks the effective remaining total lifetime and keeps the existing source heartbeat active while the provider requires the source. Heartbeats protect idle time only. If the source needs more total lifetime, OpenClaw requests a bounded `crabbox extend <lease-id> --ttl <desired-total> --json`, within the configured duration and effective maximum. Extension does not reset idle time. On the supported nonblocking AWS path, fixing the capture point permits enrollment while upload continues; lifetime checks do not turn that upload into a blocking wait. Renewal stops before source release, and allocation holds remain until cleanup is confirmed.

Crabbox owns extension authority, policy, and budget. `lease_extension_denied` and `lease_extension_budget_exceeded` grant no extra time; `lease_extension_not_advancing` means the target or cap cannot advance, and `lease_not_active` cannot revive the lease. Creation-fixed providers, including Daytona, return `lease_extension_unsupported_provider` and need sufficient TTL at creation. OpenClaw visibly skips an optional capture when the source window cannot be secured; required project capture fails preparation with that reason. It does not bypass policy, switch providers, or chain leases indefinitely.

A direct extension can commit a longer provider deadline but fail to refresh the guest expiry guard. That is a failed preparation outcome until reconciled: the guest can still shut down at its old deadline. Retry only the same fixed total TTL in the same Crabbox state to repair the pending refresh; do not add another duration blindly. See [Crabbox extend](https://crabbox.sh/commands/extend.html).

### Retention policy

Set the plugin-wide policy under `plugins.entries.crabbox.config.warmImages`, or
use **Advanced → Snapshot retention** under **Cloud environments**. These controls
apply to all repositories. Saving reloads the Crabbox plugin without restarting
the Gateway. Worker lease lifetimes and the 128-profile capacity limit stay
unchanged. Unused, unpinned images expire after `retainUnused`; images held by allocations wait for those workers to stop. Replaced snapshots retire after allocations release them unless retained as a previous generation or pinned. Failed deletion stays pending and retries during the Gateway's periodic maintenance (every 60 seconds by default). Pending retirements run before capture reconciliation so a slow capture cannot block their retries. Each failed deletion attempt logs the provider error in the Gateway log; successful deletion clears the pending retirement. Maintenance checks allocation leases that hold a pending retirement and releases their holds only after confirming the lease is gone. Live dispatches keep their holds even before the provider creates the lease. Live or unconfirmed holding leases remain protected and are named in the Gateway log and Doctor finding.

| Key            | Default | Accepted values                                                   |
| -------------- | ------- | ----------------------------------------------------------------- |
| `refreshAfter` | `24h`   | Whole minutes, hours, or days (`m`, `h`, `d`), at least `1h`.     |
| `retainUnused` | `14d`   | Whole minutes, hours, or days (`m`, `h`, `d`), at least `1d`.     |
| `keepPrevious` | `0`     | `0` retires replaced images; `1` retains one previous generation. |

Duration values accept one to eight digits followed by one unit, such as `90m`
or `14d`; composite and fractional durations are invalid.

```json5
{
  plugins: {
    entries: {
      crabbox: {
        config: {
          warmImages: {
            refreshAfter: "24h",
            retainUnused: "14d",
            keepPrevious: 1,
          },
        },
      },
    },
  },
}
```

Pinned checkpoints are exempt from age refresh, unused expiry, capacity eviction,
and replacement retirement. For prepared project images, a pin keeps a checkpoint
available across runtime updates; workers top up the runtime after forking it. A
recipe change still starts workers cold until a compatible capture publishes.
Other allocation compatibility rules also remain unchanged. A newer capture for
the same profile record moves a pinned current checkpoint to **Previous**, even
with `keepPrevious: 0`; rollback can restore it. Unpinning restores ordinary
policy at the next maintenance pass or capture boundary. Previous generations
can expire when unused, and lowering `keepPrevious` to `0` permits their
retirement unless pinned or still held by an allocation.

### Ready workers

After a successful session activation, OpenClaw can prepare an unassigned worker in the background for the next matching session. Defaults are one worker per repository and profile, with a Gateway-wide cap of four. Consuming a ready worker immediately queues its replacement, before foreground refresh or session activation. The replacement targets the consuming dispatch's admitted commit within the existing demand window and capacity limits. Background preparation uses its own repository admission; it doesn't retain the dispatch's credentials. Repository updates alone do not retire compatible reserves: their checkout is refreshed before binding, without allocating another machine. Adoption logs report elapsed milliseconds and whether the hit was exact or refreshed; dispatch phase timings include `reserveExact` or `reserveRefresh`. If none is ready, the session provisions normally, using a compatible snapshot when available. Paired devices do not use this pool.

When the repository integration prepares repository-specific capacity, an authorized Control UI browser also keeps the configured default repository's reserve target prepared. Read-only browsers do not allocate workers. After the last eligible browser disconnects, presence-driven refill stops and unused reserves retire after 15 minutes. Repository access and identity are checked again before reuse; changed visibility or lost access prevents reuse of earlier capacity.

Reloading or closing the Control UI lets reserve preparation already underway finish, including its runtime bundle transfer. Browser presence admits new preparation and doesn't own an admitted preparation's lifetime. If no eligible browser returns, existing maintenance retires unused capacity after the presence grace period.

When an eligible browser arrives, the Gateway resolves the requested branch through repository admission. While presence lasts, existing maintenance resolves it again at one-minute intervals. When its head advances, compatible unclaimed reserves refresh in the background and save new recovery artifacts before becoming ready again. Each reserve has one refresh in flight; claimed workers and explicitly requested builds keep their pinned commit. An interrupted refresh leaves the reserve unavailable, and recovery retires it before replenishing capacity. If you dispatch before preparation finishes, the session uses the other available capacity or provisions normally.

Presence can reuse a reserve's authorized setup only for the same repository identity, provider, profile, and recipe identity. If the recipe changes or no authorized reserve exists, start a session as an administrator to authorize setup. Skipped setup never grants permission to execute a recipe. Presence and refill failures warn once per cause and retry during existing maintenance without blocking Gateway startup.

After a Gateway restart, reserve maintenance runs in the background while sessions can start. Gateway logs record when that initial maintenance starts and finishes. Each maintenance retirement logs the reserve's environment, lease, and reason, including withdrawn presence demand, expiry, and capacity limits. Removing the default repository withdraws its presence demand and retires its unused presence reserves.

For an exact-commit ready worker, OpenClaw checks repository access once per dispatch and reuses that result while binding the workspace. A running Gateway also reuses its existing lease confirmation, including one completed during background checkout refresh. A later failed or cancelled inspection preserves that confirmation. After a Gateway restart or provider plugin reload, adoption confirms the provider lease before attachment if maintenance hasn't already confirmed it. Workspace verification and initial checkpoint acceptance still run before the session becomes active.

Repository reserves verify completed setup on the serving node before becoming ready. They save their initial recovery checkpoint and publication snapshot at the Gateway during preparation. The Gateway reuses compact receipts for admitted artifact pairs, avoiding repeated manifest validation at claim. It validates available snapshot artifacts alongside node registration, before READY.

On first claim, OpenClaw verifies that the files still match completed setup and accepts matching artifacts before activation. Each session owns independent Git refs and filesystem links to immutable artifact objects. Local artifact import overlaps remote repository binding, but acceptance waits for the verified binding. Immediate cloud device loss or reserve retirement doesn't discard setup output.

Preparation artifacts follow the same file eligibility as completed setup. If saving them fails, OpenClaw logs a warning and finishes registration. Missing or mismatched artifacts take the regular checkpoint path, and bind replay preserves session edits without reusing preparation artifacts.

Empty workspaces share a separate runtime-only reserve per provider and profile, containing no session files or credentials. The first empty session provisions normally; activation can refill its reserve. Browser presence alone does not warm empty workspaces.

A repository integration can select image-only capacity for repository dispatch. These workers contain the runtime, not a repository checkout or GitHub credentials, and have a different identity from empty-workspace reserves. Dispatch claims matching image capacity before resolving repository credentials, then restores the repository through normal startup under the current request's authority. Without a matching reserve, it provisions the runtime first and uses the same repository startup path. This requires a profile that supports runtime image preparation; integrations that select repository capacity retain repository-specific preparation. Image-capacity policy keeps the configured default profile's target prepared without browser presence, refills after claims, and reconstructs demand on Gateway restart using the existing environment inventory. While reconstruction is pending, unchanged-policy reserves keep their identities without allocating replacements; expiry and explicitly requested cleanup still run. A stored reserve is not itself a session activation or permission to allocate after policy withdrawal.

Set `cloudWorkers.profiles.<id>.readyWorkers` for the per-project target and `cloudWorkers.preparedPool.maxTotal` for the shared cap. Zero drains unused reserves and disables the corresponding refill, preserving active sessions and snapshot reuse. Preparing workers and unconfirmed cleanup count toward both limits. Reserves require an eligible dedicated Linux profile with warm images and a known machine class.

Ready workers incur running-machine charges until deletion is confirmed. Activation-driven demand expires using the provider's idle timeout; refill and Gateway restart do not extend it. Standing runtime-image demand remains while its policy is enabled, but never extends an existing worker's finite reserve deadline. Expired, incompatible, disabled, and surplus workers retire. Temporary demand-validation, provider, or artifact-observation failures defer maintenance, retaining existing capacity and its expiry. Once validation recovers, matching reserves remain available without replacement allocation. Check the pool limits and Gateway's refill diagnostic if no reserve appears after activation.

**Build on demand:** `environments.prepare` accepts `{ profileId, projectPath }` with `operator.admin`, prepares a local Git checkout's committed `HEAD`, and authorizes its setup recipe. It returns `{ environmentId, preparationKey, reused }`, reusing matching work already in progress. It requires an eligible profile and room under the pool cap. A build can finish with `readyWorkers: 0`, then ordinary reserve policy may retire it as surplus. `environments.destroy` cancels an unused build or reserve and waits for provider work and cleanup to settle.

An already-admitted capture can finish after reserve-demand expiry within its secured source lifetime and provider budget, while its worker remains counted. Reserve-demand expiry does not grant more provider lifetime or allow later enrollment, readiness, or consumption; cleanup follows settled capture custody.

### Inspect snapshots in the Control UI

Open **Settings → Connections → Cloud environments**. Each repository has one row showing **Ready**, **Building**, **Cold only**, or **Needs attention**. Select it to inspect its snapshots, recorded setup source, step timings, and failures. **Cloud device → Change** sets the repository's default profile. Inventory refreshes while builds, captures, or ready workers are present, and after deferred plugin activation.

Preparation timings include retained Git identity and manifest checks, inspection, seed path preparation, object import,
seed verification and checkout, seed manifests, workspace copy or Git update, toolchain preparation,
recipe commands, and prepared-manifest capture. Skipped steps are absent; repeated steps are summed.
These timings measure work inside the preparation scripts, excluding provider boot and transport
round trips. Completed worker-owned Git stores are not scanned again with `git fsck`; incoming
packs still require size, SHA-256, object and connectivity verification. Reuse still verifies the
completed workspace manifest and its Git identity. Lazy snapshot storage must still read directory
and file metadata, changed content, newly transferred objects, and files used by setup or tools.

**Rebuild** prepares the recorded local project's committed `HEAD` without a session. It requires admin access, a local project root, an eligible profile, and pool capacity. Repository-only sources cannot use this action. Rebuild follows normal refresh policy and may reuse a matching build or reserve; it does not force snapshot replacement. Active builds offer **Cancel**, which opens **Cancel this snapshot build?** and waits for provider work and cloud device cleanup. Failed builds offer **Dismiss**, which opens **Dismiss this failed build?** and hides the row until reload while the terminal record remains retained. Orphaned builds still awaiting cleanup cannot be dismissed.

Snapshot overflow actions offer **Pin**, **Unpin**, **Delete**, and, when a previous generation exists, **Roll back**. Pinning protects an image from automatic retirement. Delete opens **Delete this snapshot?** and is unavailable for pinned, held, or capturing images. Roll back opens **Roll back this snapshot?** before restoring the previous snapshot. Pin changes and rollback are unavailable during capture or retirement. Failed deletion remains pending and retries during maintenance.

Paused snapshots offer **Recover**, which opens **Recover this paused snapshot?** and requires confirmation that the active capture and cloud device have stopped and remaining provider resources are resolved. Recovery only clears the capture reservation; it doesn’t stop cloud devices or delete provider resources. **Capture reservation cleared** confirms that limited effect, not a new capture.

Rollback restores the previous checkpoint as current. The demoted current image is retained when pinned or when `keepPrevious: 1`; otherwise it retires after allocations release it. A retained previous checkpoint can still be rolled back after lowering `keepPrevious` to `0`. If both generations are pinned, unpin one before publishing another replacement.

The collapsed **Advanced** section contains **Cloud devices**, **Pool**, **Snapshot retention**, and **Machine images**. Cloud devices manages profiles; Pool shows reserve counts and limits; Snapshot retention applies to all repositories. Machine images holds snapshots and builds without repository metadata, including uncertain captures. Saving machine settings refreshes eligibility without leaving the page.

Snapshot inspection and actions require `operator.admin` and the enabled Crabbox provider. Actions appear only when their methods are advertised. API clients use `crabbox.images.list` for local snapshot state and `includePreparedDetails: true` on `environments.list` or `environments.status` for pool details. Listing snapshots does not contact the provider or expose setup commands or secret values.

**Recover** appears only for uncertain captures. Its acknowledgement has the same meaning as the CLI's `--acknowledge-provider-cleanup`: follow the cleanup steps below first. Recovery clears the reservation; it does not stop a worker or delete provider artifacts.

### Recover a paused capture

Inspect local ownership without contacting the cloud:

```bash
openclaw crabbox warm-images --json
```

Status identifies the capture selector, source lease, checkpoint references, and recorded setup diagnostics without exposing setup commands or environment values. Doctor reports pending captures and retirements but does not clear them with `doctor --fix`. A capture older than 20 minutes can still be working; elapsed time alone is not a reason to recover it. Only an explicitly uncertain outcome requires recovery. If status asks for migration, follow [Upgrade warm-image state](/gateway/cloud-workers/warm-images#upgrade-warm-image-state) first.

A paused capture does not prevent source-lease cleanup, but enrollment on its uncertain source remains blocked until recovery clears the reservation.

Gateway warm-image maintenance runs at startup and during the periodic worker
environment sweep (every minute by default), including when the prepared pool is
disabled and no worker sessions are active. Maintenance follows the configured
provider's plugin activation policy. It retries uncertain captures until
their source lease is absent, stopped, released, or expired. Released and expired
leases cannot start another checkpoint; lease teardown still owns physical resource
cleanup. Maintenance matches the exact recorded lease ID in Crabbox's checkpoint
catalog. If no checkpoint exists, it
clears the capture reservation. If exactly one exists, it deletes that unvalidated
checkpoint before clearing the reservation, and logs the outcome. It never adopts
an interrupted capture's snapshot.

Multiple matching checkpoints, checkpoints already referenced by a published image
or allocation, failed lookups or deletions, unexpected responses,
and sources that are still running or unconfirmed keep the capture paused for
manual recovery. Doctor and warm-image inspection include the candidate checkpoint
IDs discovered during maintenance; warnings explain why automatic recovery stopped.

Before manual recovery, stop the owning Gateway, any original capture processes, and the recovered worker. Inspect the reported candidate checkpoint IDs, or use the source lease and capture time to reconcile the uncertain operation in Crabbox's checkpoint catalog, and resolve any untracked provider artifact. Only after those steps, copy the exact capture selector from status:

```bash
openclaw crabbox warm-images --recover <capture-selector> --acknowledge-provider-cleanup
```

The acknowledgement attests that the original capture and worker are stopped and untracked artifacts are resolved; elapsed time alone does not establish those facts. Recovery clears that capture reservation and its source lease's allocation, preserves known checkpoint references and all other allocation choices, and rejects a replaced selector. It does not stop processes, run provider commands, delete snapshots, or allocate a worker. Restart the Gateway afterward; the next eligible worker can capture again.

Failed checkpoint retirements stay recorded for retry. They do not use capture recovery.
If two consecutive scheduled deletions of the same checkpoint time out, maintenance
waits five minutes before trying again. Each further scheduled timeout restarts the wait.
You can still retry **Delete** immediately. A later capture or warm-image-enabled
worker teardown for that profile can also retry. Restarting the Gateway clears
the wait.

### Upgrade warm-image state

If warm-image status requests migration, stop the owning Gateway and original capture processes, then run:

```bash
openclaw doctor --fix
```

Doctor migrates state under the exclusive maintenance lock, preserving checkpoints, allocation choices, and cleanup obligations. Older empty capture markers become uncertain captures with their original recovery selector. Unsupported records remain unchanged with a warning; provisioning waits for required migration.

Older `warm-leases` rows record an enrolled class but cannot establish whether a lease originally started cold or from a checkpoint. These rows block new warm-image allocations until resolved. Doctor reports their count and exact recovery commands. Resolve each lease through its original Gateway or provider, stop its worker and owning processes, and reconcile provider artifacts before using the reported selector:

```bash
openclaw crabbox warm-images --recover <legacy-allocation-selector> --acknowledge-provider-cleanup
openclaw doctor --fix
```

This recovery deletes only the unchanged legacy row matching that selector. It does not establish provider absence or clean up a machine for you. Keep the row when cleanup is uncertain. Checkpoints already forgotten by older code are not rediscovered; reconcile those manually through Crabbox. Do not run older and newer writers against the same state or downgrade while allocations, captures, or retirements remain unresolved.
