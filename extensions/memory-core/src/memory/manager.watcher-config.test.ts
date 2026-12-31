import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  resolveMemorySearchConfig,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { MEMORY_INDEX_CHUNKS_TABLE } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureMemoryCoreStateForTests, resetMemoryCoreStateForTests } from "../test-helpers.js";
import { runInMemoryTestBackgroundContext } from "./background-context.test-support.js";
import type { MemoryFileWatcherOptions } from "./file-watcher.js";
import { MemoryIndexDatabase } from "./manager-database-context.js";
import { MemoryIndexManager } from "./manager.js";

const settledChanges = vi.hoisted(() => vi.fn<() => void>());

vi.mock("./local-file-watcher.js", async (original) => {
  const { MemoryFileWatcher } = await import("./file-watcher.js");
  return {
    ...(await original<typeof import("./local-file-watcher.js")>()),
    LocalMemoryFileWatcher: class extends MemoryFileWatcher {
      private readonly startupSettledDeferred = createDeferred<void>();
      get startupSettled(): Promise<void> {
        return this.startupSettledDeferred.promise;
      }
      override start(): Promise<void> {
        const starting = super.start();
        void starting.then(
          () => this.startupSettledDeferred.resolve(),
          () => this.startupSettledDeferred.resolve(),
        );
        return starting;
      }
      constructor(options: MemoryFileWatcherOptions) {
        super({
          ...options,
          onChange: () => {
            const result = options.onChange();
            settledChanges();
            return result;
          },
        });
      }
    },
  };
});

const observer = await vi.hoisted(async () => {
  const { createMemoryObservationHarness } = await import("./watcher-test-support.js");
  return createMemoryObservationHarness();
});
const { activity } = await vi.hoisted(() => import("./agent-activity.test-support.js"));
vi.mock("openclaw/plugin-sdk/file-access-runtime", async (original) => ({
  ...(await original<typeof import("openclaw/plugin-sdk/file-access-runtime")>()),
  watch: observer.watch,
}));

