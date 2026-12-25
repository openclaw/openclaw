import fs from "node:fs";
import { hasUnjoinedWork } from "../../scripts/lib/managed-child-process.mts";
import { findVitestResourceOwner } from "../../scripts/lib/vitest-resource-ownership.mts";
import { holdsOpenDatabase, makeTempDir } from "./temp-dir.js";

export type FixtureAcquisitionRollback = (
  cause: unknown,
  cleanup: () => Promise<void>,
) => Promise<never>;

export function createFixtureLifetime(ownerRoot?: string) {
  const roots = new Set<string>();
  const claims = new Map<string, () => void>();
  let pendingCleanup: Promise<void> | undefined;
  const work: { completion: Promise<unknown>; cleanup: boolean }[] = [];
  const acquiredCleanups: Array<() => Promise<void>> = [];

  function register(root = ownerRoot) {
    const owner = findVitestResourceOwner(root);
    if (owner && !claims.has(owner.root)) {
      claims.set(owner.root, owner.claim());
    }
  }

  function admit<T>(body: Promise<T> | (() => Promise<T>), cleanup = false): Promise<T> {
    register();
    const completion = typeof body === "function" ? Promise.resolve().then(body) : body;
    work.push({ completion, cleanup });
    void completion.catch(() => {});
    return completion;
  }

  async function drain() {
    const failures: unknown[] = [];
    do {
      while (work.length || acquiredCleanups.length) {
        const batch = work.splice(0);
        const results = await Promise.allSettled(batch.map((item) => item.completion));
        for (const [index, result] of results.entries()) {
          const value: unknown = result.status === "rejected" ? result.reason : result.value;
          if ((batch[index]!.cleanup && result.status === "rejected") || hasUnjoinedWork(value)) {
            failures.push(value);
          }
        }
        for (const cleanup of acquiredCleanups.splice(0).toReversed()) {
          void cleanup();
        }
      }
      if (failures.length) {
        const ownedRoots = [...roots];
        roots.clear();
        claims.clear();
        throw new AggregateError(
          failures,
          `Fixture cleanup unverified; retained ${ownedRoots.join(", ")}`,
        );
      }
      const removals = await Promise.allSettled(
        [...roots].map(async (root) => {
          if (!holdsOpenDatabase(root)) {
            await fs.promises.rm(root, {
              recursive: true,
              force: true,
              maxRetries: 5,
              retryDelay: 20,
            });
          }
          roots.delete(root);
        }),
      );
      const errors = removals.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, "Test temporary directory cleanup failed");
      }
    } while (work.length || roots.size);
    for (const [root, release] of claims) {
      release();
      claims.delete(root);
    }
  }

  return {
    run: <T>(body: () => Promise<T>) => admit(body),
    acquire: <T extends { cleanup: () => Promise<void> }>(
      body: (rejectAfterCleanup: FixtureAcquisitionRollback) => Promise<T>,
    ): Promise<T> => {
      register();
      const acquisition = Promise.resolve().then(async () => {
        let rollbackCompleted = false;
        let rollbackCause: unknown;
        try {
          const resource = await body(async (cause, cleanup) => {
            try {
              await admit(cleanup, true);
            } catch (cleanupError) {
              throw new AggregateError(
                [cause, cleanupError],
                "Fixture acquisition rollback failed",
                { cause: cleanupError },
              );
            }
            rollbackCause = cause;
            rollbackCompleted = true;
            throw cause;
          });
          const release = resource.cleanup.bind(resource);
          let completion: Promise<void> | undefined;
          const cleanup = (): Promise<void> =>
            (completion ??= admit(async () => {
              await release();
              const index = acquiredCleanups.indexOf(cleanup);
              if (index >= 0) {
                acquiredCleanups.splice(index, 1);
              }
            }, true));
          resource.cleanup = cleanup;
          acquiredCleanups.push(cleanup);
          return resource;
        } catch (cause) {
          if (!rollbackCompleted || rollbackCause !== cause) {
            await admit(async () => {
              throw cause;
            }, true);
          }
          throw cause;
        }
      });
      void admit(acquisition.then(() => undefined));
      return acquisition;
    },
    track: <T>(completion: Promise<T>, cleanup = false) => admit(completion, cleanup),
    verifyCleanup: (body: () => Promise<void>) => admit(body, true),
    createTempDir: (prefix: string, root = ownerRoot) => {
      register(root);
      return makeTempDir(roots, prefix, root);
    },
    cleanup() {
      return (pendingCleanup ??= drain().finally(() => {
        pendingCleanup = undefined;
      }));
    },
  };
}
