---
summary: "Reuse prepared cloud-worker snapshots, keep workers ready, and recover a paused capture"
title: "Cloud worker warm images"
read_when: "You want later cloud dispatches to start from a prepared image, or you are recovering a paused capture."
doc-schema-version: 1
---

OpenClaw saves a prepared repository as a snapshot, so later cloud sessions start with its dependencies and tools already installed. It can also keep a worker running and ready.

## Warm images

Snapshots are on by default for Linux when the profile or session sets a machine class. Set `settings.warmImage: false` to turn them off. macOS and Windows always start fresh.

<Warning>
Snapshots cost storage at your provider. They contain repository content and machine caches, so share them only between workloads that trust each other.
</Warning>

### First session for a repository

The first session creates a machine, runs setup, installs dependencies, and saves a snapshot before your first turn. On AWS, the upload finishes in the background; sessions started before then start fresh. Other backends wait for the snapshot.

Only committed content goes into the snapshot. Session edits, enrollment credentials, and GitHub credentials do not. For private repositories, the Gateway needs temporary disk space, and the transfer is limited to 4 GiB.

If a detected dependency install fails, the session starts without a snapshot. If one of your own setup commands fails, dispatch stops. An empty workspace uses a shared image without repository content.

### Later sessions and refresh

A later session uses a ready worker if there is one, then a snapshot, then a new machine. OpenClaw updates the checkout to your commit and installs the current OpenClaw version.

| Change                                                                                     | Effect on snapshots                       |
| ------------------------------------------------------------------------------------------ | ----------------------------------------- |
| New commits, Gateway updates, profile renames, or lease settings                           | Reused                                    |
| Backend, machine class, operating system, desktop setting, setup command, or setup secrets | New snapshot                              |
| The repository's setup recipe                                                              | New snapshot                              |
| Another clone of the same local repository                                                 | New snapshot. Linked worktrees share one. |

Dependencies are installed again only when a package manifest, lockfile, package-manager setting, Node version, or `patches/` file changes. If your install script depends on other files, declare it as [`updateContentCommand`](/gateway/cloud-workers/environment-file). Dependencies installed only in `onCreateCommand` can become outdated.

Snapshots are refreshed after `refreshAfter`. If the provider refuses to create a snapshot, the session continues and OpenClaw tries again after `refreshAfter`.

### Capture lifetime

