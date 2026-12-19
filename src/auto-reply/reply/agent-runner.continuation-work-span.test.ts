// Integration test pinning the runner-side `continuation.work` span emission
// contract.
//
// We install a recording tracer via `setContinuationTracer`, drive the
// runner with CONTINUE_WORK over multiple chain steps, and assert:
//   1. accepted WORK turn → exactly one `continuation.work` span, with
//      a UUID `chain.id` and clamped `chain.step.remaining`
//   2. the chain.id is stable across two consecutive accepted steps
//      (mint-at-0→1, reuse-for-step-2 contract)
//   3. crossing `maxChainLength` → cap-reject path → no new
//      `continuation.work` span emitted (rejected requests don't
//      advance the chain, so they MUST NOT emit `continuation.work`)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withContinuationOpts } from "../../agents/agent-tools.options.js";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import { abortEmbeddedAgentRun } from "../../agents/embedded-agent-runner/runs.js";
import { testing as embeddedRunTesting } from "../../agents/embedded-agent-runner/runs.test-support.js";
import { createOpenClawContinuationTools } from "../../agents/openclaw-tools.continuation.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_TURN } from "../../cron/scheduled-occurrence.test-support.js";
import {
  resetContinuationTracer,
  setContinuationTracer,
  type Span,
  type SpanAttributes,
  type SpanStatus,
  type StartSpanOptions,
  type Tracer,
} from "../../infra/continuation-tracer.js";
import { clearMemoryPluginState } from "../../plugins/memory-state.js";
import { testing as sessionControllerTesting } from "../../sessions/session-controller.test-support.js";
import { closeOpenClawAgentDatabasesForTestAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import {
  listCustodyRecordsForTest,
  useContinuationCustodyTestState,
} from "../continuation/custody/custody.test-support.js";
import { resetDelegateDispatchHedgesForTests } from "../continuation/delegate-dispatch.js";
import { enqueuePendingDelegate } from "../continuation/delegate-store.js";
import type { PendingContinuationWork } from "../continuation/work-flow-state.js";
import { enqueuePendingWorkReplacing } from "../continuation/work-replacement-store.js";
import type { TemplateContext } from "../templating.js";
import { isContinuationChainPatch } from "./agent-runner-entry.test-support.js";
import type { FollowupRun, QueueSettings } from "./queue.js";
import { createMockTypingController } from "./test-helpers.js";

const runEmbeddedAgentMock = vi.fn();
const runCliAgentMock = vi.fn();
const runWithModelFallbackMock = vi.fn();
const runtimeErrorMock = vi.fn();
const abortEmbeddedAgentRunMock = vi.fn();
const clearSessionQueuesMock = vi.fn();
const refreshQueuedFollowupSessionMock = vi.fn();
const compactState = vi.hoisted(() => ({
  compactEmbeddedAgentSessionMock: vi.fn(),
}));
const requestContinuationWakeMock = vi.hoisted(() => vi.fn());
const spawnSubagentDirectMock = vi.hoisted(() => vi.fn());
const detachedWork = vi.hoisted(() => ({ pending: [] as Promise<unknown>[] }));

// A fired hedge dispatches on detached Gateway work whose custody commands
// complete on the state worker, outside fake time. Track that work so a test
// can await the hedge's whole dispatch instead of polling for its effects.
vi.mock("../../process/gateway-work-admission.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../process/gateway-work-admission.js")>();
  return {
    ...actual,
    runWithGatewayDetachedWorkAdmission: <T>(
      run: () => Promise<T>,
      origin?: string,
      signal?: AbortSignal,
    ): Promise<T> => {
      const work = actual.runWithGatewayDetachedWorkAdmission(run, origin, signal);
      detachedWork.pending.push(work);
      return work;
    },
  };
});

async function settleDetachedWork(): Promise<void> {
  while (detachedWork.pending.length > 0) {
    await Promise.allSettled(detachedWork.pending.splice(0));
  }
}
const patchSessionEntryMock = vi.hoisted(() => vi.fn());
const updateSessionEntryMock = vi.hoisted(() => vi.fn());
const loadSessionEntryMock = vi.hoisted(() => vi.fn());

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

vi.mock("../../agents/live-model-switch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/live-model-switch.js")>();
  return {
    ...actual,
    consolidateLiveModelSwitchAfterRun: vi.fn(async () => {}),
  };
});

// mock-isolation: Embedded runs and compaction are scripted; abort still reaches the real run registry.
vi.mock("../../agents/embedded-agent.js", () => {
  return {
    runEmbeddedAgent: (params: unknown) => runEmbeddedAgentMock(params),
    compactEmbeddedAgentSession: (params: unknown) =>
      compactState.compactEmbeddedAgentSessionMock(params),
    queueEmbeddedAgentMessage: vi.fn().mockReturnValue(false),
    abortEmbeddedAgentRun: (sessionId: string) => {
      abortEmbeddedAgentRunMock(sessionId);
      return abortEmbeddedAgentRun(sessionId);
    },
  };
});

