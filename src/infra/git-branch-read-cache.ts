import path from "node:path";
import { withOwnedWorktreeSource } from "../agents/worktrees/source-access.js";
import type { ManagedWorktreeBranchesResult } from "../agents/worktrees/types.js";
import { runWithGatewayDetachedWorkContinuation } from "../process/gateway-work-admission.js";
import { monotonicNow } from "../shared/monotonic-time.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import type { GitReadOperations, GitReadOptions } from "./git-read-operations.js";
import { runGitWorkerOperation } from "./git-worker.js";
import { observeOwnedDirectory } from "./owned-directory-observation.js";

type Entry = {
  value?: ManagedWorktreeBranchesResult;
  pending?: Promise<ManagedWorktreeBranchesResult>;
  controller?: AbortController;
  dirty: boolean;
  retryAt: number;
  observation?: string;
  watches: ReturnType<typeof observeOwnedDirectory>[];
};

/** Picker facts survive reader-worker retirement; Git metadata events invalidate them. */
export function createBranchReadCache(environment: () => unknown) {
  const entries = new Map<string, Entry>();
  return {
    async read(
      input: GitReadOperations["repository.branches"]["input"],
      options: GitReadOptions = {},
    ) {
      options.signal?.throwIfAborted();
      const readOwned = (
        selected: GitReadOperations["repository.branches"]["input"],
        signal?: AbortSignal,
      ) =>
        options.repositoryBranchOwner
          ? options.repositoryBranchOwner.read(selected, signal)
          : options.worktreeSource
            ? withOwnedWorktreeSource(
                { ...options.worktreeSource, signal, newAdmission: true },
                ({ source, guard }) =>
                  runGitWorkerOperation(
                    {
                      type: "repository.branches",
                      input: { ...selected, repoRoot: source.storagePath },
                    },
                    { signal: guard.signal },
                  ),
              )
            : runGitWorkerOperation({ type: "repository.branches", input: selected }, { signal });
      if (!options.snapshot) {
        const {
          observation: _observation,
          refreshAfterMs: _refreshAfterMs,
          ...result
        } = await readOwned(input, options.signal);
        return result;
      }
      const key = JSON.stringify([
        input.repoRoot,
        environment(),
        options.repositoryBranchOwner?.key,
        options.worktreeSource && [
          resolveOpenClawStateSqlitePath(options.worktreeSource.env),
          options.worktreeSource.source.id,
        ],
      ]);
      let entry = entries.get(key);
      if (!entry) {
        if (entries.size >= 64) {
          const oldest = [...entries].find(([, candidate]) => !candidate.pending);
          if (oldest) {
            oldest[1].watches.forEach((watch) => watch.close());
            entries.delete(oldest[0]);
          } else {
            return { branches: [], branchesUnavailable: true };
          }
        }
        entry = { dirty: true, retryAt: 0, watches: [] };
        entries.set(key, entry);
      }
      const selected = entry;
      if (
        !entry.pending &&
        (options.refresh || entry.dirty || (entry.retryAt > 0 && monotonicNow() >= entry.retryAt))
      ) {
        entry.dirty = false;
        const controller = new AbortController();
        entry.controller = controller;
        entry.pending = runWithGatewayDetachedWorkContinuation(async () => {
          const timeout = options.repositoryBranchOwner
            ? undefined
            : setTimeout(() => controller.abort(), 2_000);
          try {
            const { observation, refreshAfterMs, ...value } = await readOwned(
              { repoRoot: input.repoRoot, includeRepositoryStatus: true },
              controller.signal,
            );
            const observationKey = JSON.stringify([observation, refreshAfterMs]);
            if (!selected.watches.length || selected.observation !== observationKey) {
              selected.watches.forEach((watch) => watch.close());
              selected.watches = [];
              selected.observation = observationKey;
              const invalidate = (_filename?: string, event?: string) => {
                // Reconciliation ticks do not expire recorded refs. A lost native watch does.
                if (event || selected.watches.some((watch) => !watch.isWatching())) {
                  selected.dirty = true;
                }
              };
              const metadata = new Set(
                refreshAfterMs !== undefined
                  ? []
                  : observation
                    ? [observation.gitDir, observation.commonDir]
                    : [path.join(input.repoRoot, ".git")],
              );
              for (const directory of metadata) {
                selected.watches.push(
                  observeOwnedDirectory(directory, (filename, event) => {
                    if (
                      !filename ||
                      /^(HEAD|packed-refs|config|config.worktree|commondir|refs|reftable)$/.test(
                        filename,
                      )
                    ) {
                      invalidate(filename, event);
                    }
                  }),
                );
              }
              if (observation && refreshAfterMs === undefined) {
                // A nearer repository can appear anywhere between the requested folder and root.
                for (
                  let directory = path.resolve(input.repoRoot);
                  ;
                  directory = path.dirname(directory)
                ) {
                  selected.watches.push(
                    observeOwnedDirectory(directory, (filename, event) => {
                      if (!filename || filename === ".git") {
                        invalidate(filename, event);
                      }
                    }),
                  );
                  if (directory === observation.root || path.dirname(directory) === directory) {
                    break;
                  }
                }
                selected.watches.push(
                  observeOwnedDirectory(path.join(observation.commonDir, "refs"), invalidate, {
                    recursive: true,
                  }),
                );
                selected.watches.push(
                  observeOwnedDirectory(path.join(observation.commonDir, "reftable"), invalidate, {
                    recursive: true,
                  }),
                );
              }
            }
            selected.value =
              value.repositoryStatus === "unavailable" || value.branchesUnavailable
                ? { ...(selected.value ?? value), branchesUnavailable: true }
                : value;
            // A later request must discover Git initialized in an unwatched ancestor.
            selected.retryAt =
              value.repositoryStatus === "not_git" ||
              value.repositoryStatus === "unavailable" ||
              value.branchesUnavailable
                ? monotonicNow() + 5_000
                : refreshAfterMs === undefined
                  ? 0
                  : monotonicNow() + refreshAfterMs;
          } catch {
            selected.value = {
              ...(selected.value ?? { branches: [], repositoryStatus: "unavailable" }),
              branchesUnavailable: true,
            };
            // A later user request can retry a failed read; there is no background polling.
            selected.retryAt = monotonicNow() + 5_000;
          } finally {
            clearTimeout(timeout);
            selected.pending = undefined;
            selected.controller = undefined;
          }
          return selected.value!;
        }, "runtime:branch-discovery");
      }
      if (entry.pending && options.onRefresh) {
        void entry.pending.then(options.onRefresh).catch(() => {});
      }
      const value = {
        ...(entry.value ?? { branches: [] }),
        ...(entry.pending ? { refreshing: true } : {}),
      };
      if (input.includeRepositoryStatus) {
        return value;
      }
      const { repositoryStatus: _status, ...branches } = value;
      return branches;
    },
    async close() {
      for (const entry of entries.values()) {
        entry.controller?.abort();
      }
      await Promise.allSettled(
        [...entries.values()].flatMap((entry) => (entry.pending ? [entry.pending] : [])),
      );
      for (const entry of entries.values()) {
        entry.watches.forEach((watch) => watch.close());
      }
      entries.clear();
    },
  };
}
