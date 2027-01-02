import { AsyncLocalStorage } from "node:async_hooks";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterAll, expect, it, vi } from "vitest";
import { LogbookStore } from "./store.js";

const engine = vi.hoisted(() => ({
  input: { connection: "postgresql://unused" },
  execute: vi.fn(),
  close: vi.fn(async () => {}),
  run: vi.fn(),
}));

// mock-isolation: Reject unadmitted transport writes without launching a worker.
vi.mock("openclaw/plugin-sdk/database-engine-runtime", () => ({
  getDatabaseEngineInput: () => engine.input,
  openEngineWorkerStore: async () => ({ execute: engine.execute, close: engine.close }),
  runEngineStoreOperation: engine.run,
}));

const tempDirs = useAutoCleanupTempDirTracker(afterAll);

it("reads the preceding frame on the writer while independent frame reads refuse an offline reader", async () => {
  const writer = new AsyncLocalStorage<boolean>();
  engine.run.mockImplementation(async (group, _input, writes, run) => {
    if (group.intent === "write") {
      return writer.run(true, group.run);
    }
    return run({
      execute: ({ type }: { type: string }) => {
        if (!writes && !writer.getStore()) {
          throw new Error("reader offline");
        }
        return type === "insertFrame" ? 7 : undefined;
      },
    });
  });
  const store = await LogbookStore.open(tempDirs.make("frame-routing-"), new URL("file:///unused"));
  try {
    const saved = await store.captureFrame({
      day: "2026-10-01",
      capturedAtMs: 1,
      screenIndex: 0,
      width: 1,
      height: 1,
      buffer: Buffer.from([1]),
    });
    expect(saved).toBe(7);
    await expect(store.framePayload(saved)).rejects.toThrow("reader offline");
  } finally {
    await store.close();
  }
});

it("admits retention pruning through the selected PostgreSQL engine", async () => {
  engine.execute.mockRejectedValue(new Error("PostgreSQL writes require host admission"));
  engine.run.mockImplementation(
    async (
      _worker: unknown,
      input: unknown,
      writes: boolean,
      operation: (scope: { execute: () => Promise<number> }) => Promise<number>,
    ) => {
      expect(input).toEqual(engine.input);
      if (!writes) {
        throw new Error("PostgreSQL retention requires write admission");
      }
      return operation({ execute: async () => 7 });
    },
  );
  const store = await LogbookStore.open(
    tempDirs.make("logbook-engine-admission-"),
    new URL("file:///unused-logbook-worker.js"),
  );
  try {
    expect(await store.pruneFrames(123)).toBe(7);
  } finally {
    await store.close();
  }
});
