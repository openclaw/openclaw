import fs from "node:fs";
import path from "node:path";
import { deserialize, serialize } from "node:v8";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, assert, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  encodeWorkboardSqliteFailure,
  unwrapWorkboardSqliteResult,
  type WorkboardSqliteResult,
} from "./sqlite-store-errors.js";

const { openEngineWorkerStore } = vi.hoisted(() => ({ openEngineWorkerStore: vi.fn() }));
vi.mock(import("openclaw/plugin-sdk/database-engine-runtime"), async (importOriginal) => ({
  ...(await importOriginal()),
  openEngineWorkerStore,
}));
import { createWorkboardSqliteStores } from "./sqlite-store.js";
import { WorkboardStore } from "./store.js";

const workerModuleUrl = new URL("./sqlite-store.worker.ts", import.meta.url);
const storeOptions = { dbPath: "/unused-workboard-lifecycle.sqlite", workerModuleUrl };
beforeEach(() => {
  openEngineWorkerStore.mockReset();
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
function launcher(mode: "idle" | "trial" | "separate profile" | "independent" | "legacy direct") {
  const state = tempDirs.make("workboard-trial-");
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "1");
  const keys = ["send", "connected"] as const;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(process, key);
    Object.defineProperty(process, key, {
      configurable: true,
      value: key === "send" ? vi.fn() : true,
    });
    onTestFinished(() => {
      if (descriptor) {
        Object.defineProperty(process, key, descriptor);
      } else {
        Reflect.deleteProperty(process, key);
      }
    });
  }
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  if (mode !== "idle") {
    const dir = path.join(state, "git-install", "releases");
    fs.mkdirSync(dir, { recursive: true });
    const config = path.join(state, "owner.json");
    if (mode !== "trial") {
      const root = path.join(dir, "candidate", "openclaw");
      const slot = path.join(state, "git-install", "openclaw");
      fs.mkdirSync(root, { recursive: true });
      fs.symlinkSync(root, slot, "junction");
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(state, "other"));
      vi.stubEnv(
        "OPENCLAW_CONFIG_PATH",
        mode === "separate profile" ? config : path.join(state, "independent.json"),
      );
      const argv = process.argv;
      process.argv = [process.execPath, path.join(slot, "dist", "index.js")];
      onTestFinished(() => {
        process.argv = argv;
      });
    }
    if (mode === "legacy direct") {
      vi.stubEnv("OPENCLAW_LAUNCHER_IPC", undefined);
    }
    fs.writeFileSync(
      path.join(dir, ".trial"),
      JSON.stringify(
        mode === "legacy direct"
          ? { attempts: 1, buildId: "candidate", config }
          : { v: 2, runId: "test-run", phase: "trial", config },
      ),
    );
  }
}

function workerFixture() {
  const execute = vi.fn<() => Promise<WorkboardSqliteResult<unknown>>>();
  const close = vi.fn(async () => {});
  openEngineWorkerStore.mockResolvedValue({ execute, close });
  const stores = createWorkboardSqliteStores(storeOptions);
  return { execute, close, stores };
}

