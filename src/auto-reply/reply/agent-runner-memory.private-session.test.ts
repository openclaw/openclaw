import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runMemoryFlushIfNeeded } from "./agent-runner-memory.js";
import { compactionConfig, createFlushSessionEntry } from "./agent-runner-memory.test-support.js";
import { createTestFollowupRun } from "./agent-runner.test-fixtures.js";

const { resolveMemoryFlushPlanMock } = vi.hoisted(() => ({
  resolveMemoryFlushPlanMock: vi.fn(() => null),
}));

vi.mock("./agent-runner-memory-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-runner-memory-runtime.js")>()),
  resolveMemoryFlushSandbox: async () => ({ writable: true, toolPolicy: undefined }),
}));

vi.mock("../../plugins/memory-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/memory-state.js")>()),
  resolveMemoryFlushPlan: resolveMemoryFlushPlanMock,
}));

afterEach(() => {
  vi.clearAllMocks();
});

function runFlush(privateSession: boolean) {
  const sessionEntry = createFlushSessionEntry({
    ...(privateSession ? { privateSession: true as const } : {}),
    sessionId: "flush-session",
  });
  const run = runMemoryFlushIfNeeded({
    cfg: compactionConfig({ memoryFlush: {} }),
    followupRun: createTestFollowupRun({ workspaceDir: os.tmpdir() }),
    defaultModel: "anthropic/claude-opus-4-6",
    resolvedVerboseLevel: "off",
    sessionEntry,
    sessionStore: { main: sessionEntry },
    sessionKey: "main",
    storePath: path.join(os.tmpdir(), "openclaw-private-flush-sessions.json"),
  });
  return { sessionEntry, run };
}

it("skips the memory flush for a private session", async () => {
  const { sessionEntry, run } = runFlush(true);
  await expect(run).resolves.toEqual({ sessionEntry, outcome: "skipped" });
  expect(resolveMemoryFlushPlanMock).not.toHaveBeenCalled();
});

it("continues the memory flush for a normal session", async () => {
  await runFlush(false).run;
  expect(resolveMemoryFlushPlanMock).toHaveBeenCalledOnce();
});