// mock-isolation: CLI agent runs are recorded without spawning a CLI process.
vi.mock("../../agents/cli-runner.js", () => ({
  runCliAgent: (...args: unknown[]) => runCliAgentMock(...args),
}));

// mock-isolation: Spawn requests are recorded without starting real subagent runs.
vi.mock("../../agents/subagents/spawn/subagent-spawn.js", () => ({
  SUBAGENT_SPAWN_MODES: ["run", "session"],
  SUBAGENT_SPAWN_SANDBOX_MODES: ["inherit", "require"],
  SUBAGENT_SPAWN_CONTEXT_MODES: ["isolated", "fork"],
  spawnSubagentDirect: (...args: unknown[]) => spawnSubagentDirectMock(...args),
}));

vi.mock("../../config/sessions/session-accessor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/sessions/session-accessor.js")>();
  return {
    ...actual,
    loadSessionEntry: (...args: Parameters<typeof actual.loadSessionEntry>) => {
      const implementation = loadSessionEntryMock.getMockImplementation();
      return implementation ? loadSessionEntryMock(...args) : actual.loadSessionEntry(...args);
    },
    patchSessionEntryCore: (...args: unknown[]) => patchSessionEntryMock(...args),
    // Final-delivery persistence now verifies the row it wrote, so this seam has
    // to behave like a real store instead of falling through to the unmocked one.
    updateSessionEntry: (...args: unknown[]) => updateSessionEntryMock(...args),
  };
});

vi.mock("../../config/sessions/session-accessor.sqlite-entry.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../config/sessions/session-accessor.sqlite-entry.js")>();
  const { createCurrentTestDatabaseEntry } = await import("./agent-runner-entry.test-support.js");
  const { projectSessionEntryPatch } =
    await import("../../config/sessions/session-entry-patch-operation.js");
  const loadCurrentEntry = (...args: unknown[]) => {
    const implementation = loadSessionEntryMock.getMockImplementation();
    const entry = implementation
      ? loadSessionEntryMock(...args)
      : { sessionId: "session", updatedAt: Date.now() };
    return createCurrentTestDatabaseEntry(entry);
  };
  return {
    ...actual,
    loadSessionEntryWithDatabase: loadCurrentEntry,
    // Final-delivery persistence moved to fixed operations (#167278); evaluate
    // them with the canonical reducer against the same in-memory row.
    applySessionEntryOperation: (
      scope: { sessionKey: string },
      operation: Parameters<typeof actual.applySessionEntryOperation>[1],
      options?: Parameters<typeof actual.applySessionEntryOperation>[2],
    ) =>
      updateSessionEntryMock(scope, (entry: SessionEntry) => {
        const next = projectSessionEntryPatch({
          existing: entry,
          writeBase: entry,
          sessionKey: scope.sessionKey,
          operation,
          replaceEntry: options?.replaceEntry,
          preserveActivity: options?.preserveActivity,
        });
        return next ? { ...next } : null;
      }),
    // Admission stays real: restart recovery acquires the session actor through its
    // database claim (#168607), and every store-backed turn here owns a real row.
  };
});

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
  requestContinuationWake: (...args: unknown[]) => requestContinuationWakeMock(...args),
}));

// mock-isolation: Keep the process-wide followup queue and drain registry outside runner cases.
vi.mock("./queue.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./queue.js")>()),
  enqueueFollowupRun: vi.fn(),
  scheduleFollowupDrain: vi.fn(),
  clearSessionQueues: (...args: unknown[]) => clearSessionQueuesMock(...args),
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

import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { runReplyAgent } from "./agent-runner-run.js";

type RunWithModelFallbackParams = {
  provider: string;
  model: string;
  runCandidate: (provider: string, model: string) => Promise<unknown>;
};

type RecordedSpan = {
  name: string;
  attributes: SpanAttributes;
  status: SpanStatus | undefined;
  ended: boolean;
};

function createRecordingTracer(): { tracer: Tracer; spans: RecordedSpan[] } {
  const spans: RecordedSpan[] = [];
  const tracer: Tracer = {
    startSpan(name: string, opts?: StartSpanOptions): Span {
      const rec: RecordedSpan = {
        name,
        attributes: { ...opts?.attributes },
        status: undefined,
        ended: false,
      };
      spans.push(rec);
      const span: Span = {
        setAttributes(attrs: SpanAttributes): void {
          Object.assign(rec.attributes, attrs);
        },
        setStatus(status: SpanStatus, _message?: string): void {
          rec.status = status;
        },
        recordException(_err: unknown): void {
          // not used by `continuation.work` accept path
        },
        end(): void {
          rec.ended = true;
        },
      };
      return span;
    },
  };
  return { tracer, spans };
}

let testStoreDir: string | undefined;

