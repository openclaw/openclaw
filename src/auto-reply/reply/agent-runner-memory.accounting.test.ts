import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadSessionEntry } from "../../config/sessions/session-accessor.js";
import type {
  SessionTranscriptAccountingOptions,
  SessionTranscriptAccountingSnapshot,
} from "../../config/sessions/session-transcript-accounting.types.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "../../config/sessions/types.js";
import {
  clearMemoryPluginState,
  registerMemoryCapability,
} from "../../plugins/memory-state.test-fixtures.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { runMemoryFlushIfNeeded } from "./agent-runner-memory.js";
import { createModifiedMemoryFlushPlan } from "./agent-runner-memory.test-support.js";
import {
  createTestFollowupRun,
  withTestModelContextTokens,
  writeTestSessionStore,
} from "./agent-runner.test-fixtures.js";

const { accounting, compact, flush, runEntry, increment } = vi.hoisted(() => ({
  accounting:
    vi.fn<
      (
        scope: unknown,
        options: SessionTranscriptAccountingOptions,
      ) => Promise<SessionTranscriptAccountingSnapshot>
    >(),
  compact: vi.fn(),
  flush: vi.fn(),
  runEntry: vi.fn(),
  increment: vi.fn(),
}));
vi.mock("../../gateway/session-transcript-readers.js", () => ({
  readSessionTranscriptAccountingAsync: accounting,
}));
vi.mock("../../agents/embedded-agent-runner/run-entry.js", () => ({
  runEmbeddedAgentEntry: runEntry,
}));
vi.mock("../../agents/embedded-agent.js", () => ({
  compactEmbeddedAgentSession: compact,
  runEmbeddedAgent: flush,
}));
vi.mock("./session-updates.js", () => ({ incrementCompactionCount: increment }));

beforeEach(() => {
  vi.clearAllMocks();
  registerMemoryCapability("memory-core", {
    flushPlanResolver: () => createModifiedMemoryFlushPlan({ forceFlushTranscriptBytes: 1000 }),
  });
});
afterEach(() => clearMemoryPluginState());
const storeDirs = useSessionStoreTempDirs(afterEach, "unreadable-history-");

function runAccounting(
  alreadyFlushed: boolean,
  checkpoint?: {
    beforeFlush: () => Promise<void>;
    recoveryContextTokenBudget: number;
    checkpointTurnId: string;
  },
) {
  const followupRun = createTestFollowupRun();
  const params = {
    followupRun,
    defaultModel: "anthropic/claude-opus-4-6",
    sessionEntry: {
      sessionId: "session",
      updatedAt: 1,
      totalTokens: 10000,
      totalTokensFresh: false,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      memoryFlush: alreadyFlushed ? { kind: "succeeded" as const, compactionCount: 0 } : undefined,
    },
    sessionKey: "main",
    storePath: path.join(followupRun.run.workspaceDir, "sessions.json"),

    cfg: {
      agents: { defaults: { compaction: { maxActiveTranscriptBytes: 1000, memoryFlush: {} } } },
    },
  };
  const flushParams = {
    ...params,
    cfg: withTestModelContextTokens({ ...params, contextTokens: 100000 }),
    resolvedVerboseLevel: "off" as const,
  };
  return runMemoryFlushIfNeeded(checkpoint ? { ...flushParams, ...checkpoint } : flushParams);
}

it.each([
  { state: "unavailable accounting", alreadyFlushed: false },
  { state: "already flushed", alreadyFlushed: true },
])("skips memory flush with $state after one read from memory", async ({ alreadyFlushed }) => {
  accounting.mockRejectedValue(new Error("accounting worker unavailable"));
  const result = await runAccounting(alreadyFlushed);
  expect(accounting.mock.calls.map(([, options]) => options.includeContextBoundary)).toEqual([
    undefined,
  ]);
  expect(result).toMatchObject({ outcome: "skipped" });
  expect(flush).not.toHaveBeenCalled();
  expect(runEntry).not.toHaveBeenCalled();
});

it("does not take a failed history read for an already saved cycle", async () => {
  accounting.mockReset().mockImplementation(async (_scope, options) => {
    if (options.includeContextBoundary) {
      throw new Error("accounting worker unavailable");
    }
    return {};
  });
  const beforeFlush = vi.fn(async () => {});
  await runAccounting(true, {
    beforeFlush,
    recoveryContextTokenBudget: 8_192,
    checkpointTurnId: "turn",
  });
  expect(beforeFlush).toHaveBeenCalledOnce();
});

it.each([
  {
    flushes: "succeeds",
    outcomes: ["completed", "skipped", "skipped", "skipped", "skipped"],
    runs: 1,
  },
  { flushes: "fails", outcomes: ["failed", "failed", "exhausted", "skipped", "skipped"], runs: 3 },
])(
  "stops saving across turns with unreadable history when the flush $flushes",
  async ({ flushes, outcomes, runs }) => {
    accounting.mockReset().mockRejectedValue(new Error("accounting worker unavailable"));
    runEntry.mockReset();
    if (flushes === "fails") {
      runEntry.mockRejectedValue(new Error("model unavailable"));
    } else {
      runEntry.mockResolvedValue({
        result: { payloads: [], meta: {} },
        provider: "anthropic",
        model: "claude-opus-4-6",
        attempts: [],
      });
    }
    const workspaceDir = storeDirs.make();
    const storePath = path.join(workspaceDir, "sessions.json");
    const sessionKey = "agent:main:main";
    await writeTestSessionStore(storePath, sessionKey, {
      sessionId: "session",
      updatedAt: 1,
      compactionCount: 1,
      totalTokens: 90_000,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
    });
    const defaultModel = "anthropic/claude-opus-4-6";
    const seen: string[] = [];
    while (seen.length < outcomes.length) {
      const followupRun = createTestFollowupRun({ sessionId: "session", sessionKey, workspaceDir });
      const result = await runMemoryFlushIfNeeded({
        cfg: withTestModelContextTokens({
          cfg: {},
          followupRun,
          defaultModel,
          contextTokens: 100_000,
        }),
        followupRun,
        defaultModel,
        sessionEntry: loadSessionEntry({ sessionKey, storePath }),
        sessionKey,
        storePath,
        resolvedVerboseLevel: "off",
      });
      seen.push(result.outcome);
    }
    expect(seen).toEqual(outcomes);
    expect(runEntry).toHaveBeenCalledTimes(runs);
  },
);
