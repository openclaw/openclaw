import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { MessageChannel } from "node:worker_threads";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { toErrorObject } from "../../infra/errors.js";
import { SqliteSnapshotCleanupError } from "../../infra/sqlite-lifecycle-errors.js";
import {
  resolveSqliteInspectionSignal,
  createSqliteReadOnlyWorkerScope,
} from "../../infra/sqlite-readonly-worker-context.js";
import * as snapshotSource from "../../infra/sqlite-snapshot-source.js";
import { inspectDatabasePathIdentitySync } from "../../infra/sqlite-worker-identity.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { withArtifactPreservingStateReads } from "../../state/artifact-preserving-state-reads.js";
import * as resources from "../../state/openclaw-agent-db-resources.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db-cache.js";
import { openTrackedStateDatabase } from "../../state/openclaw-state-db-handle.js";
import * as rootContext from "../../state/openclaw-state-worker-context.js";
import * as sharedWorker from "../../state/openclaw-state-worker-store.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import { authProfileFileChanges } from "./file-state.js";
import { runtimeAuthProfileRowsCache } from "./runtime-persisted-rows.js";
import { noteRuntimeAuthProfileStorePersistedMutation } from "./runtime-snapshots.js";
import { writeAuthProfileJsonCell } from "./sqlite-json-write.js";
import { prepareAgentAuthProfileRowsRead, readSharedAuthProfileRows } from "./sqlite-read.js";
import { sendAuthProfileUpdateValue } from "./store-update-transfer.js";
import type { AuthProfileRowRead, AuthProfileStore } from "./types.js";

const child = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("../../infra/sqlite-readonly-worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/sqlite-readonly-worker.js")>()),
  runSqliteReadOnlyWorker: child.read,
}));

const rows: AuthProfileRowRead = {
  store: { status: "readable", raw: { version: 1, profiles: {} } },
  state: { status: "missing", reason: "row" },
  cacheable: true,
};
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let databasePath: string;
let rootCurrent: boolean;
const readers = new Set<Awaited<ReturnType<typeof prepareAgentAuthProfileRowsRead>>>();
const publishFileChange = authProfileFileChanges.onChange;
async function prepare(env: NodeJS.ProcessEnv = { OPENCLAW_STATE_DIR: "/fixture" }) {
  const reader = await prepareAgentAuthProfileRowsRead({ databasePath, agentId: "main", env });
  readers.add(reader);
  return reader;
}

function copyInspectionRows() {
  child.read.mockImplementation(
    async (source: string, options: { mode: string; stagingRoot: string }) => {
      if (options.mode === "sync") {
        const image = path.join(options.stagingRoot, "database.sqlite");
        fs.copyFileSync(source, image);
        return image;
      }
      return { ...structuredClone(rows), cacheable: false };
    },
  );
}

async function changeDatabase(write: () => void) {
  const changed = new Promise<void>((resolve) => {
    authProfileFileChanges.onChange = async (change) => {
      await publishFileChange?.(change);
      if (change.directory === path.dirname(databasePath)) {
        authProfileFileChanges.onChange = publishFileChange;
        resolve();
      }
    };
  });
  write();
  await vi.advanceTimersByTimeAsync(30_000);
  await changed;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  rootCurrent = true;
  databasePath = path.join(tempDirs.make("auth-row-identity-"), "auth.sqlite");
  fs.writeFileSync(databasePath, "synthetic auth database");
  vi.spyOn(rootContext, "captureOpenClawStateWorkerContext").mockReturnValue({
    environment: { OPENCLAW_STATE_DIR: "/fixture" },
    admission: {
      coordinationKey: "file:root",
      databasePath: "/fixture/state.sqlite",
      identity: { key: "file:root", canonicalPath: "/fixture/state.sqlite" },
      isCurrent: () => rootCurrent,
      assertCurrent: () => {
        if (!rootCurrent) {
          throw new Error("Shared auth owner was revoked");
        }
      },
    },
  });
  child.read.mockReset().mockResolvedValue(rows);
});

afterEach(async () => {
  authProfileFileChanges.onChange = publishFileChange;
  await Promise.all([...readers].map((reader) => reader.dispose()));
  readers.clear();
  await closeOpenClawStateDatabaseAsync();
  runtimeAuthProfileRowsCache.clear();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.useRealTimers();
});