// Durable chain-state lands beside the store path; a per-test directory keeps
// runs hermetic instead of reusing agent databases left in the shared tmpdir.
function testStorePath(fileName: string): string {
  testStoreDir ??= fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-continuation-work-span-"));
  return path.join(testStoreDir, fileName);
}

useContinuationCustodyTestState();

beforeEach(() => {
  embeddedRunTesting.resetActiveEmbeddedRuns();
  sessionControllerTesting.resetSessionControllerForTest();
  runEmbeddedAgentMock.mockClear();
  runCliAgentMock.mockClear();
  runWithModelFallbackMock.mockClear();
  runtimeErrorMock.mockClear();
  abortEmbeddedAgentRunMock.mockClear();
  compactState.compactEmbeddedAgentSessionMock.mockReset();
  compactState.compactEmbeddedAgentSessionMock.mockResolvedValue({
    compacted: false,
    reason: "test-preflight-disabled",
  });
  clearSessionQueuesMock.mockReset();
  clearSessionQueuesMock.mockReturnValue({ followupCleared: 0, laneCleared: 0, keys: [] });
  refreshQueuedFollowupSessionMock.mockReset();
  refreshQueuedFollowupSessionMock.mockResolvedValue(undefined);
  loadCronStoreMock.mockClear();
  loadCronStoreMock.mockResolvedValue({ version: 1, jobs: [] });
  requestContinuationWakeMock.mockReset();
  spawnSubagentDirectMock.mockReset().mockResolvedValue({
    status: "accepted",
    childSessionKey: "agent:main:subagent:spawned",
    runId: "run-spawned",
  });
  patchSessionEntryMock
    .mockReset()
    .mockImplementation(
      async (
        _scope: unknown,
        update: (entry: SessionEntry) => Partial<SessionEntry> | null,
      ): Promise<SessionEntry | null> => {
        const entry = { sessionId: "session", updatedAt: Date.now() } satisfies SessionEntry;
        const patch = update(entry);
        return patch ? { ...entry, ...patch } : null;
      },
    );
  updateSessionEntryMock
    .mockReset()
    .mockImplementation(
      async (
        _scope: unknown,
        update: (entry: SessionEntry) => Partial<SessionEntry> | null,
      ): Promise<SessionEntry | null> => {
        const entry = { sessionId: "session", updatedAt: Date.now() } satisfies SessionEntry;
        const patch = update(entry);
        return patch ? { ...entry, ...patch } : null;
      },
    );
  loadSessionEntryMock.mockReset();
  runWithModelFallbackMock.mockImplementation(
    async ({ provider, model, runCandidate }: RunWithModelFallbackParams) => ({
      result: await runCandidate(provider, model),
      provider,
      model,
      attempts: [],
    }),
  );
});

afterEach(async () => {
  await settleDetachedWork();
  vi.useRealTimers();
  clearRuntimeConfigSnapshot();
  clearMemoryPluginState();
  sessionControllerTesting.resetSessionControllerForTest();
  embeddedRunTesting.resetActiveEmbeddedRuns();
  resetContinuationTracer();
  resetDelegateDispatchHedgesForTests();
  await closeOpenClawAgentDatabasesForTestAsync();
  if (testStoreDir) {
    fs.rmSync(testStoreDir, { recursive: true, force: true });
    testStoreDir = undefined;
  }
});

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createContinuationRun(params?: {
  sessionKey?: string;
  config?: Record<string, unknown>;
  sessionEntry?: SessionEntry;
}) {
  const sessionKey = params?.sessionKey ?? "continuation-work-span";
  const typing = createMockTypingController();
  const sessionCtx = {
    Provider: "discord",
    OriginatingTo: "channel:1",
    AccountId: "primary",
    MessageSid: "msg",
  } as unknown as TemplateContext;
  const resolvedQueue = { mode: "interrupt" } as unknown as QueueSettings;
  const sessionEntry =
    params?.sessionEntry ??
    ({
      sessionId: "session",
      updatedAt: Date.now(),
    } satisfies SessionEntry);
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
      config:
        params?.config ??
        ({
          agents: {
            defaults: {
              continuation: {
                enabled: true,
                minDelayMs: 0,
                maxDelayMs: 1_000,
                defaultDelayMs: 1_000,
                maxChainLength: 2,
              },
            },
          },
        } satisfies Record<string, unknown>),
      skillsSnapshot: {},
      provider: "anthropic",
      model: "claude",
      thinkingCatalog: [{ provider: "anthropic", id: "claude", input: ["text"] }],
      thinkLevel: "low",
      verboseLevel: "off",
      elevatedLevel: "off",
      bashElevated: {
        enabled: false,
        allowed: false,
        defaultLevel: "off",
      },
      timeoutMs: 1_000,
      blockReplyBreak: "message_end",
    },
  } as unknown as FollowupRun;

  return { sessionKey, sessionEntry, typing, sessionCtx, resolvedQueue, followupRun };
}

