import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  EmbeddingInput,
  EmbeddingProviderCallOptions,
} from "openclaw/plugin-sdk/embedding-providers";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { OpenClawConfig } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configureMemoryCoreStateForTests, resetMemoryCoreStateForTests } from "../test-helpers.js";
import { runInMemoryTestBackgroundContext } from "./background-context.test-support.js";
import type { MemoryFileWatcher } from "./file-watcher.js";
import { getMemoryManagerLifecycle } from "./lifecycle.js";
import type { MemoryIndexDatabase } from "./manager-database-context.js";
import {
  acquireMemoryIndexReadGeneration,
  withMemoryIndexGeneration,
} from "./manager-index-generation-lease.js";
import { MemoryIndexManager } from "./manager.js";

vi.mock("./local-file-watcher.js", async (original) => {
  const watcher = await import("./file-watcher.js");
  return {
    ...(await original<typeof import("./local-file-watcher.js")>()),
    LocalMemoryFileWatcher: watcher.MemoryFileWatcher,
  };
});

const observer = await vi.hoisted(async () => {
  const { createMemoryObservationHarness } = await import("./watcher-test-support.js");
  return createMemoryObservationHarness();
});
const embedding = vi.hoisted(() => ({
  close: vi.fn<() => Promise<void>>(),
  embed:
    vi.fn<(input: EmbeddingInput, options: EmbeddingProviderCallOptions) => Promise<number[]>>(),
  embedBatch:
    vi.fn<
      (inputs: EmbeddingInput[], options: EmbeddingProviderCallOptions) => Promise<number[][]>
    >(),
}));
vi.mock("openclaw/plugin-sdk/file-access-runtime", async (original) => ({
  ...(await original<typeof import("openclaw/plugin-sdk/file-access-runtime")>()),
  watch: observer.watch,
}));
vi.mock("./manager-index-generation-lease.js", async (original) => {
  const lease = await original<typeof import("./manager-index-generation-lease.js")>();
  return { ...lease, withMemoryIndexGeneration: vi.fn(lease.withMemoryIndexGeneration) };
});
vi.mock("./embeddings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./embeddings.js")>()),
  resolveEmbeddingProviderIndexIdentity: () => ({
    provider: { id: "openai", model: "close-test" },
  }),
  createEmbeddingProvider: async () => ({
    requestedProvider: "openai",
    provider: { id: "openai", model: "close-test", ...embedding },
    runtime: {
      id: "openai",
      batchEmbed: ({ chunks, signal }: { chunks: { text: string }[]; signal: AbortSignal }) =>
        embedding.embedBatch(
          chunks.map((chunk) => chunk.text),
          { signal },
        ),
    },
  }),
}));

type CloseFields = {
  batch: { enabled: boolean };
  closed: boolean;
  closing: boolean;
  dirty: boolean;
  markMemoryWatchDirty(): void;
  syncBackground: (params: { reason: string; force: boolean }) => Promise<void>;
  syncPublishedIndexInBackground: (params: { reason: string }) => Promise<void>;
  fileWatcher: MemoryFileWatcher;
  publishedDatabase: MemoryIndexDatabase;
  sessionUnsubscribe: (() => void) | null;
  awaitManagerIdle: () => Promise<void>;
};
const stoppedMessage = "Gateway is stopping; retry after it restarts";
const observerFailure = new Error("observer retirement failed");