describe("prepared auth profile row reads", () => {
  it.each(["agent", "shared"] as const)(
    "reuses %s rows and installs an owner write without another worker request",
    async (source) => {
      const isAgent = source === "agent";
      const kind = isAgent ? "agent" : "shared-state";
      fs.unlinkSync(databasePath);
      using database = openTrackedStateDatabase(databasePath);
      database.exec(
        "CREATE TABLE auth_profile_store (store_key TEXT PRIMARY KEY, store_json TEXT, updated_at INTEGER);" +
          "CREATE TABLE config_machine_state (state_key TEXT PRIMARY KEY, value_json TEXT, updated_at_ms INTEGER)",
      );
      const identity = expectDefined(inspectDatabasePathIdentitySync(databasePath), "identity");
      const context = rootContext.captureOpenClawStateWorkerContext();
      context.admission = { ...context.admission, databasePath, identity };
      const sharedRead = vi
        .spyOn(sharedWorker, "runOpenClawStateWorkerOperation")
        .mockImplementation(async (_context, operation, options) => {
          const { admission } = expectDefined(
            options?.createAdmission?.({ settled: Promise.resolve({ kind: "completed" }) }),
            "shared auth read admission",
          );
          const { port1: sender, port2: receiver } = new MessageChannel();
          try {
            return await operation({
              execute: async () => {
                sendAuthProfileUpdateValue(sender, { [databasePath]: rows });
                admission.port.postMessage(
                  {
                    stage: "prepare",
                    facts: { kind: "auth-sources-read", port: receiver },
                    decision: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
                  },
                  [receiver],
                );
                admission.service();
                if (admission.failure) {
                  throw toErrorObject(admission.failure, "Auth read admission failed");
                }
              },
            });
          } finally {
            await admission.finish();
            sender.close();
            receiver.close();
          }
        });
      const agentReader = isAgent ? await prepare() : undefined;
      const read = () => (agentReader ? agentReader.read() : readSharedAuthProfileRows(context));
      const workerRead = isAgent ? child.read : sharedRead;
      await expect(read()).resolves.toEqual(rows);
      await expect(read()).resolves.toEqual(rows);
      expect(workerRead).toHaveBeenCalledOnce();

      const committed: AuthProfileStore = {
        version: 1,
        profiles: { fixture: { type: "api_key", provider: "fixture", key: "updated-fixture" } },
      };
      writeAuthProfileJsonCell(database, "store", kind, committed);
      noteRuntimeAuthProfileStorePersistedMutation(
        isAgent ? path.dirname(databasePath) : undefined,
        {
          credentialsChanged: true,
          profileSetChanged: true,
          stateChanged: false,
          profileIds: ["fixture"],
        },
        {
          databasePath,
          sharedDatabasePath: databasePath,
          location: isAgent ? "legacy-main" : "state-db",
        },
        undefined,
        { store: committed, env: context.environment },
      );
      await expect(read()).resolves.toMatchObject({
        store: { status: "readable", raw: committed },
      });
      expect(workerRead).toHaveBeenCalledOnce();
      rootCurrent = false;
      await expect(read()).rejects.toThrow("Shared auth owner was revoked");
      expect(workerRead).toHaveBeenCalledOnce();
    },
  );

  it.each(["reader", "inspection"] as const)(
    "cancels inherited canonical inspection through the %s lifetime",
    async (owner) => {
      const entered = createDeferredCore();
      const controller = new AbortController();
      const scope = createSqliteReadOnlyWorkerScope({
        signal: controller.signal,
        deadlineOwnedByCaller: true,
      });
      child.read.mockImplementation(
        async (_pathname: string, options: { signal?: AbortSignal }) => {
          const cancellation = expectDefined(
            resolveSqliteInspectionSignal(options.signal),
            "inspection cancellation",
          );
          entered.resolve();
          return new Promise<never>((_resolve, reject) => {
            cancellation.addEventListener(
              "abort",
              () => reject(toErrorObject(cancellation.reason, "Snapshot inspection cancelled")),
              { once: true },
            );
          });
        },
      );
      try {
        await scope.run(() =>
          withArtifactPreservingStateReads(
            async () => {
              const reader = await prepare();
              const reading = reader.read({ reuseInspection: true });
              await Promise.race([
                entered.promise,
                reading.then(() => {
                  throw new Error("Inherited read skipped canonical inspection");
                }),
              ]);
              if (owner === "reader") {
                await Promise.all(resources.revokeAgentDatabaseResources({ path: databasePath }));
              } else {
                controller.abort(new Error("inspection cancelled"));
              }
              await expect(reading).rejects.toThrow(/revoked|cancelled/);
              expect(child.read).toHaveBeenCalledOnce();
              expect(runtimeAuthProfileRowsCache.hasSource(databasePath)).toBe(false);
            },
            { agentDatabases: true },
          ),
        );
      } finally {
        controller.abort(new Error("inspection cancelled"));
        await scope.close();
      }
    },
  );

  it.each(["replacement", "root", "inspection"] as const)(
    "checks the current reader and original fact on an inspection hit: %s",
    async (change) => {
      copyInspectionRows();
      const controller = new AbortController();
      const scope = createSqliteReadOnlyWorkerScope({
        signal: controller.signal,
        deadlineOwnedByCaller: true,
      });
      try {
        await scope.run(() =>
          withArtifactPreservingStateReads(
            async () => {
              const first = await prepare();
              await first.read({ reuseInspection: true });
              await first.dispose();
              if (change === "replacement") {
                fs.renameSync(databasePath, `${databasePath}.original`);
                fs.writeFileSync(databasePath, "replacement database");
              }
              const current = await prepare();
              if (change === "root") {
                rootCurrent = false;
              } else if (change === "inspection") {
                controller.abort(new Error("inspection cancelled"));
              }
              await expect(current.read({ reuseInspection: true })).rejects.toThrow(
                change === "replacement"
                  ? /identity changed/
                  : change === "root"
                    ? /Shared auth owner was revoked/
                    : /inspection cancelled/,
              );
              expect(child.read).toHaveBeenCalledExactlyOnceWith(
                databasePath,
                expect.objectContaining({ mode: "auth-profile-rows", source: "canonical" }),
              );
              expect(runtimeAuthProfileRowsCache.hasSource(databasePath)).toBe(false);
            },
            { agentDatabases: true },
          ),
        );
      } finally {
        await scope.close();
      }
    },
  );

  it("retries a failed inherited row read without caching the failure", async () => {
    copyInspectionRows();
    const failure = new Error("synthetic auth row failure");
    const read = child.read.getMockImplementation()!;
    let rejectRows = true;
    child.read.mockImplementation(async (...args) => {
      if (args[1].mode === "auth-profile-rows" && rejectRows) {
        throw failure;
      }
      return read(...args);
    });
    await withArtifactPreservingStateReads(
      async () => {
        await expect((await prepare()).read({ reuseInspection: true })).rejects.toBe(failure);
        rejectRows = false;
        await expect((await prepare()).read({ reuseInspection: true })).resolves.toEqual({
          ...rows,
          cacheable: false,
        });
        expect(child.read).toHaveBeenCalledTimes(2);
      },
      { agentDatabases: true },
    );
  });

  it("does not mask concurrent cleanup failure with another read's completed fact", async () => {
    copyInspectionRows();
    const cleanup = createEnteredGate();
    const failure = new SqliteSnapshotCleanupError("concurrent cleanup refused");
    let requests = 0;
    child.read.mockImplementation(async () => {
      if (requests++ === 0) {
        await cleanup.hold();
        throw failure;
      }
      return { ...structuredClone(rows), cacheable: false };
    });
    await withArtifactPreservingStateReads(
      async () => {
        let settled = false;
        const reading = (await prepare()).read({ reuseInspection: true }).finally(() => {
          settled = true;
        });
        try {
          await Promise.race([
            cleanup.entered,
            reading.then(() => {
              throw new Error("Read skipped its cleanup gate");
            }),
          ]);
          expect(settled).toBe(false);
          const accepted = await (await prepare()).read({ reuseInspection: true });
          cleanup.release();
          await expect(reading).rejects.toBe(failure);
          await expect((await prepare()).read({ reuseInspection: true })).resolves.toBe(accepted);
          expect(child.read).toHaveBeenCalledTimes(2);
        } finally {
          cleanup.release();
          await Promise.allSettled([reading]);
        }
      },
      { agentDatabases: true },
    );
  });

  it("clears the completed fact and rejects a retained call after inspection closes", async () => {
    copyInspectionRows();
    const read = await withArtifactPreservingStateReads(
      async () => {
        const reader = await prepare();
        await reader.read({ reuseInspection: true });
        const run = AsyncLocalStorage.snapshot();
        return () => run(() => reader.read({ reuseInspection: true }));
      },
      { agentDatabases: true },
    );
    await expect(read()).rejects.toThrow("inspection scope closed");
    expect(child.read).toHaveBeenCalledTimes(1);
  });

  it.each(["before", "during"] as const)(
    "rejects source replacement %s a borrowed image read",
    async (when) => {
      child.read.mockImplementation(async (source: string, options: { stagingRoot: string }) => {
        const image = path.join(options.stagingRoot, "database.sqlite");
        fs.copyFileSync(source, image);
        return image;
      });
      await withArtifactPreservingStateReads(
        async () => {
          const reader = await prepare();
          const replace = () => {
            fs.renameSync(databasePath, `${databasePath}.original`);
            fs.writeFileSync(databasePath, "replacement auth database");
          };
          if (when === "before") {
            replace();
          }
          await snapshotSource.prepareArtifactPreservingSqliteRead(databasePath);
          child.read.mockImplementation(async () => {
            if (when === "during") {
              replace();
            }
            return rows;
          });
          await expect(reader.read()).rejects.toThrow(/identity changed/);
        },
        { agentDatabases: true },
      );
    },
  );

  it("retains revocable read authority even when persisted rows come from a cache", async () => {
    const reader = await prepare();
    reader.assertCurrent();
    expect(resources.hasOpenClawAgentDatabaseAsyncResources()).toBe(true);
    await Promise.all(resources.revokeAgentDatabaseResources({ path: databasePath }));
    expect(() => reader.assertCurrent()).toThrow("Auth profile read owner was revoked");
    expect(child.read).not.toHaveBeenCalled();
  });
  it("retains revocation while cold identity admission is pending", async () => {
    const enteredGate = createEnteredGate();
    const stat = fs.promises.stat;
    vi.spyOn(fs.promises, "stat").mockImplementation(async (...args) => {
      if (String(args[0]) === databasePath) {
        await enteredGate.hold();
      }
      return Reflect.apply(stat, fs.promises, args);
    });
    syncBuiltinESMExports();
    const preparing = prepare();
    try {
      await Promise.race([
        enteredGate.entered,
        preparing.then(() => {
          throw new Error("Cold identity admission did not enter the filesystem gate");
        }),
      ]);
      const closing = Promise.all(resources.revokeAgentDatabaseResources({ path: databasePath }));
      enteredGate.release();
      await closing;
      const reader = await preparing;
      await expect(reader.read()).rejects.toThrow(/closed|revoked/);
      expect(child.read).not.toHaveBeenCalled();
    } finally {
      enteredGate.release();
      await preparing;
    }
  });
  it("rejects rows whose source identity changed before the child settled", async () => {
    const reader = await prepare();
    child.read.mockImplementation(async () => {
      await changeDatabase(() => {
        const replacement = `${databasePath}.replacement`;
        fs.writeFileSync(replacement, "replacement auth database");
        fs.renameSync(replacement, databasePath);
      });
      return rows;
    });
    await expect(reader.read()).rejects.toThrow("database file identity changed");
  });

  it("rejects rows when shared owner authority changes while the child reads", async () => {
    const reader = await prepare();
    child.read.mockImplementation(async () => {
      rootCurrent = false;
      return rows;
    });
    await expect(reader.read()).rejects.toThrow("Shared auth owner was revoked");
  });

  it("retains captured absence when the first session creates its database", async () => {
    fs.unlinkSync(databasePath);
    const reader = await prepare();
    await changeDatabase(() => fs.writeFileSync(databasePath, "created auth database"));
    await expect(reader.read()).resolves.toEqual({
      store: { status: "missing", reason: "database" },
      state: { status: "missing", reason: "database" },
      cacheable: false,
    });
    await reader.dispose();
    expect(() => reader.assertCurrent()).not.toThrow();
    expect(child.read).not.toHaveBeenCalled();
    await expect((await prepare()).read()).resolves.toEqual(rows);
    expect(child.read).toHaveBeenCalledWith(
      databasePath,
      expect.objectContaining({ expectedIdentity: expect.stringMatching(/^file:/) }),
    );
  });

  it("captures environment and retains the agent owner through child settlement", async () => {
    const registration = vi.spyOn(resources, "registerOpenClawAgentDatabaseAsyncResource");
    const env = { OPENCLAW_STATE_DIR: "/fixture/original" };
    const reader = await prepare(env);
    env.OPENCLAW_STATE_DIR = "/fixture/replaced";
    const entered = createDeferredCore();
    const release = createDeferredCore<AuthProfileRowRead>();
    child.read.mockImplementation(async () => {
      entered.resolve();
      return release.promise;
    });
    const reading = reader.read();
    let disposed = false;
    let closing: Promise<void> | undefined;
    try {
      await Promise.race([
        entered.promise,
        reading.then(() => {
          throw new Error("Child was not entered");
        }),
      ]);
      expect(registration).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "main", path: databasePath }),
      );
      expect(child.read).toHaveBeenCalledWith(
        databasePath,
        expect.objectContaining({
          mode: "auth-profile-rows",
          source: "canonical",
          expectedIdentity: expect.stringMatching(/^file:/),
          env: { OPENCLAW_STATE_DIR: "/fixture/original" },
        }),
      );
      closing = reader.dispose().then(() => {
        disposed = true;
      });
      await Promise.resolve();
      expect(disposed).toBe(false);
      release.resolve(rows);
      await expect(reading).rejects.toThrow("Auth profile read owner closed");
      await closing;
      expect(disposed).toBe(true);
    } finally {
      release.resolve(rows);
      await Promise.allSettled([reading, closing ?? reader.dispose()]);
    }
  });

  it("keeps captured authority checkable after ordinary disposal but rejects new reads", async () => {
    const reader = await prepare();
    await expect(reader.read()).resolves.toEqual(rows);
    await reader.dispose();
    expect(() => reader.assertCurrent()).not.toThrow();
    await expect(reader.read()).rejects.toThrow("Auth profile read owner closed");
  });
});
