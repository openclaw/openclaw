import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import * as sqliteRuntimeTesting from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterAll, beforeAll, beforeEach, expect, vi } from "vitest";

type CleanupObservation = {
  root: string;
  databasePath: string;
  closedDatabasePaths: string[];
  removalsAfterClose: boolean[];
  stopped: boolean;
  databaseCreated: boolean;
  deliberateFailure?: boolean;
};

export function useIngressFixtureCleanup(removal: "async" | "sync" = "async") {
  const observations: CleanupObservation[] = [];
  const closeDatabase = sqliteRuntimeTesting.closeOpenClawStateDatabaseByPathAsync;
  const remove = fs.rm;
  const removeSync = fsSync.rmSync;

  function recordRemoval(root: unknown) {
    const entry = observations.find((item) => item.root === root);
    const closed = entry?.closedDatabasePaths.includes(entry.databasePath) ?? false;
    return () => entry?.removalsAfterClose.push(closed);
  }

  function install() {
    vi.spyOn(sqliteRuntimeTesting, "closeOpenClawStateDatabaseByPathAsync").mockImplementation(
      async (...args) => {
        const result = await closeDatabase(...args);
        observations
          .find((entry) => entry.databasePath === args[0])
          ?.closedDatabasePaths.push(args[0]);
        return result;
      },
    );
    if (removal === "sync") {
      vi.spyOn(fsSync, "rmSync").mockImplementation((...args) => {
        const record = recordRemoval(args[0]);
        removeSync(...args);
        record();
      });
    } else {
      vi.spyOn(fs, "rm").mockImplementation(async (...args) => {
        const record = recordRemoval(args[0]);
        await remove(...args);
        record();
      });
    }
  }
  if (removal === "sync") {
    beforeAll(install);
  } else {
    beforeEach(install);
  }

  afterAll(async () => {
    const errors: unknown[] = [];
    try {
      expect(observations).toHaveLength(2);
      expect(new Set(observations.map(({ root }) => root)).size).toBe(2);
      expect(observations.map(({ deliberateFailure }) => deliberateFailure)).toEqual(
        expect.arrayContaining([false, true]),
      );
      for (const entry of observations) {
        expect(entry.databaseCreated).toBe(true);
        expect(entry.stopped).toBe(true);
        expect(entry.removalsAfterClose).toEqual([true]);
        expect(entry.closedDatabasePaths).toEqual([entry.databasePath]);
        await expect(fs.stat(entry.root)).rejects.toMatchObject({ code: "ENOENT" });
      }
    } catch (error) {
      errors.push(error);
    }
    try {
      vi.restoreAllMocks();
    } catch (error) {
      errors.push(error);
    }
    const cleanup = await Promise.allSettled(
      observations.map(async (entry) => {
        await closeDatabase(entry.databasePath);
        if (removal === "sync") {
          removeSync(entry.root, { recursive: true, force: true });
        } else {
          await remove(entry.root, { recursive: true, force: true });
        }
      }),
    );
    for (const result of cleanup) {
      if (result.status === "rejected") {
        errors.push(result.reason);
      }
    }
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length) {
      throw new AggregateError(errors, "Ingress fixture verification failed");
    }
  });

  return (root: string) => {
    const entry: CleanupObservation = {
      root,
      databasePath: path.join(root, "state", "openclaw.sqlite"),
      closedDatabasePaths: [],
      removalsAfterClose: [],
      stopped: false,
      databaseCreated: false,
    };
    observations.push(entry);
    return {
      stopped: () => {
        entry.stopped = true;
      },
      async finish(failure?: Error) {
        entry.databaseCreated = (await fs.stat(entry.databasePath)).isFile();
        entry.deliberateFailure = failure !== undefined;
        if (failure) {
          throw failure;
        }
      },
    };
  };
}
