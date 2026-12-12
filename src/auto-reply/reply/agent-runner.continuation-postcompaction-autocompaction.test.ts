// C1 regression: a bracket [[CONTINUE_DELEGATE: ... | post-compaction]] staged
// on a turn where auto-compaction ALSO fires must survive to the next compaction
// seam. dispatchPostCompactionDelegates runs before staging, and the staged
// delegate must remain queued in the custody-backed post-compaction store until
// the next seam consumes it.

import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { abortEmbeddedAgentRun } from "../../agents/embedded-agent-runner/runs.js";
import { testing as embeddedRunTesting } from "../../agents/embedded-agent-runner/runs.test-support.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../../config/sessions.js";
import {
  patchSessionEntryCore,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import {
  drainSystemEventEntries,
  peekSystemEvents,
  resetSystemEventsForTest,
} from "../../infra/system-events.js";
import { testing as sessionControllerTesting } from "../../sessions/session-controller.test-support.js";
import {
  listCustodyRecordsForTest,
  useContinuationCustodyTestState,
} from "../continuation/custody/custody.test-support.js";
import { resetDelegateDispatchHedgesForTests } from "../continuation/delegate-dispatch.js";
import { stagedPostCompactionDelegateCount } from "../continuation/delegate-store-post-compaction.js";
import { resetContinuationStateForTests } from "../continuation/state.js";
import type { TemplateContext } from "../templating.js";
import type { FollowupRun, QueueSettings } from "./queue.js";
import { createMockTypingController } from "./test-helpers.js";

const runEmbeddedAgentMock = vi.fn();
const runWithModelFallbackMock = vi.fn();
const runtimeErrorMock = vi.fn();
const abortEmbeddedAgentRunMock = vi.fn();
const refreshQueuedFollowupSessionMock = vi.fn();
const compactState = vi.hoisted(() => ({
  compactEmbeddedAgentSessionMock: vi.fn(),
}));
const spawnSubagentDirectMock = vi.hoisted(() => vi.fn());
const faults = vi.hoisted(() => ({
  custodyRead: undefined as Error | undefined,
  releaseWarn: vi.fn(),
}));

// mock-isolation: One row fails the staged read; every other call reaches the real custody store.
vi.mock("../continuation/delegate-flow-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../continuation/delegate-flow-store.js")>();
  return {
    ...actual,
    listQueuedPostCompactionFlows: (sessionKey: string) =>
      faults.custodyRead
        ? Promise.reject(faults.custodyRead)
        : actual.listQueuedPostCompactionFlows(sessionKey),
  };
});

// Release failures log through the continuation/compaction subsystem logger.
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      return subsystem === "continuation/compaction"
        ? { ...logger, warn: (message: string) => faults.releaseWarn(message) }
        : logger;
    },
  };
});

// mock-isolation: Turns run through a scripted fallback runner; the real one reads auth profiles and calls providers.
vi.mock("../../agents/model-fallback-runner.js", () => ({
  runWithModelFallback: (params: {
    provider: string;
    model: string;
    runCandidate: (provider: string, model: string) => Promise<unknown>;
  }) => runWithModelFallbackMock(params),
}));

// mock-isolation: A scripted entry completes each run; the real entry loads the plugin runtime and agent harness.
vi.mock("../../agents/embedded-agent-runner/run-entry.js", async () => {
  const { createSuccessfulEmbeddedAgentEntryMock } =
    await import("./agent-runner-entry.test-support.js");
  return {
    runEmbeddedAgentEntry: createSuccessfulEmbeddedAgentEntryMock(() => runWithModelFallbackMock),
  };
});

// mock-isolation: Only the summary-error check is needed; the real module loads the harness registry and command queue.
vi.mock("../../agents/model-fallback-attempt.js", () => ({
  isFallbackSummaryError: (err: unknown) =>
    err instanceof Error &&
    err.name === "FallbackSummaryError" &&
    Array.isArray((err as { attempts?: unknown[] }).attempts),
}));

// mock-isolation: Auth is fixed to api-key, so no auth profile or env credential is read.
vi.mock("../../agents/model-auth.js", () => ({
  isMissingProviderAuthError: () => false,
  resolveModelAuthMode: () => "api-key",
}));

