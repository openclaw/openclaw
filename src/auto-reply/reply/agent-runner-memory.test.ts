import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import {
  getAdmittedRunDelegatedAuthority,
  readAdmittedRunOperatorAuthority,
  type AdmittedRunContext,
  type PreparedAgentRunAdmission,
} from "../../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { testing as cliBackendsTesting } from "../../agents/cli-backends.test-support.js";
import { buildAttemptMemoryCheckpoint } from "../../agents/embedded-agent-runner/run/memory-checkpoint.js";
import { registerAgentHarness } from "../../agents/harness/registry.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { InternalSessionEntry as SessionEntry } from "../../config/sessions.js";
import { loadSessionEntry, loadTranscriptEvents } from "../../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { projectCompactionAccountingPatch } from "../../config/sessions/session-entry-projection.js";
import * as transcriptAccounting from "../../config/sessions/session-transcript-accounting.js";
import {
  clearMemoryPluginState,
  registerMemoryCapability,
  type MemoryFlushPlanResolver,
} from "../../plugins/memory-state.test-fixtures.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import type { ReplyOperation } from "../../sessions/session-controller.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { runMemoryFlushIfNeeded as runMemoryFlushIfNeededRaw } from "./agent-runner-memory.js";
import {
  compactionConfig,
  createFlushSessionEntry,
  createMemoryFlushPlan,
  createMemoryRunEntryMockImplementation,
  modelRoutingProvenance,
  runSelectedMemoryModel,
  seedMemoryAccountingTranscript,
  type EmbeddedAgentParams,
  type ModelFallbackParams,
} from "./agent-runner-memory.test-support.js";
import {
  createTestFollowupRun,
  withTestModelContextTokens,
  writeTestSessionStore,
} from "./agent-runner.test-fixtures.js";
import { createMockReplyOperation } from "./test-helpers.js";

const {
  compactEmbeddedAgentSessionMock,
  runEmbeddedAgentEntryMock,
  runEmbeddedAgentMock,
  refreshQueuedFollowupSessionMock,
  incrementCompactionCountMock,
  registerAgentRunContextMock,
  clearAgentRunContextMock,
} = vi.hoisted(() => ({
  compactEmbeddedAgentSessionMock: vi.fn(),
  runEmbeddedAgentEntryMock: vi.fn(),
  runEmbeddedAgentMock: vi.fn(),
  refreshQueuedFollowupSessionMock: vi.fn(),
  incrementCompactionCountMock: vi.fn(),
  registerAgentRunContextMock: vi.fn(),
  clearAgentRunContextMock: vi.fn(),
}));
const runWithModelFallbackMock = vi.fn();
const ensureSelectedAgentHarnessPluginMock = vi.fn();

vi.mock("../../agents/embedded-agent-runner/run-entry.js", () => ({
  runEmbeddedAgentEntry: runEmbeddedAgentEntryMock,
}));
vi.mock("../../agents/embedded-agent.js", () => ({
  compactEmbeddedAgentSession: compactEmbeddedAgentSessionMock,
  runEmbeddedAgent: runEmbeddedAgentMock,
}));
vi.mock("./queue.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./queue.js")>()),
  refreshQueuedFollowupSession: refreshQueuedFollowupSessionMock,
}));
vi.mock("./session-updates.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-updates.js")>()),
  incrementCompactionCount: incrementCompactionCountMock,
}));
vi.mock("../../infra/agent-run-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/agent-run-registry.js")>()),
  registerAgentRunContext: registerAgentRunContextMock,
  clearAgentRunContext: clearAgentRunContextMock,
}));
const TEST_MAX_FLUSH_FAILURES = 3;

type MemoryFlushTestParams = Parameters<typeof runMemoryFlushIfNeededRaw>[0] & {
  modelContextTokens?: number;
};

async function runMemoryFlushIfNeeded(params: MemoryFlushTestParams) {
  const { modelContextTokens, ...runParams } = params;
  const cfg = withTestModelContextTokens({ ...runParams, contextTokens: modelContextTokens });
  setRuntimeConfigSnapshot(cfg);
  return await runMemoryFlushIfNeededRaw({ ...runParams, cfg });
}

function registerMemoryFlushPlanResolverForTest(resolver: MemoryFlushPlanResolver): void {
  registerMemoryCapability("memory-core", { flushPlanResolver: resolver });
}

type TestReplyOperation = ReplyOperation & {
  setPhase: ReturnType<typeof vi.fn<ReplyOperation["setPhase"]>>;
  updateSessionId: ReturnType<typeof vi.fn<ReplyOperation["updateSessionId"]>>;
};

function createReplyOperation(): TestReplyOperation {
  const { replyOperation } = createMockReplyOperation({ key: "test" });
  return Object.assign(replyOperation, {
    phase: "queued" as const,
    setPhase: vi.fn<ReplyOperation["setPhase"]>(),
    updateSessionId: vi.fn<ReplyOperation["updateSessionId"]>(),
  });
}

function loadMainSessionEntry(storePath: string): SessionEntry {
  const entry = loadSessionEntry({ storePath, sessionKey: "main" });
  if (!entry) {
    throw new Error("expected persisted main session entry");
  }
  return entry;
}