describe("Workboard SQLite facade cleanup", () => {
  it("retains the selected worker when wider lazy options contain a worker URL", async () => {
    const execute = vi.fn(async () => ({ ok: true, value: [] }));
    const close = vi.fn(async () => {});
    openEngineWorkerStore.mockResolvedValue({ execute, close });
    const options = {
      lazy: true,
      workerModuleUrl: new URL("file:///unselected-workboard-worker.mjs"),
    };
    const store = WorkboardStore.openSqlite(workerModuleUrl, options);
    try {
      await store.ready();
      expect(openEngineWorkerStore).not.toHaveBeenCalled();
      await store.list();
      expect(openEngineWorkerStore).toHaveBeenCalledWith(
        expect.objectContaining({ moduleUrl: workerModuleUrl }),
        undefined,
      );
    } finally {
      await store.close();
    }
    expect(close).toHaveBeenCalledOnce();
  });

  it("drains accepted operations before releasing the broker and seals later calls", async () => {
    const result = createDeferred<WorkboardSqliteResult<unknown>>();
    const { execute, close, stores } = workerFixture();
    execute.mockImplementation(() => result.promise);
    await stores.ready;
    const lookup = stores.cards.lookup("missing");
    const closing = stores.close();
    expect(stores.close()).toBe(closing);
    await expect(stores.cards.lookup("late")).rejects.toThrow("closed");
    expect(close).not.toHaveBeenCalled();
    result.resolve({ ok: true, value: undefined });
    await expect(lookup).resolves.toBeUndefined();
    await closing;
    await stores.close();
    expect(close).toHaveBeenCalledOnce();
  });

  it("retains failed broker cleanup for explicit close retry", async () => {
    const { close, stores } = workerFixture();
    const failure = new Error("broker cleanup failed");
    close.mockRejectedValueOnce(failure);
    await stores.ready;
    await expect(stores.close()).rejects.toBe(failure);
    await expect(stores.boards.entries()).rejects.toThrow("closed");
    await stores.close();
    await stores.close();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("shares a failed post-commit open and retries on the next request", async () => {
    launcher("trial");
    const failure = new Error("migration failed");
    openEngineWorkerStore.mockRejectedValueOnce(failure);
    const { stores, execute, close } = workerFixture();
    execute.mockResolvedValue({ ok: true, value: [] });
    try {
      await stores.ready;
      const failed = Promise.all(
        [stores.cards.entries(), stores.cards.entries()].map((read) =>
          expect(read).rejects.toBe(failure),
        ),
      );
      process.emit("message", {
        type: "openclaw.trial",
        trial: { runId: "test-run", phase: "committed", outcome: { status: "succeeded" } },
      });
      await failed;
      expect(openEngineWorkerStore).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
      await expect(Promise.all([stores.cards.entries(), stores.cards.entries()])).resolves.toEqual([
        [],
        [],
      ]);
      expect(openEngineWorkerStore).toHaveBeenCalledTimes(2);
    } finally {
      await stores.close();
    }
    expect(close).toHaveBeenCalledOnce();
  });

  it("closes with a read waiting on a trial and no launcher stop frame", async () => {
    launcher("trial");
    const store = WorkboardStore.openSqlite(workerModuleUrl);
    await store.ready();
    const read = store.list();
    await Promise.all([expect(read).rejects.toThrow(), store.close()]);
    expect(openEngineWorkerStore).not.toHaveBeenCalled();
  });

  it.each(["commit", "separate profile", "stop", "other"] as const)(
    "defers trial admission until the matching launcher commits (%s)",
    async (outcome) => {
      launcher(outcome === "separate profile" ? outcome : "trial");
      const commits = outcome === "commit" || outcome === "separate profile";
      const { stores, execute } = workerFixture();
      execute.mockResolvedValue({ ok: true, value: [] });
      try {
        await stores.ready;
        const read = stores.cards.entries();
        expect(openEngineWorkerStore).not.toHaveBeenCalled();
        process.emit(
          "message",
          outcome === "stop"
            ? { type: "openclaw.stop" }
            : {
                type: "openclaw.trial",
                trial: {
                  runId: commits ? "test-run" : "other",
                  phase: "committed",
                  outcome: { status: "succeeded" },
                },
              },
        );
        if (commits) {
          await expect(read).resolves.toEqual([]);
          expect(openEngineWorkerStore).toHaveBeenCalledOnce();
        } else {
          await expect(read).rejects.toThrow("did not commit");
          expect(openEngineWorkerStore).not.toHaveBeenCalled();
        }
      } finally {
        await stores.close();
      }
    },
  );

  it.each(["absent", "idle", "independent", "legacy direct"] as const)(
    "preserves initial admission failure outside an owned trial (launcher: %s)",
    async (mode) => {
      if (mode !== "absent") {
        launcher(mode);
      }
      const failure = new Error("store initialization failed");
      openEngineWorkerStore.mockRejectedValue(failure);
      const stores = createWorkboardSqliteStores(storeOptions);
      await expect(stores.ready).rejects.toBe(failure);
      await expect(stores.cards.entries()).rejects.toBe(failure);
      await stores.close();
      expect(openEngineWorkerStore).toHaveBeenCalledOnce();
    },
  );

  it("preserves aggregate error order, cause, and SQLite fields through V8 serialization", () => {
    const sqliteFields = {
      name: "StorageFixtureError",
      code: "SQLITE_CONSTRAINT",
      errcode: 19,
      errstr: "constraint failed",
    };
    const sqlite = Object.assign(new Error("write failed"), sqliteFields);
    const failure = new AggregateError(
      [sqlite, new TypeError("cleanup failed")],
      "write and cleanup failed",
      { cause: sqlite },
    );
    const encoded: WorkboardSqliteResult<never> = {
      ok: false,
      failure: encodeWorkboardSqliteFailure(failure),
    };
    const transported: WorkboardSqliteResult<never> = deserialize(serialize(encoded));
    let decoded: unknown;
    try {
      unwrapWorkboardSqliteResult(transported);
    } catch (error) {
      decoded = error;
    }
    assert(decoded instanceof AggregateError);
    expect(decoded.message).toBe("write and cleanup failed");
    expect(decoded.errors).toHaveLength(2);
    expect(decoded.errors[0]).toMatchObject({ ...sqliteFields, message: "write failed" });
    expect(decoded.errors[1]).toBeInstanceOf(TypeError);
    expect(decoded.errors[1].message).toBe("cleanup failed");
    expect(decoded.cause).toBe(decoded.errors[0]);
  });
});