// mock-isolation: Embedded runs and compaction are scripted; abort still reaches the real run registry.
vi.mock("../../agents/embedded-agent.js", () => ({
  runEmbeddedAgent: (params: unknown) => runEmbeddedAgentMock(params),
  queueEmbeddedAgentMessage: vi.fn().mockReturnValue(false),
  abortEmbeddedAgentRun: (sessionId: string) => {
    abortEmbeddedAgentRunMock(sessionId);
    return abortEmbeddedAgentRun(sessionId);
  },
}));

// The request uses the real runner and release owner; only model compaction is scripted.
// mock-isolation: This test controls the compaction result while exercising the real request and release path.
vi.mock("../../agents/embedded-agent-runner/compact.queued.js", () => ({
  compactQueuedEmbeddedAgentSession: (params: unknown) =>
    compactState.compactEmbeddedAgentSessionMock(params),
}));

// mock-isolation: CLI agent runs are recorded without spawning a CLI process.
vi.mock("../../agents/cli-runner.js", () => ({
  runCliAgent: vi.fn(),
}));

// mock-isolation: Spawn requests are recorded without starting real subagent runs.
vi.mock("../../agents/subagents/spawn/subagent-spawn.js", () => ({
  SUBAGENT_SPAWN_MODES: ["run", "session"],
  SUBAGENT_SPAWN_SANDBOX_MODES: ["inherit", "require"],
  SUBAGENT_SPAWN_CONTEXT_MODES: ["isolated", "fork"],
  spawnSubagentDirect: (...args: unknown[]) => spawnSubagentDirectMock(...args),
}));

// mock-isolation: Runtime errors are captured, and exit never reaches process.exit.
vi.mock("../../runtime.js", () => ({
  defaultRuntime: {
    log: vi.fn(),
    error: (...args: unknown[]) => runtimeErrorMock(...args),
    exit: vi.fn(),
  },
}));

// mock-isolation: Continuation wakes are recorded without running the session-event handoff.
vi.mock("../continuation/continuation-wake.js", () => ({
  requestContinuationWake: vi.fn(),
}));

// mock-isolation: Keep the process-wide followup queue and drain registry outside runner cases.
vi.mock("./queue.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./queue.js")>()),
  enqueueFollowupRun: vi.fn(),
  scheduleFollowupDrain: vi.fn(),
  clearSessionQueues: vi.fn().mockReturnValue({ followupCleared: 0, laneCleared: 0, keys: [] }),
  refreshQueuedFollowupSession: (...args: unknown[]) => refreshQueuedFollowupSessionMock(...args),
}));

// mock-isolation: Secret refs resolve to the given config; no Gateway or secret store is contacted.
vi.mock("../../cli/command-secret-gateway.js", () => ({
  resolveCommandSecretRefsViaGateway: async ({ config }: { config: unknown }) => ({
    resolvedConfig: config,
    diagnostics: [],
  }),
}));

// mock-isolation: Reasoning-tag providers are fixed here; the real check asks provider plugins.
vi.mock("../../utils/provider-utils.js", () => ({
  isReasoningTagProvider: (provider: string | undefined | null) =>
    provider === "google" || provider === "google-gemini-cli",
}));

const loadCronStoreMock = vi.fn();
// mock-isolation: Cron jobs come from the test; the real store reads the state database.
vi.mock("../../cron/store.js", () => ({
  loadCronStore: (...args: unknown[]) => loadCronStoreMock(...args),
  resolveCronStorePath: (storePath?: string) => storePath ?? "/tmp/openclaw-cron-store.json",
}));

// mock-isolation: No ACP sessions exist here; the process-wide ACP session manager is never created.
vi.mock("../../acp/control-plane/manager.js", () => ({
  getAcpSessionManager: () => ({
    resolveSession: () => ({ kind: "none" }),
    cancelSession: async () => {},
  }),
}));

// mock-isolation: An empty registry stands in; the real module registers process-wide maintenance and restores runs.
vi.mock("../../agents/subagents/registry/subagent-registry.js", () => ({
  getLatestSubagentRunByChildSessionKey: () => null,
  getSwarmRunByLaunchReplayKey: () => undefined,
  initSubagentRegistry: () => {},
  listSubagentRunsForController: () => [],
  markSubagentRunTerminated: () => 0,
}));

