import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureMemoryCoreStateForTests, resetMemoryCoreStateForTests } from "../test-helpers.js";
import { runInMemoryTestBackgroundContext } from "./background-context.test-support.js";
import { MemoryIndexManager } from "./manager.js";

type WatcherOptions = {
  onDirty?: () => void;
  onChange?: () => Promise<unknown> | undefined;
  runInBackgroundContext: <T>(run: () => T) => T;
};

const watcherState = vi.hoisted(() => ({
  warn: vi.fn(),
  pending: [] as Array<() => void>,
  options: [] as WatcherOptions[],
  closed: 0,
}));

vi.mock("openclaw/plugin-sdk/memory-core-host-engine-foundation", async (original) => {
  const actual =
    await original<typeof import("openclaw/plugin-sdk/memory-core-host-engine-foundation")>();
  return {
    ...actual,
    createSubsystemLogger: (...args: Parameters<typeof actual.createSubsystemLogger>) => {
      const logger = actual.createSubsystemLogger(...args);
      return args[0] === "memory"
        ? { ...logger, warn: (...warnArgs: unknown[]) => void watcherState.warn(...warnArgs) }
        : logger;
    },
  };
});

// mock-isolation: This suite must withhold the production watcher's startup handshake.
// The local watcher never acknowledges startup here, the same way an unobservable watch
// root (for example a macOS TCC-protected extra path) leaves a real worker silent.
vi.mock("./local-file-watcher.js", () => ({
  LocalMemoryFileWatcher: class {
    constructor(options: WatcherOptions) {
      watcherState.options.push(options);
    }
    start(): Promise<void> {
      return new Promise<void>((resolve) => {
        watcherState.pending.push(resolve);
      });
    }
    close(): Promise<void> {
      watcherState.closed += 1;
      return Promise.resolve();
    }
    health(): [] {
      return [];
    }
  },
}));

describe("memory watcher readiness timeout", () => {
  let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
  let manager: MemoryIndexManager | null = null;

  beforeEach(async () => {
    watcherState.warn.mockReset();
    watcherState.pending.length = 0;
    watcherState.options.length = 0;
    watcherState.closed = 0;
    state = await createOpenClawTestState({ label: "memory-watcher-ready-timeout" });
    await fs.mkdir(path.join(state.workspaceDir, "memory"));
    await fs.mkdir(state.path("extra"));
    await configureMemoryCoreStateForTests(state.env);
  });
  afterEach(async () => {
    await manager?.close();
    manager = null;
    resetMemoryCoreStateForTests();
    await state.cleanup();
  });

  function cfg(): OpenClawConfig {
    return {
      plugins: { enabled: false },
      agents: { defaults: { workspace: state.workspaceDir }, entries: { main: {} } },
      memory: {
        search: {
          provider: "none",
          sources: ["memory"],
          store: { vector: { enabled: false } },
          extraPaths: [state.path("extra")],
        },
      },
    };
  }

  async function openManagerWithReadyWatcher(): Promise<MemoryIndexManager> {
    const opening = MemoryIndexManager.get({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg: cfg(),
      agentId: "main",
    });
    await vi.waitFor(() => expect(watcherState.pending).toHaveLength(1), { timeout: 10_000 });
    watcherState.pending.shift()!();
    const opened = await opening;
    if (!opened) {
      throw new Error("memory manager unavailable");
    }
    return opened;
  }

  it("serves a published index after the bounded wait and delivers edits after late readiness", async () => {
    const seeded = await openManagerWithReadyWatcher();
    manager = seeded;
    await fs.writeFile(
      path.join(state.workspaceDir, "memory", "note.md"),
      "Friday deploy at noon.",
    );
    await seeded.sync({ reason: "initial" });
    await seeded.close();
    manager = null;
    watcherState.warn.mockReset();

    const startedAt = Date.now();
    const opened = await MemoryIndexManager.get({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg: cfg(),
      agentId: "main",
    });
    if (!opened) {
      throw new Error("memory manager unavailable");
    }
    manager = opened;
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(4_000);
    expect(watcherState.pending).toHaveLength(1);
    expect(manager.status().dirty).toBe(true);
    expect(watcherState.warn).toHaveBeenCalledWith(
      expect.stringContaining("did not report ready within 5000ms"),
    );
    expect(watcherState.warn.mock.calls.join(" ")).not.toContain(state.path("extra"));
    expect(await manager.search("Friday deploy", { minScore: 0 })).toEqual([
      expect.objectContaining({ snippet: "Friday deploy at noon." }),
    ]);

    watcherState.pending.shift()!();
    await fs.writeFile(
      path.join(state.workspaceDir, "memory", "later.md"),
      "Tuesday rollout follows the late edit.",
    );
    const options = watcherState.options.at(-1)!;
    options.runInBackgroundContext(() => {
      options.onDirty?.();
      return options.onChange?.();
    });
    await vi.waitFor(
      async () => {
        expect(await manager!.search("Tuesday rollout", { minScore: 0 })).toEqual([
          expect.objectContaining({ snippet: "Tuesday rollout follows the late edit." }),
        ]);
      },
      { timeout: 20_000 },
    );
  });

  it("does not warn when the watcher reports ready in time", async () => {
    const startedAt = Date.now();
    manager = await openManagerWithReadyWatcher();
    expect(Date.now() - startedAt).toBeLessThan(4_000);
    expect(watcherState.warn).not.toHaveBeenCalled();
  });
});