async function runWorkTurn(
  run: ReturnType<typeof createContinuationRun>,
  sessionStore: Record<string, SessionEntry>,
  _payloadText: string,
  isContinuationWake = false,
  storePath?: string,
): Promise<unknown> {
  setRuntimeConfigSnapshot(run.followupRun.run.config);
  if (storePath) {
    // Terminal accounting commits through the session actor, which owns the real row.
    await upsertSessionEntryCore({ storePath, sessionKey: run.sessionKey }, run.sessionEntry);
  }
  return runReplyAgent({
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
    ...(storePath ? { storePath } : {}),
    sessionKey: run.sessionKey,
    defaultModel: "anthropic/claude-opus-4-6",
    resolvedVerboseLevel: "off",
    isNewSession: false,
    blockStreamingEnabled: false,
    resolvedBlockStreamingBreak: "message_end",
    shouldInjectGroupIntro: false,
    typingMode: "instant",
    isContinuationWake,
  });
}

// Seed parked work through the real custody election path.
async function seedQueuedWork(work: PendingContinuationWork): Promise<PendingContinuationWork> {
  const result = await enqueuePendingWorkReplacing({
    work,
    summary: "seeded parked work",
    maxPendingWork: Number.MAX_SAFE_INTEGER,
    replaceParkedWork: false,
    expectedRunningFlowIds: [],
  });
  if (!result.applied) {
    throw new Error("expected seeded continuation work to be elected");
  }
  return result.work;
}