describe("runMemoryFlushIfNeeded", () => {
  let suiteRoot = "";
  let caseCount = 0;
  let rootDir = "";

  function sessionScope(sessionKey = "main", fileName = "sessions.json") {
    return {
      agentId: "main",
      sessionId: "session",
      sessionKey,
      storePath: path.join(rootDir, fileName),
    };
  }

  async function runDefaultMemoryFlush(
    sessionEntry: SessionEntry,
    overrides: Partial<MemoryFlushTestParams> = {},
  ) {
    const sessionKey = overrides.sessionKey ?? "main";
    const {
      recoveryContextTokenBudget,
      checkpointTurnId = "turn",
      checkpointedCycle,
      acceptEarlierFlush,
      ...rest
    } = overrides;
    const params = {
      cfg: compactionConfig({ memoryFlush: {} }),
      followupRun: createTestFollowupRun(),
      defaultModel: "anthropic/claude-opus-4-6",
      modelContextTokens: 100_000,
      resolvedVerboseLevel: "off" as const,
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
      storePath: path.join(rootDir, "sessions.json"),

      replyOperation: createReplyOperation(),
      ...rest,
    };
    return await runMemoryFlushIfNeeded(
      recoveryContextTokenBudget === undefined
        ? params
        : {
            ...params,
            recoveryContextTokenBudget,
            checkpointTurnId,
            checkpointedCycle,
            acceptEarlierFlush,
          },
    );
  }

  beforeAll(async () => {
    // openclaw-temp-dir: allow removal must await the agent database drain below
    suiteRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-memory-unit-"));
  });

  afterAll(async () => {
    await closeOpenClawAgentDatabasesAsync(suiteRoot);
    await fs.rm(suiteRoot, { recursive: true, force: true });
  });

  beforeEach(async () => {
    rootDir = path.join(suiteRoot, `case-${++caseCount}`);
    await fs.mkdir(rootDir);
    registerMemoryFlushPlanResolverForTest(createMemoryFlushPlan);
    runWithModelFallbackMock.mockReset().mockImplementation(runSelectedMemoryModel);
    runEmbeddedAgentEntryMock.mockReset().mockImplementation(
      createMemoryRunEntryMockImplementation({
        runWithModelFallback: runWithModelFallbackMock,
        ensureSelectedAgentHarnessPlugin: ensureSelectedAgentHarnessPluginMock,
      }),
    );
    compactEmbeddedAgentSessionMock.mockReset().mockResolvedValue({
      ok: true,
      compacted: true,
      result: { tokensAfter: 42 },
    });
    runEmbeddedAgentMock.mockReset().mockResolvedValue({ payloads: [], meta: {} });
    refreshQueuedFollowupSessionMock.mockReset();
    ensureSelectedAgentHarnessPluginMock.mockReset().mockResolvedValue(undefined);
    registerAgentRunContextMock.mockReset();
    clearAgentRunContextMock.mockReset();
    incrementCompactionCountMock.mockReset().mockImplementation(async (params) => {
      const sessionKey = String(params.sessionKey ?? "");
      if (!sessionKey || !params.sessionStore?.[sessionKey]) {
        return undefined;
      }
      const previous = params.sessionStore[sessionKey] as SessionEntry;
      const nextEntry: SessionEntry = {
        ...previous,
        ...projectCompactionAccountingPatch(previous, params),
      };
      params.sessionStore[sessionKey] = nextEntry;
      if (typeof params.storePath === "string") {
        await writeTestSessionStore(params.storePath, sessionKey, nextEntry);
      }
      return nextEntry.compactionCount;
    });
  });

  afterEach(async () => {
    clearRuntimeConfigSnapshot();
    cliBackendsTesting.resetDepsForTest();
    setActivePluginRegistry(createEmptyPluginRegistry());
    clearMemoryPluginState();
  });

  it.each([
    ["anthropic", undefined, undefined],
    ["anthropic", "openclaw", undefined],
    ["acp-antigravity", undefined, "acp-antigravity"],
    ["acp-antigravity", "openclaw", undefined],
    ["acp-antigravity", "acp-antigravity", "acp-antigravity"],
  ] as const)(
    "selects a private flush on %s with explicit override %s and pin %s",
    async (provider, override, expectedPin) => {
      const id = "acp-antigravity";
      registerAgentHarness(
        {
          id,
          label: id,
          supports: (candidate) => ({ supported: candidate.provider === id }),
          runAttempt: async () => {
            throw new Error("unexpected provider dispatch");
          },
        },
        { ownerPluginId: "acpx" },
      );
      const entry = createFlushSessionEntry({
        agentHarnessId: "acp-antigravity",
        modelSelectionLocked: true,
        agentRuntimeOverride: override,
      });
      await writeTestSessionStore(path.join(rootDir, "sessions.json"), "main", entry);
      const result = await runDefaultMemoryFlush(entry, {
        compactionPending: true,
        cfg: {
          ...compactionConfig({ memoryFlush: {} }),
          plugins: { entries: { acpx: { enabled: true } } },
        },
        followupRun: createTestFollowupRun({ provider }),
      });
      expect(result.outcome).toBe("completed");
      expect(runEmbeddedAgentMock).toHaveBeenCalledWith(
        expect.objectContaining({
          provider,
          agentHarnessId: expectedPin,
          agentHarnessRuntimeOverride: override,
        }),
      );
      expect(loadMainSessionEntry(path.join(rootDir, "sessions.json")).agentHarnessId).toBe(
        "acp-antigravity",
      );
    },
  );

  it.each([false, true])(
    "reuses private memory state across fallback (overflow=%s)",
    async (recovery) => {
      const storePath = path.join(rootDir, "sessions.json");
      const sessionKey = "main";
      const sessionEntry = createFlushSessionEntry({
        lifecycleRevision: "memory-generation",
        ...(recovery ? { totalTokens: 10 } : {}),
      });
      const sessionStore = { [sessionKey]: sessionEntry };
      await writeTestSessionStore(storePath, sessionKey, sessionEntry);
      const primaryError = new Error("primary failed after private compaction");
      let memorySession: SessionManager | undefined;
      let admission: PreparedAgentRunAdmission | undefined;
      let admittedContext: AdmittedRunContext | undefined;
      const releaseOperatorAuthority = vi.fn();
      const operatorAuthority = createTestOperatorAuthority({
        profileId: "guest",
        scopes: ["operator.write"],
        retain: () => releaseOperatorAuthority,
      });
      runEmbeddedAgentMock
        .mockImplementationOnce(async (params: EmbeddedAgentParams) => {
          admission = params.preparedRunAdmission;
          memorySession = params.sessionManager;
          if (!admission || !memorySession) {
            throw new Error("Missing private memory runtime");
          }
          expect(memorySession.getSessionTarget()).toBeUndefined();
          admittedContext = await admission.admit("embedded");
          expect(getAdmittedRunDelegatedAuthority(admittedContext)).toBeDefined();
          expect(readAdmittedRunOperatorAuthority(admittedContext)).toMatchObject({
            profileId: "guest",
            scopes: ["operator.write"],
          });
          const retained = memorySession.appendMessage(makeUserMessage("Private retained work", 1));
          memorySession.appendCompaction("Private summary", retained, 120);
          throw primaryError;
        })
        .mockImplementationOnce(async (params: EmbeddedAgentParams) => {
          if (!memorySession || !admission || !admittedContext) {
            throw new Error("Missing first memory attempt");
          }
          expect(params.sessionManager).toBe(memorySession);
          expect(params.preparedRunAdmission).toBe(admission);
          expect(await admission.admit("embedded")).toBe(admittedContext);
          expect(getAdmittedRunDelegatedAuthority(admittedContext)).toBeDefined();
          expect(memorySession.getBranch().at(-1)).toMatchObject({
            type: "compaction",
            summary: "Private summary",
          });
          expect(loadMainSessionEntry(storePath).compactionCount).toBe(1);
          return { payloads: [], meta: {} };
        });
      runWithModelFallbackMock.mockImplementationOnce(async (params: ModelFallbackParams) => {
        await expect(
          params.run("anthropic", "claude", {
            modelRoutingProvenance: modelRoutingProvenance("anthropic", "claude"),
          }),
        ).rejects.toBe(primaryError);
        return {
          result: await params.run("anthropic", "fallback", {
            modelRoutingProvenance: modelRoutingProvenance("anthropic", "claude", "fallback"),
          }),
          provider: "anthropic",
          model: "fallback",
          attempts: [],
        };
      });
      const result = await runDefaultMemoryFlush(sessionEntry, {
        recoveryContextTokenBudget: recovery ? 8_192 : undefined,
        followupRun: {
          ...createTestFollowupRun({
            thinkingCatalog: [
              { provider: "anthropic", id: "claude", input: ["text"] },
              { provider: "anthropic", id: "fallback", input: ["text"] },
            ],
          }),
          operatorAuthority,
        },
        sessionStore,
        sessionKey,
        storePath,
      });
      expect(result.outcome).toBe("completed");
      expect(runEmbeddedAgentMock).toHaveBeenCalledTimes(2);
      expect(runEmbeddedAgentMock.mock.calls[0]?.[0].disableCompactionRecovery).toBe(
        recovery || undefined,
      );
      expect(incrementCompactionCountMock).not.toHaveBeenCalled();
      expect(refreshQueuedFollowupSessionMock).not.toHaveBeenCalled();
      expect(loadMainSessionEntry(storePath)).toMatchObject({
        sessionId: "session",
        lifecycleRevision: "memory-generation",
        compactionCount: 1,
        memoryFlush: { kind: "succeeded", compactionCount: 1 },
      });
      if (!admittedContext) {
        throw new Error("Memory attempt was not admitted");
      }
      expect(getAdmittedRunDelegatedAuthority(admittedContext)).toBeUndefined();
      expect(releaseOperatorAuthority).toHaveBeenCalledOnce();
    },
  );

  const confirmedFlush = { kind: "succeeded", compactionCount: 1, confirmed: true } as const;
  const ambiguousFlush = { kind: "succeeded", compactionCount: 1 } as const;
  it.each([
    { label: "after-reply flush", memoryFlush: confirmedFlush, cycle: 1, outcome: "skipped" },
    { label: "checkpoint", memoryFlush: confirmedFlush, cycle: 1, outcome: "completed" },
    { label: "checkpoint", memoryFlush: ambiguousFlush, cycle: 1, outcome: "skipped" },
    { label: "checkpoint", memoryFlush: ambiguousFlush, cycle: 2, outcome: "completed" },
    { label: "restored summary", memoryFlush: confirmedFlush, cycle: 1, outcome: "skipped" },
  ] as const)(
    "$label in cycle $cycle with $memoryFlush recorded returns $outcome",
    async ({ label, memoryFlush, cycle, outcome }) => {
      const storePath = path.join(rootDir, "sessions.json");
      const sessionEntry = createFlushSessionEntry({ memoryFlush, compactionCount: cycle });
      await writeTestSessionStore(storePath, "main", sessionEntry);

      const result = await runDefaultMemoryFlush(loadMainSessionEntry(storePath), {
        storePath,
        recoveryContextTokenBudget: label === "after-reply flush" ? undefined : 8_192,
        acceptEarlierFlush: label === "restored summary",
      });

      expect(result.outcome).toBe(outcome);
      expect(runEmbeddedAgentMock).toHaveBeenCalledTimes(outcome === "completed" ? 1 : 0);
      expect(loadMainSessionEntry(storePath).memoryFlush).toEqual(
        outcome === "completed"
          ? { kind: "succeeded", compactionCount: cycle, confirmed: true }
          : memoryFlush,
      );
    },
  );

  it("stops checkpoints after exhausted failures until compaction advances the cycle", async () => {
    const storePath = path.join(rootDir, "sessions.json");
    const sessionEntry = createFlushSessionEntry({ memoryFlush: confirmedFlush });
    await writeTestSessionStore(storePath, "main", sessionEntry);
    const checkpoint = async () =>
      (
        await runDefaultMemoryFlush(loadMainSessionEntry(storePath), {
          storePath,
          recoveryContextTokenBudget: 8_192,
        })
      ).outcome;
    runEmbeddedAgentMock.mockRejectedValue(new Error("memory writer unavailable"));

    expect([await checkpoint(), await checkpoint(), await checkpoint()]).toEqual([
      "failed",
      "failed",
      "exhausted",
    ]);
    expect(await checkpoint()).toBe("skipped");
    expect(runEmbeddedAgentMock).toHaveBeenCalledTimes(TEST_MAX_FLUSH_FAILURES);

    await writeTestSessionStore(storePath, "main", {
      ...loadMainSessionEntry(storePath),
      compactionCount: 2,
    });
    runEmbeddedAgentMock.mockResolvedValue({ payloads: [], meta: {} });
    expect(await checkpoint()).toBe("completed");
  });

  it.each([
    { label: "bounded tail", customTail: 512, newUser: false, tainted: true },
    { label: "new user boundary", customTail: 0, newUser: true, tainted: false },
    {
      label: "non-owner requester",
      customTail: 0,
      newUser: true,
      tainted: true,
      senderIsOwner: false,
    },
  ])(
    "accounts for usage and owner-turn taint independently across $label",
    async ({ customTail, newUser, tainted, senderIsOwner = true }) => {
      const scope = sessionScope("agent:main:main", "tainted-owner-session.json");
      const { sessionKey, storePath } = scope;
      await seedMemoryAccountingTranscript(scope, rootDir, { customTail, newUser });
      const sessionEntry = createFlushSessionEntry({ totalTokensFresh: customTail > 0 });
      const hostAccounting = vi.spyOn(
        transcriptAccounting,
        "readSessionTranscriptAccountingFromProjection",
      );
      onTestFinished(() => {
        hostAccounting.mockRestore();
      });

      await runDefaultMemoryFlush(sessionEntry, {
        followupRun: createTestFollowupRun({
          workspaceDir: rootDir,
          sessionId: "session",
          sessionKey,
          senderIsOwner,
        }),
        sessionKey,
        storePath,
      });

      expect(runEmbeddedAgentMock).toHaveBeenCalledWith(
        expect.objectContaining({ initialTurnTainted: tainted }),
      );
      expect(hostAccounting).not.toHaveBeenCalled();
      if (customTail === 0) {
        expect(loadSessionEntry({ sessionKey, storePath })?.totalTokens).toBeUndefined();
      }
    },
  );

  it("saves a switched chat's notes on the previous model and account only", async () => {
    const storePath = path.join(rootDir, "sessions.json");
    const sessionEntry = createFlushSessionEntry();
    await writeTestSessionStore(storePath, "main", sessionEntry);
    const result = await runDefaultMemoryFlush(sessionEntry, {
      storePath,
      replyOperation: undefined,
      followupRun: createTestFollowupRun({
        authProfileId: "anthropic:work",
        authProfileIdSource: "user",
      }),
      recoveryContextTokenBudget: Number.POSITIVE_INFINITY,
      onlyAccount: { authProfileId: "anthropic:work" },
    });
    expect(result.outcome).toBe("completed");
    expect(runWithModelFallbackMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ fallbacksOverride: [] }),
    );
    expect(runEmbeddedAgentMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        authProfileId: "anthropic:work",
        allowAuthProfileFallback: false,
        modelSelectionLocked: true,
      }),
    );
  });

  it.each([
    { from: "a fast chat", entry: { fastMode: true }, run: {}, fastMode: true },
    { from: "a standard chat", entry: { fastMode: false }, run: {}, fastMode: false },
    { from: "the agent default", entry: {}, run: {}, fastMode: false },
    {
      from: "a message with its own speed",
      entry: { fastMode: false },
      run: { fastMode: "ultrafast", fastModeOverride: true },
      fastMode: "ultrafast",
    },
  ] as const)("saves notes at the speed of $from", async ({ entry, run, fastMode }) => {
    const storePath = path.join(rootDir, "sessions.json");
    const sessionEntry = createFlushSessionEntry(entry);
    await writeTestSessionStore(storePath, "main", sessionEntry);
    const followupRun = createTestFollowupRun(run);
    const { provider, model } = followupRun.run;
    await runDefaultMemoryFlush(sessionEntry, {
      storePath,
      replyOperation: undefined,
      followupRun,
      cfg: {
        agents: {
          defaults: {
            fastModeDefault: false,
            models: { [`${provider}/${model}`]: { params: { fastMode: !fastMode } } },
          },
          entries: { main: {} },
        },
      },
    });
    expect(runEmbeddedAgentMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ fastMode }),
    );
  });

  it.each([
    { from: "the turn", run: {}, fallback: undefined },
    {
      from: "one message",
      run: { fastMode: "ultrafast", fastModeOverride: true },
      fallback: "ultrafast",
    },
  ] as const)("hands a speed from $from to the fallback only if it was chosen", async (speed) => {
    const storePath = path.join(rootDir, "sessions.json");
    const sessionEntry = createFlushSessionEntry();
    await writeTestSessionStore(storePath, "main", sessionEntry);
    runEmbeddedAgentMock.mockRejectedValueOnce(new Error("primary failed"));
    runWithModelFallbackMock.mockImplementationOnce(async (params: ModelFallbackParams) => {
      await params
        .run("anthropic", "claude", {
          modelRoutingProvenance: modelRoutingProvenance("anthropic", "claude"),
        })
        .catch(() => undefined);
      return {
        result: await params.run("openai", "flexible", {
          modelRoutingProvenance: modelRoutingProvenance("anthropic", "claude", "fallback"),
        }),
        provider: "openai",
        model: "flexible",
        attempts: [],
      };
    });
    const followupRun = createTestFollowupRun({
      ...speed.run,
      thinkingCatalog: [
        { provider: "anthropic", id: "claude", input: ["text"] },
        { provider: "openai", id: "flexible", input: ["text"] },
      ],
    });
    const checkpoint = buildAttemptMemoryCheckpoint(
      {
        sessionId: "session",
        provider: "anthropic",
        modelId: "claude",
        beforeRecoveryCompaction: async ({ servedSpeed, ...recovery }) => {
          const { outcome } = await runDefaultMemoryFlush(sessionEntry, {
            storePath,
            replyOperation: undefined,
            recoveryContextTokenBudget: recovery.contextTokenBudget,
            servedSpeed,
            followupRun: { ...followupRun, run: { ...followupRun.run, ...recovery } },
            cfg: {
              agents: {
                defaults: { models: { "openai/flexible": { params: { serviceTier: "flex" } } } },
                entries: { main: {} },
              },
            },
          });
          return outcome;
        },
      },
      8_192,
      undefined,
      () => "ultrafast",
    );
    await checkpoint?.();
    expect(
      runEmbeddedAgentMock.mock.calls.map(([run]) => ({
        model: run.model,
        fastMode: run.fastMode,
      })),
    ).toEqual([
      { model: "claude", fastMode: "ultrafast" },
      { model: "flexible", fastMode: speed.fallback },
    ]);
  });

  it.each([false, true])(
    "flushes below the threshold only for a pending idle compaction (pending=%s)",
    async (pending) => {
      const storePath = path.join(rootDir, "sessions.json");
      const sessionEntry = createFlushSessionEntry({ totalTokens: 20_000 });
      await writeTestSessionStore(storePath, "main", sessionEntry);
      const result = await runDefaultMemoryFlush(sessionEntry, {
        storePath,
        replyOperation: undefined,
        ...(pending ? { compactionPending: true as const } : {}),
      });
      expect(result.outcome).toBe(pending ? "completed" : "skipped");
      expect(runEmbeddedAgentMock).toHaveBeenCalledTimes(pending ? 1 : 0);
      expect(loadMainSessionEntry(storePath).memoryFlush).toBeUndefined();
    },
  );

  it("restores the running phase when the flush ends", async () => {
    const storePath = path.join(rootDir, "sessions.json");
    const sessionEntry = createFlushSessionEntry({ totalTokens: 20_000 });
    await writeTestSessionStore(storePath, "main", sessionEntry);
    const operation = createReplyOperation();
    Object.assign(operation, { phase: "running" });
    operation.setPhase.mockImplementation((next) => {
      Object.assign(operation, { phase: next });
    });
    const result = await runDefaultMemoryFlush(sessionEntry, {
      storePath,
      replyOperation: operation,
      compactionPending: true,
    });
    expect(result.outcome).toBe("completed");
    expect(operation.setPhase.mock.calls.map(([next]) => next)).toEqual([
      "memory_flushing",
      "running",
    ]);
    expect(operation.phase).toBe("running");
  });

  it.each([
    { failure: "error payload", outcome: "failed", initialFailures: 0 },
    { failure: "user abort", outcome: "failed", initialFailures: 0 },
    { failure: "exhaustion", outcome: "exhausted", initialFailures: TEST_MAX_FLUSH_FAILURES - 1 },
  ] as const)(
    "records $failure without changing the source session",
    async ({ failure, outcome, initialFailures }) => {
      const storePath = path.join(rootDir, "sessions.json");
      const sessionEntry = createFlushSessionEntry(
        initialFailures ? { memoryFlush: { kind: "failed", failureCount: initialFailures } } : {},
      );
      await writeTestSessionStore(storePath, "main", sessionEntry);
      const followupRun = createTestFollowupRun();
      if (failure === "error payload") {
        runEmbeddedAgentMock.mockResolvedValueOnce({
          payloads: [
            { text: "normal silent maintenance reply" },
            { text: "write failed", isError: true },
          ],
          meta: {},
        });
      } else {
        const error = new Error(failure);
        if (failure === "user abort") {
          error.name = "AbortError";
        }
        runWithModelFallbackMock.mockRejectedValueOnce(error);
      }
      const result = await runDefaultMemoryFlush(sessionEntry, {
        followupRun,
        storePath,
        defaultModel:
          failure === "error payload" ? "anthropic/claude-opus-4-6" : "anthropic/claude-opus-4-7",
      });
      expect(result.outcome).toBe(outcome);
      expect(result.sessionEntry?.sessionId).toBe("session");
      expect(followupRun.run.sessionId).toBe("session");
      expect(loadMainSessionEntry(storePath)).toMatchObject({
        sessionId: "session",
        compactionCount: 1,
      });
      expect(loadMainSessionEntry(storePath).memoryFlush).toEqual(
        failure === "user abort"
          ? undefined
          : failure === "exhaustion"
            ? { kind: "succeeded", compactionCount: 1 }
            : { kind: "failed", failureCount: 1 },
      );
    },
  );

  it("lets a background save finish after 30 seconds with a 20-second silence window", async () => {
    const scope = sessionScope();
    const entry = createFlushSessionEntry();
    await writeTestSessionStore(scope.storePath, scope.sessionKey, entry);
    runEmbeddedAgentMock.mockImplementationOnce(
      async (run: { abortSignal: AbortSignal; onMemoryFlushModelProgress: () => void }) => {
        vi.advanceTimersByTime(15_000);
        run.onMemoryFlushModelProgress();
        vi.advanceTimersByTime(15_000);
        run.abortSignal.throwIfAborted();
        return { payloads: [], meta: {} };
      },
    );
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    try {
      const result = await runDefaultMemoryFlush(entry, {
        cfg: compactionConfig({ timeoutSeconds: 20, memoryFlush: {} }),
        backgroundMaintenance: true,
        storePath: scope.storePath,
      });
      expect(result.outcome).toBe("completed");
      expect(loadMainSessionEntry(scope.storePath).memoryFlush).toEqual({
        kind: "succeeded",
        compactionCount: 1,
        confirmed: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts a busy background flush timeout and admits the next turn", async () => {
    const scope = sessionScope();
    const entry = createFlushSessionEntry();
    await writeTestSessionStore(scope.storePath, scope.sessionKey, entry);
    const events: string[] = [];
    let flushSignal: AbortSignal | undefined;
    let abortedBeforeLimit: boolean | undefined;
    runEmbeddedAgentMock.mockImplementationOnce(
      async (run: { abortSignal: AbortSignal; onMemoryFlushModelProgress: () => void }) => {
        flushSignal = run.abortSignal;
        for (let elapsed = 1; elapsed < 15; elapsed++) {
          vi.advanceTimersByTime(1_000);
          run.onMemoryFlushModelProgress();
        }
        abortedBeforeLimit = run.abortSignal.aborted;
        vi.advanceTimersByTime(1_000);
        return { payloads: [], meta: {} };
      },
    );
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    try {
      const maintenance = withSessionTurn(scope, async (replyOperation) => {
        const result = await runDefaultMemoryFlush(entry, {
          cfg: compactionConfig({ timeoutSeconds: 5, memoryFlush: {} }),
          backgroundMaintenance: true,
          replyOperation,
        });
        expect(replyOperation?.abortSignal.aborted).toBe(false);
        events.push(result.outcome);
      });
      const nextTurn = withSessionTurn(scope, async () => {
        events.push("next");
      });
      await Promise.all([maintenance, nextTurn]);
      expect(abortedBeforeLimit).toBe(false);
      expect(flushSignal?.aborted).toBe(true);
      expect(events).toEqual(["failed", "next"]);
      expect(loadMainSessionEntry(scope.storePath).memoryFlush).toEqual({
        kind: "failed",
        failureCount: 1,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels without counting a failure when the owning attempt times out mid-flush", async () => {
    const storePath = path.join(rootDir, "sessions.json");
    const sessionEntry = createFlushSessionEntry();
    await writeTestSessionStore(storePath, "main", sessionEntry);
    const attempt = new AbortController();
    let flushSignal: AbortSignal | undefined;
    runWithModelFallbackMock.mockImplementationOnce(async (params: ModelFallbackParams) => {
      flushSignal = params.abortSignal;
      attempt.abort(new Error("attempt timed out"));
      flushSignal?.throwIfAborted();
      throw new Error("flush outlived its attempt");
    });
    const replyOperation = createReplyOperation();
    const result = await runDefaultMemoryFlush(sessionEntry, {
      storePath,
      replyOperation,
      attemptSignal: attempt.signal,
    });
    expect(flushSignal?.aborted).toBe(true);
    expect(replyOperation.abortSignal.aborted).toBe(false);
    expect(result.outcome).toBe("failed");
    expect(loadMainSessionEntry(storePath).memoryFlush).toBeUndefined();
  });

  async function createCheckpointChat(saved: number, flushedAt: number, summaries: number) {
    const scope = sessionScope("agent:main:main");
    const { sessionKey, storePath } = scope;
    await writeTestSessionStore(
      storePath,
      sessionKey,
      createFlushSessionEntry({
        compactionCount: saved,
        memoryFlush: { kind: "succeeded", compactionCount: flushedAt },
      }),
    );
    let timestamp = 0;
    const summarize = () => {
      const transcript = SessionManager.open(scope, rootDir);
      const kept = transcript.appendMessage(makeUserMessage("More work", ++timestamp));
      transcript.appendCompaction("Summary", kept, 120);
    };
    for (let index = 0; index < summaries; index += 1) {
      summarize();
    }
    const readEntry = () => expectDefined(loadSessionEntry({ sessionKey, storePath }), "session");
    let checkpointedCycle: number | undefined;
    return {
      scope,
      readEntry,
      summarize,
      setSavedCount: async (compactionCount: number) =>
        await writeTestSessionStore(storePath, sessionKey, { ...readEntry(), compactionCount }),
      checkpoint: async () => {
        const { outcome, sessionEntry } = await runDefaultMemoryFlush(readEntry(), {
          followupRun: createTestFollowupRun({
            workspaceDir: rootDir,
            sessionId: "session",
            sessionKey,
          }),
          recoveryContextTokenBudget: 8_192,
          checkpointedCycle,
          sessionKey,
          storePath,
        });
        if (outcome === "completed") {
          checkpointedCycle = sessionEntry?.memoryFlush?.compactionCount;
        }
        return outcome;
      },
    };
  }

  it.each([
    { label: "saved count below the summaries", saved: 1, summaries: 2 },
    { label: "saved count equal to the summaries", saved: 2, summaries: 2 },
    { label: "saved count above the summaries", saved: 5, summaries: 2 },
  ])("saves notes for every later summary with the $label", async ({ saved, summaries }) => {
    const chat = await createCheckpointChat(saved, saved, summaries);
    expect(await chat.checkpoint()).toBe("completed");
    expect(await chat.checkpoint()).toBe("skipped");
    chat.summarize();
    expect(await chat.checkpoint()).toBe("completed");
    chat.summarize();
    expect(await chat.checkpoint()).toBe("completed");
    expect(await chat.checkpoint()).toBe("skipped");
  });

  it("does not cover a summary that lands while notes are being saved", async () => {
    const chat = await createCheckpointChat(1, 1, 1);
    runWithModelFallbackMock.mockImplementationOnce(async (params: ModelFallbackParams) => {
      chat.summarize();
      return await runSelectedMemoryModel(params);
    });
    expect(await chat.checkpoint()).toBe("completed");
    const first = expectDefined(chat.readEntry().memoryFlush?.compactionCount, "first cycle");
    expect(await chat.checkpoint()).toBe("completed");
    const second = expectDefined(chat.readEntry().memoryFlush?.compactionCount, "second cycle");
    expect(second).not.toBe(first);
    expect(await chat.checkpoint()).toBe("skipped");
    for (const cycle of [first, second]) {
      expect(Number.isSafeInteger(cycle)).toBe(true);
      expect(cycle).toBeGreaterThanOrEqual(2 ** 48);
    }
  });

  it("gives up on the current cycle when planning keeps failing", async () => {
    const chat = await createCheckpointChat(1, 1, 1);
    const plan = vi.fn<MemoryFlushPlanResolver>(createMemoryFlushPlan);
    for (let failure = 0; failure < 3; failure += 1) {
      plan.mockImplementationOnce(() => {
        throw new Error("plan resolution failed");
      });
    }
    registerMemoryFlushPlanResolverForTest(plan);
    expect(await chat.checkpoint()).toBe("failed");
    expect(await chat.checkpoint()).toBe("failed");
    expect(await chat.checkpoint()).toBe("exhausted");
    expect(await chat.checkpoint()).toBe("skipped");
    expect(await chat.checkpoint()).toBe("skipped");
    expect(runWithModelFallbackMock).not.toHaveBeenCalled();
    chat.summarize();
    expect(await chat.checkpoint()).toBe("completed");
  });

  it("follows the saved count when the engine writes no summaries", async () => {
    const chat = await createCheckpointChat(3, 2, 0);
    expect(await chat.checkpoint()).toBe("completed");
    expect(await chat.checkpoint()).toBe("skipped");
    await chat.setSavedCount(4);
    expect(await chat.checkpoint()).toBe("completed");
  });

  it("does not match an old flush after a reset or a rewritten history", async () => {
    const chat = await createCheckpointChat(1, 1, 1);
    expect(await chat.checkpoint()).toBe("completed");
    SessionManager.open(chat.scope, rootDir).appendResetBoundary("new");
    await chat.setSavedCount(0);
    expect(await chat.checkpoint()).toBe("completed");
    chat.summarize();
    await chat.setSavedCount(1);
    expect(await chat.checkpoint()).toBe("completed");
    expect(await chat.checkpoint()).toBe("skipped");

    const events = await loadTranscriptEvents(chat.scope);
    const last = expectDefined(events.at(-1), "latest summary");
    expect(last).toMatchObject({ type: "compaction" });
    await replaceTranscriptEvents(chat.scope, [
      ...events.slice(0, -1),
      { ...(last as Record<string, unknown>), id: "summary-after-rewrite" },
    ]);
    expect(await chat.checkpoint()).toBe("completed");
  });

  it.each(["initial plan resolution", "target validation"])(
    "records a failed %s attempt, cleans up, and retries",
    async (stage) => {
      const storePath = path.join(rootDir, "sessions.json");
      const sessionEntry = createFlushSessionEntry();
      const sessionStore = { main: sessionEntry };
      await writeTestSessionStore(storePath, "main", sessionEntry);
      registerMemoryFlushPlanResolverForTest(
        vi
          .fn<MemoryFlushPlanResolver>()
          .mockImplementationOnce(() => {
            if (stage === "initial plan resolution") {
              throw new Error("initial plan resolution failed");
            }
            return { ...createMemoryFlushPlan(), relativePath: "../outside.md" };
          })
          .mockImplementation(createMemoryFlushPlan),
      );
      const overrides: Partial<MemoryFlushTestParams> = {
        followupRun: createTestFollowupRun({ workspaceDir: rootDir }),
        sessionStore,
        storePath,
      };

      const result = await runDefaultMemoryFlush(sessionEntry, overrides);

      expect(result.outcome).toBe("failed");
      expect(sessionStore.main.memoryFlush).toEqual({ kind: "failed", failureCount: 1 });
      const persistedFailure = loadMainSessionEntry(storePath);
      expect(persistedFailure.memoryFlush).toEqual({ kind: "failed", failureCount: 1 });
      expect(result.sessionEntry).toEqual(persistedFailure);
      expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
      expect(registerAgentRunContextMock).not.toHaveBeenCalled();
      expect(clearAgentRunContextMock).not.toHaveBeenCalled();
      const retry = await runDefaultMemoryFlush(persistedFailure, overrides);

      expect(retry.outcome).toBe("completed");
      expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
      expect(registerAgentRunContextMock).toHaveBeenCalledTimes(1);
      expect(clearAgentRunContextMock).toHaveBeenCalledTimes(1);
      expect(loadMainSessionEntry(storePath).memoryFlush).toEqual({
        kind: "succeeded",
        compactionCount: 1,
        confirmed: true,
      });
    },
  );

  it.each(["entry flag", "key after process-local state is gone"] as const)(
    "skips incognito memory flush identified by its %s",
    async (source) => {
      const sessionEntry = createFlushSessionEntry(
        source === "entry flag"
          ? { incognito: true, sessionId: "incognito-session" }
          : { sessionId: "rematerialized-session" },
      );
      const result = await runDefaultMemoryFlush(
        sessionEntry,
        source === "entry flag"
          ? { followupRun: createTestFollowupRun({ workspaceDir: rootDir }) }
          : { sessionKey: "agent:main:dashboard:incognito-deleted-memory" },
      );
      expect(result).toEqual({ sessionEntry, outcome: "skipped" });
      expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
      await expect(fs.stat(path.join(rootDir, "memory/2023-11-14.md"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );

  it("uses the policy owner's memory-flush writability for agent:other:main", async () => {
    const { agentId, sessionKey, runtimePolicySessionKey } = {
      agentId: "other",
      sessionKey: "agent:other:main",
      runtimePolicySessionKey: "agent:main:telegram:default:direct:12345",
    };

    const sessionEntry = createFlushSessionEntry();

    const result = await runDefaultMemoryFlush(sessionEntry, {
      cfg: {
        agents: {
          ownership: "explicit",
          entries: { main: {}, other: { sandbox: { workspaceAccess: "rw" } } },
          defaults: {
            sandbox: { mode: "all", scope: "agent", workspaceAccess: "ro" },
            compaction: { memoryFlush: {} },
          },
        },
      },
      followupRun: createTestFollowupRun({ agentId, sessionKey, runtimePolicySessionKey }),
      sessionKey,
      runtimePolicySessionKey,
      storePath: undefined,
    });

    expect(result).toEqual({ sessionEntry, outcome: "skipped" });
    expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
  });

  it("skips memory flush when a persisted sandbox requirement caps workspace access", async () => {
    const sessionKey = "agent:main:guest";
    const storePath = path.join(rootDir, "agents", "main", "sessions", "sessions.json");
    const sessionEntry = createFlushSessionEntry({ sandbox: "required" });
    await writeTestSessionStore(storePath, sessionKey, sessionEntry);

    const result = await runDefaultMemoryFlush(sessionEntry, {
      cfg: {
        session: { store: storePath },
        agents: {
          defaults: {
            sandbox: { mode: "off", workspaceAccess: "rw" },
            compaction: { memoryFlush: {} },
          },
        },
      },
      followupRun: createTestFollowupRun({ sessionKey, workspaceDir: rootDir }),
      sessionKey,
      storePath,
    });

    expect(result).toEqual({ sessionEntry, outcome: "skipped" });
    await expect(fs.stat(path.join(rootDir, "memory/2023-11-14.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
  });

  it.each([
    { tools: ["read"], existing: false, expectedOutcome: "skipped" },
    { tools: ["read"], existing: true, expectedOutcome: "skipped" },
    { tools: ["read", "edit", "apply_patch", "exec"], existing: false, expectedOutcome: "skipped" },
    { tools: ["read", "edit", "apply_patch", "exec"], existing: true, expectedOutcome: "skipped" },
    { tools: ["read", "write"], existing: false, expectedOutcome: "completed" },
  ])(
    "gates the daily note on the caller's append-only writer ($tools, existing=$existing -> $expectedOutcome)",
    async ({ tools, existing, expectedOutcome }) => {
      const storePath = path.join(rootDir, "sessions.json");
      const sessionEntry = createFlushSessionEntry();
      const sessionStore = { main: sessionEntry };
      await writeTestSessionStore(storePath, "main", sessionEntry);
      const targetPath = path.join(rootDir, "memory/2023-11-14.md");
      if (existing) {
        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        await fs.writeFile(targetPath, "existing note\n");
      }
      const followupRun = createTestFollowupRun({ workspaceDir: rootDir });
      followupRun.operatorAuthority = createTestOperatorAuthority({
        profileId: "guest",
        scopes: ["operator.read"],
        participationCeiling: {
          kind: "send",
          profileId: "guest",
          sessionKey: "main",
          tools: [...tools],
          permission: "guarded",
          source: {
            agentId: "main",
            sessionId: "session",
            lifecycleRevision: null,
            creatorProfileId: "creator",
            root: rootDir,
          },
        },
      });

      const result = await runDefaultMemoryFlush(sessionEntry, {
        followupRun,
        sessionStore,
        storePath,
      });

      expect(result.outcome).toBe(expectedOutcome);
      if (expectedOutcome === "skipped") {
        expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
        if (existing) {
          await expect(fs.readFile(targetPath, "utf8")).resolves.toBe("existing note\n");
        } else {
          await expect(fs.stat(targetPath)).rejects.toMatchObject({ code: "ENOENT" });
        }
      } else {
        await expect(fs.stat(targetPath)).rejects.toMatchObject({ code: "ENOENT" });
        expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
      }
    },
  );

  it("leaves the daily note absent when routing selects a provider that denies write", async () => {
    const storePath = path.join(rootDir, "sessions.json");
    const sessionEntry = createFlushSessionEntry();
    await writeTestSessionStore(storePath, "main", sessionEntry);
    runWithModelFallbackMock.mockImplementationOnce((params: ModelFallbackParams) =>
      runSelectedMemoryModel({ ...params, provider: "openai", model: "gpt-4o" }),
    );

    await runDefaultMemoryFlush(sessionEntry, {
      cfg: {
        ...compactionConfig({ memoryFlush: {} }),
        tools: { byProvider: { openai: { deny: ["write"] } } },
      },
      followupRun: createTestFollowupRun({ workspaceDir: rootDir }),
      sessionStore: { main: sessionEntry },
      storePath,
    });

    expect(runEmbeddedAgentMock).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "openai", memoryFlushWritePath: "memory/2023-11-14.md" }),
    );
    await expect(fs.stat(path.join(rootDir, "memory"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    { key: "anthropic", existing: false, expectedOutcome: "skipped" },
    { key: "anthropic", existing: true, expectedOutcome: "skipped" },
    { key: "anthropic/claude", existing: false, expectedOutcome: "skipped" },
    { key: "openai", existing: false, expectedOutcome: "completed" },
  ])(
    "gates the daily note on the selected provider's write policy ($key, existing=$existing -> $expectedOutcome)",
    async ({ key, existing, expectedOutcome }) => {
      const storePath = path.join(rootDir, "sessions.json");
      const sessionEntry = createFlushSessionEntry();
      await writeTestSessionStore(storePath, "main", sessionEntry);
      const targetPath = path.join(rootDir, "memory/2023-11-14.md");
      if (existing) {
        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        await fs.writeFile(targetPath, "existing note\n");
      }

      const result = await runDefaultMemoryFlush(sessionEntry, {
        cfg: {
          ...compactionConfig({ memoryFlush: {} }),
          tools: { byProvider: { [key]: { deny: ["write"] } } },
        },
        followupRun: createTestFollowupRun({ workspaceDir: rootDir }),
        sessionStore: { main: sessionEntry },
        storePath,
      });

      expect(result.outcome).toBe(expectedOutcome);
      if (expectedOutcome === "skipped") {
        expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
        if (existing) {
          await expect(fs.readFile(targetPath, "utf8")).resolves.toBe("existing note\n");
        } else {
          await expect(fs.stat(path.dirname(targetPath))).rejects.toMatchObject({
            code: "ENOENT",
          });
        }
      } else {
        await expect(fs.stat(targetPath)).rejects.toMatchObject({ code: "ENOENT" });
        expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
      }
    },
  );
});
