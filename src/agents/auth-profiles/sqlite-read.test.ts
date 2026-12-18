import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { MessageChannel } from "node:worker_threads";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { toErrorObject } from "../../infra/errors.js";
import { SqliteSnapshotCleanupError } from "../../infra/sqlite-lifecycle-errors.js";
import { createSqliteReadOnlyWorkerScope } from "../../infra/sqlite-readonly-worker-context.js";
import { SqliteReadOnlyInspectionContentionError } from "../../infra/sqlite-readonly-worker-protocol.js";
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
    "cancels inherited snapshot preparation through the %s lifetime",
    async (owner) => {
      const entered = createDeferredCore();
      const controller = new AbortController();
      const scope = createSqliteReadOnlyWorkerScope({
        signal: controller.signal,
        deadlineOwnedByCaller: true,
      });
      vi.spyOn(snapshotSource, "prepareArtifactPreservingSqliteRead").mockImplementation(
        async (_pathname, signal) => {
          const cancellation = expectDefined(signal, "snapshot cancellation");
          entered.resolve();
          await new Promise<void>((_resolve, reject) => {
            cancellation.addEventListener("abort", () => reject(toErrorObject(cancellation.reason)), {
              once: true,
            });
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
                  throw new Error("Inherited read skipped snapshot preparation");
                }),
              ]);
              if (owner === "reader") {
                await Promise.all(resources.revokeAgentDatabaseResources({ path: databasePath }));
              } else {
                controller.abort(new Error("inspection cancelled"));
              }
              await expect(reading).rejects.toThrow(/revoked|cancelled/);
              expect(child.read).not.toHaveBeenCalled();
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

  it.each(["open", "contention", "cleanup", "aggregate"] as const)(
    "keeps snapshot-open failure classification without hiding cleanup failure: %s",
    async (kind) => {
      const failure =
        kind === "cleanup"
          ? new SqliteSnapshotCleanupError("snapshot cleanup refused")
          : kind === "aggregate"
            ? new AggregateError([new Error("close failed")], "snapshot cleanup failed")
            : kind === "contention"
              ? new SqliteReadOnlyInspectionContentionError("source did not stabilize")
              : Object.assign(new Error("snapshot source read denied"), { code: "EACCES" });
      vi.spyOn(snapshotSource, "prepareArtifactPreservingSqliteRead").mockRejectedValue(failure);
      await withArtifactPreservingStateReads(
        async () => {
          const reader = await prepare();
          const reading = reader.read({ reuseInspection: true });
          if (kind === "cleanup" || kind === "aggregate") {
            await expect(reading).rejects.toBe(failure);
          } else {
            await expect(reading).resolves.toEqual({
              store: { status: "unreadable" },
              state: { status: "unreadable" },
              cacheable: false,
            });
          }
          expect(child.read).not.toHaveBeenCalled();
        },
        { agentDatabases: true },
      );
    },
  );

  it("rejects replacement of the original source while a borrowed image is read", async () => {
    child.read.mockImplementation(async (source: string, options: { stagingRoot: string }) => {
      const image = path.join(options.stagingRoot, "database.sqlite");
      fs.copyFileSync(source, image);
      return image;
    });
    await withArtifactPreservingStateReads(
      async () => {
        const reader = await prepare();
        await snapshotSource.prepareArtifactPreservingSqliteRead(databasePath);
        child.read.mockImplementation(async () => {
          fs.renameSync(databasePath, `${databasePath}.original`);
          fs.writeFileSync(databasePath, "replacement auth database");
          return rows;
        });
        await expect(reader.read()).rejects.toThrow(/identity changed/);
      },
      { agentDatabases: true },
    );
  });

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