describe("runReplyAgent :: continuation.work span", () => {
  it("emits exactly one `continuation.work` span on accepted WORK with UUID chain.id and clamped chain.step.remaining", async () => {
    vi.useFakeTimers();
    const { tracer, spans } = createRecordingTracer();
    setContinuationTracer(tracer);

    const run = createContinuationRun({ sessionKey: "continuation-work-span-accept" });
    runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "Working on it\nCONTINUE_WORK:1" }],
      meta: { agentMeta: { usage: { input: 2, output: 3 } } },
    });
    await runWorkTurn(
      run,
      { [run.sessionKey]: run.sessionEntry },
      "Working on it\nCONTINUE_WORK:1",
    );

    const workSpans = spans.filter((s) => s.name === "continuation.work");
    expect(workSpans).toHaveLength(1);

    const span = workSpans[0];
    if (!span) {
      throw new Error("expected a recorded continuation.work span");
    }
    expect(span.status).toBe("OK");
    expect(span.ended).toBe(true);

    const attrs = span.attributes;
    expect(attrs["delay.ms"]).toBe(1_000);
    // maxChainLength=2, nextChainCount=1 → remaining=1 (clamped to ≥0)
    expect(attrs["chain.step.remaining"]).toBe(1);
    // chain.id minted by persistContinuationChainState on the 0→1
    // transition; emitter consumes the same id (no re-derivation)
    expect(typeof attrs["chain.id"]).toBe("string");
    expect(attrs["chain.id"] as string).toMatch(UUID_REGEX);
    expect(await listCustodyRecordsForTest({ ownerSessionKey: run.sessionKey })).toMatchObject([
      { status: "queued" },
    ]);
  });

  it("uses a hot-reloaded continuation enablement value at the next enforcement point", async () => {
    vi.useFakeTimers();
    const { tracer, spans } = createRecordingTracer();
    setContinuationTracer(tracer);

    const staleChainId = "00000000-0000-4000-8000-000000000001";
    const run = createContinuationRun({
      sessionKey: "continuation-work-hot-reload",
      sessionEntry: {
        sessionId: "session",
        updatedAt: Date.now(),
        continuationChainCount: 2,
        continuationChainStartedAt: 1,
        continuationChainTokens: 50,
        continuationChainId: staleChainId,
      },
      config: {
        agents: {
          defaults: {
            continuation: {
              enabled: false,
              minDelayMs: 0,
              maxDelayMs: 1_000,
              defaultDelayMs: 1_000,
              maxChainLength: 2,
            },
          },
        },
      },
    });
    runEmbeddedAgentMock.mockImplementationOnce(async () => {
      setRuntimeConfigSnapshot({
        ...run.followupRun.run.config,
        agents: {
          ...run.followupRun.run.config.agents,
          defaults: {
            ...run.followupRun.run.config.agents?.defaults,
            continuation: {
              ...run.followupRun.run.config.agents?.defaults?.continuation,
              enabled: true,
            },
          },
        },
      });
      return {
        payloads: [{ text: "Working on it\nCONTINUE_WORK:1" }],
        meta: { agentMeta: { usage: { input: 2, output: 3 } } },
      };
    });

    await runWorkTurn(
      run,
      { [run.sessionKey]: run.sessionEntry },
      "Working on it\nCONTINUE_WORK:1",
    );

    expect(spans.filter((span) => span.name === "continuation.work")).toHaveLength(1);
    expect(run.sessionEntry.continuationChainCount).toBe(1);
    expect(run.sessionEntry.continuationChainId).not.toBe(staleChainId);
  });

  it("does not arm continue_work after enablement is disabled at the scheduling seam", async () => {
    vi.useFakeTimers();
    const { tracer, spans } = createRecordingTracer();
    setContinuationTracer(tracer);

    const run = createContinuationRun({
      sessionKey: "continuation-work-disabled-before-schedule",
    });
    runEmbeddedAgentMock.mockImplementationOnce(async () => {
      const continuation = run.followupRun.run.config.agents?.defaults?.continuation;
      if (!continuation) {
        throw new Error("expected continuation config");
      }
      let enabledReads = 0;
      Object.defineProperty(continuation, "enabled", {
        configurable: true,
        get: () => {
          enabledReads += 1;
          if (enabledReads === 2) {
            queueMicrotask(() => {
              setRuntimeConfigSnapshot({
                ...run.followupRun.run.config,
                agents: {
                  ...run.followupRun.run.config.agents,
                  defaults: {
                    ...run.followupRun.run.config.agents?.defaults,
                    continuation: {
                      ...continuation,
                      enabled: false,
                    },
                  },
                },
              });
            });
          }
          return true;
        },
      });
      return {
        payloads: [{ text: "Working on it\nCONTINUE_WORK:1" }],
        meta: { agentMeta: { usage: { input: 2, output: 3 } } },
      };
    });

    await runWorkTurn(
      run,
      { [run.sessionKey]: run.sessionEntry },
      "Working on it\nCONTINUE_WORK:1",
    );

    expect(spans.filter((span) => span.name === "continuation.work")).toHaveLength(0);
    expect(await listCustodyRecordsForTest({ ownerSessionKey: run.sessionKey })).toHaveLength(0);
    expect(run.sessionEntry.continuationChainCount).toBeUndefined();
  });

  it("does not arm continue_work when durable chain-state reservation fails", async () => {
    vi.useFakeTimers();
    const { tracer, spans } = createRecordingTracer();
    setContinuationTracer(tracer);

    const run = createContinuationRun({
      sessionKey: "continuation-work-persistence-failure",
    });
    loadSessionEntryMock.mockReturnValue(run.sessionEntry);
    let continuationPersistenceCalls = 0;
    patchSessionEntryMock.mockImplementation(
      async (
        _scope: unknown,
        update: (entry: SessionEntry) => Partial<SessionEntry> | null,
      ): Promise<SessionEntry | null> => {
        const patch = update(run.sessionEntry);
        if (isContinuationChainPatch(patch)) {
          continuationPersistenceCalls += 1;
          throw new Error("session database unavailable");
        }
        return patch ? { ...run.sessionEntry, ...patch } : null;
      },
    );
    runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "Working on it\nCONTINUE_WORK:1" }],
      meta: { agentMeta: { usage: { input: 2, output: 3 } } },
    });
    const sessionStore = { [run.sessionKey]: run.sessionEntry };

    await runWorkTurn(
      run,
      sessionStore,
      "Working on it\nCONTINUE_WORK:1",
      false,
      testStorePath("openclaw-continuation-work-persistence-failure.json"),
    );

    expect(continuationPersistenceCalls).toBe(1);
    expect(spans.filter((span) => span.name === "continuation.work")).toHaveLength(0);
    expect(await listCustodyRecordsForTest({ ownerSessionKey: run.sessionKey })).toHaveLength(0);
    expect(run.sessionEntry.continuationChainCount).toBeUndefined();
  });

  it("rolls back the reservation when continuation is disabled during persistence", async () => {
    vi.useFakeTimers();
    const { tracer, spans } = createRecordingTracer();
    setContinuationTracer(tracer);

    const run = createContinuationRun({
      sessionKey: "continuation-work-disabled-during-reservation",
    });
    loadSessionEntryMock.mockReturnValue(run.sessionEntry);
    let persistedEntry = run.sessionEntry;
    let continuationPersistenceCalls = 0;
    patchSessionEntryMock.mockImplementation(
      async (
        _scope: unknown,
        update: (entry: SessionEntry) => Partial<SessionEntry> | null,
      ): Promise<SessionEntry | null> => {
        const patch = update(persistedEntry);
        if (isContinuationChainPatch(patch)) {
          continuationPersistenceCalls += 1;
        }
        if (continuationPersistenceCalls === 1 && isContinuationChainPatch(patch)) {
          setRuntimeConfigSnapshot({
            ...run.followupRun.run.config,
            agents: {
              ...run.followupRun.run.config.agents,
              defaults: {
                ...run.followupRun.run.config.agents?.defaults,
                continuation: {
                  ...run.followupRun.run.config.agents?.defaults?.continuation,
                  enabled: false,
                },
              },
            },
          });
        }
        if (!patch) {
          return null;
        }
        persistedEntry = { ...persistedEntry, ...patch };
        return persistedEntry;
      },
    );
    runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "Working on it\nCONTINUE_WORK:1" }],
      meta: { agentMeta: { usage: { input: 2, output: 3 } } },
    });
    const sessionStore = { [run.sessionKey]: run.sessionEntry };

    await runWorkTurn(
      run,
      sessionStore,
      "Working on it\nCONTINUE_WORK:1",
      false,
      testStorePath("openclaw-continuation-work-disable-reservation.json"),
    );

    expect(continuationPersistenceCalls).toBe(2);
    expect(spans.filter((span) => span.name === "continuation.work")).toHaveLength(0);
    expect(await listCustodyRecordsForTest({ ownerSessionKey: run.sessionKey })).toHaveLength(0);
    const storedEntry = sessionStore[run.sessionKey];
    expect(storedEntry).toBeDefined();
    if (!storedEntry) {
      throw new Error("expected persisted session entry");
    }
    expect(storedEntry.continuationChainCount).toBe(0);
    expect(storedEntry.continuationChainTokens).toBe(0);
    expect(storedEntry.continuationChainId).toBeUndefined();
  });

  it("uses hot-reloaded continuation limits after durable reservation", async () => {
    vi.useFakeTimers();
    const run = createContinuationRun({
      sessionKey: "continuation-work-limits-reloaded-after-reservation",
    });
    loadSessionEntryMock.mockReturnValue(run.sessionEntry);
    let persistedEntry = run.sessionEntry;
    let continuationPersistenceCalls = 0;
    patchSessionEntryMock.mockImplementation(
      async (
        _scope: unknown,
        update: (entry: SessionEntry) => Partial<SessionEntry> | null,
      ): Promise<SessionEntry | null> => {
        const patch = update(persistedEntry);
        if (isContinuationChainPatch(patch)) {
          continuationPersistenceCalls += 1;
        }
        if (continuationPersistenceCalls === 1 && isContinuationChainPatch(patch)) {
          setRuntimeConfigSnapshot({
            ...run.followupRun.run.config,
            agents: {
              ...run.followupRun.run.config.agents,
              defaults: {
                ...run.followupRun.run.config.agents?.defaults,
                continuation: {
                  ...run.followupRun.run.config.agents?.defaults?.continuation,
                  maxChainLength: 1,
                },
              },
            },
          });
        }
        if (!patch) {
          return null;
        }
        persistedEntry = { ...persistedEntry, ...patch };
        return persistedEntry;
      },
    );
    runEmbeddedAgentMock.mockImplementationOnce(async (args: unknown) => {
      const options = args as {
        continueWorkOpts?: {
          requestContinuation?: (request: { reason: string; delaySeconds: number }) => void;
        };
      };
      options.continueWorkOpts?.requestContinuation?.({
        reason: "first reserved election",
        delaySeconds: 1,
      });
      options.continueWorkOpts?.requestContinuation?.({
        reason: "second election rejected by live limit",
        delaySeconds: 1,
      });
      return {
        payloads: [{ text: "Working on it" }],
        meta: { agentMeta: { usage: { input: 2, output: 3 } } },
      };
    });
    const sessionStore = { [run.sessionKey]: run.sessionEntry };

    await runWorkTurn(
      run,
      sessionStore,
      "Working on it",
      false,
      testStorePath("openclaw-continuation-work-live-limits.json"),
    );

    expect(continuationPersistenceCalls).toBe(2);
    expect(await listCustodyRecordsForTest({ ownerSessionKey: run.sessionKey })).toHaveLength(1);
    expect(sessionStore[run.sessionKey]?.continuationChainCount).toBe(1);
  });

  it("does not schedule beyond the durable reservation when the live chain limit increases", async () => {
    vi.useFakeTimers();
    const run = createContinuationRun({
      sessionKey: "continuation-work-limit-increased-after-reservation",
      config: {
        agents: {
          defaults: {
            continuation: {
              enabled: true,
              minDelayMs: 0,
              maxDelayMs: 1_000,
              defaultDelayMs: 1_000,
              maxChainLength: 1,
            },
          },
        },
      },
    });
    loadSessionEntryMock.mockReturnValue(run.sessionEntry);
    let persistedEntry = run.sessionEntry;
    let continuationPersistenceCalls = 0;
    patchSessionEntryMock.mockImplementation(
      async (
        _scope: unknown,
        update: (entry: SessionEntry) => Partial<SessionEntry> | null,
      ): Promise<SessionEntry | null> => {
        const patch = update(persistedEntry);
        const continuationPatch = isContinuationChainPatch(patch);
        if (continuationPatch) {
          continuationPersistenceCalls += 1;
        }
        if (continuationPersistenceCalls === 2 && continuationPatch) {
          throw new Error("session database unavailable during reconciliation");
        }
        if (continuationPersistenceCalls === 1 && continuationPatch) {
          setRuntimeConfigSnapshot({
            ...run.followupRun.run.config,
            agents: {
              ...run.followupRun.run.config.agents,
              defaults: {
                ...run.followupRun.run.config.agents?.defaults,
                continuation: {
                  ...run.followupRun.run.config.agents?.defaults?.continuation,
                  maxChainLength: 2,
                },
              },
            },
          });
        }
        if (!patch) {
          return null;
        }
        persistedEntry = { ...persistedEntry, ...patch };
        return persistedEntry;
      },
    );
    runEmbeddedAgentMock.mockImplementationOnce(async (args: unknown) => {
      const options = args as {
        continueWorkOpts?: {
          requestContinuation?: (request: { reason: string; delaySeconds: number }) => void;
        };
      };
      options.continueWorkOpts?.requestContinuation?.({
        reason: "durably reserved election",
        delaySeconds: 1,
      });
      options.continueWorkOpts?.requestContinuation?.({
        reason: "election beyond durable reservation",
        delaySeconds: 1,
      });
      return {
        payloads: [{ text: "Working on it" }],
        meta: { agentMeta: { usage: { input: 2, output: 3 } } },
      };
    });
    const sessionStore = { [run.sessionKey]: run.sessionEntry };

    await runWorkTurn(
      run,
      sessionStore,
      "Working on it",
      false,
      testStorePath("openclaw-continuation-work-live-limit-increase.json"),
    );

    expect(continuationPersistenceCalls).toBe(2);
    expect(await listCustodyRecordsForTest({ ownerSessionKey: run.sessionKey })).toHaveLength(1);
    expect(persistedEntry.continuationChainCount).toBe(1);
    expect(sessionStore[run.sessionKey]?.continuationChainCount).toBe(1);
  });

  it("preserves parked work when concurrency leaves no newly reserved scheduling slots", async () => {
    vi.useFakeTimers();
    const chainId = "00000000-0000-4000-8000-000000000011";
    const run = createContinuationRun({
      sessionKey: "continuation-work-zero-new-reservation",
      config: {
        agents: {
          defaults: {
            continuation: {
              enabled: true,
              minDelayMs: 0,
              maxDelayMs: 1_000,
              defaultDelayMs: 1_000,
              maxChainLength: 1,
            },
          },
        },
      },
    });
    const existingWork = await seedQueuedWork({
      sessionKey: run.sessionKey,
      hop: 1,
      delayMs: 1_000,
      electedAt: Date.now(),
      dueAt: Date.now() + 1_000,
      maxChainLength: 1,
      chainStartedAt: 1,
      accumulatedChainTokens: 0,
      reason: "preserve existing parked work",
      chainId,
      anchorPending: true,
      idleRetry: {
        trigger: "reply-run-ended",
        reasonCategory: "follow-up-work",
        armedAt: Date.now(),
      },
    });
    if (!existingWork?.flowId) {
      throw new Error("expected existing parked continuation work");
    }
    loadSessionEntryMock.mockReturnValue(run.sessionEntry);
    let continuationPersistenceCalls = 0;
    let persistedEntry: SessionEntry = {
      sessionId: "session",
      updatedAt: Date.now(),
      continuationChainCount: 1,
      continuationChainStartedAt: 1,
      continuationChainTokens: 0,
      continuationChainId: chainId,
    };
    patchSessionEntryMock.mockImplementation(
      async (
        _scope: unknown,
        update: (entry: SessionEntry) => Partial<SessionEntry> | null,
      ): Promise<SessionEntry | null> => {
        const patch = update(persistedEntry);
        if (isContinuationChainPatch(patch)) {
          continuationPersistenceCalls += 1;
        }
        if (!patch) {
          return null;
        }
        persistedEntry = { ...persistedEntry, ...patch };
        return persistedEntry;
      },
    );
    runEmbeddedAgentMock.mockImplementationOnce(async (args: unknown) => {
      const options = args as {
        continueWorkOpts?: {
          requestContinuation?: (request: { reason: string; delaySeconds: number }) => void;
        };
      };
      options.continueWorkOpts?.requestContinuation?.({
        reason: "concurrently capped election",
        delaySeconds: 1,
      });
      return {
        payloads: [{ text: "Working on it" }],
        meta: { agentMeta: { usage: { input: 2, output: 3 } } },
      };
    });

    await runWorkTurn(
      run,
      { [run.sessionKey]: run.sessionEntry },
      "Working on it",
      false,
      testStorePath("openclaw-continuation-work-zero-new-reservation.json"),
    );

    expect(continuationPersistenceCalls).toBe(2);
    expect(await listCustodyRecordsForTest({ ownerSessionKey: run.sessionKey })).toMatchObject([
      { recordId: existingWork.flowId, kind: "work", status: "queued" },
    ]);
    expect(persistedEntry.continuationChainCount).toBe(1);
    expect(persistedEntry.continuationChainTokens).toBe(0);
  });

  it("keeps hedge-fired delegates recoverable when chain-state persistence fails", async () => {
    vi.useFakeTimers();
    const run = createContinuationRun({
      sessionKey: "continuation-delegate-hedge-persistence-failure",
    });
    loadSessionEntryMock.mockReturnValue(run.sessionEntry);
    let continuationPersistenceCalls = 0;
    patchSessionEntryMock.mockImplementation(
      async (
        _scope: unknown,
        update: (entry: SessionEntry) => Partial<SessionEntry> | null,
      ): Promise<SessionEntry | null> => {
        const patch = update(run.sessionEntry);
        if (isContinuationChainPatch(patch)) {
          continuationPersistenceCalls += 1;
          throw new Error("session database unavailable");
        }
        return patch ? { ...run.sessionEntry, ...patch } : null;
      },
    );
    runEmbeddedAgentMock.mockImplementationOnce(async () => {
      await enqueuePendingDelegate(run.sessionKey, {
        task: "persist before terminalizing this delayed delegate",
        delayMs: 1_000,
      });
      return {
        payloads: [{ text: "Working on it" }],
        meta: { agentMeta: { usage: { input: 2, output: 3 } } },
      };
    });

    await runWorkTurn(
      run,
      { [run.sessionKey]: run.sessionEntry },
      "Working on it",
      false,
      testStorePath("openclaw-continuation-delegate-hedge-persist.json"),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await settleDetachedWork();

    expect(spawnSubagentDirectMock).toHaveBeenCalledTimes(1);
    expect(continuationPersistenceCalls).toBe(1);
    expect(await listCustodyRecordsForTest({ ownerSessionKey: run.sessionKey })).toMatchObject([
      { status: "running" },
    ]);
  });
});