describe("Memory watch configuration", () => {
  let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
  let manager: MemoryIndexManager | null = null;
  let finishReopen: (() => Promise<MemoryIndexManager | null>) | undefined;
  beforeEach(async () => {
    observer.reset();
    settledChanges.mockReset();
    vi.stubEnv("CHOKIDAR_USEPOLLING", "false");
    vi.stubEnv("CHOKIDAR_INTERVAL", undefined);
    state = await createOpenClawTestState({ label: "memory-watch-config" });
    await fs.mkdir(path.join(state.workspaceDir, "memory"));
    await fs.mkdir(state.path("extra"));
  });
  afterEach(async () => {
    if (finishReopen) {
      manager = await finishReopen();
      finishReopen = undefined;
    }
    await manager?.close();
    manager = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    resetMemoryCoreStateForTests();
    await state.cleanup();
  });
  async function coldConfig(
    text: string,
    options: { sessions?: boolean; timeouts?: Record<string, number>; provider?: string } = {},
  ) {
    const file = path.join(state.workspaceDir, "memory", "note.md");
    await fs.writeFile(file, text);
    await configureMemoryCoreStateForTests(state.env);
    const cfg: OpenClawConfig = {
      plugins: { enabled: false },
      agents: { defaults: { workspace: state.workspaceDir }, entries: { main: {} } },
      ...(options.timeouts ? { timeouts: options.timeouts } : {}),
      memory: {
        search: {
          provider: options.provider ?? "none",
          sources: options.sessions ? ["memory", "sessions"] : ["memory"],
          store: { vector: { enabled: false } },
          extraPaths: [state.path("extra")],
        },
      },
    };
    return { file, cfg };
  }
  async function openManager(text: string, sessions = false) {
    const { file, cfg } = await coldConfig(text, { sessions });
    manager = await MemoryIndexManager.get({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg,
      agentId: "main",
    });
    if (!manager) {
      throw new Error("memory manager unavailable");
    }
    await manager.sync({ reason: "initial" });
    const lifecycle = manager as unknown as { awaitManagerIdle: () => Promise<void> };
    return { file, cfg, active: manager, idle: () => lifecycle.awaitManagerIdle() };
  }
  const snippets = async (active: MemoryIndexManager, text: string) =>
    (await active.search(text, { minScore: 0 })).map((result) => result.snippet);

  it("searches the published index before a reopened watcher is ready", async () => {
    const { active, cfg } = await openManager("Friday deployment at noon.");
    await active.close();
    manager = null;
    observer.reset();
    const started = createDeferred<void>();
    const ready = createDeferred<void>();
    const watch = observer.watch.getMockImplementation()!;
    observer.watch.mockImplementationOnce((root, options) => {
      const subscription = watch(root, options);
      started.resolve();
      return { ...subscription, ready: ready.promise };
    });
    const opening = MemoryIndexManager.get({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg,
      agentId: "main",
    });
    finishReopen = () => {
      ready.resolve();
      return opening;
    };
    await started.promise;
    const reopened = await opening;
    if (!reopened) {
      throw new Error("memory manager unavailable");
    }
    expect(reopened.watcherStartupPending).toBe(true);
    expect(await snippets(reopened, "Friday")).toContain("Friday deployment at noon.");
  });

  it.each([
    { label: "default", timeouts: undefined, budgetMs: 5_000 },
    { label: "shorter override", timeouts: { "memory.watcher-ready": 1_000 }, budgetMs: 1_000 },
    { label: "longer override", timeouts: { "memory.watcher-ready": 8_000 }, budgetMs: 8_000 },
  ])(
    "bounds cold-start acquisition with the $label watcher-ready budget and defers the first build",
    async ({ timeouts, budgetMs }) => {
      const { file, cfg } = await coldConfig("Cold start note.", { timeouts });
      const started = createDeferred<void>();
      const ready = createDeferred<void>();
      const watch = observer.watch.getMockImplementation()!;
      observer.watch.mockImplementationOnce((root, options) => {
        const subscription = watch(root, options);
        started.resolve();
        return { ...subscription, ready: ready.promise };
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const opening = MemoryIndexManager.get({
        runInBackgroundContext: runInMemoryTestBackgroundContext,
        cfg,
        agentId: "main",
      });
      finishReopen = () => {
        ready.resolve();
        return opening;
      };
      let settled = false;
      void opening.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await started.promise;
      await vi.advanceTimersByTimeAsync(budgetMs - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      manager = await opening;
      if (!manager) {
        throw new Error("memory manager unavailable");
      }
      const active = manager;
      vi.useRealTimers();
      await expect(active.search("Cold start", { minScore: 0 })).rejects.toMatchObject({
        code: "MEMORY_WATCHER_NOT_READY",
        message: expect.stringContaining("retry"),
      });
      await expect(active.sync({ reason: "session-startup-catchup" })).rejects.toMatchObject({
        code: "MEMORY_WATCHER_NOT_READY",
      });
      expect(active.status().chunks).toBe(0);
      ready.resolve();
      finishReopen = undefined;
      expect(await snippets(active, "Cold start")).toContain("Cold start note.");
      const entry = observer.observations.find(({ root, options }) =>
        options.scopes.some(
          (scope) =>
            path.resolve(root.rootDir, scope.path) === path.join(state.workspaceDir, "memory"),
        ),
      );
      if (!entry) {
        throw new Error("Missing memory observation");
      }
      await fs.writeFile(file, "Cold start edited note.");
      entry.dirty([{ path: path.relative(entry.root.rootDir, file), type: "content" }]);
      await vi.waitFor(
        async () => {
          expect(await snippets(active, "edited")).toContain("Cold start edited note.");
        },
        { timeout: 10_000, interval: 100 },
      );
    },
  );

  it("reports cold watcher readiness before initializing a required embedding provider", async () => {
    const { cfg } = await coldConfig("Cold required provider note.", {
      provider: "openai",
      timeouts: { "memory.watcher-ready": 1_000 },
    });
    const started = createDeferred<void>();
    const ready = createDeferred<void>();
    const watch = observer.watch.getMockImplementation()!;
    observer.watch.mockImplementationOnce((root, options) => {
      const subscription = watch(root, options);
      started.resolve();
      return { ...subscription, ready: ready.promise };
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const opening = MemoryIndexManager.get({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg,
      agentId: "main",
    });
    finishReopen = () => {
      ready.resolve();
      return opening;
    };
    await started.promise;
    await vi.advanceTimersByTimeAsync(1_000);
    manager = await opening;
    if (!manager) {
      throw new Error("memory manager unavailable");
    }
    vi.useRealTimers();
    await expect(manager.search("Cold required", { minScore: 0 })).rejects.toMatchObject({
      code: "MEMORY_WATCHER_NOT_READY",
    });
    ready.resolve();
    finishReopen = undefined;
  });

  it("does not invalidate a foreground index again when its baseline debounce arrives", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { cfg, active, idle } = await openManager("Baseline already indexed.");
    const entry = observer.observations[0]!;
    entry.dirty(undefined, "reconcile");
    expect(active.status().dirty).toBe(true);
    await active.sync({ reason: "foreground" });
    expect(active.status().dirty).toBe(false);
    const dirtiness: Array<ReturnType<MemoryIndexManager["status"]>["dirty"]> = [];
    settledChanges.mockImplementation(() => dirtiness.push(active.status().dirty));
    await vi.advanceTimersByTimeAsync(resolveMemorySearchConfig(cfg, "main")!.sync.watchDebounceMs);
    expect(dirtiness).toEqual([false]);
    await idle();
    expect(await snippets(active, "Baseline")).toContain("Baseline already indexed.");
  });

  it.each(["selected", "overflow"] as const)(
    "indexes a settled %s edit even when foreground sync consumed its first dirty notification",
    async (notification) => {
      const { file, cfg, active, idle } = await openManager("Initial indexed text.");
      const entry = observer.observations[0]!;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await fs.writeFile(file, "Intermediate write.");
      if (notification === "overflow") {
        entry.dirty(undefined, "overflow");
      } else {
        entry.dirty([{ path: path.relative(entry.root.rootDir, file), type: "content" }]);
      }
      await active.sync({ reason: "foreground" });
      expect(active.status().dirty).toBe(false);
      await fs.writeFile(file, "Final cobalt heron text.");
      const sampled = createDeferred<void>();
      const open = entry.root.open.bind(entry.root);
      vi.spyOn(entry.root, "open").mockImplementation(async (...args) => {
        const opened = await open(...args);
        const dispose = opened[Symbol.asyncDispose].bind(opened);
        vi.spyOn(opened, Symbol.asyncDispose).mockImplementation(async () => {
          await dispose();
          sampled.resolve();
        });
        return opened;
      });
      const changed = createDeferred<void>();
      settledChanges.mockImplementation(() => changed.resolve());
      await vi.advanceTimersByTimeAsync(
        resolveMemorySearchConfig(cfg, "main")!.sync.watchDebounceMs,
      );
      if (notification === "selected") {
        await sampled.promise;
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(100);
      }
      await changed.promise;
      await idle();
      expect(await snippets(active, "cobalt heron")).toContain("Final cobalt heron text.");
      expect(active.status().dirty).toBe(false);
    },
  );

  it("keeps a newer selected-file dirty behind held settling before publishing the index", async () => {
    const { file, cfg, active, idle } = await openManager("Initial indexed text.");
    const debounceMs = resolveMemorySearchConfig(cfg, "main")!.sync.watchDebounceMs;
    const indexPath = active.status().dbPath;
    if (!indexPath) {
      throw new Error("memory index path unavailable");
    }
    const index = new DatabaseSync(indexPath, { readOnly: true });
    const rows = index.prepare(
      `SELECT path, text FROM ${MEMORY_INDEX_CHUNKS_TABLE} ORDER BY path, start_line`,
    );
    const initial = [{ path: "memory/note.md", text: "Initial indexed text." }];
    const entry = observer.observations.find(({ root, options }) =>
      options.scopes.some(
        (scope) =>
          path.resolve(root.rootDir, scope.path) === path.join(state.workspaceDir, "memory"),
      ),
    );
    if (!entry) {
      throw new Error("Missing memory observation");
    }
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const sampled = Array.from({ length: 4 }, () => createDeferred<void>());
    const open = entry.root.open.bind(entry.root);
    let sample = 0;
    vi.spyOn(entry.root, "open").mockImplementation(async (...args) => {
      const opened = await open(...args);
      const current = sample++;
      const dispose = opened[Symbol.asyncDispose].bind(opened);
      vi.spyOn(opened, Symbol.asyncDispose).mockImplementation(async () => {
        await dispose();
        sampled[current]?.resolve();
      });
      if (current === 0) {
        entered.resolve();
        await release.promise;
      }
      return opened;
    });
    const write = vi.spyOn(MemoryIndexDatabase.prototype, "replaceSource");
    const dirty = () =>
      entry.dirty([{ path: path.relative(entry.root.rootDir, file), type: "content" }]);
    vi.useFakeTimers();
    try {
      expect(active.status().dirty).toBe(false);
      await fs.writeFile(file, "Intermediate write.");
      dirty();
      expect(active.status().dirty).toBe(true);
      expect(write).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(debounceMs);
      await entered.promise;
      await fs.writeFile(file, "Newest settled indexed text.");
      dirty();
      await vi.advanceTimersByTimeAsync(50);
      expect(write).not.toHaveBeenCalled();
      expect(rows.all()).toEqual(initial);

      release.resolve();
      await sampled[0]!.promise;
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(100);
      await sampled[1]!.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(write).not.toHaveBeenCalled();
      expect(rows.all()).toEqual(initial);

      await vi.advanceTimersByTimeAsync(debounceMs);
      await sampled[2]!.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(write).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      await sampled[3]!.promise;
      await vi.advanceTimersByTimeAsync(0);
      await idle();
      expect(write).toHaveBeenCalled();
      expect(rows.all()).toEqual([
        { path: "memory/note.md", text: "Newest settled indexed text." },
      ]);
      expect(sample).toBe(4);
    } finally {
      release.resolve();
      await active.close();
      index.close();
    }
  });

  it.each([
    { unavailable: false, sessions: false },
    { unavailable: true, sessions: false },
    { unavailable: false, sessions: true },
    { unavailable: true, sessions: true },
  ])(
    "recovers missed files within five minutes (watch unavailable=$unavailable, sessions=$sessions)",
    async ({ unavailable, sessions }) => {
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      const { active, idle } = await openManager("Amber lantern baseline.", sessions);
      await idle();
      if (sessions) {
        expect(activity.listener).toBeTypeOf("function");
        activity.listener!(true);
      }
      if (unavailable) {
        observer.observations[0]!.health({
          state: "unavailable",
          failure: { operation: "watch", code: "watch-limit", error: new Error("watch limit") },
        });
        await vi.advanceTimersByTimeAsync(2_000);
        await idle();
      }
      const content = "Cobalt heron discovered without a watcher event.";
      await fs.writeFile(path.join(state.workspaceDir, "memory", "missed.md"), content);
      using acquisition = vi.spyOn(MemoryIndexManager, "get");
      await expect(snippets(active, "Cobalt heron")).resolves.toEqual([]);
      await idle();
      expect(acquisition.mock.calls.some(([params]) => params.purpose === "maintenance")).toBe(
        false,
      );
      for (let turn = 0; turn < 9; turn++) {
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await snippets(active, "Amber lantern")).toContain("Amber lantern baseline.");
      }
      await vi.advanceTimersByTimeAsync(5 * 60_000 - performance.now());
      await idle();
      expect(await snippets(active, "Cobalt heron")).toContain(content);
      await active.close();
      expect(activity.listener).toBeUndefined();
      expect(observer.observations.every((entry) => entry.close.mock.calls.length === 1)).toBe(
        true,
      );
      expect(active).toMatchObject({ sessionWatchTimer: null, activeManagerOperations: 0 });
    },
  );
});