import { runReplyAgent } from "./agent-runner-run.js";

type RunWithModelFallbackParams = {
  provider: string;
  model: string;
  runCandidate: (provider: string, model: string) => Promise<unknown>;
};

const custodyState = useContinuationCustodyTestState();

beforeEach(() => {
  embeddedRunTesting.resetActiveEmbeddedRuns();
  sessionControllerTesting.resetSessionControllerForTest();
  runEmbeddedAgentMock.mockReset();
  runWithModelFallbackMock.mockReset();
  runtimeErrorMock.mockClear();
  abortEmbeddedAgentRunMock.mockClear();
  compactState.compactEmbeddedAgentSessionMock.mockReset();
  compactState.compactEmbeddedAgentSessionMock.mockResolvedValue({
    compacted: false,
    reason: "test-request-disabled",
  });
  refreshQueuedFollowupSessionMock.mockReset();
  refreshQueuedFollowupSessionMock.mockResolvedValue(undefined);
  loadCronStoreMock.mockReset();
  loadCronStoreMock.mockResolvedValue({ version: 1, jobs: [] });
  spawnSubagentDirectMock.mockReset().mockResolvedValue({
    status: "accepted",
    childSessionKey: "agent:main:subagent:spawned",
    runId: "run-spawned",
  });
  runWithModelFallbackMock.mockImplementation(
    async ({ provider, model, runCandidate }: RunWithModelFallbackParams) => ({
      result: await runCandidate(provider, model),
      provider,
      model,
      attempts: [],
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  resetDelegateDispatchHedgesForTests();
  resetContinuationStateForTests();
  clearRuntimeConfigSnapshot();
  sessionControllerTesting.resetSessionControllerForTest();
  embeddedRunTesting.resetActiveEmbeddedRuns();
});

function createContinuationRun(params: { sessionKey: string; compactionCount: number }) {
  const sessionKey = params.sessionKey;
  const typing = createMockTypingController();
  const sessionCtx = {
    Provider: "discord",
    Surface: "discord",
    OriginatingChannel: "discord",
    OriginatingTo: "channel:1",
    AccountId: "primary",
    MessageSid: "msg",
  } as unknown as TemplateContext;
  const resolvedQueue = { mode: "interrupt" } as unknown as QueueSettings;
  const sessionEntry = {
    sessionId: "session",
    updatedAt: Date.now(),
  } satisfies SessionEntry;
  const config = {
    agents: {
      defaults: {
        continuation: {
          enabled: true,
          minDelayMs: 0,
          maxDelayMs: 5_000,
          defaultDelayMs: 1_000,
          maxChainLength: 4,
          maxDelegatesPerTurn: 4,
        },
      },
    },
  } satisfies Record<string, unknown>;
  const followupRun = {
    prompt: "hello",
    summaryLine: "hello",
    enqueuedAt: Date.now(),
    run: {
      agentId: "main",
      sessionId: "session",
      sessionKey,
      messageProvider: "discord",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp",
      config,
      skillsSnapshot: {},
      provider: "anthropic",
      model: "claude",
      thinkLevel: "low",
      verboseLevel: "off",
      elevatedLevel: "off",
      bashElevated: { enabled: false, allowed: false, defaultLevel: "off" },
      timeoutMs: 1_000,
      blockReplyBreak: "message_end",
    },
    originatingChannel: "discord",
    originatingAccountId: "primary",
    originatingTo: "channel:1",
  } as unknown as FollowupRun;

  runEmbeddedAgentMock.mockResolvedValueOnce({
    payloads: [{ text: "Reply" }],
    meta: {
      finalAssistantVisibleText: "Reply",
      finalAssistantRawText:
        "Reply\n[[CONTINUE_DELEGATE: lifeboat survival task | post-compaction]]",
      agentMeta: {
        usage: { input: 1, output: 1 },
        ...(params.compactionCount > 0 ? { compactionCount: params.compactionCount } : {}),
      },
    },
  });

  return { sessionKey, sessionEntry, config, typing, sessionCtx, resolvedQueue, followupRun };
}

async function runDelegateTurn(
  run: ReturnType<typeof createContinuationRun>,
  sessionStore: Record<string, SessionEntry>,
  storePath?: string,
) {
  setRuntimeConfigSnapshot(run.followupRun.run.config);
  return await runReplyAgent({
    commandBody: "hello",
    followupRun: run.followupRun,
    queueKey: run.sessionKey,
    resolvedQueue: run.resolvedQueue,
    shouldSteer: false,
    shouldFollowup: false,
    isActive: false,
    typing: run.typing,
    sessionCtx: run.sessionCtx,
    sessionEntry: run.sessionEntry,
    sessionStore,
    sessionKey: run.sessionKey,
    storePath,
    defaultModel: "anthropic/claude-opus-4-6",
    resolvedVerboseLevel: "off",
    isNewSession: false,
    blockStreamingEnabled: false,
    resolvedBlockStreamingBreak: "message_end",
    shouldInjectGroupIntro: false,
    typingMode: "instant",
  });
}

describe("runReplyAgent :: post-compaction delegate survives same-turn auto-compaction (C1)", () => {
  it("persists the staged delegate when auto-compaction fires the same turn", async () => {
    const run = createContinuationRun({ sessionKey: "c1-autocompaction", compactionCount: 1 });
    const sessionStore: Record<string, SessionEntry> = { [run.sessionKey]: run.sessionEntry };

    await runDelegateTurn(run, sessionStore);

    expect(stagedPostCompactionDelegateCount(run.sessionKey)).toBe(1);
    expect(await listCustodyRecordsForTest({ ownerSessionKey: run.sessionKey })).toMatchObject([
      { kind: "post_compaction", status: "queued" },
    ]);
    expect(sessionStore[run.sessionKey]?.pendingPostCompactionDelegates ?? []).toHaveLength(0);
  });

  it("persists the staged delegate on the normal path with no compaction (baseline)", async () => {
    const run = createContinuationRun({ sessionKey: "c1-baseline", compactionCount: 0 });
    const sessionStore: Record<string, SessionEntry> = { [run.sessionKey]: run.sessionEntry };

    await runDelegateTurn(run, sessionStore);

    expect(stagedPostCompactionDelegateCount(run.sessionKey)).toBe(1);
    expect(await listCustodyRecordsForTest({ ownerSessionKey: run.sessionKey })).toMatchObject([
      { kind: "post_compaction", status: "queued" },
    ]);
    expect(sessionStore[run.sessionKey]?.pendingPostCompactionDelegates ?? []).toHaveLength(0);
  });
});

describe("runReplyAgent :: request-compaction handoff", () => {
  const sessionKey = "agent:main:request-compaction";
  const queueKey = resolveSystemEventQueueKey(sessionKey, "main");
  const compacted = {
    ok: true,
    compacted: true,
    result: {
      summary: "compacted",
      firstKeptEntryId: "kept",
      tokensBefore: 170_000,
      tokensAfter: 40_000,
    },
  };
  const request = {
    sessionKey,
    sessionId: "session",
    runId: "request-run",
    diagId: "request-diagnostic",
    trigger: "volitional" as const,
    reason: "continue after compaction",
    contextUsage: 0.85,
    requestedAtMs: 1,
  };

  afterEach(() => {
    resetSystemEventsForTest();
    faults.custodyRead = undefined;
    faults.releaseWarn.mockReset();
  });

  async function arm() {
    const run = createContinuationRun({ sessionKey, compactionCount: 0 });
    Object.assign(run.config.agents.defaults.continuation, { contextPressureThreshold: 0.8 });
    const storePath = path.join(custodyState.stateDir(), "agents/main/agent/openclaw-agent.sqlite");
    const entry: SessionEntry = {
      ...run.sessionEntry,
      contextTokens: 200_000,
      totalTokens: 169_000,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      systemPromptReport: {
        source: "run",
        generatedAt: Date.now(),
        systemPrompt: { chars: 0, projectContextChars: 0, nonProjectContextChars: 0 },
        injectedWorkspaceFiles: [],
        skills: { promptChars: 0, entries: [] },
        tools: {
          listChars: 0,
          schemaChars: 0,
          entries: ["continue_delegate", "request_compaction"].map((name) => ({
            name,
            summaryChars: 0,
            schemaChars: 0,
          })),
        },
      },
    };
    await replaceSessionEntry({ storePath, sessionKey }, entry);
    const sessionStore = { [sessionKey]: entry };
    await runDelegateTurn({ ...run, sessionEntry: entry }, sessionStore, storePath);
    expect(stagedPostCompactionDelegateCount(sessionKey)).toBe(1);
    expect(await listCustodyRecordsForTest({ ownerSessionKey: sessionKey })).toMatchObject([
      { kind: "post_compaction", status: "queued" },
    ]);
    drainSystemEventEntries(queueKey);
    return { run, sessionStore, storePath };
  }

  async function turnWithCompaction(
    armed: Awaited<ReturnType<typeof arm>>,
    compactionResult: typeof compacted | { ok: boolean; compacted: boolean; reason: string },
  ) {
    const entry = await patchSessionEntryCore({ storePath: armed.storePath, sessionKey }, () => ({
      totalTokens: 170_000,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
    }));
    armed.sessionStore[sessionKey] = entry!;
    compactState.compactEmbeddedAgentSessionMock.mockResolvedValueOnce(compactionResult);
    let requested: unknown;
    runEmbeddedAgentMock.mockImplementationOnce(async (attempt) => {
      requested = await attempt.requestCompactionOpts?.triggerCompaction(request);
      return {
        payloads: [{ text: "Reply" }],
        meta: { finalAssistantVisibleText: "Reply", finalAssistantRawText: "Reply", agentMeta: {} },
      };
    });
    const reply = await runDelegateTurn(
      {
        ...armed.run,
        sessionEntry: entry!,
        followupRun: { ...armed.run.followupRun, controllerInput: undefined },
      },
      armed.sessionStore,
      armed.storePath,
    );
    return { reply, requested };
  }

  it("persists one count and hands the staged delegate off after a successful request", async () => {
    const armed = await arm();
    const { requested, reply } = await turnWithCompaction(armed, compacted);
    expect(reply).toMatchObject({ text: "Reply" });
    expect(requested).toMatchObject({ ok: true, compacted: true });
    expect(compactState.compactEmbeddedAgentSessionMock).toHaveBeenCalledOnce();
    expect(stagedPostCompactionDelegateCount(sessionKey)).toBe(0);
    expect(await listCustodyRecordsForTest({ ownerSessionKey: sessionKey })).toMatchObject([
      {
        kind: "post_compaction",
        status: "succeeded",
        handoff: { target: "session_delivery_queue" },
      },
    ]);
    expect(
      peekSystemEvents(queueKey).filter((event) => event.includes("Handoffs queued to start: 1.")),
    ).toHaveLength(1);
  });

  it("retains custody after refusal, then hands it off once on retry", async () => {
    const armed = await arm();
    const refused = await turnWithCompaction(armed, {
      ok: false,
      compacted: false,
      reason: "fixture refused",
    });
    expect(refused.requested).toMatchObject({ ok: false, compacted: false });
    expect(stagedPostCompactionDelegateCount(sessionKey)).toBe(1);
    expect(await listCustodyRecordsForTest({ ownerSessionKey: sessionKey })).toMatchObject([
      { kind: "post_compaction", status: "queued" },
    ]);
    const retried = await turnWithCompaction(armed, compacted);
    expect(retried.requested).toMatchObject({ ok: true, compacted: true });
    expect(stagedPostCompactionDelegateCount(sessionKey)).toBe(0);
    expect(
      peekSystemEvents(queueKey).filter((event) => event.includes("Handoffs queued to start: 1.")),
    ).toHaveLength(1);
  });

  it("retains custody when release fails, then recovers on the next compaction", async () => {
    const armed = await arm();
    faults.custodyRead = new Error("custody store unavailable");
    const first = await turnWithCompaction(armed, compacted);
    expect(first.requested).toMatchObject({ ok: true, compacted: true });
    expect(stagedPostCompactionDelegateCount(sessionKey)).toBe(1);
    expect(faults.releaseWarn).toHaveBeenCalledOnce();
    faults.custodyRead = undefined;
    await turnWithCompaction(armed, compacted);
    expect(stagedPostCompactionDelegateCount(sessionKey)).toBe(0);
    expect(
      peekSystemEvents(queueKey).filter((event) => event.includes("Handoffs queued to start: 1.")),
    ).toHaveLength(1);
  });
});