Saving a snapshot can take up to 45 minutes, and the machine must live that long. If the lease is too short, OpenClaw asks Crabbox to extend it, within your policy. If that is refused, an optional snapshot is skipped and a required one fails with a reason. For providers that fix the lifetime at creation, such as Daytona, set a longer lifetime in the profile. See [extension errors](/gateway/cloud-workers/troubleshooting#leases-expiry-and-cleanup).

### Retention policy

Set the policy for all repositories under `plugins.entries.crabbox.config.warmImages`, or in **Cloud environments → Advanced → Snapshot retention**. Changes apply without a restart.

| Key            | Default | Accepted values                                                 |
| -------------- | ------- | --------------------------------------------------------------- |
| `refreshAfter` | `24h`   | Whole minutes, hours, or days (`m`, `h`, `d`), at least `1h`.   |
| `retainUnused` | `14d`   | Whole minutes, hours, or days (`m`, `h`, `d`), at least `1d`.   |
| `keepPrevious` | `0`     | `0` deletes replaced images; `1` keeps one previous generation. |

Use one number and one unit, such as `90m`. OpenClaw tracks at most 128 profiles.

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

A pinned snapshot is never refreshed, expired, or deleted automatically. When a newer snapshot replaces it, it moves to **Previous**, and you can roll back to it. Snapshots used by a running worker are kept until that worker stops. Failed deletions are retried.

### Ready workers

After a session starts, OpenClaw can keep another worker running for the next session on the same repository and profile.

| Key                                       | Default | Effect                                                                                           |
| ----------------------------------------- | ------- | ------------------------------------------------------------------------------------------------ |
| `cloudWorkers.profiles.<id>.readyWorkers` | `1`     | Ready workers per repository. `0` turns them off for the profile.                                |
| `cloudWorkers.preparedPool.maxTotal`      | `4`     | Limit for the whole Gateway, including workers being prepared or cleaned up. `0` turns them off. |

<Warning>
Ready workers cost money while they run, even when unused. Charges continue until the machine is deleted.
</Warning>

- They need a dedicated Linux profile with warm images and a known machine class.
- Unused workers stop after the provider's idle timeout.
- If none is ready, the session starts normally.
- Paired devices do not use this pool.
- An open Control UI can keep workers ready for the configured default repository. They stop 15 minutes after the last browser disconnects.
- If the setup recipe changes, an administrator must start a session to authorize it.

If no ready worker appears, check the pool limits and the Gateway log.

**Build on demand.** `environments.prepare` with `{ profileId, projectPath }` prepares a local checkout's committed `HEAD`. It needs `operator.admin` and room in the pool, and returns `{ environmentId, preparationKey, reused }`. Use `environments.destroy` to cancel it.

### Inspect snapshots in the Control UI

Open **Settings → Connections → Cloud environments**. Each repository shows **Ready**, **Building**, **Cold only**, or **Needs attention**. Select one to see its snapshots, setup source, timings, and failures. Actions need `operator.admin`.

| Action              | Effect                                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------- |
| **Rebuild**         | Prepares a local project's committed `HEAD`. It can reuse matching work. Not available for repository-only sources. |
| **Cancel**          | Stops an active build and cleans up its machine.                                                                    |
| **Dismiss**         | Hides a failed build until you reload the page.                                                                     |
| **Pin** / **Unpin** | Protects a snapshot from automatic deletion, or stops protecting it.                                                |
| **Roll back**       | Makes the previous snapshot current. The replaced one is deleted unless pinned or `keepPrevious` is `1`.            |
| **Delete**          | Deletes a snapshot. Not available while it is pinned, in use, or being captured.                                    |
| **Recover**         | Clears a paused capture. Follow [the steps below](#recover-a-paused-capture) first.                                 |

If both the current and previous snapshots are pinned, unpin one before you publish another.

API clients can call `crabbox.images.list`, or pass `includePreparedDetails: true` to `environments.list` or `environments.status`.

If a capture is still pending and its profile has no allocation for the source lease, check whether the owning Gateway is still capturing. Compare the lease ID and start time in `openclaw crabbox warm-images --json` with the Crabbox catalog. A missing allocation alone does not mean the capture stopped.

### Recover a paused capture

A capture is paused when OpenClaw cannot tell whether the provider finished it. OpenClaw retries once the machine is gone and clears most cases itself. A capture that is only slow does not need recovery.

1. Check the status:

   ```bash
   openclaw crabbox warm-images --json
   ```

2. If the capture is still marked uncertain, stop the Gateway, any remaining capture process, and the worker.
3. In Crabbox, find the snapshots listed in the status, or match them by lease and time. Delete the ones nothing uses.
4. Clear the capture with the selector from the status:

   ```bash
   openclaw crabbox warm-images --recover <capture-selector> --acknowledge-provider-cleanup
   ```

5. Restart the Gateway. The next eligible worker can capture again.

<Warning>
The recovery command only clears OpenClaw's record. It does not stop machines or delete snapshots. Run it only after steps 2 and 3, or you can leave paid resources behind.
</Warning>

### Upgrade warm-image state

If the status asks for migration, stop the Gateway and any capture process, then run:

```bash
openclaw doctor --fix
```

Doctor keeps your snapshots and pending cleanup. Some older leases block new snapshots because their starting point is unknown. Doctor lists them with a command for each. For each one, stop its worker, clean up its snapshots in the provider, then run:

```bash
openclaw crabbox warm-images --recover <legacy-allocation-selector> --acknowledge-provider-cleanup
openclaw doctor --fix
```

If you are not sure that cleanup is complete, leave the record in place.

Do not run older and newer OpenClaw versions on the same state. Do not downgrade while workers, captures, or deletions are unresolved.

## Related

- [Cloud workers](/gateway/cloud-workers)
- [Cloud environment file](/gateway/cloud-workers/environment-file)
- [Cloud worker configuration](/gateway/config-cloud-workers)
