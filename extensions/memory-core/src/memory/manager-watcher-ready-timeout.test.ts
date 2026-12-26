import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureMemoryCoreStateForTests, resetMemoryCoreStateForTests } from "../test-helpers.js";
import { runInMemoryTestBackgroundContext } from "./background-context.test-support.js";
import { MemoryIndexManager } from "./manager.js";

const watcherState = vi.hoisted(() => ({
  warn: vi.fn(),
  pending: [] as Array<() => void>,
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

// The local watcher never acknowledges startup here, the same way an unobservable watch
// root (for example a macOS TCC-protected extra path) leaves a real worker silent.
vi.mock("./local-file-watcher.js", () => ({
  LocalMemoryFileWatcher: class {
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

  it("serves the published index after a bounded wait when the watcher never reports ready", async () => {
    const startedAt = Date.now();
    manager = await MemoryIndexManager.get({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg: cfg(),
      agentId: "main",
    });
    expect(manager).not.toBeNull();
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(4_000);
    expect(watcherState.pending).toHaveLength(1);
    expect(manager!.status().dirty).toBe(true);
    expect(watcherState.warn).toHaveBeenCalledWith(
      expect.stringContaining("did not report ready within 5000ms"),
    );
    expect(watcherState.warn).toHaveBeenCalledWith(expect.stringContaining(state.path("extra")));

    const content = "Late watcher still serves the published index.";
    await fs.writeFile(path.join(state.workspaceDir, "memory", "note.md"), content);
    await manager!.sync({ reason: "initial" });
    expect(await manager!.search("published index", { minScore: 0 })).toEqual([
      expect.objectContaining({ snippet: content }),
    ]);
    // Readiness that arrives after the wait still resolves the original start promise.
    watcherState.pending[0]!();
  });

  it("does not warn when the watcher reports ready in time", async () => {
    const startedAt = Date.now();
    const opening = MemoryIndexManager.get({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg: cfg(),
      agentId: "main",
    }).then((opened) => {
      manager = opened;
      return opened;
    });
    await vi.waitFor(() => expect(watcherState.pending).toHaveLength(1), { timeout: 10_000 });
    watcherState.pending[0]!();
    await opening;
    expect(Date.now() - startedAt).toBeLessThan(4_000);
    expect(watcherState.warn).not.toHaveBeenCalled();
  });
});