describe("MemoryIndexManager observation close lifecycle", () => {
  let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
  const managers: MemoryIndexManager[] = [];
  let agentCount = 0;
  beforeAll(async () => {
    state = await createOpenClawTestState({ label: "memory-manager-observation-close" });
    await configureMemoryCoreStateForTests();
    await fs.mkdir(path.join(state.workspaceDir, "memory"));
    await fs.writeFile(path.join(state.workspaceDir, "memory", "note.md"), "Alpha memory.");
  });
  beforeEach(() => {
    observer.reset();
    embedding.close.mockReset().mockResolvedValue(undefined);
    embedding.embed.mockReset().mockResolvedValue([1, 0]);
    embedding.embedBatch.mockReset().mockImplementation(async (inputs) => inputs.map(() => [1, 0]));
    vi.stubEnv("CHOKIDAR_USEPOLLING", "false");
  });
  afterEach(async () => {
    getMemoryManagerLifecycle().gatewaySignal = undefined;
    await Promise.allSettled(managers.splice(0).map((manager) => manager.close()));
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  afterAll(async () => {
    resetMemoryCoreStateForTests();
    await state.cleanup();
  });

  async function open(beforeWorkerClose: (fields: CloseFields) => void | Promise<void>) {
    const agentId = `observation-close-${agentCount++}`;
    const cfg: OpenClawConfig = {
      plugins: { enabled: false },
      agents: { defaults: { workspace: state.workspaceDir }, entries: { [agentId]: {} } },
      memory: {
        search: {
          provider: "openai",
          model: "close-test",
          fallback: "none",
          sources: ["memory", "sessions"],
          rememberAcrossConversations: true,
          store: { vector: { enabled: false } },
        },
      },
    };
    const manager = await MemoryIndexManager.get({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg,
      agentId,
    });
    if (!manager) {
      throw new Error("Expected a persistent Memory manager");
    }
    managers.push(manager);
    const fields = manager as unknown as CloseFields;
    await fields.awaitManagerIdle();
    await expect(manager.probeEmbeddingAvailability()).resolves.toMatchObject({ ok: true });
    expect(observer.observations).toHaveLength(1);
    expect(fields.sessionUnsubscribe).toBeTypeOf("function");
    const entry = observer.observations[0]!;
    entry.close.mockRejectedValue(observerFailure);
    const db = fields.publishedDatabase;
    const release = vi.spyOn(db, "release");
    const closeWorker = db.closePublicationWorker.bind(db);
    const worker = vi.spyOn(db, "closePublicationWorker").mockImplementation(async () => {
      await beforeWorkerClose(fields);
      await closeWorker();
    });
    return { cfg, agentId, manager, fields, entry, release, worker };
  }

  it.each([false, true])(
    "drains independent resources after observer close rejection (provider failure: %s)",
    async (failProvider) => {
      const workerEntered = createDeferred<void>();
      const workerGate = createDeferred<void>();
      const { manager, fields, entry, release, worker } = await open(async () => {
        workerEntered.resolve();
        await workerGate.promise;
      });
      const providerFailure = new Error("provider retirement failed");
      if (failProvider) {
        embedding.close.mockRejectedValueOnce(providerFailure);
      }
      const unsubscribe = vi.fn(fields.sessionUnsubscribe!);
      fields.sessionUnsubscribe = unsubscribe;
      const closing = manager.close();
      const concurrent = manager.close();
      const outcomes = Promise.allSettled([closing, concurrent]);
      try {
        await Promise.race([workerEntered.promise, outcomes]);
        expect(unsubscribe).toHaveBeenCalledOnce();
        expect(fields.sessionUnsubscribe).toBeNull();
        expect(embedding.close).toHaveBeenCalledOnce();
        expect(worker).toHaveBeenCalledOnce();
        expect(release).not.toHaveBeenCalled();
        expect(fields.publishedDatabase.db.isOpen).toBe(true);
        workerGate.resolve();
        const results = await outcomes;
        const watcherError = await fields.fileWatcher.close().catch((error: unknown) => error);
        expect(watcherError).toMatchObject({ errors: [observerFailure] });
        const expectedError = failProvider
          ? expect.objectContaining({ errors: [watcherError, providerFailure] })
          : watcherError;
        expect(results).toEqual([
          { status: "rejected", reason: expectedError },
          { status: "rejected", reason: expectedError },
        ]);
        expect(release).toHaveBeenCalledOnce();

        await expect(manager.close()).rejects.toBe(watcherError);
        await expect(manager.close()).rejects.toBe(watcherError);
        expect(embedding.close).toHaveBeenCalledTimes(failProvider ? 2 : 1);
        expect(entry.close).toHaveBeenCalledOnce();
        expect(worker).toHaveBeenCalledOnce();
        expect(release).toHaveBeenCalledOnce();
      } finally {
        workerGate.resolve();
        await outcomes;
      }
    },
  );

  it.each([false, true])(
    "cancels an unclaimed background embedding on close (foreground joined: %s)",
    async (joined) => {
      const { manager, fields, entry, release } = await open(() => {});
      entry.close.mockResolvedValue(undefined);
      const entered = createDeferred<AbortSignal>();
      const finish = createDeferred<void>();
      embedding.embedBatch.mockImplementation(async (inputs, { signal }) => {
        if (!signal) {
          throw new Error("Expected embedding watchdog signal");
        }
        entered.resolve(signal);
        await finish.promise;
        return inputs.map(() => [1, 0]);
      });
      const indexing = fields.syncBackground({ reason: "watch", force: true });
      let pending: PromiseSettledResult<void>[];
      const calls = [indexing];
      try {
        const signal = await Promise.race([
          entered.promise,
          indexing.then(() => {
            throw new Error("Expected document embedding");
          }),
        ]);
        if (joined) {
          calls.push(manager.sync({ reason: "explicit-sync" }));
        }
        calls.push(manager.close());
        await vi.waitFor(() => expect(fields.closing).toBe(true));
        expect(signal.aborted).toBe(!joined);
        expect(release).not.toHaveBeenCalled();
      } finally {
        finish.resolve();
        pending = await Promise.allSettled(calls);
      }
      expect(pending.map((call) => call.status)).toEqual(
        joined ? ["fulfilled", "fulfilled", "fulfilled"] : ["rejected", "fulfilled"],
      );
      expect(release).toHaveBeenCalledOnce();
    },
  );

  it.each(["sync", "joined sync", "search", "CLI search", "batch sync"] as const)(
    "stops an index build that a %s waits for after the Gateway stop grace",
    async (caller) => {
      const opened = await open(() => {});
      opened.entry.close.mockResolvedValue(undefined);
      let { manager, fields, release } = opened;
      const note = path.join(state.workspaceDir, "memory", "note.md");
      if (caller === "CLI search") {
        await manager.sync({ reason: "initial", force: true });
        await manager.close();
        await fs.writeFile(note, "Changed alpha memory.");
        manager = (await MemoryIndexManager.get({ ...opened, purpose: "cli" }))!;
        managers.push(manager);
        fields = manager as unknown as CloseFields;
        release = vi.spyOn(fields.publishedDatabase, "release");
      }
      embedding.embed.mockClear();
      embedding.embedBatch.mockClear();
      const gateway = new AbortController();
      getMemoryManagerLifecycle().gatewaySignal = gateway.signal;
      const entered = createDeferred<AbortSignal>();
      const finish = createDeferred<void>();
      embedding.embedBatch.mockImplementation(async (_inputs, { signal }) => {
        entered.resolve(signal!);
        signal!.addEventListener("abort", () => finish.reject(signal!.reason), { once: true });
        await finish.promise;
        throw new Error("Expected close to end the embedding request");
      });
      const calls: Promise<unknown>[] = [];
      fields.batch.enabled = caller === "batch sync";
      if (caller === "joined sync") {
        calls.push(fields.syncBackground({ reason: "watch", force: true }));
        await entered.promise;
      }
      calls.push(
        caller === "search" || caller === "CLI search"
          ? manager.search("alpha")
          : manager.sync({ reason: "explicit-sync", force: true }),
      );
      const outcomes = Promise.allSettled(calls);
      try {
        const signal = await entered.promise;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const closing = manager.close();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fields.closing).toBe(true);
        expect(signal.aborted).toBe(false);
        gateway.abort();
        await vi.advanceTimersByTimeAsync(2_999);
        expect(signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(signal.aborted).toBe(true);
        vi.useRealTimers();
        await closing;
        const reason = expect.objectContaining({ message: stoppedMessage });
        expect(await outcomes).toEqual(calls.map(() => ({ status: "rejected", reason })));
        expect(embedding.embedBatch).toHaveBeenCalledOnce();
        expect(embedding.embed).not.toHaveBeenCalled();
        expect(release).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
        finish.resolve();
        await outcomes;
        await fs.writeFile(note, "Alpha memory.");
      }
    },
  );

  it("stops a search that waits for its query embedding after the Gateway stop grace", async () => {
    const { manager, fields, entry } = await open(() => {});
    entry.close.mockResolvedValue(undefined);
    await manager.sync({ reason: "initial", force: true });
    getMemoryManagerLifecycle().gatewaySignal = AbortSignal.abort();
    const entered = createDeferred<void>();
    const finish = createDeferred<number[]>();
    embedding.embed.mockReset().mockImplementation(async (_input, { signal }) => {
      signal?.addEventListener("abort", () => finish.reject(signal.reason), { once: true });
      entered.resolve();
      return await finish.promise;
    });
    const outcome = Promise.allSettled([manager.search("alpha")]);
    try {
      await entered.promise;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const closing = manager.close();
      await vi.advanceTimersByTimeAsync(3_000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(fields.closed).toBe(true));
      await closing;
      const reason = { message: expect.stringContaining(stoppedMessage) };
      expect(await outcome).toMatchObject([{ status: "rejected", reason }]);
      expect(embedding.embed).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      finish.resolve([1, 0]);
      await outcome;
    }
  });

  it("keeps the previous index when a Gateway stop finds a rebuild behind a reader", async () => {
    const { manager, fields, entry } = await open(() => {});
    entry.close.mockResolvedValue(undefined);
    await manager.sync({ reason: "initial", force: true });
    const dbPath = (await manager.statusAsync()).dbPath!;
    const note = path.join(state.workspaceDir, "memory", "note.md");
    const gateway = new AbortController();
    getMemoryManagerLifecycle().gatewaySignal = gateway.signal;
    const writeQueued = createDeferred<unknown>();
    const generation = vi.mocked(withMemoryIndexGeneration);
    const requestGeneration = generation.getMockImplementation()!;
    generation.mockImplementation((databasePath, access, run) => {
      const pending = requestGeneration(databasePath, access, run);
      if (access !== "mutation") {
        writeQueued.resolve(access);
      }
      return pending;
    });
    await fs.writeFile(note, "Replacement memory.");
    const releaseReader = await acquireMemoryIndexReadGeneration(dbPath);
    const outcome = Promise.allSettled([manager.sync({ reason: "explicit-sync", force: true })]);
    try {
      const request = await Promise.race([
        writeQueued.promise,
        outcome.then(() => {
          throw new Error("Expected the rebuild to wait for the reader");
        }),
      ]);
      expect(request).toEqual({ kind: "write", signal: expect.any(AbortSignal) });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const closing = manager.close();
      gateway.abort();
      await vi.advanceTimersByTimeAsync(2_999);
      expect(fields.closed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      vi.useRealTimers();
      await closing;
      expect(await outcome).toMatchObject([
        { status: "rejected", reason: { message: stoppedMessage } },
      ]);
      using db = new DatabaseSync(dbPath, { readOnly: true });
      expect(db.prepare("SELECT text FROM memory_index_chunks").all()).toEqual([
        { text: "Alpha memory." },
      ]);
    } finally {
      vi.useRealTimers();
      generation.mockImplementation(requestGeneration);
      await releaseReader();
      await outcome;
      await fs.writeFile(note, "Alpha memory.");
    }
  });

  it("publishes the next watch generation adopted by a waiting foreground sync through close", async () => {
    const { manager, fields, entry } = await open(() => {});
    entry.close.mockResolvedValue(undefined);
    await manager.sync({ reason: "initial", force: true });
    const dbPath = (await manager.statusAsync()).dbPath!;
    const note = path.join(state.workspaceDir, "memory", "note.md");
    const first = createDeferred<void>();
    const second = createDeferred<void>();
    const finishFirst = createDeferred<void>();
    const finishSecond = createDeferred<void>();
    embedding.embedBatch
      .mockImplementationOnce(async (inputs) => {
        first.resolve();
        await finishFirst.promise;
        return inputs.map(() => [1, 0]);
      })
      .mockImplementationOnce(async (inputs, { signal }) => {
        second.resolve();
        await finishSecond.promise;
        signal?.throwIfAborted();
        return inputs.map(() => [1, 0]);
      });
    const calls: Promise<void>[] = [];
    const watch = () => fields.syncBackground({ reason: "watch", force: false });
    try {
      await fs.writeFile(note, "first watch generation");
      fields.markMemoryWatchDirty();
      calls.push(watch());
      await first.promise;
      await fs.writeFile(note, "second watch generation");
      fields.markMemoryWatchDirty();
      calls.push(watch(), manager.sync({ reason: "explicit-sync" }));
      finishFirst.resolve();
      await second.promise;
      calls.push(manager.close());
      finishSecond.resolve();
      await Promise.all(calls);
      using db = new DatabaseSync(dbPath, { readOnly: true });
      const row = db
        .prepare("SELECT text FROM memory_index_chunks WHERE path = ?")
        .get("memory/note.md");
      expect(row?.text).toBe("second watch generation");
    } finally {
      finishFirst.resolve();
      finishSecond.resolve();
      await Promise.allSettled(calls);
      await manager.close();
      await fs.writeFile(note, "Alpha memory.");
    }
  });

  it("joins accepted sync work and retains the database lease until its worker closes", async () => {
    const workerFailure = new Error("publication worker join failed");
    let failWorker = true;
    const { manager, fields, entry, release } = await open((closingFields) => {
      if (closingFields.closed && failWorker) {
        failWorker = false;
        throw workerFailure;
      }
    });
    const embeddingEntered = createDeferred<void>();
    const embeddingGate = createDeferred<void>();
    embedding.embedBatch.mockClear().mockImplementation(async (inputs) => {
      embeddingEntered.resolve();
      await embeddingGate.promise;
      return inputs.map(() => [1, 0]);
    });
    const syncing = manager.sync({ reason: "test", force: true });
    let outcomes: Promise<PromiseSettledResult<void>[]> | undefined;
    try {
      await Promise.race([embeddingEntered.promise, syncing]);
      expect(embedding.embedBatch).toHaveBeenCalled();
      const closing = manager.close();
      outcomes = Promise.allSettled([closing]);
      expect(fields.closed).toBe(false);
      expect(release).not.toHaveBeenCalled();
      expect(entry.close).not.toHaveBeenCalled();
      expect(embedding.close).not.toHaveBeenCalled();
      embeddingGate.resolve();
      await syncing;
      const results = await outcomes;
      const watcherError = await fields.fileWatcher.close().catch((error: unknown) => error);
      expect(results).toEqual([
        {
          status: "rejected",
          reason: expect.objectContaining({ errors: [watcherError, workerFailure] }),
        },
      ]);
      expect(watcherError).toMatchObject({ errors: [observerFailure] });
      expect(release).not.toHaveBeenCalled();
      expect(fields.publishedDatabase.db.isOpen).toBe(true);
      await expect(manager.close()).rejects.toBe(watcherError);
      expect(release).toHaveBeenCalledOnce();
      expect(embedding.close).toHaveBeenCalledOnce();
      expect(entry.close).toHaveBeenCalledOnce();
    } finally {
      embeddingGate.resolve();
      await Promise.allSettled([syncing]);
      await outcomes;
    }
  });

  it("cancels detached automatic maintenance embeddings on close and restores retryable dirty state", async () => {
    const { manager, fields, entry, release } = await open(() => {});
    entry.close.mockResolvedValue(undefined);
    await manager.sync({ reason: "initial", force: true });
    const note = path.join(state.workspaceDir, "memory", "note.md");
    const entered = createDeferred<AbortSignal>();
    const finish = createDeferred<void>();
    embedding.embedBatch.mockImplementation(async (inputs, { signal }) => {
      if (!signal) {
        throw new Error("Expected embedding watchdog signal");
      }
      entered.resolve(signal);
      await finish.promise;
      signal.throwIfAborted();
      return inputs.map(() => [1, 0]);
    });
    let maintenance: Promise<void> | undefined;
    try {
      await fs.writeFile(note, "Updated note for detached automatic maintenance.");
      fields.dirty = true;
      maintenance = fields.syncPublishedIndexInBackground({ reason: "reconcile" });
      const signal = await Promise.race([
        entered.promise,
        maintenance.then(() => {
          throw new Error("Expected detached maintenance embedding");
        }),
      ]);
      const closing = manager.close();
      await vi.waitFor(() => expect(fields.closing).toBe(true));
      expect(signal.aborted).toBe(true);
      expect(release).not.toHaveBeenCalled();
      finish.resolve();
      const [maintenanceResult, closeResult] = await Promise.allSettled([maintenance, closing]);
      expect(maintenanceResult.status).toBe("rejected");
      expect(closeResult.status).toBe("fulfilled");
      expect(fields.dirty).toBe(true);
      expect(release).toHaveBeenCalledOnce();
    } finally {
      finish.resolve();
      await Promise.allSettled([maintenance]);
      await manager.close().catch(() => undefined);
      await fs.writeFile(note, "Alpha memory.");
    }
  });

  it("completes detached automatic maintenance normally when not closing and skips when already closing", async () => {
    const { manager, fields, entry } = await open(() => {});
    entry.close.mockResolvedValue(undefined);
    await manager.sync({ reason: "initial", force: true });
    const note = path.join(state.workspaceDir, "memory", "note.md");
    try {
      await fs.writeFile(note, "Normal detached maintenance update.");
      fields.dirty = true;
      await fields.syncPublishedIndexInBackground({ reason: "reconcile" });
      expect(fields.dirty).toBe(false);

      embedding.embedBatch.mockClear();
      fields.dirty = true;
      fields.closing = true;
      await fields.syncPublishedIndexInBackground({ reason: "reconcile" });
      expect(embedding.embedBatch).not.toHaveBeenCalled();
      expect(fields.dirty).toBe(true);
    } finally {
      fields.closing = false;
      await manager.close().catch(() => undefined);
      await fs.writeFile(note, "Alpha memory.");
    }
  });
});