describe("runReplyAgent :: scheduled turn in a shared session", () => {
  // A session:<key> job (the room heartbeat) runs as a reply turn of that room: the tools its run
  // parameters build hand their elections to the room's work scheduler and delegate queue.
  it("schedules the elected work and queues the delegate under the room session", async () => {
    vi.useFakeTimers();
    const run = createContinuationRun({ sessionKey: "agent:main:discord:channel:room" });
    run.followupRun.run.scheduledAutomation = {
      ...TEST_SCHEDULED_TURN,
      job: makeCronJob({ sessionTarget: `session:${run.sessionKey}`, wakeMode: "now" }),
    };
    let toolNames: string[] | undefined;
    const toolResults: unknown[] = [];
    runEmbeddedAgentMock.mockImplementationOnce(
      async (runParams: RunEmbeddedAgentInternalParams) => {
        expect(runParams).toMatchObject({ trigger: "cron", jobId: expect.any(String) });
        const gate = {
          trigger: runParams.trigger,
          jobId: runParams.jobId,
          disableContinuationTools: runParams.disableContinuationTools,
          drainsContinuationDelegateQueue: runParams.drainsContinuationDelegateQueue,
          continueWorkOpts: runParams.continueWorkOpts,
          requestCompactionOpts: runParams.requestCompactionOpts,
        };
        const tools = createOpenClawContinuationTools(
          withContinuationOpts(gate, {
            config: runParams.config,
            agentSessionKey: runParams.sessionKey,
            sessionId: runParams.sessionId,
            runId: runParams.runId,
          }),
        );
        toolNames = tools.map((tool) => tool.name);
        for (const [name, params] of [
          ["continue_work", { reason: "next heartbeat step", delaySeconds: 1 }],
          ["continue_delegate", { task: "read the room's open thread", delaySeconds: 1 }],
        ] as const) {
          const tool = tools.find((candidate) => candidate.name === name);
          if (tool) {
            toolResults.push((await tool.execute(`call-${name}`, params)).details);
          }
        }
        return {
          payloads: [{ text: "Heartbeat done" }],
          meta: { agentMeta: { usage: { input: 2, output: 3 } } },
        };
      },
    );

    await runWorkTurn(
      run,
      { [run.sessionKey]: run.sessionEntry },
      "Heartbeat done",
      false,
      testStorePath("openclaw-continuation-scheduled-shared-session.json"),
    );

    const records = await listCustodyRecordsForTest();
    expect(
      records
        .map(({ kind, ownerSessionKey, status }) => ({ kind, ownerSessionKey, status }))
        .toSorted((a, b) => a.kind.localeCompare(b.kind)),
    ).toEqual([
      { kind: "delegate", ownerSessionKey: run.sessionKey, status: "queued" },
      { kind: "work", ownerSessionKey: run.sessionKey, status: "queued" },
    ]);
    expect(toolNames).toEqual(["continue_work", "continue_delegate", "request_compaction"]);
    expect(toolResults).toMatchObject([{ status: "scheduled" }, { status: "scheduled" }]);
    expect(spawnSubagentDirectMock).not.toHaveBeenCalled();
  });
});
