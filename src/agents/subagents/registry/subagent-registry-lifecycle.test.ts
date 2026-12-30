import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../../../test/helpers/promise.js";
import { getRuntimeConfig } from "../../../config/config.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../../config/io.js";
import * as sessionAccessor from "../../../config/sessions/session-accessor.js";
import {
  resolvePhysicalSessionStorePath,
  resolveSessionStorePathForScope,
} from "../../../config/sessions/session-store-path.js";
import {
  runWithOwnedSessionTranscriptWrite,
  withOwnedSessionTranscriptWrites,
} from "../../../config/sessions/transcript-write-context.js";
import { LegacyContextEngine } from "../../../context-engine/legacy.js";
import {
  listContextEngineQuarantines,
  registerContextEngineInRegistry,
} from "../../../context-engine/registry.js";
import * as engineTest from "../../../context-engine/registry.test-support.js";
import type { CallGatewayOptions } from "../../../gateway/call.js";
import * as sessionsDelete from "../../../gateway/server-methods/sessions-delete.js";
import { createContext as createGatewayContext } from "../../../gateway/server-plugin-in-process-dispatch.test-support.js";
import {
  claimAgentRunDelegatedAuthority,
  clearAgentRunContext,
  registerAgentRunContext,
  releaseAgentRunDelegatedAuthority,
} from "../../../infra/agent-run-registry.js";
import { SqliteWorkerError } from "../../../infra/sqlite-worker-contract.js";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";
import { PluginRegistryInspectionResources } from "../../../plugins/registry-inspection-resources.js";
import { retireInspectionInstances } from "../../../plugins/registry-inspection.test-support.js";
import { bindGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import {
  getActiveGatewayRootWorkCount,
  getActiveGatewayRootWorkHolders,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
  runWithGatewayIndependentRootWorkAdmission,
  tryBeginGatewayRootWorkAdmission,
  tryBeginGatewaySuspendAdmission,
} from "../../../process/gateway-work-admission.js";
import {
  AsyncWorkScope,
  getAsyncWorkSignal,
  trackAsyncWork,
} from "../../../shared/async-work-scope.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { getOpenClawStateWorkerOwner } from "../../../state/openclaw-state-worker-owner.js";
import { expectLiveObjects } from "../../../test-utils/retention.js";
import { createTestAdmittedRunContext } from "../../admitted-run-context.test-support.js";
import {
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
} from "../../cron-creator-authority-context.js";
import { createEnteredGate } from "../../entered-gate.test-support.js";
import { loadAgentRuntimePluginRegistryHandle } from "../../runtime-plugins.js";
import { createRequesterTranscriptWriter } from "../../test-helpers/requester-transcript-writer.test-support.js";
import { withGatewayToolCallerIdentity } from "../../tools/gateway-caller-context.js";
import { createStructuredOutputTool } from "../../tools/structured-output-tool.js";
import * as announceSources from "../announce/subagent-announce-controller-source.js";
import * as deliveryRuntime from "../announce/subagent-announce-delivery.runtime.js";
import { readSubagentRunAnnounceResultUsing } from "../announce/subagent-announce-result.js";
import {
  captureRequesterContinuationCaller,
  consumeRequesterCronAuthorityAdmission,
  revokeRequesterCronAuthority,
} from "../requester-cron-authority.js";
import { SUBAGENT_KILL_TASK_ERROR } from "./subagent-control.types.js";
import { loadPendingFinalDeliveryPayload } from "./subagent-delivery-state.js";
import {
  SUBAGENT_ENDED_REASON_COMPLETE,
  SUBAGENT_ENDED_REASON_ERROR,
  SUBAGENT_ENDED_REASON_KILLED,
} from "./subagent-lifecycle-events.js";
import { createSubagentRegistryCompletionRuntime } from "./subagent-registry-completion-runtime.js";
import { resolveSubagentKillTargetState } from "./subagent-registry-completion.js";
import { createSubagentRegistryContextCleanup } from "./subagent-registry-context-cleanup.js";
import { registerRequesterDatabaseAdmissionTests } from "./subagent-registry-lifecycle-admission.test-support.js";
import {
  registerCleanupBurstAuthorityTest,
  registerDroppedQueuedCleanupTest,
  registerDetachedCleanupAuthorityTest,
  registerDeliveryRetryOwnerTests,
  registerDirectSessionCleanupAuthorityTests,
} from "./subagent-registry-lifecycle-cleanup.test-support.js";
import {
  mockHistoryCompletionSettlementOwner,
  makeSubagentCompletion,
  makeKilledSubagentCompletion,
  registerPrivateCompletionSettlementTests,
  registerRequesterSettleRetirementTests,
  registerNativeCompletionAuthorityTest,
} from "./subagent-registry-lifecycle-completion.test-support.js";
import {
  createLifecycleControllerFixture,
  createRunEntry,
  readLifecycleRun,
  mutateLifecycleRun,
  type LifecycleFixtureWrite,
  type RunEntryOverrides,
} from "./subagent-registry-lifecycle-controller.test-support.js";
import {
  buildExpectedAnnounceIdempotencyKey,
  registerDeliveryMirrorCases,
} from "./subagent-registry-lifecycle-delivery-mirror.test-support.js";
import { registerLifecycleDeliveryReceiptCases } from "./subagent-registry-lifecycle-delivery.test-support.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";
import {
  SubagentLifecycleController,
  type SubagentLifecycleOptions,
} from "./subagent-registry-lifecycle.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { publishSubagentRunChanges } from "./subagent-registry-publication.js";
import { getLatestLiveSubagentRunByChildSessionKey } from "./subagent-registry-read.js";
import { settleRequesterTurnAfterSessionSpawns } from "./subagent-registry-requester-yield.js";
import {
  createRequesterInitialTransferFixture,
  markRequesterTurnYieldedWithAuthority,
} from "./subagent-registry-requester-yield.test-support.js";
import { markSubagentRunPausedAfterYield } from "./subagent-registry-run-pause.js";
import { loadSubagentRegistryFromSqlite } from "./subagent-registry-state.fixture.test-support.js";
import { registerTerminalStateSignalAuthorityTests } from "./subagent-registry-terminal-state.test-support.js";
import { observeRootWork } from "./subagent-registry.browser-cleanup.test-support.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { holdLiveRequesterTurns } from "./subagent-requester-turn-liveness.test-support.js";
import {
  copySubagentRunRuntimeOwner,
  getSubagentRunRuntimeKey,
} from "./subagent-run-generation.js";
import { shouldSuppressSubagentSessionEffects } from "./subagent-session-effects-policy.js";

type LifecycleControllerParams = SubagentLifecycleOptions;
type LifecycleController = SubagentLifecycleController;
type RequesterSettleWakeParams = Parameters<
  LifecycleControllerParams["maybeWakeRequesterAfterAllChildrenSettled"]
>[0];
type SubagentCompletionParams = Parameters<LifecycleController["completeSubagentRun"]>[0];
type AnnounceFlowOutcome = Awaited<
  ReturnType<LifecycleControllerParams["runSubagentAnnounceFlow"]>
>;

vi.mock("../../../config/config.js", { spy: true });
vi.mock("../../../context-engine/init.js", () => ({ ensureContextEnginesInitialized: vi.fn() }));
// mock-isolation: Lifecycle fixtures supply their own registries without loading installed plugins.
vi.mock("../../runtime-plugins.js", () => import("../../runtime-plugins.test-support.js"));

beforeEach(() => {
  setRuntimeConfigSnapshot({});
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
});

function seedResidentLifecycleRun(entry: SubagentRunRecord) {
  const previous = subagentRuns.get(entry.runId);
  subagentRuns.set(entry.runId, entry);
  return () => {
    if (previous) {
      subagentRuns.set(entry.runId, previous);
    } else {
      subagentRuns.delete(entry.runId);
    }
  };
}

function createPendingYieldedHandoffRun() {
  return createRunEntry({
    endedAt: 4_000,
    expectsCompletionMessage: true,
    requesterSettleWake: {
      status: "pending",
      attemptCount: 0,
      requesterYieldBatch: true,
      rearmGeneration: 1,
    },
  });
}

describe("subagent session-effect ownership", () => {
  it("does not suppress session effects solely for an ordinary run generation", () => {
    const entry = createRunEntry({
      execution: {
        status: "terminal",
        endedAt: 4_000,
        lifecycleGeneration: "retired-generation",
      },
    });

    expect(shouldSuppressSubagentSessionEffects(entry)).toBe(false);
  });
});

function waitForLifecycleState<T>(assertion: () => T | Promise<T>): Promise<T> {
  return vi.waitFor(assertion, { interval: 1 });
}

const completionDeliveryMocks = vi.hoisted(() => ({
  settleSubagentCompletionInHistory: vi.fn(),
  mutateRequesterCompletionBatch: vi.fn(),
  ownersByEntry: new Map<object, Pick<SubagentLifecycleOptions, "runs">>(),
}));

const gatewayMocks = vi.hoisted(() => ({
  callGateway: vi.fn(async (_opts: CallGatewayOptions) => ({})),
}));

const helperMocks = vi.hoisted(() => ({
  persistSubagentSessionTiming: vi.fn(async () => {}),
  safeRemoveAttachmentsDir: vi.fn(async () => {}),
}));

const runtimeMocks = vi.hoisted(() => ({
  log: vi.fn(),
}));

const lifecycleEventMocks = vi.hoisted(() => ({
  emitSessionLifecycleEvent: vi.fn(),
}));

const browserLifecycleCleanupMocks = vi.hoisted(() => ({
  cleanupBrowserSessionsForLifecycleEnd: vi.fn<
    typeof import("../../../browser-lifecycle-cleanup.js").cleanupBrowserSessionsForLifecycleEnd
  >(async () => {}),
}));

const bundleMcpRuntimeMocks = vi.hoisted(() => ({
  retireSessionMcpRuntimeForSessionKey: vi.fn(async () => true),
}));

const internalSessionEffectsMocks = vi.hoisted(() => ({
  removeInternalSessionEffectsSession: vi.fn(async () => {}),
}));

vi.mock("../completion/subagent-completion-admission.store.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../completion/subagent-completion-admission.store.js")
  >()),
  settleSubagentCompletionInHistory: completionDeliveryMocks.settleSubagentCompletionInHistory,
  mutateRequesterCompletionBatch: completionDeliveryMocks.mutateRequesterCompletionBatch,
}));

vi.mock("../../../sessions/session-lifecycle-events.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../sessions/session-lifecycle-events.js")>()),
  emitSessionLifecycleEvent: lifecycleEventMocks.emitSessionLifecycleEvent,
}));

vi.mock("../../../browser-lifecycle-cleanup.js", () => ({
  cleanupBrowserSessionsForLifecycleEnd:
    browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd,
}));

// mock-isolation: Keep process-wide MCP runtime ownership outside lifecycle fixtures.
vi.mock("../../agent-bundle-mcp-tools.js", () => ({
  retireSessionMcpRuntime: bundleMcpRuntimeMocks.retireSessionMcpRuntimeForSessionKey,
}));

vi.mock("../../internal-session-effects.js", () => ({
  removeInternalSessionEffectsSession:
    internalSessionEffectsMocks.removeInternalSessionEffectsSession,
}));

vi.mock("../../../runtime.js", () => ({
  defaultRuntime: {
    log: runtimeMocks.log,
  },
}));

// mock-isolation: Lifecycle cases decide each announce outcome without running real delivery.
vi.mock("../announce/subagent-announce.js", () => ({
  captureSubagentCompletionReply: vi.fn(async () => undefined),
  runSubagentAnnounceFlow: vi.fn(async () => "undelivered" as const),
}));

// mock-isolation: Lifecycle cases control retry timing, persistence, and attachment cleanup without touching real session files.
vi.mock("./subagent-registry-helpers.js", () => ({
  ANNOUNCE_COMPLETION_HARD_EXPIRY_MS: 30 * 60_000,
  FROZEN_RESULT_TEXT_MAX_BYTES: 100 * 1024,
  GATEWAY_ADMISSION_RETRY_DELAY_MS: 1_000,
  MIN_ANNOUNCE_RETRY_DELAY_MS: 1_000,
  PROVISIONAL_KILL_RECONCILIATION_MS: 5 * 60_000,
  SESSION_DELIVERY_DEADLINE_MS: 30 * 60_000,
  capFrozenResultText: (text: string) => text.trim(),
  persistSubagentSessionTiming: helperMocks.persistSubagentSessionTiming,
  resolveAnnounceRetryDelayMs: (retryCount: number) =>
    Math.min(1_000 * 2 ** Math.max(0, retryCount - 1), 8_000),
  safeRemoveAttachmentsDir: helperMocks.safeRemoveAttachmentsDir,
  shouldRemoveSubagentAttachments: (entry: SubagentRunRecord, cleanup = entry.cleanup) =>
    cleanup === "delete" || !entry.retainAttachmentsOnKeep,
  updateSubagentArchiveAtMs: () => false,
}));

type RunModeCleanupEntryOverrides = Omit<RunEntryOverrides, "execution"> & {
  execution?: Partial<SubagentRunRecord["execution"]>;
};

describe("pending final delivery payload", () => {
  it("uses the authoritative completion reply after a retry payload was captured", () => {
    const staleTerminalReply = { disposition: "visible", text: "child result" } as const;
    const completionTerminalReply = {
      disposition: "visible",
      text: "child result",
      modelRouteChange: "Model route changed: requested/model → actual/model.",
    } as const;
    const entry = createRunEntry({
      delivery: {
        status: "pending",
        payload: {
          requesterSessionKey: "agent:main:main",
          requesterDisplayKey: "main",
          childSessionKey: "agent:main:subagent:child",
          childRunId: "run-1",
          task: "finish the task",
          terminalReply: staleTerminalReply,
        },
      },
      completion: { required: true, terminalReply: completionTerminalReply },
    });

    expect(loadPendingFinalDeliveryPayload(entry).terminalReply).toEqual(completionTerminalReply);
  });
});

function makeProvisionalKilledRunEntry(overrides: RunEntryOverrides = {}): SubagentRunRecord {
  return createRunEntry({
    endedAt: 4_000,
    endedReason: SUBAGENT_ENDED_REASON_KILLED,
    outcome: { status: "error", error: "agent run aborted" },
    suppressAnnounceReason: "killed",
    killReconciliation: { killedAt: 4_000 },
    cleanupHandled: true,
    cleanupCompletedAt: 4_000,
    ...overrides,
  });
}

function makeRunModeCleanupEntry(
  transcriptSessionId: string,
  overrides: RunModeCleanupEntryOverrides = {},
): SubagentRunRecord {
  const { execution, ...recordOverrides } = overrides;
  const sessionKeySuffix = transcriptSessionId.replace(/^internal-/u, "");
  return createRunEntry({
    cleanup: "delete",
    spawnMode: "run",
    ...recordOverrides,
    execution: {
      status: "terminal",
      endedAt: 4_000,
      transcriptTarget: {
        agentId: "main",
        sessionId: transcriptSessionId,
        sessionKey: `agent:main:internal:${sessionKeySuffix}`,
        storePath: "/tmp/openclaw-agent.sqlite",
      },
      ...execution,
    },
  });
}

function createLifecycleController(params: Parameters<typeof createLifecycleControllerFixture>[0]) {
  return createLifecycleControllerFixture(params, {
    callGateway: async <T = Record<string, unknown>>(opts: CallGatewayOptions): Promise<T> =>
      (await gatewayMocks.callGateway(opts)) as T,
    cleanupBrowserSessionsForLifecycleEnd:
      browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd,
    ownersByEntry: completionDeliveryMocks.ownersByEntry,
  });
}

function completeRun(
  controller: LifecycleController,
  entry: SubagentRunRecord,
  overrides: Omit<Partial<SubagentCompletionParams>, "runId"> = {},
) {
  return controller.completeSubagentRun(makeSubagentCompletion(entry, overrides));
}

async function completeAndJoinCleanup(
  controller: LifecycleController,
  entry: SubagentRunRecord,
  overrides: Omit<Partial<SubagentCompletionParams>, "runId"> = {},
) {
  const join = observeRootWork();
  try {
    await completeRun(controller, entry, overrides);
  } finally {
    await join();
  }
}

async function startFailedCleanup(controller: LifecycleController, entry: SubagentRunRecord) {
  const join = observeRootWork();
  expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
  await join();
  expect(readLifecycleRun(entry).cleanupHandled).toBe(false);
}

function finishCleanup(
  controller: LifecycleController,
  entry: SubagentRunRecord,
  overrides: Partial<Parameters<LifecycleController["completeCleanupBookkeeping"]>[0]> = {},
) {
  return controller.completeCleanupBookkeeping({
    runId: entry.runId,
    entry,
    cleanup: "keep",
    completedAt: 5_000,
    ...overrides,
  });
}

function createSettleWakeController(
  entry: SubagentRunRecord,
  settleWake: LifecycleControllerParams["maybeWakeRequesterAfterAllChildrenSettled"],
  runs?: Map<string, SubagentRunRecord>,
) {
  return createLifecycleController({
    entry,
    runs,
    maybeWakeRequesterAfterAllChildrenSettled: settleWake,
  });
}

function completeSettledEntry(params: RequesterSettleWakeParams) {
  return params.completeBatch(
    [params.settledEntry],
    params.settledEntry.requesterSettleWake?.rearmGeneration,
  );
}

function settleRequesterTurn(
  controller: LifecycleController,
  entry: SubagentRunRecord,
  requesterYielded = true,
) {
  return controller.settleRequesterTurnAfterSessionSpawns({
    requesterSessionKey: entry.requesterSessionKey,
    requesterTurnRunId: "run-requester",
    requesterYielded,
    acceptedSessionSpawns: [{ runId: entry.runId, childSessionKey: entry.childSessionKey }],
  });
}

function createCaptureFixture(
  entry: SubagentRunRecord,
  options: Pick<
    Parameters<typeof createLifecycleController>[0],
    "runs" | "retireSupersededRun"
  > = {},
) {
  const captured = createDeferredCore<string>();
  const started = createDeferredCore();
  const captureSubagentCompletionReply = vi.fn(() => {
    started.resolve();
    return captured.promise;
  });
  const controller = createLifecycleController({
    entry,
    ...options,
    captureSubagentCompletionReply,
  });
  const waitForCapture = (operation: Promise<void>) =>
    awaitGateBeforeSettlement(started.promise, operation, "Completion capture did not start");
  return { entry, controller, captured, captureSubagentCompletionReply, waitForCapture };
}

describe("subagent registry lifecycle hardening", () => {
  const childSessionIdentity = {
    sessionId: "child-session-id",
    lifecycleRevision: "child-lifecycle-revision",
  };
  beforeAll(() => {
    sessionAccessor.replaceSessionEntrySync(
      { agentId: "main", sessionKey: "agent:main:subagent:child" },
      {
        ...childSessionIdentity,
        updatedAt: 1,
      },
    );
  });

  beforeEach(() => {
    resetGatewayWorkAdmission();
    vi.clearAllMocks();
    mockHistoryCompletionSettlementOwner(completionDeliveryMocks);
    gatewayMocks.callGateway.mockReset();
    gatewayMocks.callGateway.mockResolvedValue({});
    browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd.mockClear();
    bundleMcpRuntimeMocks.retireSessionMcpRuntimeForSessionKey.mockClear();
    bundleMcpRuntimeMocks.retireSessionMcpRuntimeForSessionKey.mockResolvedValue(true);
    internalSessionEffectsMocks.removeInternalSessionEffectsSession.mockClear();
  });

  it.each(["in place", "by replacement"])(
    "retires a collector only through its current alias after a refresh %s",
    (refresh) => {
      const entry = createRunEntry({ collect: true, swarmRunId: "previous" });
      const controller = createLifecycleController({ entry });
      onTestFinished(() => controller.clearRuntimeState());
      const identity = getSubagentRunRuntimeKey(entry);
      controller.options.resumedRuns.add(identity);
      controller.bumpCleanupGeneration(entry);
      const current =
        refresh === "in place" ? entry : copySubagentRunRuntimeOwner(entry, { ...entry });
      current.swarmRunId = "current";
      controller.bumpCleanupGeneration(current);
      controller.options.runs.delete(current.runId);

      controller.pruneRetiredRuns(["previous"]);
      expect(controller.options.resumedRuns.has(identity)).toBe(true);
      controller.pruneRetiredRuns(["current"]);
      expect(controller.options.resumedRuns.has(identity)).toBe(false);
    },
  );

  it("prunes published retirements in tracking order without visiting unrelated runs", async () => {
    const first = createRunEntry({ runId: "retire-first", collect: true, swarmRunId: "collector" });
    const second = createRunEntry({ runId: "retire-second" });
    const unrelated = createRunEntry({ runId: "retire-unrelated" });
    const controller = createLifecycleController({ entry: first });
    const entries = [first, second, unrelated];
    const release = entries.map(seedResidentLifecycleRun);
    onTestFinished(() => {
      controller.clearRuntimeState();
      for (const restore of release) {
        restore();
      }
    });
    controller.options.runs = subagentRuns;
    const tracked = entries.map(({ runId }) => {
      const current = subagentRuns.get(runId)!;
      return copySubagentRunRuntimeOwner(current, { ...current });
    });
    for (const run of tracked) {
      controller.bumpCleanupGeneration(run);
      controller.options.resumedRuns.add(getSubagentRunRuntimeKey(run));
    }
    const readUnrelatedRun = vi.fn(() => unrelated.runId);
    Object.defineProperty(tracked[2]!, "runId", { get: readUnrelatedRun });
    const retire = vi.spyOn(controller.options.resumedRuns, "delete");
    const wake = vi.fn(async () => {});

    await controller.runRequesterSettleWake(tracked[0]!, wake, () => true);
    expect(wake).toHaveBeenCalledOnce();
    expect(retire).not.toHaveBeenCalled();
    subagentRuns.delete(first.runId);
    subagentRuns.delete(second.runId);
    publishSubagentRunChanges([first.childSessionKey], [second.runId, "collector"]);

    expect(readUnrelatedRun).not.toHaveBeenCalled();
    expect(retire.mock.calls).toEqual([
      [getSubagentRunRuntimeKey(tracked[0]!)],
      [getSubagentRunRuntimeKey(tracked[1]!)],
    ]);
    expect([...controller.options.resumedRuns]).toEqual([getSubagentRunRuntimeKey(tracked[2]!)]);
  });

  it.each([
    { change: "identical", current: true },
    { change: "older equivalent", current: true },
    { change: "error", current: false },
  ] as const)(
    "keeps queued result authority correct after $change completion",
    async ({ change, current }) => {
      const entry = createRunEntry({ expectsCompletionMessage: true });
      const controller = createLifecycleController({ entry });
      const terminalReply = { disposition: "visible", text: "final completion reply" } as const;
      await completeRun(controller, entry, { terminalReply });
      const prepared = await readSubagentRunAnnounceResultUsing(readLifecycleRun(entry), {
        getRuntimeConfig: () => ({}),
        readSubagentRun: (id) => controller.options.runs.get(id),
        resolveSessionStorePathCore: () => "/unused",
        readSubagentSessionEntry: async () => undefined,
        findTranscriptEvent: async () => undefined,
        findSessionTranscriptArchiveEventReadOnly: async () => undefined,
      });
      expect(prepared.isCurrent()).toBe(true);

      await completeRun(controller, entry, {
        terminalReply: { ...terminalReply },
        endedAt: change === "older equivalent" ? 3_999 : 4_000,
        ...(change === "error"
          ? {
              outcome: { status: "error", error: "provider failed" },
              reason: SUBAGENT_ENDED_REASON_ERROR,
            }
          : {}),
      });
      expect(prepared.isCurrent()).toBe(current);
    },
  );

  describe.each([
    {
      name: "visible answer",
      first: { disposition: "visible" as const, text: "first final" },
      resultText: "first final",
    },
    {
      name: "intentional silence",
      first: { disposition: "silent" as const },
      resultText: "NO_REPLY",
    },
    {
      name: "empty reply",
      first: { disposition: "empty" as const },
      resultText: null,
    },
  ])("completion receipt ordering after $name", ({ first, resultText }) => {
    it.each([
      { order: "older", endedAt: 3_999, accepted: false },
      { order: "equal-time", endedAt: 4_000, accepted: false },
      { order: "newer", endedAt: 4_001, accepted: true },
    ])("accepts only a newer correction ($order receipt)", async ({ endedAt, accepted }) => {
      const entry = createRunEntry({ expectsCompletionMessage: true });
      const controller = createLifecycleController({ entry });
      const correction = { disposition: "visible", text: "corrected final" } as const;
      await completeRun(controller, entry, { terminalReply: first, endedAt: 4_000 });
      await completeRun(controller, entry, { terminalReply: correction, endedAt });

      const stored = readLifecycleRun(entry);
      expect(stored.execution.endedAt).toBe(accepted ? 4_001 : 4_000);
      expect(stored.completion).toMatchObject({
        terminalReply: accepted ? correction : first,
        resultText: accepted ? "corrected final" : resultText,
      });
    });
  });

  it.each([3_999, 4_000])(
    "accepts the first producer reply after terminal timing (%s)",
    async (endedAt) => {
      const entry = createRunEntry({ expectsCompletionMessage: true });
      const controller = createLifecycleController({ entry });
      const outcome = { status: "error", error: "provider failed" } as const;
      const reason = SUBAGENT_ENDED_REASON_ERROR;
      await completeRun(controller, entry, { outcome, reason, terminalReply: undefined });
      const terminalReply = { disposition: "visible", text: "first producer reply" } as const;
      await completeRun(controller, entry, { outcome, reason, endedAt, terminalReply });

      expect(readLifecycleRun(entry).completion).toMatchObject({
        terminalReply,
        resultText: "first producer reply",
      });
    },
  );

  it.each([
    { status: "ok", error: "subagent run ended before producing a final reply" },
    { status: "error", error: "All models failed (2): timeout" },
  ] as const)(
    "rejects stale transcript text for required $status completion",
    async ({ status, error }) => {
      const entry = createRunEntry({ expectsCompletionMessage: true });
      const captureSubagentCompletionReply = vi.fn(async () => "stale transcript reply");
      const controller = createLifecycleController({ entry, captureSubagentCompletionReply });

      await completeRun(controller, entry, {
        terminalReply: undefined,
        outcome: status === "ok" ? { status } : { status, error },
      });

      expect(readLifecycleRun(entry).endedReason).toBe(
        status === "ok" ? SUBAGENT_ENDED_REASON_ERROR : SUBAGENT_ENDED_REASON_COMPLETE,
      );
      expect(readLifecycleRun(entry).execution.outcome).toMatchObject({
        status: "error",
        error,
      });
      expect(readLifecycleRun(entry).completion?.resultText).toBeNull();
      expect(captureSubagentCompletionReply).not.toHaveBeenCalled();
      expect(resolveSubagentKillTargetState(readLifecycleRun(entry))).toMatchObject({
        state: "terminal",
        task: { status: "failed", error },
      });
    },
  );

  it.each([
    {
      terminalReply: { disposition: "visible", text: "authoritative final" } as const,
      resultText: "authoritative final",
    },
    {
      terminalReply: { disposition: "silent" } as const,
      resultText: "NO_REPLY",
    },
    {
      terminalReply: { disposition: "empty" } as const,
      resultText: null,
    },
  ])(
    "persists $terminalReply.disposition producer evidence without transcript inference",
    async ({ terminalReply, resultText }) => {
      const entry = createRunEntry({ expectsCompletionMessage: true });
      const captureSubagentCompletionReply = vi.fn(async () => "stale transcript reply");
      const runSubagentAnnounceFlow = vi.fn(async () => "delivered" as const);
      const maybeWakeRequesterAfterAllChildrenSettled = vi.fn(async () => false);
      const controller = createLifecycleController({
        entry,
        captureSubagentCompletionReply,
        runSubagentAnnounceFlow,
        ...(terminalReply.disposition === "empty"
          ? { maybeWakeRequesterAfterAllChildrenSettled }
          : {}),
      });

      await completeAndJoinCleanup(controller, entry, {
        triggerCleanup: true,
        terminalReply,
      });

      expect(captureSubagentCompletionReply).not.toHaveBeenCalled();
      expect(readLifecycleRun(entry).completion?.resultText).toBeUndefined();
      expect(loadSubagentRegistryFromSqlite().get(entry.runId)?.completion).toMatchObject({
        terminalReply,
        resultText,
      });
      if (terminalReply.disposition === "empty") {
        expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
        expect(runSubagentAnnounceFlow).not.toHaveBeenCalled();
        expect(maybeWakeRequesterAfterAllChildrenSettled).not.toHaveBeenCalled();
        expect(readLifecycleRun(entry).execution.outcome).toMatchObject({ status: "ok" });
        expect(readLifecycleRun(entry).requesterSettleWake).toBeUndefined();
        expect(readLifecycleRun(entry).delivery).toMatchObject({
          status: "not_required",
        });
        expect(readLifecycleRun(entry).suppressCompletionDelivery).toBeUndefined();
        expect(resolveSubagentKillTargetState(readLifecycleRun(entry))).toMatchObject({
          state: "terminal",
          task: { status: "succeeded" },
        });
      } else {
        expect(runSubagentAnnounceFlow).toHaveBeenCalledWith(
          expect.objectContaining({ terminalReply }),
        );
      }
    },
  );

  it.each([
    { label: "bound", hasOwner: true },
    { label: "unbound", hasOwner: false },
  ])("uses only the $label run owner for announce dispatch", async ({ hasOwner }) => {
    const entry = createRunEntry({ expectsCompletionMessage: true, runTimeoutSeconds: 600 });
    const liveContext = { marker: "live-context" };
    const resolveGatewayContext = () => liveContext;
    if (hasOwner) {
      bindGatewayContextResolver(entry, resolveGatewayContext as never);
    }
    const runSubagentAnnounceFlow = vi.fn(
      async (_announceParams: {
        resolveGatewayContext?: () => unknown;
        runTimeoutSeconds?: number;
      }) => "delivered" as AnnounceFlowOutcome,
    );
    onTestFinished(seedResidentLifecycleRun(entry));
    const controller = createLifecycleController({
      entry,
      runs: subagentRuns,
      runSubagentAnnounceFlow,
    });

    await completeAndJoinCleanup(controller, entry, { triggerCleanup: true });

    const announceParams = runSubagentAnnounceFlow.mock.calls[0]?.[0];
    expect(announceParams?.resolveGatewayContext).toBe(
      hasOwner ? resolveGatewayContext : undefined,
    );
    expect(announceParams?.runTimeoutSeconds).toBe(600);
  });

  it("hands announce dispatch the durable requester agent id on a multi-agent roster", async () => {
    const cfg = { agents: { ownership: "explicit" as const, entries: { alpha: {}, beta: {} } } };
    const entry = createRunEntry({
      expectsCompletionMessage: true,
      requesterSessionKey: "main",
      requesterAgentId: "beta",
    });
    const runSubagentAnnounceFlow = vi.fn(
      async (_announceParams: { requesterAgentId?: string }) => "delivered" as AnnounceFlowOutcome,
    );
    const controller = createLifecycleController({
      entry,
      getRuntimeConfig: () => cfg,
      runSubagentAnnounceFlow,
    });

    await completeAndJoinCleanup(controller, entry, { triggerCleanup: true });
    expect(runSubagentAnnounceFlow).toHaveBeenCalledOnce();

    expect(runSubagentAnnounceFlow.mock.calls[0]?.[0]?.requesterAgentId).toBe("beta");
  });

  registerDetachedCleanupAuthorityTest({ createRunEntry, createLifecycleController });

  it("keeps a natural completion that predates the durable kill intent", async () => {
    const entry = createRunEntry({
      killIntent: {
        requestedAt: 5_000,
        reason: "killed",
        sessionId: "session-id",
      },
      execution: {
        status: "running",
        startedAt: 2_000,
      },
    });
    const controller = createLifecycleController({ entry });

    await completeRun(controller, entry);

    expect(readLifecycleRun(entry)).toMatchObject({
      endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
      execution: {
        status: "terminal",
        endedAt: 4_000,
        outcome: { status: "ok" },
      },
    });
    expect(readLifecycleRun(entry).killIntent).toBeUndefined();
    expect(readLifecycleRun(entry).killReconciliation).toBeUndefined();
  });

  it("keeps task finalization, resource retirement, and announce cleanup root-admitted", async () => {
    const entry = createRunEntry({ expectsCompletionMessage: true });
    const browserCleanup = createEnteredGate();
    const announce = createEnteredGate();
    browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd.mockImplementationOnce(
      browserCleanup.wait,
    );
    const runSubagentAnnounceFlow = vi.fn(async () => {
      await announce.wait();
      return "delivered" as const;
    });
    const controller = createLifecycleController({ entry, runSubagentAnnounceFlow });
    const join = observeRootWork();
    const completion = completeRun(controller, entry, {
      triggerCleanup: true,
      terminalReply: { disposition: "visible", text: "final completion reply" },
    });
    try {
      await awaitGateBeforeSettlement(
        browserCleanup.entered,
        completion,
        "Browser cleanup did not start",
      );
      expect(getActiveGatewayRootWorkCount()).toBe(1);
      browserCleanup.release();
      await announce.entered;
      expect(runSubagentAnnounceFlow).toHaveBeenCalledOnce();
      await completion;
      expect(getActiveGatewayRootWorkCount()).toBe(1);
      announce.release();
      await join();
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
    } finally {
      browserCleanup.release();
      announce.release();
      await completion;
      await join();
    }
  });

  it("does not restore readback custody for a newer unstarted cleanup generation", async () => {
    const entry = createRunEntry({ expectsCompletionMessage: true });
    const announce = createEnteredGate();
    const controller = createLifecycleController({
      entry,
      runSubagentAnnounceFlow: async () => {
        await announce.wait();
        return "delivered";
      },
    });
    const join = observeRootWork();
    const completion = completeRun(controller, entry, {
      triggerCleanup: true,
      terminalReply: { disposition: "visible", text: "completed" },
    });
    try {
      await announce.entered;
      await completion;
      const restorePrevious = controller.captureActiveCleanupForReadback(readLifecycleRun(entry));
      await mutateLifecycleRun(entry, (draft) => {
        draft.cleanupHandled = false;
      });
      controller.bumpCleanupGeneration(readLifecycleRun(entry));
      restorePrevious();
      expect(readLifecycleRun(entry).cleanupHandled).toBe(false);
      const restore = controller.captureActiveCleanupForReadback(readLifecycleRun(entry));
      restore();
      expect(readLifecycleRun(entry).cleanupHandled).toBe(false);
    } finally {
      announce.release();
      await completion;
      await join();
    }
  });

  it("settles an admitted subagent and its delivery behind a closed drain fence", async () => {
    const entry = createRunEntry({ expectsCompletionMessage: true });
    const announce = createEnteredGate();
    const runSubagentAnnounceFlow = vi.fn(async () => {
      await announce.wait();
      return "delivered" as const;
    });
    const controller = createLifecycleController({ entry, runSubagentAnnounceFlow });
    const finishRun = createDeferredCore();
    const join = observeRootWork();
    const admittedRun = runWithGatewayIndependentRootWorkAdmission(async () => {
      await finishRun.promise;
      await completeRun(controller, entry, {
        triggerCleanup: true,
        terminalReply: { disposition: "visible", text: "final completion reply" },
      });
    });
    const suspension = tryBeginGatewaySuspendAdmission(() => {});
    expect(suspension?.drain()).toBe(true);

    try {
      expect(tryBeginGatewayRootWorkAdmission()).toBeNull();
      finishRun.resolve();
      await announce.entered;
      expect(runSubagentAnnounceFlow).toHaveBeenCalledOnce();
      await admittedRun;
      expect(readLifecycleRun(entry).execution.status).toBe("terminal");
      expect(getActiveGatewayRootWorkCount()).toBe(1);
      expect(tryBeginGatewayRootWorkAdmission()).toBeNull();

      announce.release();
      await join();
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
    } finally {
      announce.release();
      finishRun.resolve();
      suspension?.release();
      await admittedRun;
      await join();
    }
  });

  registerDirectSessionCleanupAuthorityTests({
    createRunEntry,
    createLifecycleController,
    gatewayMocks,
    completeAndJoinCleanup,
  });

  it("settles admitted cleanup and resource retirement during restart drain", async () => {
    const entry = createRunEntry({ expectsCompletionMessage: true });
    const browserCleanupGate = createEnteredGate();
    browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd.mockImplementationOnce(
      browserCleanupGate.wait,
    );
    const runSubagentAnnounceFlow = vi.fn(async () => "delivered" as const);
    const controller = createLifecycleController({ entry, runSubagentAnnounceFlow });
    const completion = completeAndJoinCleanup(controller, entry, { triggerCleanup: true });
    try {
      await browserCleanupGate.entered;
      markGatewayRestartDraining();
      expect(tryBeginGatewayRootWorkAdmission()).toBeNull();
      browserCleanupGate.release();
      await completion;
      expect(runSubagentAnnounceFlow).toHaveBeenCalledOnce();
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
      expect(bundleMcpRuntimeMocks.retireSessionMcpRuntimeForSessionKey).toHaveBeenCalled();
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      expect(tryBeginGatewayRootWorkAdmission()).toBeNull();
    } finally {
      browserCleanupGate.release();
      await completion;
      resetGatewayWorkAdmission();
    }
  });

  it.each([
    { phase: "backoff", related: false },
    { phase: "backoff", related: true },
    { phase: "exhaustion", related: false },
    { phase: "exhaustion", related: true },
  ])(
    "preserves cleanup $phase when another run settles (related=$related)",
    async ({ phase, related }) => {
      await getOpenClawStateWorkerOwner().close();
      vi.useFakeTimers();
      const entry = createRunEntry({
        endedAt: Date.now() - 1_000,
        expectsCompletionMessage: false,
        retainAttachmentsOnKeep: false,
      });
      const runs = new Map([[entry.runId, entry]]);
      helperMocks.safeRemoveAttachmentsDir.mockRejectedValue(new Error("cleanup failed"));
      const controller = createLifecycleController({
        entry,
        runs,
        resumeSubagentRun: (runId) => {
          const current = runs.get(runId);
          if (current) {
            controller.startSubagentAnnounceCleanupFlow(current);
          }
        },
      });

      try {
        await startFailedCleanup(controller, entry);
        if (phase === "exhaustion") {
          for (let retry = 0; retry < 3; retry += 1) {
            await vi.runOnlyPendingTimersAsync();
          }
        }
        const attempts = phase === "exhaustion" ? 4 : 1;
        expect(helperMocks.safeRemoveAttachmentsDir).toHaveBeenCalledTimes(attempts);

        for (let index = 0; index < 3; index += 1) {
          const settled = createRunEntry({
            runId: `settled-${index}`,
            childSessionKey: `agent:main:subagent:settled-${index}`,
            requesterSessionKey: related ? entry.childSessionKey : "agent:other:main",
            endedAt: Date.now(),
            expectsCompletionMessage: false,
            retainAttachmentsOnKeep: true,
          });
          runs.set(settled.runId, settled);
          controller.startSubagentAnnounceCleanupFlow(settled);
          await waitForLifecycleState(() =>
            expect(readLifecycleRun(settled).cleanupCompletedAt).toBeTypeOf("number"),
          );
          await waitForLifecycleState(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
        }

        expect(helperMocks.safeRemoveAttachmentsDir).toHaveBeenCalledTimes(attempts);
        expect(readLifecycleRun(entry).cleanupHandled).toBe(false);
        expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
        if (phase === "backoff") {
          await vi.advanceTimersByTimeAsync(1_000);
          expect(helperMocks.safeRemoveAttachmentsDir).toHaveBeenCalledTimes(2);
        } else {
          expect(vi.getTimerCount()).toBe(0);
        }
      } finally {
        helperMocks.safeRemoveAttachmentsDir.mockReset().mockResolvedValue(undefined);
        controller.clearRuntimeState();
        vi.useRealTimers();
      }
    },
  );

  it.each(["scheduled", "executing", "stale timer", "replaced during readback"] as const)(
    "restores only the current history cleanup on readback (%s)",
    async (phase) => {
      vi.useFakeTimers();
      const entry = createRunEntry({
        endedAt: Date.now() - 1_000,
        expectsCompletionMessage: true,
        outcome: { status: "ok" },
        endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
        delivery: { status: "pending", deadlineAt: Date.now() + 3_600_000 },
        retainAttachmentsOnKeep: true,
      });
      const runs = new Map([[entry.runId, entry]]);
      const settle = completionDeliveryMocks.settleSubagentCompletionInHistory;
      const settleNormally = settle.getMockImplementation()!;
      const gate = createEnteredGate();
      settle.mockResolvedValueOnce("requesterBusy").mockImplementationOnce(async (...args) => {
        if (phase === "executing") {
          await gate.wait();
        }
        return settleNormally(...args);
      });
      const announce = vi.fn(async () => "undelivered" as const);
      const controller = createLifecycleController({
        entry,
        runs,
        runSubagentAnnounceFlow: announce,
      });
      const join = observeRootWork();
      let tick: ReturnType<typeof vi.advanceTimersByTimeAsync> | undefined;
      try {
        expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
        await join(true);
        if (phase === "executing") {
          tick = vi.advanceTimersByTimeAsync(1_000);
          await gate.entered;
        }
        const current = readLifecycleRun(entry);
        if (phase === "stale timer") {
          controller.bumpCleanupGeneration(current);
        }
        const restore = controller.captureActiveCleanupForReadback(current);
        if (phase === "replaced during readback") {
          controller.bumpCleanupGeneration(current);
        }
        runs.set(
          current.runId,
          copySubagentRunRuntimeOwner(current, { ...current, cleanupHandled: false }),
        );
        restore();
        const stale = phase === "stale timer" || phase === "replaced during readback";
        expect(readLifecycleRun(entry).cleanupHandled).toBe(!stale);
        gate.release();
        await tick;
        if (phase !== "executing") {
          await vi.advanceTimersByTimeAsync(1_000);
        }
        await join(true);
        if (stale) {
          expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
        } else {
          expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
        }
        expect(settle).toHaveBeenCalledTimes(stale ? 1 : 2);
        expect(announce).toHaveBeenCalledOnce();
      } finally {
        gate.release();
        await tick;
        controller.clearRuntimeState();
        await join();
        settle.mockReset().mockImplementation(settleNormally);
        vi.useRealTimers();
      }
    },
  );

  it("leaves an uncertain transcript write with its history owner without reannouncing", async () => {
    vi.useFakeTimers();
    const entry = createRunEntry({
      endedAt: Date.now() - 1_000,
      expectsCompletionMessage: true,
      outcome: { status: "ok" },
      endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
      delivery: { status: "pending", deadlineAt: Date.now() + 3_600_000 },
      retainAttachmentsOnKeep: true,
    });
    const failure = new SqliteWorkerError("transcript receipt unavailable", "outcome-unknown");
    completionDeliveryMocks.settleSubagentCompletionInHistory.mockRejectedValueOnce(failure);
    const announce = vi.fn(async () => "undelivered" as const);
    const controller = createLifecycleController({
      entry,
      runSubagentAnnounceFlow: announce,
      resumeSubagentRun: (runId) => {
        const current = controller.options.runs.get(runId);
        if (current) {
          controller.startSubagentAnnounceCleanupFlow(current);
        }
      },
    });
    try {
      const join = observeRootWork();
      expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
      await expect(join()).rejects.toThrow("Failed to settle subagent cleanup roots");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(announce).toHaveBeenCalledOnce();
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
      expect(controller.scheduledResumeTimers.size).toBe(0);
    } finally {
      controller.clearRuntimeState();
      vi.useRealTimers();
    }
  });

  it("bounds history retries and skips a queued retry when its timer is replaced", async () => {
    vi.useFakeTimers();
    const child = (runId: string) =>
      createRunEntry({
        runId,
        childSessionKey: `agent:main:subagent:${runId}`,
        requesterSessionKey: "agent:main:parent",
        endedAt: Date.now() - 1_000,
        expectsCompletionMessage: true,
        outcome: { status: "ok" },
        endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
        delivery: { status: "pending", deadlineAt: Date.now() + 3_600_000 },
      });
    const first = child("first");
    const replaced = child("replaced");
    const entries = [first, child("second"), replaced, child("third")];
    const runs = new Map(entries.map((entry) => [entry.runId, entry]));
    const controller = createLifecycleController({ entry: first, runs });
    const settle = completionDeliveryMocks.settleSubagentCompletionInHistory;
    const settleNormally = settle.getMockImplementation()!;
    const gate = createEnteredGate();
    const started: string[] = [];
    const join = observeRootWork();
    try {
      settle.mockResolvedValue("requesterBusy");
      for (const entry of entries) {
        await controller.finalizeResumedAnnounceGiveUp({ entry });
      }
      expect(controller.scheduledResumeTimers.size).toBe(4);
      settle.mockImplementation(async ({ subagent }: { subagent: SubagentRunRecord }) => {
        started.push(subagent.runId);
        await gate.wait();
        return "requesterBusy";
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(started).toEqual(["first", "second"]);

      settle.mockResolvedValueOnce("requesterBusy");
      await controller.finalizeResumedAnnounceGiveUp({ entry: replaced });
      gate.release();
      await join(true);
      expect(started).toEqual(["first", "second", "third"]);
      expect(controller.scheduledResumeTimers.size).toBe(4);
    } finally {
      gate.release();
      await join();
      controller.clearRuntimeState();
      settle.mockReset().mockImplementation(settleNormally);
      vi.useRealTimers();
    }
  });

  it("releases earlier attempts' async scopes while history retries wait for the requester", async () => {
    // Fake timers drop the async context a real timer inherits, so shorten the real retry delay instead.
    const setTimer = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", (run: () => void, delayMs?: number) =>
      setTimer(run, delayMs === 1_000 ? 0 : delayMs),
    );
    const entry = createRunEntry({
      endedAt: Date.now() - 1_000,
      expectsCompletionMessage: true,
      outcome: { status: "ok" },
      endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
      delivery: { status: "pending", deadlineAt: Date.now() + 3_600_000 },
    });
    const controller = createLifecycleController({ entry });
    const settle = completionDeliveryMocks.settleSubagentCompletionInHistory;
    const settleNormally = settle.getMockImplementation()!;
    const lastAttempt = createEnteredGate();
    const scopes: WeakRef<AbortSignal>[] = [];
    settle.mockImplementation(async () => {
      const signal = getAsyncWorkSignal();
      if (signal) {
        scopes.push(new WeakRef(signal));
      }
      if (scopes.length === 8) {
        await lastAttempt.wait();
        throw new Error("retry stopped by the test");
      }
      return "requesterBusy";
    });
    try {
      await controller.finalizeResumedAnnounceGiveUp({ entry });
      await lastAttempt.entered;
      await expectLiveObjects(scopes, 1);
    } finally {
      vi.unstubAllGlobals();
      // A cleared controller does not arm another retry when this attempt fails.
      controller.clearRuntimeState();
      lastAttempt.release();
      settle.mockReset().mockImplementation(settleNormally);
    }
  });

  it("retries only the history settlement, also after a failed retry, once the requester's run ends", async () => {
    vi.useFakeTimers();
    const entry = createRunEntry({
      endedAt: Date.now() - 1_000,
      expectsCompletionMessage: true,
      outcome: { status: "ok" },
      endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
      delivery: { status: "pending", deadlineAt: Date.now() + 3_600_000 },
      retainAttachmentsOnKeep: true,
    });
    const runs = new Map([[entry.runId, entry]]);
    const settle = completionDeliveryMocks.settleSubagentCompletionInHistory;
    settle
      .mockResolvedValueOnce("requesterBusy")
      .mockRejectedValueOnce(new Error("transcript append failed"));
    const announce = vi.fn(async () => "undelivered" as const);
    const controller = createLifecycleController({
      entry,
      runs,
      runSubagentAnnounceFlow: announce,
      resumeSubagentRun: (runId) => {
        const current = runs.get(runId);
        if (current) {
          controller.startSubagentAnnounceCleanupFlow(current);
        }
      },
    });
    try {
      const join = observeRootWork();
      expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
      await join();
      expect(settle).toHaveBeenCalledOnce();
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settle).toHaveBeenCalledTimes(2);
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
      // The next retry timer is armed once the failed retry unwinds.
      await vi.waitFor(
        async () => {
          await vi.advanceTimersByTimeAsync(1_000);
          expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
        },
        { timeout: 10_000, interval: 50 },
      );
      expect(settle).toHaveBeenCalledTimes(3);
      expect(announce).toHaveBeenCalledOnce();
    } finally {
      controller.clearRuntimeState();
      vi.useRealTimers();
    }
  });

  it.each([
    { withWake: true, cleanup: "keep", killed: false, pendingDescendants: 0 },
    { withWake: false, cleanup: "keep", killed: false, pendingDescendants: 0 },
    { withWake: false, cleanup: "delete", killed: false, pendingDescendants: 0 },
    { withWake: false, cleanup: "delete", killed: true, pendingDescendants: 0 },
    { withWake: false, cleanup: "delete", killed: true, pendingDescendants: 1 },
  ] as const)(
    "retires a pending history retry when Stop cancels its requester reply (wake=$withWake, cleanup=$cleanup, killed=$killed, descendants=$pendingDescendants)",
    async ({ withWake, cleanup, killed, pendingDescendants }) => {
      vi.useFakeTimers();
      const entry = createRunEntry({
        cleanup,
        childSessionIdentity,
        endedAt: Date.now() - 1_000,
        expectsCompletionMessage: true,
        requesterTurnRunId: "requester-turn",
        outcome: { status: "ok" },
        endedReason: killed ? SUBAGENT_ENDED_REASON_KILLED : SUBAGENT_ENDED_REASON_COMPLETE,
        delivery: { status: "pending", deadlineAt: Date.now() + 3_600_000 },
        retainAttachmentsOnKeep: true,
        requesterSettleWake: withWake
          ? { status: "pending", attemptCount: 0, rearmGeneration: 1 }
          : undefined,
      });
      const settle = completionDeliveryMocks.settleSubagentCompletionInHistory;
      settle.mockResolvedValueOnce("requesterBusy");
      const runs = new Map([[entry.runId, entry]]);
      let pending = 0;
      const controller = createLifecycleController({
        entry,
        runs,
        countPendingDescendantRuns: async () => pending,
        resumeSubagentRun: (runId) => {
          const current = runs.get(runId);
          if (current) {
            controller.startSubagentAnnounceCleanupFlow(current);
          }
        },
        runSubagentAnnounceFlow: vi.fn(async () => "undelivered" as const),
      });
      const join = observeRootWork();
      try {
        expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
        await join(true);
        expect(settle).toHaveBeenCalledOnce();
        const completion = structuredClone(readLifecycleRun(entry).completion);
        expect(
          await controller.retireSubagentObligations(readLifecycleRun(entry), () => {}, {
            requesterNotified: true,
            retirePendingDelivery: true,
            keepUndeliveredResult: true,
          }),
        ).toBe(true);
        pending = pendingDescendants;
        await vi.advanceTimersByTimeAsync(1_000);
        await join(true);
        if (pending) {
          expect(gatewayMocks.callGateway).not.toHaveBeenCalled();
          expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
          pending = 0;
          await vi.advanceTimersByTimeAsync(1_000);
          await join(true);
        }
        expect(gatewayMocks.callGateway).toHaveBeenCalledTimes(killed ? 1 : 0);
        expect(settle).toHaveBeenCalledOnce();
        if (killed) {
          expect(runs.has(entry.runId)).toBe(false);
          expect(gatewayMocks.callGateway).toHaveBeenCalledWith(
            expect.objectContaining({
              method: "sessions.delete",
              params: expect.objectContaining({
                expectedSessionId: childSessionIdentity.sessionId,
              }),
            }),
          );
        } else {
          expect(readLifecycleRun(entry).delivery?.status).toBe("not_required");
          expect(readLifecycleRun(entry).completion).toEqual(completion);
          expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
        }
        expect(
          await controller.retireSubagentObligations(runs.get(entry.runId) ?? entry, () => {}, {
            requesterNotified: true,
            retirePendingDelivery: true,
          }),
        ).toBe(false);
      } finally {
        controller.clearRuntimeState();
        await join();
        vi.useRealTimers();
      }
    },
  );

  it("finishes committed history cleanup after failed bookkeeping and a restart drain", async () => {
    vi.useFakeTimers();
    const entry = createRunEntry({
      endedAt: Date.now() - 1_000,
      expectsCompletionMessage: true,
      outcome: { status: "ok" },
      endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
      delivery: { status: "pending", deadlineAt: Date.now() + 3_600_000 },
      retainAttachmentsOnKeep: false,
    });
    const runs = new Map([[entry.runId, entry]]);
    const settle = completionDeliveryMocks.settleSubagentCompletionInHistory;
    // The fixture settlement commits the second call and returns false once delivered.
    settle.mockResolvedValueOnce("requesterBusy");
    const announce = vi.fn(async () => "undelivered" as const);
    const controller = createLifecycleController({
      entry,
      runs,
      runSubagentAnnounceFlow: announce,
    });
    const bookkeeping = vi
      .spyOn(controller, "completeCleanupBookkeeping")
      .mockRejectedValueOnce(new Error("cleanup bookkeeping failed"));
    try {
      const join = observeRootWork();
      expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
      await join();
      await vi.advanceTimersByTimeAsync(1_000);
      await waitForLifecycleState(() => expect(bookkeeping).toHaveBeenCalledOnce());
      expect(readLifecycleRun(entry).delivery?.status).toBe("delivered");
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
      // The first bookkeeping failure arms a retry. A draining Gateway refuses the
      // next three admissions before bookkeeping can run again.
      markGatewayRestartDraining();
      try {
        await vi.advanceTimersByTimeAsync(8_000);
        expect(bookkeeping).toHaveBeenCalledOnce();
        expect(controller.scheduledResumeTimers.size).toBe(1);
      } finally {
        resetGatewayWorkAdmission();
      }
      await vi.waitFor(
        async () => {
          await vi.advanceTimersByTimeAsync(1_000);
          expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
        },
        { timeout: 10_000, interval: 50 },
      );
      expect(settle).toHaveBeenCalledTimes(3);
      expect(readLifecycleRun(entry).delivery?.status).toBe("delivered");
      expect(bookkeeping).toHaveBeenCalledTimes(2);
      expect(announce).toHaveBeenCalledOnce();
    } finally {
      bookkeeping.mockRestore();
      controller.clearRuntimeState();
      vi.useRealTimers();
    }
  });

  it("hands a failed cleanup retry to descendant settlement after a late empty final", async () => {
    vi.useFakeTimers();
    const entry = createRunEntry({
      endedAt: Date.now() - 1_000,
      expectsCompletionMessage: true,
      wakeOnDescendantSettle: true,
      outcome: { status: "ok" },
      endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
      delivery: { status: "pending", deadlineAt: Date.now() - 1 },
      retainAttachmentsOnKeep: true,
    });
    const child = createRunEntry({
      runId: "pending-descendant",
      childSessionKey: "agent:main:subagent:pending-descendant",
      requesterSessionKey: entry.childSessionKey,
      endedAt: Date.now(),
      expectsCompletionMessage: false,
    });
    const runs = new Map([
      [entry.runId, entry],
      [child.runId, child],
    ]);
    let pendingDescendants = 1;
    completionDeliveryMocks.settleSubagentCompletionInHistory.mockRejectedValueOnce(
      new Error("completion settlement transaction failed"),
    );
    const controller = createLifecycleController({
      entry,
      runs,
      countPendingDescendantRuns: async () => pendingDescendants,
      runSubagentAnnounceFlow: vi.fn(async () => "undelivered" as const),
      resumeSubagentRun: (runId) => {
        const current = runs.get(runId);
        if (current) {
          controller.startSubagentAnnounceCleanupFlow(current);
        }
      },
    });

    try {
      await startFailedCleanup(controller, entry);
      expect(completionDeliveryMocks.settleSubagentCompletionInHistory).toHaveBeenCalledOnce();
      await completeRun(controller, entry, {
        endedAt: Date.now(),
        outcome: { status: "ok" },
        terminalReply: { disposition: "empty" },
        triggerCleanup: false,
      });
      expect(readLifecycleRun(entry).suppressCompletionDelivery).toBe(true);
      expect(readLifecycleRun(entry).wakeOnDescendantSettle).toBe(true);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
      pendingDescendants = 0;
      await finishCleanup(controller, child, {
        completedAt: Date.now(),
        preserveTranscript: true,
        skipRequesterSettleWake: true,
      });
      await waitForLifecycleState(() =>
        expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number"),
      );
    } finally {
      controller.clearRuntimeState();
      vi.useRealTimers();
    }
  });

  registerRequesterSettleRetirementTests({
    createRunEntry,
    createLifecycleController,
    waitForLifecycleState,
    completeRun,
  });

  it("keeps a same-run replacement from hiding another session successor", () => {
    const entry = createRunEntry({
      runId: "fence-original",
      childSessionKey: "agent:main:subagent:fence-index",
      generation: 1,
    });
    const replacement = createRunEntry({ ...entry, generation: 3 });
    const successor = createRunEntry({ ...entry, runId: "fence-successor", generation: 2 });
    subagentRuns.set(replacement.runId, replacement);
    subagentRuns.set(successor.runId, successor);
    const controller = createLifecycleController({
      entry,
      runs: subagentRuns,
      getLatestRunForChildSession: getLatestLiveSubagentRunByChildSessionKey,
    });

    try {
      expect(controller.newerGenerationOwnsSession(entry)).toBe(true);
      subagentRuns.delete(successor.runId);
      expect(controller.newerGenerationOwnsSession(entry)).toBe(false);
      subagentRuns.set(successor.runId, { ...successor, generation: 0, createdAt: 0 });
      expect(controller.newerGenerationOwnsSession(entry)).toBe(false);
      entry.killReconciliation = { killedAt: 1, supersededAt: 2 };
      expect(controller.newerGenerationOwnsSession(entry)).toBe(true);
    } finally {
      subagentRuns.delete(replacement.runId);
      subagentRuns.delete(successor.runId);
    }
  });

  it.each([false, true])(
    "resumes only current ancestors after retirement (cycle=%s)",
    async (cycle) => {
      const ancestor = createRunEntry({
        runId: "ancestor-current",
        childSessionKey: "agent:main:subagent:ancestor",
        requesterSessionKey: cycle ? "agent:main:subagent:parent" : "agent:main:main",
        generation: 2,
        endedAt: Date.now(),
        expectsCompletionMessage: true,
        pauseReason: "sessions_yield",
        wakeOnDescendantSettle: true,
      });
      const previous = createRunEntry({ ...ancestor, runId: "ancestor-previous", generation: 1 });
      const parent = createRunEntry({
        runId: "parent",
        childSessionKey: "agent:main:subagent:parent",
        requesterSessionKey: ancestor.childSessionKey,
        endedAt: Date.now(),
        cleanupCompletedAt: Date.now(),
      });
      const settled = createRunEntry({
        runId: "settled",
        requesterSessionKey: parent.childSessionKey,
        endedAt: Date.now(),
      });
      const unrelated = createRunEntry({
        runId: "unrelated",
        childSessionKey: "agent:main:subagent:unrelated",
        endedAt: Date.now(),
      });
      const runs = new Map(
        [ancestor, previous, parent, settled, unrelated].map((entry) => [entry.runId, entry]),
      );
      const resumeSubagentRun = vi.fn();
      const controller = createLifecycleController({ entry: settled, runs, resumeSubagentRun });

      await finishCleanup(controller, settled, {
        cleanup: "delete",
        completedAt: Date.now(),
        preserveTranscript: true,
        skipRequesterSettleWake: true,
      });

      expect(runs.has(settled.runId)).toBe(false);
      expect(resumeSubagentRun).toHaveBeenCalledExactlyOnceWith(ancestor.runId);
    },
  );

  it("wakes a cleaned ancestor when its descendant settles without another requester wake", async () => {
    const ancestor = createRunEntry({
      runId: "settled-ancestor",
      childSessionKey: "agent:main:subagent:ancestor",
      requesterSessionKey: "global",
      requesterAgentId: "main",
      requesterStorePath: "/state/main/sessions.json",
      endedAt: 4_000,
      cleanupCompletedAt: 5_000,
      requesterSettleWake: { status: "pending", attemptCount: 0 },
    });
    const descendant = createRunEntry({
      runId: "settling-descendant",
      childSessionKey: "agent:main:subagent:descendant",
      requesterSessionKey: ancestor.childSessionKey,
      requesterAgentId: "main",
      endedAt: 6_000,
      expectsCompletionMessage: false,
    });
    const foreignAgent = createRunEntry({
      ...ancestor,
      runId: "foreign-agent",
      childSessionKey: "agent:research:subagent:foreign",
      requesterAgentId: "research",
    });
    const foreignStore = createRunEntry({
      ...ancestor,
      runId: "foreign-store",
      childSessionKey: "agent:main:subagent:foreign-store",
      requesterStorePath: "/state/other/sessions.json",
    });
    const runs = new Map(
      [ancestor, descendant, foreignAgent, foreignStore].map((entry) => [entry.runId, entry]),
    );
    const wake = vi.fn(async (params: RequesterSettleWakeParams) => {
      if (wake.mock.calls.length === 1) {
        params.onDescendantsPending?.();
        return false;
      }
      await params.completeBatch([params.settledEntry]);
      return true;
    });
    const resumeSubagentRun = vi.fn();
    const controller = createLifecycleController({
      entry: ancestor,
      runs,
      maybeWakeRequesterAfterAllChildrenSettled: wake,
      resumeSubagentRun,
    });
    controller.resumeRequesterSettleWake(ancestor.runId, ancestor);
    await waitForLifecycleState(() => {
      expect(wake).toHaveBeenCalledTimes(1);
      expect(getActiveGatewayRootWorkCount()).toBe(0);
    });

    await finishCleanup(controller, descendant, {
      completedAt: 7_000,
      preserveTranscript: true,
      skipRequesterSettleWake: true,
    });
    await waitForLifecycleState(() => {
      expect(wake).toHaveBeenCalledTimes(2);
      expect(runs.get(ancestor.runId)?.requesterSettleWake).toBeUndefined();
    });
    expect(wake.mock.calls.map(([params]) => params.settledEntry.runId)).toEqual([
      ancestor.runId,
      ancestor.runId,
    ]);
    expect(resumeSubagentRun).not.toHaveBeenCalled();
  });

  it("arms the terminal descendant deadline before stalled cleanup finishes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const ancestor = createRunEntry({
      runId: "waiting-ancestor",
      childSessionKey: "agent:main:subagent:ancestor",
      endedAt: 4_000,
      cleanupCompletedAt: 5_000,
      requesterSettleWake: { status: "pending", attemptCount: 0 },
    });
    const descendant = createRunEntry({
      runId: "running-descendant",
      childSessionKey: "agent:main:subagent:descendant",
      requesterSessionKey: ancestor.childSessionKey,
      requesterAgentId: "main",
      execution: { status: "running", startedAt: 6_000 },
    });
    const runs = new Map([ancestor, descendant].map((entry) => [entry.runId, entry]));
    const timingGate = createEnteredGate();
    helperMocks.persistSubagentSessionTiming.mockImplementationOnce(timingGate.wait);
    const wake = vi.fn(async (params: RequesterSettleWakeParams) => {
      const endedAt = runs.get(descendant.runId)?.execution.endedAt;
      if (endedAt === undefined || Date.now() < endedAt + 300_000) {
        params.onDescendantsPending?.(endedAt === undefined ? undefined : endedAt + 300_000);
        return false;
      }
      await params.completeBatch([params.settledEntry]);
      return true;
    });
    const controller = createLifecycleController({
      entry: ancestor,
      runs,
      maybeWakeRequesterAfterAllChildrenSettled: wake,
    });
    let completion: Promise<void> | undefined;
    try {
      controller.resumeRequesterSettleWake(ancestor.runId, ancestor);
      await vi.advanceTimersByTimeAsync(0);
      expect(wake).toHaveBeenCalledOnce();
      completion = completeRun(controller, descendant, { endedAt: 10_000, triggerCleanup: false });
      await timingGate.entered;
      await vi.advanceTimersByTimeAsync(0);
      expect(
        [...controller.waitingRequesterSettleWakes.values()].map(({ deadline }) => deadline),
      ).toEqual([310_000]);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(wake).toHaveBeenCalledTimes(3);
      expect(runs.get(ancestor.runId)?.requesterSettleWake).toBeUndefined();
      expect(runs.get(descendant.runId)?.cleanupCompletedAt).toBeUndefined();
    } finally {
      timingGate.release();
      await completion;
      controller.clearRuntimeState();
      vi.useRealTimers();
    }
  });

  it("drops a failed-cleanup retry after a newer cleanup generation starts", async () => {
    vi.useFakeTimers();
    const entry = createRunEntry({
      endedAt: 4_000,
      expectsCompletionMessage: false,
      retainAttachmentsOnKeep: false,
    });
    let releaseNewCleanup: (() => void) | undefined;
    helperMocks.safeRemoveAttachmentsDir
      .mockRejectedValueOnce(new Error("cleanup failed"))
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseNewCleanup = resolve;
          }),
      );
    const resumeSubagentRun = vi.fn();
    const controller = createLifecycleController({ entry, resumeSubagentRun });

    try {
      await startFailedCleanup(controller, entry);
      expect(vi.getTimerCount()).toBe(1);

      expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
      await waitForLifecycleState(() => expect(releaseNewCleanup).toBeTypeOf("function"));
      await vi.advanceTimersByTimeAsync(1_000);

      expect(resumeSubagentRun).not.toHaveBeenCalled();
      releaseNewCleanup?.();
      await waitForLifecycleState(() =>
        expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number"),
      );
    } finally {
      releaseNewCleanup?.();
      controller.clearRuntimeState();
      vi.useRealTimers();
    }
  });

  registerDeliveryRetryOwnerTests({
    createRunEntry,
    createLifecycleController,
    helperMocks,
    waitForLifecycleState,
  });

  registerTerminalStateSignalAuthorityTests({
    createRunEntry,
    createLifecycleController,
    completeRun,
    helperMocks,
    lifecycleEventMocks,
  });

  it("restores the registry state when completion persistence fails", async () => {
    const entry = createRunEntry();
    const original = structuredClone(entry);
    const controller = createLifecycleController({
      entry,
      beforeWrite: () => {
        throw new Error("registry store boom");
      },
    });

    await expect(controller.completeSubagentRun(makeSubagentCompletion(entry))).rejects.toThrow(
      "registry store boom",
    );
    expect(readLifecycleRun(entry)).toEqual(original);
  });

  it("keeps provider success canonical while a killed callback waits behind capture", async () => {
    const { entry, controller, captured, captureSubagentCompletionReply, waitForCapture } =
      createCaptureFixture(
        createRunEntry({
          expectsCompletionMessage: false,
          execution: {
            status: "running",
            transcriptTarget: {
              agentId: "main",
              sessionId: "session-id",
              sessionKey: "agent:main:subagent:child",
              storePath: "/tmp/openclaw-agent.sqlite",
            },
          },
        }),
      );
    const success = completeRun(controller, entry, { terminalReply: undefined });
    await waitForCapture(success);
    expect(captureSubagentCompletionReply).toHaveBeenCalledOnce();
    const competing = controller.completeSubagentRun(
      makeKilledSubagentCompletion(entry, { endedAt: 4_001 }),
    );
    const reply = "Canonical final reply.";
    captured.resolve(reply);
    await Promise.all([success, competing]);

    expect(readLifecycleRun(entry)).toMatchObject({
      endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
      execution: { endedAt: 4_000, outcome: { status: "ok" } },
      completion: { resultText: reply },
    });
  });

  it("keeps an already-paused legacy yield idempotent", () => {
    const entry = createRunEntry({ childSessionIdentity: undefined });
    expect(markSubagentRunPausedAfterYield({ entry, endedAt: 4_000 })).toBe(true);
    const paused = structuredClone(entry);
    markSubagentRunPausedAfterYield({ entry, endedAt: 4_000 });
    expect(entry).toEqual(paused);
  });

  it.each([undefined, "steer-restart"] as const)(
    "records a killed lifecycle (suppression=%s)",
    async (suppressAnnounceReason) => {
      const entry = createRunEntry({ suppressAnnounceReason });
      const controller = createLifecycleController({ entry });
      await controller.completeSubagentRun(makeKilledSubagentCompletion(entry));
      expect(readLifecycleRun(entry)).toMatchObject({
        endedReason: SUBAGENT_ENDED_REASON_KILLED,
        execution: { endedAt: 4_000 },
      });
      if (!suppressAnnounceReason) {
        expect(resolveSubagentKillTargetState(readLifecycleRun(entry))).toMatchObject({
          state: "terminal",
          task: { status: "cancelled", error: SUBAGENT_KILL_TASK_ERROR },
        });
      }
    },
  );

  it.each([undefined, "steer-restart"] as const)(
    "normalizes an overdue abort without a kill tombstone (suppression=%s)",
    async (suppressAnnounceReason) => {
      const entry = createRunEntry({ runTimeoutSeconds: 3, suppressAnnounceReason });
      const text = suppressAnnounceReason
        ? "final completion reply"
        : "Partial result before timeout.";
      const captureSubagentCompletionReply = vi.fn(async () => text);
      const controller = createLifecycleController({ entry, captureSubagentCompletionReply });
      await controller.completeSubagentRun(
        makeKilledSubagentCompletion(entry, {
          startedAt: 2_000,
          endedAt: 6_000,
        }),
      );

      const outcome = { status: "timeout", startedAt: 2_000, endedAt: 5_000, elapsedMs: 3_000 };
      expect(readLifecycleRun(entry)).toMatchObject({
        endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
        execution: { endedAt: 5_000, outcome },
        completion: { resultText: text },
        suppressAnnounceReason,
      });
      expect(readLifecycleRun(entry).killReconciliation).toBeUndefined();
      expect(resolveSubagentKillTargetState(readLifecycleRun(entry))).toMatchObject({
        state: "terminal",
        task: { status: "timed_out" },
      });
      expect(captureSubagentCompletionReply).toHaveBeenCalledWith(
        entry.childSessionKey,
        expect.objectContaining({ outcome }),
      );
    },
  );

  it("reprepares a captured result when admission changes its effective terminal outcome", async () => {
    const entry = createRunEntry({ expectsCompletionMessage: false });
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const captureSubagentCompletionReply = vi
      .fn(async () => "Partial result at deadline.")
      .mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return "Earlier unbounded result.";
      });
    const controller = createLifecycleController({ entry, captureSubagentCompletionReply });
    using warn = vi.spyOn(subagentRegistryLog, "warn").mockImplementation(() => {});
    const runtime = createSubagentRegistryCompletionRuntime({
      runs: controller.options.runs,
      resumed: new Set(),
      retryTimers: new Set(),
      completeSubagentRun: controller.completeSubagentRun,
      resumeRun: vi.fn(),
    });
    const completion = runtime.completeSubagentRunWithRecovery(
      makeSubagentCompletion(entry, { endedAt: 6_000, terminalReply: undefined }),
      "capture-fixture",
    );
    const settled = Promise.allSettled([completion]);
    try {
      await entered.promise;
      await mutateLifecycleRun(entry, (draft) => {
        draft.runTimeoutSeconds = 3;
      });
      release.resolve();
      await completion;
      expect(captureSubagentCompletionReply).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledOnce();
      expect(readLifecycleRun(entry)).toMatchObject({
        execution: { status: "terminal", endedAt: 5_000, outcome: { status: "timeout" } },
        completion: { resultText: "Partial result at deadline." },
      });
    } finally {
      release.resolve();
      await settled;
    }
  });

  it.each([
    { status: "ok", text: "Fixed the crash and verified the regression tests pass." },
    { status: "timeout", text: "Partial result before timeout." },
  ] as const)(
    "captures the canonical $status reply after a provisional kill",
    async ({ status, text }) => {
      const entry = createRunEntry({
        expectsCompletionMessage: true,
        suppressAnnounceReason: "killed",
      });
      const captureSubagentCompletionReply = vi.fn(async () => text);
      const controller = createLifecycleController({ entry, captureSubagentCompletionReply });
      await controller.completeSubagentRun(makeKilledSubagentCompletion(entry));
      expect(readLifecycleRun(entry).completion).toMatchObject({ resultText: null });

      await completeRun(controller, entry, {
        endedAt: 4_001,
        outcome: { status },
        terminalReply: status === "ok" ? { disposition: "visible", text } : undefined,
      });

      expect(captureSubagentCompletionReply).toHaveBeenCalledTimes(status === "ok" ? 0 : 1);
      expect(readLifecycleRun(entry).completion?.resultText).toBe(text);
    },
  );

  it("preserves a captured reply when success supersedes a delayed killed lifecycle", async () => {
    const entry = makeProvisionalKilledRunEntry({
      archiveAtMs: 5_000,
      expectsCompletionMessage: true,
      completion: {
        required: true,
        resultText: "Already captured final reply.",
        capturedAt: 4_000,
        terminalReply: { disposition: "visible", text: "Already captured final reply." },
      },
    });
    const captureSubagentCompletionReply = vi.fn(async () => undefined);
    const controller = createLifecycleController({
      entry,
      captureSubagentCompletionReply,
    });

    await completeRun(controller, entry, { endedAt: 4_001, terminalReply: undefined });

    expect(captureSubagentCompletionReply).not.toHaveBeenCalled();
    expect(readLifecycleRun(entry).completion).toMatchObject({
      resultText: "Already captured final reply.",
      capturedAt: 4_000,
    });
    expect(readLifecycleRun(entry).archiveAtMs).toBe(5_000);
  });

  it.each(["error", "reply", "snapshot"] as const)(
    "preserves an admitted yield before a late %s completion is planned",
    async (source) => {
      const entry = createRunEntry({ expectsCompletionMessage: false });
      const beforeWrite = vi.fn();
      const controller = createLifecycleController({ entry, beforeWrite });
      const release = await controller.acquireTerminalCompletionLock(entry.runId);
      const entered = createDeferredCore();
      const acquire = controller.acquireTerminalCompletionLock.bind(controller);
      const held = vi
        .spyOn(controller, "acquireTerminalCompletionLock")
        .mockImplementation((runId) => {
          entered.resolve();
          return acquire(runId);
        });
      const completion = completeRun(controller, entry, {
        triggerCleanup: true,
        ...(source === "error"
          ? {
              outcome: { status: "error", error: "late provider error" },
              reason: SUBAGENT_ENDED_REASON_ERROR,
            }
          : source === "reply"
            ? { terminalReply: { disposition: "visible", text: "late reply" } }
            : { completionSnapshot: { resultText: "late snapshot", capturedAt: 4_000 } }),
      });
      const settled = Promise.allSettled([completion]);
      try {
        await entered.promise;
        await mutateLifecycleRun(entry, (draft) => {
          expect(markSubagentRunPausedAfterYield({ entry: draft, endedAt: 4_001 })).toBe(true);
        });
        const yielded = structuredClone(readLifecycleRun(entry));
        beforeWrite.mockClear();
        release();
        await completion;
        expect(readLifecycleRun(entry)).toEqual(yielded);
        expect(beforeWrite).not.toHaveBeenCalled();
        expect(helperMocks.persistSubagentSessionTiming).not.toHaveBeenCalled();
        expect(
          browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd,
        ).not.toHaveBeenCalled();
      } finally {
        release();
        held.mockRestore();
        await settled;
      }
    },
  );

  it.for(["keep", "delete"] as const)(
    "invalidates in-flight %s cleanup when an authoritative yield revives the run",
    async (cleanup, { signal }) => {
      const entry = createRunEntry({
        cleanup,
        expectsCompletionMessage: true,
      });
      const runs = new Map([[entry.runId, entry]]);
      const announceEntered = createDeferredCore();
      const finishAnnounce = createDeferredCore<AnnounceFlowOutcome>();
      const runSubagentAnnounceFlow = vi.fn(() => {
        announceEntered.resolve();
        return finishAnnounce.promise;
      });
      const controller = createLifecycleController({
        entry,
        runs,
        runSubagentAnnounceFlow,
        captureSubagentCompletionReply: vi.fn(async () => "premature terminal reply"),
      });

      const joinCleanup = observeRootWork();
      try {
        await completeRun(controller, entry, { triggerCleanup: true });
        await withinTest(announceEntered.promise, signal);
        expect(runSubagentAnnounceFlow).toHaveBeenCalledOnce();
        expect(readLifecycleRun(entry).cleanupHandled).toBe(true);

        await mutateLifecycleRun(entry, (draft) => {
          expect(
            markSubagentRunPausedAfterYield({ entry: draft, startedAt: 2_000, endedAt: 4_001 }),
          ).toBe(true);
        });
      } finally {
        finishAnnounce.resolve("delivered");
        await joinCleanup();
      }

      expect(readLifecycleRun(entry).pauseReason).toBe("sessions_yield");
      expect(runs.has(entry.runId)).toBe(true);
      expect(readLifecycleRun(entry).cleanupHandled).toBe(false);
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
      expect(helperMocks.safeRemoveAttachmentsDir).not.toHaveBeenCalled();
      expect(gatewayMocks.callGateway).not.toHaveBeenCalledWith(
        expect.objectContaining({ method: "sessions.delete" }),
      );
    },
  );

  it("rejects a yield after direct delete cleanup has been dispatched", async ({ signal }) => {
    const entry = createRunEntry({
      cleanup: "delete",
      expectsCompletionMessage: false,
      childSessionIdentity: { ...childSessionIdentity },
    });
    const runs = new Map([[entry.runId, entry]]);
    const dispatched = createDeferredCore();
    const releaseDelete = createDeferredCore<Record<string, unknown>>();
    gatewayMocks.callGateway.mockImplementation((opts) => {
      if (opts.method !== "sessions.delete") {
        return Promise.resolve({});
      }
      dispatched.resolve();
      return releaseDelete.promise;
    });
    const controller = createLifecycleController({ entry, runs });

    const join = observeRootWork();
    try {
      await completeRun(controller, entry, { triggerCleanup: true });
      await withinTest(dispatched.promise, signal);
      expect(readLifecycleRun(entry).deleteCleanupDispatchedAt).toBeTypeOf("number");

      expect(
        markSubagentRunPausedAfterYield({
          entry: structuredClone(readLifecycleRun(entry)),
          endedAt: 4_001,
        }),
      ).toBe(false);
      expect(getActiveGatewayRootWorkCount()).toBe(1);
      expect(readLifecycleRun(entry).pauseReason).toBeUndefined();
      expect(readLifecycleRun(entry).endedReason).toBe(SUBAGENT_ENDED_REASON_COMPLETE);
    } finally {
      releaseDelete.resolve({});
      await join();
    }
    expect(getActiveGatewayRootWorkCount()).toBe(0);
    expect(runs.has(entry.runId)).toBe(false);
  });

  it("deletes the child session through the registry Gateway when the run has no binding", async () => {
    const entry = createRunEntry({
      cleanup: "delete",
      expectsCompletionMessage: false,
      childSessionIdentity: { ...childSessionIdentity },
    });
    const runs = new Map([[entry.runId, entry]]);
    const gateway = createGatewayContext();
    bindGatewayContextResolver(runs, () => gateway);
    const deleteGatewaySession = vi
      .spyOn(sessionsDelete, "deleteGatewaySession")
      .mockResolvedValue({
        ok: true,
        result: { ok: true, key: entry.childSessionKey, deleted: true, archived: [] },
      });
    onTestFinished(() => deleteGatewaySession.mockRestore());
    const controller = createLifecycleController({ entry, runs });

    await completeAndJoinCleanup(controller, entry, { triggerCleanup: true });

    expect(deleteGatewaySession).toHaveBeenCalledWith(
      expect.objectContaining({
        context: gateway,
        params: expect.objectContaining({ key: entry.childSessionKey }),
      }),
    );
    expect(gatewayMocks.callGateway).not.toHaveBeenCalledWith(
      expect.objectContaining({ method: "sessions.delete" }),
    );
    expect(runs.has(entry.runId)).toBe(false);
  });

  it.each([
    { name: "pending", beforeDelete: undefined, persisted: { status: "pending" as const } },
    {
      name: "queued",
      beforeDelete: {
        status: "in_progress" as const,
        disposition: "session_queued" as const,
        queueId: "queue-1",
      },
      persisted: {
        status: "in_progress" as const,
        disposition: "session_queued" as const,
        queueId: "queue-1",
      },
    },
  ])(
    "persists a required completion before delete cleanup for $name delivery",
    async ({ beforeDelete, persisted }) => {
      const entry = createRunEntry({
        cleanup: "delete",
        expectsCompletionMessage: true,
        childSessionIdentity: { ...childSessionIdentity },
      });
      const runs = new Map([[entry.runId, entry]]);
      const persistedSnapshots: SubagentRunRecord[] = [];
      const announceRelease = createDeferredCore<AnnounceFlowOutcome>();
      const deleteHandoff = createDeferredCore();
      const runSubagentAnnounceFlow = vi.fn(
        async (
          announceParams: Parameters<LifecycleControllerParams["runSubagentAnnounceFlow"]>[0],
        ) => {
          if (beforeDelete) {
            await mutateLifecycleRun(entry, (draft) => {
              draft.delivery = { ...draft.delivery, ...beforeDelete };
            });
          }
          try {
            deleteHandoff.resolve(await announceParams.deleteChildSession?.());
          } catch (error) {
            deleteHandoff.reject(error);
            throw error;
          }
          return await announceRelease.promise;
        },
      );
      const controller = createLifecycleController({
        entry,
        runs,
        beforeWrite: vi.fn(({ postimages }) => {
          const postimage = postimages.get(entry.runId);
          if (postimage) {
            persistedSnapshots.push(structuredClone(postimage));
          }
        }),
        runSubagentAnnounceFlow,
      });

      const join = observeRootWork();
      try {
        await completeRun(controller, entry, {
          triggerCleanup: true,
          terminalReply: { disposition: "visible", text: "final completion reply" },
        });
        await deleteHandoff.promise;
        expect(gatewayMocks.callGateway).toHaveBeenCalledWith(
          expect.objectContaining({ method: "sessions.delete" }),
        );
        expect(readLifecycleRun(entry).deleteCleanupDispatchedAt).toBeTypeOf("number");
        expect(
          markSubagentRunPausedAfterYield({
            entry: structuredClone(readLifecycleRun(entry)),
            endedAt: 4_001,
          }),
        ).toBe(false);
        expect(readLifecycleRun(entry).pauseReason).toBeUndefined();
        expect(readLifecycleRun(entry).endedReason).toBe(SUBAGENT_ENDED_REASON_COMPLETE);

        const deleteSnapshot = persistedSnapshots.find(
          (snapshot) => snapshot.deleteCleanupDispatchedAt !== undefined,
        );
        expect(deleteSnapshot).toMatchObject({
          completion: {
            required: true,
            resultText: "final completion reply",
          },
          delivery: {
            ...persisted,
            payload: {
              requesterSessionKey: "agent:main:main",
              childSessionKey: "agent:main:subagent:child",
              task: "finish the task",
              outcome: { status: "ok" },
              terminalReply: { disposition: "visible", text: "final completion reply" },
            },
          },
        });
        expect(deleteSnapshot?.delivery?.attemptCount).toBeUndefined();
        expect(deleteSnapshot?.delivery?.lastAttemptAt).toBeUndefined();
      } finally {
        announceRelease.resolve("delivered");
        await join();
      }
      expect(runs.has(entry.runId)).toBe(false);
    },
  );

  it("does not hand off delete cleanup when the replay payload cannot be persisted", async ({
    signal,
  }) => {
    const entry = createRunEntry({
      cleanup: "delete",
      expectsCompletionMessage: true,
      childSessionIdentity: { ...childSessionIdentity },
    });
    const runs = new Map([[entry.runId, entry]]);
    const beforeWrite = vi.fn();
    const attemptDelete = createDeferredCore();
    const deleteResult = createDeferredCore();
    const announceEntered = createDeferredCore();
    const announceRelease = createDeferredCore<AnnounceFlowOutcome>();
    const runSubagentAnnounceFlow = vi.fn(
      async (
        announceParams: Parameters<LifecycleControllerParams["runSubagentAnnounceFlow"]>[0],
      ) => {
        announceEntered.resolve();
        await attemptDelete.promise;
        try {
          deleteResult.resolve(await announceParams.deleteChildSession?.());
        } catch (error) {
          deleteResult.reject(error);
        }
        return announceRelease.promise;
      },
    );
    const controller = createLifecycleController({
      entry,
      runs,
      beforeWrite,
      runSubagentAnnounceFlow,
    });

    const join = observeRootWork();
    try {
      await completeRun(controller, entry, {
        triggerCleanup: true,
        terminalReply: { disposition: "visible", text: "final completion reply" },
      });
      await withinTest(announceEntered.promise, signal);
      expect(runSubagentAnnounceFlow).toHaveBeenCalledOnce();
      beforeWrite.mockImplementationOnce(() => {
        throw new Error("registry store boom");
      });

      const rejectedWrite = expect(deleteResult.promise).rejects.toMatchObject({
        outcome: "not-committed",
        cause: { message: "registry store boom" },
      });
      attemptDelete.resolve();
      await rejectedWrite;
      expect(gatewayMocks.callGateway).not.toHaveBeenCalledWith(
        expect.objectContaining({ method: "sessions.delete" }),
      );
      expect(readLifecycleRun(entry).deleteCleanupDispatchedAt).toBeUndefined();
      expect(readLifecycleRun(entry).delivery?.payload).toBeUndefined();
    } finally {
      attemptDelete.resolve();
      announceRelease.resolve("delivered");
      await join();
    }
    expect(runs.has(entry.runId)).toBe(false);
  });

  it("discards completion capture when an authoritative yield arrives during the await", async () => {
    const { entry, controller, captured, captureSubagentCompletionReply, waitForCapture } =
      createCaptureFixture(createRunEntry({ expectsCompletionMessage: false }));

    const completion = completeRun(controller, entry, {
      triggerCleanup: true,
      terminalReply: undefined,
    });
    await waitForCapture(completion);
    expect(captureSubagentCompletionReply).toHaveBeenCalledOnce();
    await mutateLifecycleRun(entry, (draft) => {
      expect(markSubagentRunPausedAfterYield({ entry: draft, endedAt: 4_001 })).toBe(true);
    });
    captured.resolve("stale pre-yield reply");
    await completion;

    expect(readLifecycleRun(entry)).toMatchObject({
      pauseReason: "sessions_yield",
      completion: { required: false },
    });
    expect(readLifecycleRun(entry).completion?.resultText).toBeUndefined();
    expect(readLifecycleRun(entry).completion?.capturedAt).toBeUndefined();
  });

  it("abandons a killed callback tail after success becomes canonical", async () => {
    const entry = createRunEntry({ expectsCompletionMessage: true });
    const joinCleanup = observeRootWork();
    let releaseKilledTiming: (() => void) | undefined;
    helperMocks.persistSubagentSessionTiming
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseKilledTiming = resolve;
          }),
      )
      .mockResolvedValueOnce(undefined);
    const runSubagentAnnounceFlow = vi.fn<LifecycleControllerParams["runSubagentAnnounceFlow"]>(
      async () => "delivered",
    );
    const controller = createLifecycleController({
      entry,
      runSubagentAnnounceFlow,
      captureSubagentCompletionReply: vi.fn(async () => "Canonical success."),
    });

    const killed = controller.completeSubagentRun(
      makeKilledSubagentCompletion(entry, {
        triggerCleanup: true,
      }),
    );
    await waitForLifecycleState(() =>
      expect(helperMocks.persistSubagentSessionTiming).toHaveBeenCalledOnce(),
    );
    const success = completeRun(controller, entry, {
      endedAt: 4_001,
      triggerCleanup: true,
      terminalReply: { disposition: "visible", text: "Canonical success." },
    });
    await waitForLifecycleState(() =>
      expect(helperMocks.persistSubagentSessionTiming).toHaveBeenCalledTimes(2),
    );
    releaseKilledTiming?.();
    await Promise.all([killed, success]);
    await joinCleanup();

    expect(readLifecycleRun(entry)).toMatchObject({
      endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
      execution: { outcome: { status: "ok" } },
    });
    expect(loadSubagentRegistryFromSqlite().get(entry.runId)?.completion).toMatchObject({
      terminalReply: { disposition: "visible", text: "Canonical success." },
      resultText: "Canonical success.",
    });
    expect(runSubagentAnnounceFlow).toHaveBeenCalledOnce();
    expect(runSubagentAnnounceFlow.mock.calls[0]?.[0]).toMatchObject({
      outcome: { status: "ok" },
      roundOneReply: "Canonical success.",
    });
  });

  it("keeps requester stop delivery suppressed when provider completion wins", async () => {
    const entry = makeProvisionalKilledRunEntry({
      expectsCompletionMessage: true,
      killReconciliation: {
        killedAt: 4_000,
        suppressTaskDelivery: true,
      },
    });
    const runSubagentAnnounceFlow = vi.fn<LifecycleControllerParams["runSubagentAnnounceFlow"]>(
      async () => "delivered",
    );
    const emitSubagentEndedHookForRun = vi.fn(async () => {});
    const controller = createLifecycleController({
      entry,
      runSubagentAnnounceFlow,
      shouldEmitEndedHookForRun: () => true,
      emitSubagentEndedHookForRun,
    });

    await completeRun(controller, entry, {
      endedAt: 4_001,
      triggerCleanup: true,
      terminalReply: { disposition: "visible", text: "final completion reply" },
    });

    await waitForLifecycleState(() =>
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number"),
    );
    expect(runSubagentAnnounceFlow).not.toHaveBeenCalled();
    expect(readLifecycleRun(entry).delivery?.status).toBe("not_required");
    expect(readLifecycleRun(entry).suppressCompletionDelivery).toBeUndefined();
    expect(emitSubagentEndedHookForRun).toHaveBeenCalledWith(
      expect.objectContaining({
        entry: expect.objectContaining({
          runId: entry.runId,
          execution: expect.objectContaining({
            outcome: expect.objectContaining({ status: "ok" }),
          }),
          delivery: expect.objectContaining({ status: "not_required" }),
        }),
        reason: SUBAGENT_ENDED_REASON_COMPLETE,
      }),
    );
  });

  it("settles a pending continuation election after its delivery was dropped", async () => {
    const entry = createRunEntry({
      endedAt: 4_000,
      outcome: { status: "ok" },
      expectsCompletionMessage: true,
      suppressCompletionDelivery: true,
      continuationElectionPending: true,
    });
    const runSubagentAnnounceFlow = vi.fn<LifecycleControllerParams["runSubagentAnnounceFlow"]>(
      async (params) => {
        params.onContinuationElectionResolved?.({ durableBracketDecision: true });
        return "delivered";
      },
    );
    const controller = createLifecycleController({ entry, runSubagentAnnounceFlow });

    const join = observeRootWork();
    expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
    await join();

    expect(runSubagentAnnounceFlow).toHaveBeenCalledOnce();
    expect(runSubagentAnnounceFlow.mock.calls[0]?.[0]).toMatchObject({
      hasPendingContinuationElection: true,
      suppressRequesterPost: true,
    });
    expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
    expect(readLifecycleRun(entry).continuationElectionPending).toBeUndefined();
  });

  it("keeps an unresolved continuation election open after its delivery was dropped", async () => {
    const entry = createRunEntry({
      endedAt: 4_000,
      outcome: { status: "ok" },
      expectsCompletionMessage: true,
      suppressCompletionDelivery: true,
      continuationElectionPending: true,
    });
    const runSubagentAnnounceFlow = vi.fn<LifecycleControllerParams["runSubagentAnnounceFlow"]>(
      async (params) => {
        await params.onContinuationElectionUnresolved?.();
        return "undelivered";
      },
    );
    const controller = createLifecycleController({ entry, runSubagentAnnounceFlow });

    await startFailedCleanup(controller, entry);

    expect(runSubagentAnnounceFlow).toHaveBeenCalledOnce();
    expect(readLifecycleRun(entry).continuationElectionPending).toBe(true);
    expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
  });

  it("finishes a dropped delivery without the announce flow when no election is owed", async () => {
    const entry = createRunEntry({
      endedAt: 4_000,
      outcome: { status: "ok" },
      expectsCompletionMessage: true,
      suppressCompletionDelivery: true,
      continuationCustodyArmed: false,
    });
    const runSubagentAnnounceFlow = vi.fn<LifecycleControllerParams["runSubagentAnnounceFlow"]>(
      async () => "delivered",
    );
    const controller = createLifecycleController({ entry, runSubagentAnnounceFlow });

    const join = observeRootWork();
    expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
    await join();

    expect(runSubagentAnnounceFlow).not.toHaveBeenCalled();
    expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
  });

  it("finishes cleanup when delivery is dropped while its source is being reserved", async () => {
    const entry = createRunEntry({
      endedAt: 4_000,
      outcome: { status: "ok" },
      expectsCompletionMessage: true,
      continuationCustodyArmed: false,
    });
    const reserve = vi
      .spyOn(announceSources, "reserveSubagentCompletionControllerSource")
      .mockImplementation(async () => {
        readLifecycleRun(entry).suppressCompletionDelivery = true;
        return undefined;
      });
    onTestFinished(() => reserve.mockRestore());
    const runSubagentAnnounceFlow = vi.fn<LifecycleControllerParams["runSubagentAnnounceFlow"]>(
      async () => "delivered",
    );
    const controller = createLifecycleController({ entry, runSubagentAnnounceFlow });

    const join = observeRootWork();
    expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
    await join();

    expect(reserve).toHaveBeenCalledOnce();
    expect(runSubagentAnnounceFlow).not.toHaveBeenCalled();
    expect(runtimeMocks.log).not.toHaveBeenCalledWith(
      expect.stringContaining("requester is unavailable"),
    );
    expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
  });

  it.each([
    {
      name: "failure",
      reason: SUBAGENT_ENDED_REASON_ERROR,
      outcome: { status: "error" as const, error: "provider failed" },
    },
    {
      name: "timeout",
      reason: SUBAGENT_ENDED_REASON_COMPLETE,
      outcome: { status: "timeout" as const },
    },
  ])(
    "restarts cleanup when canonical $name supersedes a killed run",
    async ({ reason, outcome }) => {
      const entry = makeProvisionalKilledRunEntry({
        expectsCompletionMessage: true,
        delivery: {
          status: "delivered",
          announcedAt: 4_000,
          deliveredAt: 4_000,
        },
      });
      const controller = createLifecycleController({ entry });

      await completeRun(controller, entry, {
        endedAt: 4_001,
        outcome,
        reason,
      });

      expect(readLifecycleRun(entry)).toMatchObject({
        endedReason: reason,
        execution: { endedAt: 4_001, outcome: { status: outcome.status } },
        cleanupHandled: false,
        delivery: { status: "pending" },
      });
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
      expect(readLifecycleRun(entry).suppressAnnounceReason).toBeUndefined();
      expect(readLifecycleRun(entry).delivery?.announcedAt).toBeUndefined();
      expect(readLifecycleRun(entry).delivery?.deliveredAt).toBeUndefined();
    },
  );

  it.each([3_999, 4_001])(
    "orders provider completion at %s against accepted cancellation",
    async (endedAt) => {
      const predatesCancellation = endedAt < 4_000;
      const entry = makeProvisionalKilledRunEntry({
        killReconciliation: { killedAt: 4_000, taskCancellationAccepted: true },
      });
      const controller = createLifecycleController({ entry });
      await completeRun(controller, entry, { endedAt, triggerCleanup: !predatesCancellation });
      expect(readLifecycleRun(entry)).toMatchObject(
        predatesCancellation
          ? {
              endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
              execution: { endedAt, outcome: { status: "ok" } },
              cleanupHandled: false,
              suppressAnnounceReason: undefined,
            }
          : {
              endedReason: SUBAGENT_ENDED_REASON_KILLED,
              execution: {
                endedAt: 4_000,
                outcome: { status: "error", error: "agent run aborted" },
              },
              suppressAnnounceReason: "killed",
            },
      );
    },
  );

  it("does not reinterpret a legacy killed row as a provisional cancellation", async () => {
    const entry = createRunEntry({
      endedAt: 4_000,
      endedReason: SUBAGENT_ENDED_REASON_KILLED,
      outcome: { status: "error", error: "legacy cancellation" },
      suppressAnnounceReason: "killed",
      cleanupHandled: true,
      cleanupCompletedAt: 4_000,
    });
    const original = structuredClone(entry);
    const controller = createLifecycleController({ entry });

    await completeRun(controller, entry, { endedAt: 4_001, triggerCleanup: true });

    expect(readLifecycleRun(entry)).toEqual(original);
  });

  it("keeps a confirmed cancellation's pending notice when the killed callback repeats", async () => {
    const entry = createRunEntry({
      endedAt: 4_000,
      endedReason: SUBAGENT_ENDED_REASON_KILLED,
      outcome: { status: "error", error: "agent run aborted" },
      expectsCompletionMessage: true,
      completion: { required: true, resultText: null, capturedAt: 4_000 },
      delivery: { status: "pending" },
      cleanupHandled: true,
    });
    const original = structuredClone(entry);
    const runSubagentAnnounceFlow = vi.fn(async () => "delivered" as const);
    const controller = createLifecycleController({ entry, runSubagentAnnounceFlow });

    await controller.completeSubagentRun(
      makeKilledSubagentCompletion(entry, { triggerCleanup: true }),
    );

    expect(readLifecycleRun(entry).killReconciliation).toBeUndefined();
    expect(readLifecycleRun(entry)).toEqual(original);
    expect(runSubagentAnnounceFlow).not.toHaveBeenCalled();
  });

  it("keeps cancellation that becomes durable during completion capture", async () => {
    const { entry, controller, captured, waitForCapture } = createCaptureFixture(
      makeProvisionalKilledRunEntry(),
    );

    const completion = completeRun(controller, entry, {
      endedAt: 4_001,
      triggerCleanup: true,
      terminalReply: undefined,
    });
    await waitForCapture(completion);
    expect(readLifecycleRun(entry)).toMatchObject({
      endedReason: SUBAGENT_ENDED_REASON_KILLED,
      execution: { endedAt: 4_000 },
      killReconciliation: { killedAt: 4_000 },
    });
    expect(readLifecycleRun(entry).completion?.resultText).toBeUndefined();
    expect(readLifecycleRun(entry).completion?.capturedAt).toBeUndefined();
    expect(readLifecycleRun(entry).completion?.terminalReply).toBeUndefined();
    await mutateLifecycleRun(entry, (draft) => {
      draft.killReconciliation!.taskCancellationAccepted = true;
    });
    captured.resolve("late success");
    await completion;

    expect(readLifecycleRun(entry)).toMatchObject({
      endedReason: SUBAGENT_ENDED_REASON_KILLED,
      execution: {
        endedAt: 4_000,
        outcome: { status: "error", error: "agent run aborted" },
      },
      suppressAnnounceReason: "killed",
      killReconciliation: { killedAt: 4_000 },
      cleanupHandled: true,
      cleanupCompletedAt: 4_000,
    });
    expect(readLifecycleRun(entry).completion?.resultText).toBeUndefined();
    expect(readLifecycleRun(entry).completion?.capturedAt).toBeUndefined();
    expect(readLifecycleRun(entry).completion?.terminalReply).toBeUndefined();
    expect(helperMocks.persistSubagentSessionTiming).not.toHaveBeenCalled();
  });

  it("keeps accepted kill cleanup live when a later completion is rejected", async () => {
    let finishSessionTiming: (() => void) | undefined;
    helperMocks.persistSubagentSessionTiming.mockImplementationOnce(
      async () =>
        await new Promise<void>((resolve) => {
          finishSessionTiming = resolve;
        }),
    );
    const entry = createRunEntry();
    const controller = createLifecycleController({
      entry,
    });

    const killed = controller.completeSubagentRun(
      makeKilledSubagentCompletion(entry, {
        triggerCleanup: true,
      }),
    );
    await waitForLifecycleState(() =>
      expect(helperMocks.persistSubagentSessionTiming).toHaveBeenCalled(),
    );

    await mutateLifecycleRun(entry, (draft) => {
      draft.killReconciliation!.taskCancellationAccepted = true;
    });
    await completeRun(controller, entry, { endedAt: 4_001, triggerCleanup: true });
    finishSessionTiming?.();
    await killed;

    expect(
      browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd,
    ).toHaveBeenCalledTimes(1);
    expect(readLifecycleRun(entry).killReconciliation).toEqual({
      killedAt: 4_000,
      taskCancellationAccepted: true,
    });
  });

  it.each([SUBAGENT_ENDED_REASON_COMPLETE, SUBAGENT_ENDED_REASON_KILLED])(
    "lets an explicit timeout deadline predate accepted cancellation from %s",
    async (reason) => {
      const entry = makeProvisionalKilledRunEntry({
        runTimeoutSeconds: 3,
        endedAt: 5_500,
        killReconciliation: { killedAt: 5_500, taskCancellationAccepted: true },
        cleanupCompletedAt: 5_500,
      });
      const controller = createLifecycleController({
        entry,
      });

      await completeRun(controller, entry, {
        reason,
        startedAt: 2_000,
        endedAt: 6_000,
      });

      expect(readLifecycleRun(entry)).toMatchObject({
        endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
        execution: {
          endedAt: 5_000,
          outcome: { status: "timeout", startedAt: 2_000, endedAt: 5_000 },
        },
      });
    },
  );

  it("retires an old live completion without touching a newer session generation", async () => {
    const entry = makeProvisionalKilledRunEntry({
      cleanup: "delete",
    });
    const newer = createRunEntry({
      runId: "run-2",
      createdAt: 5_000,
      startedAt: 5_000,
    });
    const runs = new Map([
      [entry.runId, entry],
      [newer.runId, newer],
    ]);
    const retireSupersededRun = vi.fn(async (runId: string) => {
      runs.delete(runId);
    });
    const emitSubagentEndedHookForRun = vi.fn(async () => {});
    const runSubagentAnnounceFlow = vi.fn<LifecycleControllerParams["runSubagentAnnounceFlow"]>(
      async () => "delivered",
    );
    const controller = createLifecycleController({
      entry,
      runs,
      retireSupersededRun,
      shouldEmitEndedHookForRun: () => true,
      emitSubagentEndedHookForRun,
      runSubagentAnnounceFlow,
    });

    await completeRun(controller, entry, { endedAt: 3_999, triggerCleanup: true });

    expect(retireSupersededRun).toHaveBeenCalledWith(
      entry.runId,
      expect.objectContaining({ runId: entry.runId, childSessionKey: entry.childSessionKey }),
    );
    expect(runs.has(entry.runId)).toBe(false);
    expect(runs.get(newer.runId)).toBe(newer);
    expect(helperMocks.persistSubagentSessionTiming).not.toHaveBeenCalled();
    expect(lifecycleEventMocks.emitSessionLifecycleEvent).not.toHaveBeenCalled();
    expect(emitSubagentEndedHookForRun).not.toHaveBeenCalled();
    expect(runSubagentAnnounceFlow).not.toHaveBeenCalled();
    expect(
      browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd,
    ).not.toHaveBeenCalled();
    expect(gatewayMocks.callGateway).not.toHaveBeenCalledWith(
      expect.objectContaining({ method: "sessions.delete" }),
    );
  });

  it("discards completion capture when a newer session generation takes ownership", async () => {
    const entry = createRunEntry();
    const runs = new Map([[entry.runId, entry]]);
    const retireSupersededRun = vi.fn(async (runId: string) => {
      runs.delete(runId);
    });
    const { controller, captured, waitForCapture } = createCaptureFixture(entry, {
      runs,
      retireSupersededRun,
    });

    const completion = completeRun(controller, entry, {
      triggerCleanup: true,
      terminalReply: undefined,
    });
    await waitForCapture(completion);
    const newer = createRunEntry({ runId: "run-2", createdAt: 5_000, startedAt: 5_000 });
    runs.set(newer.runId, newer);
    captured.resolve("new generation result");
    await completion;

    expect(runs.has(entry.runId)).toBe(false);
    expect(retireSupersededRun).toHaveBeenCalledWith(
      entry.runId,
      expect.objectContaining({
        runId: entry.runId,
        childSessionKey: entry.childSessionKey,
        completion: expect.objectContaining({ resultText: null }),
      }),
    );
    expect(helperMocks.persistSubagentSessionTiming).not.toHaveBeenCalled();
    expect(lifecycleEventMocks.emitSessionLifecycleEvent).not.toHaveBeenCalled();
  });

  it("rechecks session ownership inside a delayed timing write", async () => {
    const entry = createRunEntry({ generation: 1, createdAt: 1_000, startedAt: 1_000 });
    const runs = new Map([[entry.runId, entry]]);
    const timingEntered = createDeferredCore();
    const timingRelease = createDeferredCore();
    const originalTiming = helperMocks.persistSubagentSessionTiming.getMockImplementation();
    let timingWriteStillOwned: boolean | undefined;
    helperMocks.persistSubagentSessionTiming.mockImplementationOnce(async (...args: unknown[]) => {
      timingEntered.resolve();
      await timingRelease.promise;
      const options = args[1] as { isCurrentGeneration?: () => boolean } | undefined;
      timingWriteStillOwned = options?.isCurrentGeneration?.();
    });
    const retireSupersededRun = vi.fn(async (runId: string) => {
      runs.delete(runId);
    });
    const controller = createLifecycleController({ entry, runs, retireSupersededRun });

    const completion = completeRun(controller, entry, { triggerCleanup: true });
    try {
      await awaitGateBeforeSettlement(
        timingEntered.promise,
        completion,
        "Completion settled before entering timing persistence",
      );
      expect(helperMocks.persistSubagentSessionTiming).toHaveBeenCalledOnce();
      const newer = createRunEntry({
        runId: "run-same-millisecond-newer",
        generation: 2,
        createdAt: entry.createdAt,
        startedAt: entry.execution.startedAt,
      });
      runs.set(newer.runId, newer);
      timingRelease.resolve();
      await completion;

      expect(timingWriteStillOwned).toBe(false);
      expect(retireSupersededRun).toHaveBeenCalledWith(
        entry.runId,
        expect.objectContaining({ runId: entry.runId, childSessionKey: entry.childSessionKey }),
      );
      expect(runs.get(newer.runId)).toBe(newer);
      expect(lifecycleEventMocks.emitSessionLifecycleEvent).not.toHaveBeenCalled();
    } finally {
      timingRelease.resolve();
      try {
        await completion;
      } finally {
        helperMocks.persistSubagentSessionTiming.mockReset();
        if (originalTiming) {
          helperMocks.persistSubagentSessionTiming.mockImplementation(originalTiming);
        }
      }
    }
  });

  it("finalizes restored completion text that predates capturedAt", async () => {
    const entry = createRunEntry({
      completion: { required: false, resultText: "restored final result" },
    });
    const controller = createLifecycleController({ entry });

    await completeRun(controller, entry, { terminalReply: undefined });

    expect(readLifecycleRun(entry).completion?.resultText).toBe("restored final result");
  });

  it.each(["replacement row", "newer child generation"])(
    "does not dispatch browser cleanup after a %s takes ownership",
    async (scenario) => {
      const entry = createRunEntry({
        generation: 1,
        createdAt: 1_000,
        execution: { status: "running", startedAt: 2_000 },
      });
      const runs = new Map([[entry.runId, entry]]);
      const browserLoaderEntered = createDeferredCore();
      const browserLoaderRelease = createDeferredCore();
      const loadCleanupBrowserSessionsForLifecycleEnd = vi.fn(async () => {
        browserLoaderEntered.resolve();
        await browserLoaderRelease.promise;
        return browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd;
      });
      const controller = createLifecycleController({
        entry,
        runs,
        cleanupBrowserSessionsForLifecycleEnd: undefined,
        loadCleanupBrowserSessionsForLifecycleEnd,
      });

      const completion = completeRun(controller, entry, { triggerCleanup: true });
      await browserLoaderEntered.promise;
      const successor = createRunEntry({
        runId: scenario === "replacement row" ? entry.runId : "run-2",
        childSessionKey: entry.childSessionKey,
        generation: 2,
        createdAt: 5_000,
        execution: { status: "running", startedAt: 5_000 },
      });
      runs.set(successor.runId, successor);
      browserLoaderRelease.resolve();
      await completion;

      expect(
        browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd,
      ).not.toHaveBeenCalled();
      expect(readLifecycleRun(entry).browserCleanupDispatchedAt).toBeUndefined();
      expect(successor.execution).toEqual({ status: "running", startedAt: 5_000 });
    },
  );

  registerLifecycleDeliveryReceiptCases({
    createRunEntry,
    createLifecycleController,
    completeRun,
    completeAndJoinCleanup,
    waitForLifecycleState,
  });

  it("persists collector completion and skips announce delivery", async () => {
    const entry = createRunEntry({
      childSessionIdentity: { ...childSessionIdentity },
      expectsCompletionMessage: false,
      retainAttachmentsOnKeep: true,
      collect: true,
      groupId: "swarm:test",
    });
    const runSubagentAnnounceFlow = vi.fn(async () => "delivered" as const);

    const controller = createLifecycleController({
      entry,
      runSubagentAnnounceFlow,
      captureSubagentCompletionReply: vi.fn(async () => "raw collector result"),
    });

    await expect(
      completeRun(controller, entry, { triggerCleanup: true, terminalReply: undefined }),
    ).resolves.toBeUndefined();

    expect(browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKeys: [entry.childSessionKey],
        onWarn: expect.any(Function),
      }),
    );
    expect(runSubagentAnnounceFlow).not.toHaveBeenCalled();
    expect(readLifecycleRun(entry).delivery?.status === "delivered").toBe(false);
    await waitForLifecycleState(() =>
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number"),
    );
    expect(loadSubagentRegistryFromSqlite().get(entry.runId)?.completion?.resultText).toBe(
      "raw collector result",
    );
    expect(readLifecycleRun(entry).collectorCompletion).toEqual({ status: "done" });
    expect(readLifecycleRun(entry).delivery?.status).toBe("not_required");
    expect(readLifecycleRun(entry).delivery?.announcedAt).toBeUndefined();
  });

  it("deletes collector session resources while retaining the waitable record", async () => {
    const entry = createRunEntry({
      childSessionIdentity: { ...childSessionIdentity },
      requesterTurnRunId: "run-requester",
      cleanup: "delete",
      expectsCompletionMessage: false,
      collect: true,
      groupId: "swarm:test",
    });
    const runs = new Map([[entry.runId, entry]]);
    const notifyContextEngineSubagentEnded = vi.fn(async () => {});
    const controller = createLifecycleController({
      entry,
      runs,
      notifyContextEngineSubagentEnded,
      captureSubagentCompletionReply: vi.fn(async () => "raw collector result"),
    });

    await completeRun(controller, entry, { triggerCleanup: true, terminalReply: undefined });

    await waitForLifecycleState(() =>
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number"),
    );
    await waitForLifecycleState(() =>
      expect(gatewayMocks.callGateway).toHaveBeenCalledWith({
        method: "sessions.delete",
        params: {
          key: entry.childSessionKey,
          deleteTranscript: true,
          emitLifecycleHooks: false,
          agentId: "main",
          expectedSessionId: "child-session-id",
          expectedLifecycleRevision: "child-lifecycle-revision",
        },
        timeoutMs: 10_000,
        expectedSessionMutationTarget: {
          agentId: "main",
          sessionKey: entry.childSessionKey,
          sessionId: childSessionIdentity.sessionId,
          storePath: resolvePhysicalSessionStorePath({
            agentId: "main",
            sessionKey: entry.childSessionKey,
          }),
        },
        prepareDispatchCurrent: expect.any(Function),
        onDispatch: expect.any(Function),
        assertDispatchCurrent: expect.any(Function),
      }),
    );
    await waitForLifecycleState(() =>
      expect(notifyContextEngineSubagentEnded).toHaveBeenCalledWith(
        {
          childSessionKey: entry.childSessionKey,
          reason: "deleted",
          agentDir: entry.agentDir,
          workspaceDir: entry.workspaceDir,
        },
        { isCurrent: expect.any(Function), prepareCurrent: expect.any(Function) },
      ),
    );
    expect(helperMocks.safeRemoveAttachmentsDir).toHaveBeenCalledWith(
      expect.objectContaining({ runId: entry.runId, childSessionKey: entry.childSessionKey }),
      expect.any(Function),
    );
    const retained = loadSubagentRegistryFromSqlite().get(entry.runId);
    expect(readLifecycleRun(entry).collectorCompletion).toEqual({ status: "done" });
    expect(retained?.completion?.resultText).toBe("raw collector result");
    expect(readLifecycleRun(entry).completion?.required).toBe(false);
    expect(readLifecycleRun(entry).requesterSettleWake).toBeUndefined();
    expect(readLifecycleRun(entry).retireAfterSettle).toBeUndefined();
  });

  it.each(["tool-only success", "provider failure", "missing output"] as const)(
    "records collector outcome for %s",
    async (scenario) => {
      const structured = { answer: "yes" };
      const entry = createRunEntry({
        childSessionIdentity: { ...childSessionIdentity },
        expectsCompletionMessage: false,
        collect: true,
        outputSchema: { type: "object" },
        ...(scenario === "provider failure"
          ? { structuredOutput: { structured, invalidAttempts: 0 } }
          : {}),
      });
      if (scenario === "tool-only success") {
        const tool = createStructuredOutputTool({ runId: entry.runId, schema: { type: "object" } });
        await tool.execute("tool-call", { result: structured });
      }
      const controller = createLifecycleController({
        entry,
        captureSubagentCompletionReply: vi.fn(async () =>
          scenario === "tool-only success"
            ? ""
            : scenario === "missing output"
              ? "raw collector result"
              : "final completion reply",
        ),
      });
      await completeRun(controller, entry, {
        triggerCleanup: true,
        ...(scenario === "provider failure"
          ? {
              outcome: { status: "error", error: "provider failed after tool output" },
              reason: SUBAGENT_ENDED_REASON_ERROR,
            }
          : {}),
      });
      await waitForLifecycleState(() =>
        expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number"),
      );
      expect(readLifecycleRun(entry).collectorCompletion).toEqual(
        scenario === "missing output"
          ? { status: "failed", schemaError: "structured_output was not called" }
          : { status: scenario === "tool-only success" ? "done" : "failed", structured },
      );
      if (scenario === "tool-only success") {
        expect(readLifecycleRun(entry).execution).toMatchObject({
          status: "terminal",
          outcome: { status: "ok" },
        });
        expect(readLifecycleRun(entry).endedReason).toBe(SUBAGENT_ENDED_REASON_COMPLETE);
      } else if (scenario === "provider failure") {
        expect(readLifecycleRun(entry).execution.outcome).toMatchObject({
          status: "error",
          error: "provider failed after tool output",
        });
      }
    },
  );

  it("archives delete-mode sessions when completion messages are disabled", async () => {
    let finalPostimage: SubagentRunRecord | undefined;
    const persist = vi.fn(({ postimages }: LifecycleFixtureWrite) => {
      for (const row of postimages.values()) {
        if (row) {
          finalPostimage = row;
        }
      }
    });
    const entry = createRunEntry({
      cleanup: "delete",
      expectsCompletionMessage: false,
      spawnMode: "session",
      childSessionIdentity: { ...childSessionIdentity },
    });
    const runs = new Map([[entry.runId, entry]]);
    const runSubagentAnnounceFlow = vi.fn(async () => "delivered" as const);

    const controller = createLifecycleController({
      entry,
      runs,
      beforeWrite: persist,
      runSubagentAnnounceFlow,
    });

    await completeAndJoinCleanup(controller, entry, { triggerCleanup: true });

    expect(gatewayMocks.callGateway).toHaveBeenCalledWith({
      method: "sessions.delete",
      params: {
        key: entry.childSessionKey,
        deleteTranscript: true,
        emitLifecycleHooks: true,
        agentId: "main",
        expectedSessionId: "child-session-id",
        expectedLifecycleRevision: "child-lifecycle-revision",
      },
      timeoutMs: 10_000,
      expectedSessionMutationTarget: {
        agentId: "main",
        sessionKey: entry.childSessionKey,
        sessionId: childSessionIdentity.sessionId,
        storePath: resolvePhysicalSessionStorePath({
          agentId: "main",
          sessionKey: entry.childSessionKey,
        }),
      },
      prepareDispatchCurrent: expect.any(Function),
      onDispatch: expect.any(Function),
      assertDispatchCurrent: expect.any(Function),
    });
    expect(runSubagentAnnounceFlow).not.toHaveBeenCalled();
    expect(finalPostimage?.delivery?.status === "delivered").toBe(false);
    expect(runs.has(entry.runId)).toBe(false);
    expect(finalPostimage?.delivery?.announcedAt).toBeUndefined();
  });

  it("finishes old cleanup without deleting a newer session generation", async () => {
    const entry = createRunEntry({
      cleanup: "delete",
      expectsCompletionMessage: false,
      spawnMode: "session",
      generation: 1,
    });
    const runs = new Map([[entry.runId, entry]]);
    const retireSupersededRun = vi.fn(async () => {});
    const controller = createLifecycleController({ entry, runs, retireSupersededRun });

    const join = observeRootWork();
    expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
    const newer = createRunEntry({
      runId: "run-2",
      generation: 2,
      createdAt: entry.createdAt,
      startedAt: entry.execution.startedAt,
    });
    runs.set(newer.runId, newer);

    await join();
    expect(retireSupersededRun).not.toHaveBeenCalled();
    expect(readLifecycleRun(entry)).toMatchObject({
      cleanupCompletedAt: expect.any(Number),
      execution: { suppressSessionEffects: true },
    });
    expect(runs.get(newer.runId)).toBe(newer);
    expect(gatewayMocks.callGateway).not.toHaveBeenCalledWith(
      expect.objectContaining({ method: "sessions.delete" }),
    );
  });

  it("keeps provisional killed sessions across resumed cleanup", async () => {
    const entry = createRunEntry({
      cleanup: "delete",
      endedAt: 4_000,
      endedReason: SUBAGENT_ENDED_REASON_KILLED,
      outcome: { status: "error", error: "agent run aborted" },
      suppressAnnounceReason: "killed",
      killReconciliation: { killedAt: 4_000 },
      archiveAtMs: 304_000,
      expectsCompletionMessage: false,
    });
    const runs = new Map([[entry.runId, entry]]);
    const controller = createLifecycleController({ entry, runs });

    expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(false);

    expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
    expect(runs.has(entry.runId)).toBe(true);
    expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(false);
    expect(gatewayMocks.callGateway).not.toHaveBeenCalledWith(
      expect.objectContaining({ method: "sessions.delete" }),
    );
  });

  it.each(["run", "session"] as const)(
    "retires bundle MCP runtimes only for run-mode cleanup (%s)",
    async (spawnMode) => {
      const entry = createRunEntry({ endedAt: 4_000, expectsCompletionMessage: false, spawnMode });
      const controller = createLifecycleController({ entry });

      await completeAndJoinCleanup(controller, entry, { triggerCleanup: true });

      const retire = bundleMcpRuntimeMocks.retireSessionMcpRuntimeForSessionKey;
      if (spawnMode === "session") {
        expect(retire).not.toHaveBeenCalled();
      } else {
        expect(retire).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: entry.childSessionIdentity?.sessionId,
            reason: "subagent-run-cleanup",
            preserveActiveLeases: true,
            onError: expect.any(Function),
          }),
        );
      }
    },
  );

  it.each([
    {
      name: "explicit transcript target",
      childSessionKey: "agent:main:subagent:child",
      sessionId: "child-session",
      storePath: "/tmp/openclaw/agents/main/sessions/sessions.json",
    },
    {
      name: "incognito child store",
      childSessionKey: "agent:main:subagent:incognito-child",
      sessionId: "incognito-child-session",
      storePath: undefined,
    },
  ])(
    "captures optional completion without waiting from $name",
    async ({ childSessionKey, sessionId, storePath }) => {
      const durableStorePath = "/tmp/durable-sessions.json";
      const entry = createRunEntry({
        childSessionKey,
        expectsCompletionMessage: false,
        execution: {
          status: "running",
          transcriptTarget: {
            agentId: "main",
            sessionId,
            sessionKey: childSessionKey,
            ...(storePath ? { storePath } : {}),
          },
        },
      });
      const captureSubagentCompletionReply = vi.fn(async () => undefined);

      const controller = createLifecycleController({
        entry,
        captureSubagentCompletionReply,
        getRuntimeConfig: () => ({ session: { store: durableStorePath } }),
        runSubagentAnnounceFlow: vi.fn(async () => "undelivered" as const),
      });

      await expect(
        completeRun(controller, entry, { terminalReply: undefined }),
      ).resolves.toBeUndefined();

      expect(captureSubagentCompletionReply).toHaveBeenCalledWith(entry.childSessionKey, {
        waitForReply: false,
        sessionTarget: {
          agentId: "main",
          sessionId,
          sessionKey: childSessionKey,
          storePath:
            storePath ??
            resolveSessionStorePathForScope({
              agentId: "main",
              sessionKey: childSessionKey,
              storePath: durableStorePath,
            }),
        },
        outcome: {
          status: "ok",
          startedAt: 2_000,
          endedAt: 4_000,
          elapsedMs: 2_000,
        },
      });
    },
  );

  it.each([
    { mode: "optional", waitsForDescendants: false, expectsCompletionMessage: undefined },
    { mode: "required", waitsForDescendants: false, expectsCompletionMessage: true },
    { mode: "descendants", waitsForDescendants: true, expectsCompletionMessage: undefined },
  ])(
    "does not re-run delivered announce during $mode cleanup",
    async ({ waitsForDescendants, expectsCompletionMessage }) => {
      let pendingDescendants = waitsForDescendants ? 1 : 0;
      const entry = createRunEntry({
        delivery: { status: "delivered", announcedAt: 3_500, deliveredAt: 3_500 },
        endedAt: 4_000,
        expectsCompletionMessage,
        ...(waitsForDescendants
          ? { suppressCompletionDelivery: true, wakeOnDescendantSettle: true }
          : {}),
      });
      const persist = vi.fn();
      const runSubagentAnnounceFlow = vi.fn(async () => "delivered" as const);
      const notifyContextEngineSubagentEnded = vi.fn(async () => {});
      const emitSubagentEndedHookForRun = vi.fn(async () => {});

      const controller = createLifecycleController({
        entry,
        beforeWrite: persist,
        countPendingDescendantRuns: async () => pendingDescendants,
        notifyContextEngineSubagentEnded,
        runSubagentAnnounceFlow,
        shouldEmitEndedHookForRun: () => expectsCompletionMessage === true,
        emitSubagentEndedHookForRun,
      });

      await expect(
        completeAndJoinCleanup(controller, entry, {
          triggerCleanup: true,
          terminalReply: expectsCompletionMessage
            ? { disposition: "visible", text: "final completion reply" }
            : undefined,
        }),
      ).resolves.toBeUndefined();

      if (waitsForDescendants) {
        expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
        expect(runSubagentAnnounceFlow).not.toHaveBeenCalled();
        expect(notifyContextEngineSubagentEnded).not.toHaveBeenCalled();
        pendingDescendants = 0;
        await completeAndJoinCleanup(controller, entry, { triggerCleanup: true });
      }
      expect(runSubagentAnnounceFlow).not.toHaveBeenCalled();
      expect(typeof readLifecycleRun(entry).cleanupCompletedAt).toBe("number");
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeGreaterThanOrEqual(4_000);
      expect(notifyContextEngineSubagentEnded).toHaveBeenCalledWith(
        {
          childSessionKey: entry.childSessionKey,
          reason: "completed",
          agentDir: entry.agentDir,
          workspaceDir: entry.workspaceDir,
        },
        { isCurrent: expect.any(Function), prepareCurrent: expect.any(Function) },
      );
      if (expectsCompletionMessage) {
        expect(emitSubagentEndedHookForRun).toHaveBeenCalledExactlyOnceWith({
          entry: expect.objectContaining({
            runId: entry.runId,
            childSessionKey: entry.childSessionKey,
            delivery: expect.objectContaining({ status: "delivered", deliveredAt: 3_500 }),
          }),
          reason: SUBAGENT_ENDED_REASON_COMPLETE,
          sendFarewell: true,
          isCurrent: expect.any(Function),
          prepareCurrent: expect.any(Function),
        });
      }

      expect(persist).toHaveBeenCalled();
    },
  );

  it("suppresses a deferred ended hook after a newer session generation registers", async () => {
    const entry = createRunEntry({
      delivery: { status: "delivered", announcedAt: 3_500, deliveredAt: 3_500 },
      endedAt: 4_000,
      expectsCompletionMessage: true,
      generation: 1,
    });
    const runs = new Map([[entry.runId, entry]]);
    let finishPluginLoad: (() => void) | undefined;
    const emitted = vi.fn();
    const emitSubagentEndedHookForRun = vi.fn(async (params: { isCurrent?: () => boolean }) => {
      await new Promise<void>((resolve) => {
        finishPluginLoad = resolve;
      });
      if (params.isCurrent?.() !== false) {
        emitted();
      }
    });
    const controller = createLifecycleController({
      entry,
      runs,
      shouldEmitEndedHookForRun: () => true,
      emitSubagentEndedHookForRun,
    });

    const completion = completeRun(controller, entry, { triggerCleanup: true });
    await waitForLifecycleState(() => expect(emitSubagentEndedHookForRun).toHaveBeenCalled());
    runs.set(
      "run-2",
      createRunEntry({
        runId: "run-2",
        createdAt: 5_000,
        startedAt: 5_000,
        generation: 2,
      }),
    );
    finishPluginLoad?.();
    await completion;

    expect(emitted).not.toHaveBeenCalled();
  });

  it.each([
    { name: "original window", required: true, redriven: false, replaced: false },
    { name: "explicit retry window", required: true, redriven: true, replaced: false },
    { name: "retired owner", required: true, redriven: false, replaced: true },
  ])(
    "bounds a pending completion handoff by its $name",
    async ({ required, redriven, replaced }) => {
      vi.useFakeTimers();
      vi.setSystemTime(2_000_000);
      const deadlineAt = Date.now() + (redriven ? 3_000 : 1_000);
      const entry = createRunEntry({
        endedAt: Date.now() - (required ? 30 : 5) * 60_000 + 1_000,
        endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
        expectsCompletionMessage: required ? true : undefined,
        completion: { required, resultText: "final answer" },
        delivery: {
          status: "pending",
          ...(redriven ? { windowStartedAt: Date.now(), deadlineAt } : {}),
        },
        outcome: { status: "ok" },
        retainAttachmentsOnKeep: true,
      });
      const pendingHandoff = createDeferredCore<AnnounceFlowOutcome>();
      const announceStarted = createDeferredCore();
      let deliverySignal: AbortSignal | undefined;
      const runSubagentAnnounceFlow = vi.fn<LifecycleControllerParams["runSubagentAnnounceFlow"]>(
        (params) => {
          announceStarted.resolve();
          deliverySignal = params.signal;
          params.signal?.addEventListener(
            "abort",
            () => pendingHandoff.reject(params.signal?.reason),
            {
              once: true,
            },
          );
          return pendingHandoff.promise;
        },
      );
      const runs = new Map([[entry.runId, entry]]);
      const controller = createLifecycleController({ entry, runs, runSubagentAnnounceFlow });
      try {
        expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
        await announceStarted.promise;
        expect(runSubagentAnnounceFlow).toHaveBeenCalledOnce();
        const successor = replaced ? createRunEntry({ runId: entry.runId }) : undefined;
        if (successor) {
          runs.set(entry.runId, successor);
        }

        await vi.advanceTimersByTimeAsync(deadlineAt - Date.now() - 1);
        expect(readLifecycleRun(entry).delivery?.status).toBe("pending");
        expect(completionDeliveryMocks.settleSubagentCompletionInHistory).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);

        expect(deliverySignal?.aborted).toBe(true);
        await waitForLifecycleState(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
        if (successor) {
          expect(runs.get(entry.runId)).toBe(successor);
          expect(completionDeliveryMocks.settleSubagentCompletionInHistory).not.toHaveBeenCalled();
        } else {
          expect(readLifecycleRun(entry).delivery?.status).toBe("delivered");
          expect(readLifecycleRun(entry).delivery?.payload).toBeUndefined();
          expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
        }
      } finally {
        pendingHandoff.resolve("undelivered");
        await vi.advanceTimersByTimeAsync(0);
        controller.clearRuntimeState();
        vi.useRealTimers();
      }
    },
  );

  it("retires delivery expiry when requester execution starts and records its eventual success", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);
    const entry = createRunEntry({
      endedAt: Date.now() - 30 * 60_000 + 1_000,
      endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
      expectsCompletionMessage: true,
      completion: { required: true, resultText: "final answer" },
      delivery: { status: "pending" },
      outcome: { status: "ok" },
      retainAttachmentsOnKeep: true,
    });
    const requester = createEnteredGate();
    let deliverySignal: AbortSignal | undefined;
    const runSubagentAnnounceFlow = vi.fn<LifecycleControllerParams["runSubagentAnnounceFlow"]>(
      async (params) => {
        deliverySignal = params.signal;
        params.onExecutionStarted?.();
        await requester.wait();
        return "delivered";
      },
    );
    const controller = createLifecycleController({ entry, runSubagentAnnounceFlow });
    const join = observeRootWork();
    try {
      expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
      await requester.entered;
      expect(runSubagentAnnounceFlow).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1_001);
      expect(deliverySignal?.aborted).toBe(false);
      expect(readLifecycleRun(entry).delivery?.status).toBe("pending");
      requester.release();
      await join();
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      expect(readLifecycleRun(entry).delivery?.status).toBe("delivered");
      expect(readLifecycleRun(entry).delivery?.nextAttemptAt).toBeUndefined();
      expect(runSubagentAnnounceFlow).toHaveBeenCalledOnce();
      expect(completionDeliveryMocks.settleSubagentCompletionInHistory).not.toHaveBeenCalled();
    } finally {
      requester.release();
      await vi.advanceTimersByTimeAsync(0);
      controller.clearRuntimeState();
      vi.useRealTimers();
    }
  });

  it.each([
    {
      name: "timeout",
      endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
      outcome: { status: "timeout" as const },
    },
    {
      name: "error",
      endedReason: SUBAGENT_ENDED_REASON_ERROR,
      outcome: { status: "error" as const, error: "child failed" },
    },
    {
      name: "killed without a result",
      endedReason: SUBAGENT_ENDED_REASON_KILLED,
      outcome: undefined,
    },
    {
      name: "killed with a saved result",
      endedReason: SUBAGENT_ENDED_REASON_KILLED,
      outcome: { status: "ok" as const },
    },
  ])(
    "keeps $name completion cleanup terminal when settling in history",
    async ({ endedReason, outcome }) => {
      let finalPostimage: SubagentRunRecord | undefined;
      const beforeWrite = vi.fn(({ postimages }: LifecycleFixtureWrite) => {
        for (const row of postimages.values()) {
          if (row) {
            finalPostimage = row;
          }
        }
      });
      const entry = createRunEntry({
        endedAt: 4_000,
        endedReason,
        expectsCompletionMessage: true,
        delivery: { status: "pending", lastError: "gateway request timeout for agent" },
        outcome,
        retainAttachmentsOnKeep: true,
      });
      const runs = new Map([[entry.runId, entry]]);

      const controller = createLifecycleController({
        entry,
        runs,
        beforeWrite,
        captureSubagentCompletionReply: vi.fn(async () => undefined),
      });

      const join = observeRootWork();
      await controller.finalizeResumedAnnounceGiveUp({
        entry,
      });
      await join();

      expect(finalPostimage?.delivery?.payload).toBeUndefined();
      expect(finalPostimage?.delivery?.suspendedAt).toBeUndefined();
      expect(finalPostimage?.delivery?.suspendedReason).toBeUndefined();
      if (endedReason === SUBAGENT_ENDED_REASON_KILLED && outcome === undefined) {
        expect(runs.has(entry.runId)).toBe(false);
      } else {
        const saved = readLifecycleRun(entry);
        expect(saved.cleanupCompletedAt).toBeTypeOf("number");
        expect(saved.execution.outcome).toEqual(outcome);
      }
      expect(beforeWrite).toHaveBeenCalled();
    },
  );

  it.each([
    { requesterSessionKey: "main", recorded: "rev", live: "rev", settles: true },
    { requesterSessionKey: "agent:main:main", recorded: "rev", live: "rev", settles: true },
    { requesterSessionKey: "main", recorded: undefined, live: undefined, settles: true },
    {
      requesterSessionKey: "main",
      recorded: "rev",
      live: "rev",
      liveChainId: "chain-of-a-later-turn",
      settles: true,
    },
    { requesterSessionKey: "main", recorded: undefined, live: "after-reset", settles: false },
    {
      requesterSessionKey: "main",
      recorded: undefined,
      live: undefined,
      liveSessionId: "replacement-session",
      settles: false,
    },
  ])(
    "give-up for $requesterSessionKey (recorded=$recorded, live=$live, session=$liveSessionId, chain=$liveChainId) settles: $settles",
    async ({ requesterSessionKey, recorded, live, liveSessionId, liveChainId, settles }) => {
      const requester = {
        sessionId: liveSessionId ?? "requester-session",
        lifecycleRevision: live,
        continuationChainId: liveChainId ?? "requester-chain",
        updatedAt: 1,
      };
      using entryRead = vi
        .spyOn(deliveryRuntime, "loadSessionEntryByKey")
        .mockImplementation(async (key) => (key === "agent:main:main" ? requester : undefined));
      const entry = createRunEntry({
        requesterSessionKey,
        requesterAgentId: "main",
        completionRequesterSessionId: "requester-session",
        completionRequesterLifecycleRevision: recorded,
        completionRequesterContinuationChainId: "requester-chain",
        endedAt: 4_000,
        endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
        expectsCompletionMessage: true,
        delivery: { status: "pending" },
        outcome: { status: "ok" },
        retainAttachmentsOnKeep: true,
      });
      const controller = createLifecycleController({
        entry,
        getRuntimeConfig: () => ({ agents: { defaults: { continuation: { enabled: true } } } }),
      });
      const settle = completionDeliveryMocks.settleSubagentCompletionInHistory;
      settle.mockClear();

      const join = observeRootWork();
      await controller.finalizeResumedAnnounceGiveUp({ entry });
      await join();

      expect(entryRead).toHaveBeenCalledWith("agent:main:main", "main");
      expect(settle).toHaveBeenCalledTimes(settles ? 1 : 0);
      expect(readLifecycleRun(entry).delivery?.status).toBe(settles ? "delivered" : "not_required");
    },
  );

  registerNativeCompletionAuthorityTest({
    createRunEntry,
    createLifecycleController,
    completeRun,
    helperMocks,
  });

  registerPrivateCompletionSettlementTests({
    createRunEntry,
    createLifecycleController,
    completionDeliveryMocks,
  });

  it("does not let a late announce failure reclaim a pending yielded batch", async () => {
    const entry = createRunEntry({
      endedAt: Date.now(),
      outcome: { status: "ok" },
      requesterTurnRunId: "run-requester",
      expectsCompletionMessage: true,
      retainAttachmentsOnKeep: true,
      completion: { required: true, resultText: "child result" },
      delivery: { status: "pending" },
    });
    const announce = createEnteredGate();
    const runSubagentAnnounceFlow = vi.fn<LifecycleControllerParams["runSubagentAnnounceFlow"]>(
      async (params) => {
        await announce.wait();
        await params.onDeliveryResult?.({
          delivered: false,
          path: "direct",
          error: "obsolete announce failure",
        });
        return "undelivered";
      },
    );
    const controller = createLifecycleController({
      entry,
      runSubagentAnnounceFlow,
      maybeWakeRequesterAfterAllChildrenSettled: async () => false,
    });
    const join = observeRootWork();
    try {
      controller.startSubagentAnnounceCleanupFlow(entry);
      await announce.entered;
      expect(runSubagentAnnounceFlow).toHaveBeenCalledOnce();
      await mutateLifecycleRun(entry, (draft) => {
        draft.requesterTurnYielded = true;
      });
      await settleRequesterTurn(controller, entry);
      const batch = structuredClone(readLifecycleRun(entry).requesterSettleWake);
      announce.release();
      await join();
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
      expect(readLifecycleRun(entry).requesterSettleWake).toEqual(batch);
      expect(readLifecycleRun(entry).delivery).toMatchObject({
        status: "pending",
        disposition: undefined,
      });
      expect(readLifecycleRun(entry).delivery?.lastError).toBeUndefined();
      expect(readLifecycleRun(entry).delivery?.nextAttemptAt).toBeUndefined();
    } finally {
      announce.release();
      controller.clearRuntimeState();
    }
  });

  it.each([
    { waitingOn: "announce", outcome: "undelivered" },
    { waitingOn: "mirror", outcome: "undelivered" },
    { waitingOn: "active-send", outcome: "delivered" },
    { waitingOn: "delivered-mirror", outcome: "undelivered" },
  ] as const)(
    "preserves requester-settle delivery while $outcome cleanup awaits $waitingOn",
    async ({ waitingOn, outcome }) => {
      const entry = createRunEntry({
        endedAt: Date.now(),
        outcome: { status: "timeout" },
        requesterTurnRunId: "run-requester",
        expectsCompletionMessage: true,
        retainAttachmentsOnKeep: true,
        completion: { required: true, resultText: "child timed out" },
        delivery: { status: "pending", attemptCount: 1 },
      });
      entry.delivery!.payload = loadPendingFinalDeliveryPayload(entry);
      const announce = createEnteredGate();
      const mirrorStarted = createDeferredCore();
      const settled = createDeferredCore();
      const mirror = createDeferredCore<{ messages: unknown[] }>();
      const runSubagentAnnounceFlow = vi.fn<LifecycleControllerParams["runSubagentAnnounceFlow"]>(
        async (params) => {
          if (waitingOn === "active-send") {
            await params.onDeliveryResult?.({
              delivered: true,
              path: "direct",
              deliveredAt: 12_345,
            });
          }
          await announce.wait();
          if (waitingOn === "active-send") {
            return outcome;
          }
          await params.onDeliveryResult?.({
            delivered: false,
            path: "direct",
            error: "completion agent did not produce a visible reply",
          });
          return outcome;
        },
      );
      gatewayMocks.callGateway.mockImplementation(() => {
        mirrorStarted.resolve();
        return mirror.promise;
      });
      const controller = createLifecycleController({
        entry,
        runSubagentAnnounceFlow,
        maybeWakeRequesterAfterAllChildrenSettled: async (params) => {
          await params.completeBatch(
            [params.settledEntry],
            params.settledEntry.requesterSettleWake?.rearmGeneration,
            {
              delivered: true,
              path: "direct",
              deliveredAt: 12_345,
              requesterVisibleFinalDelivered: true,
            },
          );
          settled.resolve();
          return true;
        },
      });

      const join = observeRootWork();
      try {
        expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
        await announce.entered;
        expect(runSubagentAnnounceFlow).toHaveBeenCalledOnce();
        if (waitingOn === "mirror" || waitingOn === "delivered-mirror") {
          announce.release();
          await mirrorStarted.promise;
          expect(gatewayMocks.callGateway).toHaveBeenCalledWith(
            expect.objectContaining({ method: "chat.history" }),
          );
        }
        const announceParams = runSubagentAnnounceFlow.mock.calls[0]![0];
        expect(announceParams.isCompletionDeliveryAllowed?.()).toBe(true);
        await mutateLifecycleRun(entry, (draft) => {
          draft.requesterTurnYielded = true;
        });
        expect(await settleRequesterTurn(controller, entry)).toBe(true);
        await settled.promise;
        expect(readLifecycleRun(entry).delivery?.status).toBe("delivered");
        expect.soft(readLifecycleRun(entry).delivery?.payload).toBeUndefined();
        expect.soft(readLifecycleRun(entry).delivery?.attemptCount).toBeUndefined();
        expect(readLifecycleRun(entry).requesterSettleWake).toBeUndefined();
        expect(announceParams.isCompletionOwnedByRequesterYield?.()).toBe(false);
        expect.soft(announceParams.isCompletionDeliveryAllowed?.()).toBe(false);

        announce.release();
        mirror.resolve({
          messages:
            waitingOn === "delivered-mirror"
              ? [
                  {
                    role: "assistant",
                    provider: "openclaw",
                    model: "delivery-mirror",
                    timestamp: 12_300,
                    idempotencyKey: buildExpectedAnnounceIdempotencyKey(entry),
                    content: "child timed out",
                  },
                ]
              : [],
        });
        await join();
        expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
        expect(readLifecycleRun(entry).delivery).toMatchObject({
          status: "delivered",
          disposition: "delivered",
          deliveredAt: 12_345,
          announcedAt: 12_345,
          lastError: undefined,
          attemptCount: undefined,
        });
        expect(readLifecycleRun(entry).delivery?.payload).toBeUndefined();
      } finally {
        announce.release();
        mirror.resolve({ messages: [] });
        await join();
        expect(getActiveGatewayRootWorkCount()).toBe(0);
        controller.clearRuntimeState();
      }
    },
  );

  registerDeliveryMirrorCases({
    createLifecycleController,
    waitForLifecycleState,
    callGateway: gatewayMocks.callGateway,
  });

  it("skips browser cleanup when steer restart suppresses cleanup flow", async () => {
    const entry = createRunEntry({
      expectsCompletionMessage: false,
    });
    const runSubagentAnnounceFlow = vi.fn(async () => "delivered" as const);

    const controller = createLifecycleController({
      entry,
      suppressAnnounceForSteerRestart: () => true,
      runSubagentAnnounceFlow,
    });

    await expect(completeRun(controller, entry, { triggerCleanup: true })).resolves.toBeUndefined();

    expect(
      browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd,
    ).not.toHaveBeenCalled();
    expect(runSubagentAnnounceFlow).not.toHaveBeenCalled();
  });

  it("does not apply a queued cancellation to a same-id successor", async () => {
    const entry = createRunEntry({
      generation: 1,
      expectsCompletionMessage: false,
    });
    const runs = new Map([[entry.runId, entry]]);
    const successor = createRunEntry({
      generation: 2,
      createdAt: 5_000,
      execution: { status: "running", startedAt: 5_000 },
    });
    const controller = createLifecycleController({ entry, runs });
    const firstCleanupGate = createEnteredGate();
    browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd.mockImplementationOnce(
      firstCleanupGate.wait,
    );

    const firstCompletion = completeRun(controller, entry, {
      triggerCleanup: true,
    });
    await firstCleanupGate.entered;
    const staleCancellation = controller.completeSubagentRun(
      makeKilledSubagentCompletion(entry, {
        expectedEntry: entry,
        endedAt: 4_001,
        outcome: { status: "error", error: "stale cancellation" },
        triggerCleanup: true,
      }),
    );
    runs.set(entry.runId, successor);

    firstCleanupGate.release();
    const results = await Promise.allSettled([firstCompletion, staleCancellation]);
    expect(results[0]).toMatchObject({ status: "fulfilled" });
    expect(results[1]).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({
        name: "SubagentRegistryMutationRejectedError",
      }),
    });

    expect(runs.get(entry.runId)).toBe(successor);
    expect(successor.execution).toEqual({ status: "running", startedAt: 5_000 });
    expect(successor.endedReason).toBeUndefined();
  });

  it("drains the retire + announce tail for a duplicate completion held behind a slow first browser cleanup", async ({
    signal,
  }) => {
    const entry = createRunEntry({
      expectsCompletionMessage: true,
    });
    const announceEntered = createDeferredCore();
    const runSubagentAnnounceFlow = vi.fn(async () => {
      announceEntered.resolve();
      return "delivered" as const;
    });
    const controller = createLifecycleController({ entry, runSubagentAnnounceFlow });

    const releaseFirstCleanup = createDeferredCore();
    let firstCleanupParams:
      | Parameters<
          typeof import("../../../browser-lifecycle-cleanup.js").cleanupBrowserSessionsForLifecycleEnd
        >[0]
      | undefined;
    const firstCleanupEntered = createDeferredCore();
    browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd.mockImplementationOnce(
      (params) => {
        firstCleanupParams = params;
        firstCleanupEntered.resolve();
        return releaseFirstCleanup.promise;
      },
    );

    const completeParams = {
      runId: entry.runId,
      endedAt: 4_000,
      outcome: { status: "ok" as const },
      reason: SUBAGENT_ENDED_REASON_COMPLETE,
      triggerCleanup: true,
      terminalReply: { disposition: "visible" as const, text: "final completion reply" },
    };

    const joinCleanup = observeRootWork();
    const firstCompletion = controller.completeSubagentRun(completeParams);
    try {
      await withinTest(firstCleanupEntered.promise, signal);

      await controller.completeSubagentRun({ ...completeParams, endedAt: 3_999 });
      await withinTest(announceEntered.promise, signal);

      expect(
        browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd,
      ).toHaveBeenCalledTimes(1);
      expect(readLifecycleRun(entry).browserCleanupDispatchedAt).toBeTypeOf("number");
      expect(readLifecycleRun(entry).execution.endedAt).toBe(4_000);
      expect(helperMocks.persistSubagentSessionTiming).toHaveBeenCalledOnce();
      expect(bundleMcpRuntimeMocks.retireSessionMcpRuntimeForSessionKey).toHaveBeenCalled();
      expect(runSubagentAnnounceFlow).toHaveBeenCalled();
      expect(firstCleanupParams?.isCurrent?.()).toBe(true);
      expect(await firstCleanupParams?.prepareCurrent?.()).toBe(true);
    } finally {
      releaseFirstCleanup.resolve();
      await expect(firstCompletion).resolves.toBeUndefined();
      await joinCleanup();
    }
  });

  it("does not invalidate an active timeout tail when a published timeout is observed again", async ({
    signal,
  }) => {
    const entry = createRunEntry({
      expectsCompletionMessage: true,
      runTimeoutSeconds: 2,
    });
    const timingEntered = createDeferredCore();
    const releaseTiming = createDeferredCore();
    helperMocks.persistSubagentSessionTiming.mockImplementationOnce(() => {
      timingEntered.resolve();
      return releaseTiming.promise;
    });
    const runSubagentAnnounceFlow = vi.fn<LifecycleControllerParams["runSubagentAnnounceFlow"]>(
      async () => "delivered",
    );
    const controller = createLifecycleController({ entry, runSubagentAnnounceFlow });
    const completeParams = {
      runId: entry.runId,
      endedAt: 4_000,
      outcome: { status: "timeout" as const },
      reason: SUBAGENT_ENDED_REASON_COMPLETE,
      triggerCleanup: true,
    };

    const joinCleanup = observeRootWork();
    const firstCompletion = controller.completeSubagentRun(completeParams);
    try {
      await withinTest(timingEntered.promise, signal);
      expect(helperMocks.persistSubagentSessionTiming).toHaveBeenCalledOnce();
      await mutateLifecycleRun(entry, (draft) => {
        draft.endedHookEmittedAt = 4_000;
      });

      await controller.completeSubagentRun(completeParams);
    } finally {
      releaseTiming.resolve();
      await firstCompletion;
      await joinCleanup();
    }

    expect(runSubagentAnnounceFlow).toHaveBeenCalledOnce();
    expect(runSubagentAnnounceFlow.mock.calls[0]?.[0]).toMatchObject({
      outcome: { status: "timeout" },
    });
  });
});

describe("requester settle wake trigger", () => {
  beforeEach(() => {
    mockHistoryCompletionSettlementOwner(completionDeliveryMocks);
    helperMocks.safeRemoveAttachmentsDir.mockClear();
    bundleMcpRuntimeMocks.retireSessionMcpRuntimeForSessionKey.mockReset().mockResolvedValue(true);
    internalSessionEffectsMocks.removeInternalSessionEffectsSession
      .mockReset()
      .mockResolvedValue(undefined);
  });

  it.each(["completed", "stale-after-resolution", "restart-before-admission"] as const)(
    "owns context cleanup after its caller scope drains (%s)",
    async (mode) => {
      resetGatewayWorkAdmission();
      await engineTest.resetContextEngineRuntimeQuarantineForTests();
      runtimeMocks.log.mockClear();
      const registry = createEmptyPluginRegistry();
      const resources = new PluginRegistryInspectionResources(retireInspectionInstances);
      resources.attach(registry);
      const retire = vi.fn();
      resources.register("fixture", { id: "cleanup-resource", dispose: retire });
      const factoryStarted = createDeferredCore();
      const factoryGate = createDeferredCore();
      const disposalStarted = createDeferredCore();
      const disposalGate = createDeferredCore();
      const descendantGate = createDeferredCore();
      const descendantDone = createDeferredCore();
      const onSubagentEnded = vi.fn(async () => {});
      const dispose = vi.fn(async () => {
        expect(retire).not.toHaveBeenCalled();
        disposalStarted.resolve();
        await disposalGate.promise;
      });
      const factory = vi.fn(async () => {
        expect(getAsyncWorkSignal()?.aborted).toBe(false);
        factoryStarted.resolve();
        await factoryGate.promise;
        return Object.assign(new LegacyContextEngine(), { onSubagentEnded, dispose });
      });
      registerContextEngineInRegistry(registry, "cleanup-owned", factory, "plugin:fixture");
      registerContextEngineInRegistry(registry, "legacy", () => new LegacyContextEngine(), "core");
      vi.mocked(getRuntimeConfig).mockReturnValue(
        engineTest.contextEngineConfig("cleanup-owned", "fixture"),
      );
      vi.mocked(loadAgentRuntimePluginRegistryHandle).mockReturnValue(registry);
      using warn = vi.spyOn(subagentRegistryLog, "warn").mockImplementation(() => {});
      const cleanup = createSubagentRegistryContextCleanup({
        isEndedHookOwnerCurrent: () => false,
      });
      const entry = makeRunModeCleanupEntry("closed-cleanup-caller", { generation: 1 });
      const runs = new Map([[entry.runId, entry]]);
      const cleanupDone = createDeferredCore();
      const controller = createLifecycleController({
        entry,
        runs,
        notifyContextEngineSubagentEnded: async (params, options) => {
          try {
            await cleanup.notifyContextEngineSubagentEnded(params, options);
            void trackAsyncWork(async () => {
              await descendantGate.promise;
              descendantDone.resolve();
            }).catch((error: unknown) => warn("descendant admission failed", { error }));
          } finally {
            cleanupDone.resolve();
          }
        },
      });
      const caller = new AsyncWorkScope();
      const continuation = caller.run(() => AsyncLocalStorage.snapshot());
      const suspension = tryBeginGatewaySuspendAdmission(() => {});
      expect(suspension?.commit()).toBe(true);
      try {
        await continuation(() =>
          finishCleanup(controller, entry, {
            skipRequesterSettleWake: true,
          }),
        );
        await caller.drain();
        expect(factory).not.toHaveBeenCalled();
        if (mode === "restart-before-admission") {
          markGatewayRestartDraining();
          await waitForLifecycleState(() =>
            expect(runtimeMocks.log).toHaveBeenCalledWith(
              expect.stringContaining("subagent context-engine cleanup failed"),
            ),
          );
          expect(factory).not.toHaveBeenCalled();
          expect(getActiveGatewayRootWorkCount()).toBe(0);
          expect(await listContextEngineQuarantines()).toEqual([]);
          return;
        }
        expect(suspension?.release()).toBe(true);
        await factoryStarted.promise;
        expect(factory).toHaveBeenCalledOnce();
        if (mode === "stale-after-resolution") {
          runs.set(entry.runId, createRunEntry({ generation: 2 }));
        }
        factoryGate.resolve();
        await disposalStarted.promise;
        expect(getActiveGatewayRootWorkHolders()).toContain("subagents:lifecycle-cleanup");
        await resources.release();
        expect(retire).not.toHaveBeenCalled();
        disposalGate.resolve();
        await cleanupDone.promise;
        expect(retire).toHaveBeenCalledOnce();
        expect(dispose).toHaveBeenCalledOnce();
        expect(onSubagentEnded).toHaveBeenCalledTimes(mode === "completed" ? 1 : 0);
        expect(warn).not.toHaveBeenCalled();
        expect(await listContextEngineQuarantines()).toEqual([]);
        expect(getActiveGatewayRootWorkHolders()).toContain("subagents:lifecycle-cleanup");
        descendantGate.resolve();
        await descendantDone.promise;
        await waitForLifecycleState(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
      } finally {
        suspension?.release();
        factoryGate.resolve();
        disposalGate.resolve();
        descendantGate.resolve();
        await resources.release();
        await waitForLifecycleState(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
        vi.mocked(getRuntimeConfig).mockReset();
        vi.mocked(loadAgentRuntimePluginRegistryHandle).mockReset();
        await engineTest.resetContextEngineRuntimeQuarantineForTests();
        resetGatewayWorkAdmission();
      }
    },
  );

  it("runs a detached settle wake outside a disposed requester transcript owner", async () => {
    const sessionKey = "agent:main:disposed-settle-wake-owner";
    const entry = createRunEntry({ requesterSessionKey: sessionKey, endedAt: 4_000 });
    let disposed = false;
    const wakeReady = createDeferredCore();
    const { requesterTranscriptWrite, withRequesterTranscriptWrite } =
      createRequesterTranscriptWriter(() => disposed);
    const freshTranscriptWrite = vi.fn(async () => {});
    const settleWake = vi.fn(async () => {
      await wakeReady.promise;
      await runWithOwnedSessionTranscriptWrite({ sessionKey }, freshTranscriptWrite);
      return false;
    });
    const controller = createSettleWakeController(entry, settleWake);

    await withOwnedSessionTranscriptWrites(
      { sessionKey, withTranscriptWrite: withRequesterTranscriptWrite },
      async () => {
        await finishCleanup(controller, entry);
      },
    );

    disposed = true;
    wakeReady.resolve();

    await waitForLifecycleState(() => expect(freshTranscriptWrite).toHaveBeenCalledOnce());
    expect(requesterTranscriptWrite).not.toHaveBeenCalled();
    expect(settleWake).toHaveBeenCalledOnce();
  });

  it.each(["replacement row", "newer child generation"])(
    "drops detached cleanup tails after a %s takes ownership",
    async (scenario) => {
      const entry = makeRunModeCleanupEntry("internal-run-1", {
        generation: 1,
        createdAt: 1_000,
        cleanup: "keep",
        execution: {
          startedAt: 2_000,
          outcome: { status: "ok" },
        },
      });
      const runs = new Map([[entry.runId, entry]]);
      const notifyContextEngineSubagentEnded = vi.fn(async () => {});
      const controller = createLifecycleController({
        entry,
        runs,
        notifyContextEngineSubagentEnded,
      });
      const suspension = tryBeginGatewaySuspendAdmission(() => {});
      expect(suspension).not.toBeNull();
      expect(suspension?.commit()).toBe(true);

      await finishCleanup(controller, entry, {
        skipRequesterSettleWake: true,
      });
      const successor = createRunEntry({
        runId: scenario === "replacement row" ? entry.runId : "run-2",
        childSessionKey: entry.childSessionKey,
        generation: 2,
        createdAt: 6_000,
        execution: { status: "running", startedAt: 6_000 },
      });
      runs.set(successor.runId, successor);
      expect(suspension?.release()).toBe(true);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      await waitForLifecycleState(() => expect(getActiveGatewayRootWorkCount()).toBe(0));

      expect(
        internalSessionEffectsMocks.removeInternalSessionEffectsSession,
      ).not.toHaveBeenCalled();
      expect(bundleMcpRuntimeMocks.retireSessionMcpRuntimeForSessionKey).not.toHaveBeenCalled();
      expect(notifyContextEngineSubagentEnded).not.toHaveBeenCalled();
      expect(successor.execution).toEqual({ status: "running", startedAt: 6_000 });
    },
  );

  it("does not pause a terminal discard again", () => {
    const entry = createRunEntry({ endedAt: 4_000, delivery: { status: "discarded" } });
    expect(markSubagentRunPausedAfterYield({ entry })).toBe(false);
    expect(entry.delivery?.status).toBe("discarded");
  });

  it.each(["keep", "delete"] as const)(
    "disarms a discarded wait before %s cleanup",
    async (cleanup) => {
      const entry = createRunEntry({
        cleanup,
        endedAt: 4_000,
        pauseReason: "sessions_yield",
        waitForMessage: true,
        requesterSettleWake: { status: "pending", attemptCount: 0 },
      });
      const sibling = createRunEntry({
        runId: "sibling",
        childSessionKey: "agent:main:subagent:sibling",
        endedAt: 3_000,
        cleanupCompletedAt: 3_500,
        requesterSettleWake: { status: "pending", attemptCount: 0 },
      });
      const runs = new Map([entry, sibling].map((run) => [run.runId, run]));
      const woken: string[] = [];
      const settleWake = async (params: RequesterSettleWakeParams) => {
        woken.push(params.settledEntry.runId);
        await completeSettledEntry(params);
        return true;
      };
      let settled = entry;
      await finishCleanup(createSettleWakeController(entry, settleWake, runs), entry, {
        cleanup,
        finalizeDelivery(draft) {
          draft.delivery = { status: "discarded", discardReason: "expired" };
          settled = draft;
        },
      });
      expect(runs.has(entry.runId)).toBe(cleanup === "keep");
      expect(settled.pauseReason).toBeUndefined();
      expect(settled.waitForMessage).toBeUndefined();
      expect(settled.requesterSettleWake).toBeUndefined();
      await waitForLifecycleState(() =>
        expect(runs.get(sibling.runId)?.requesterSettleWake).toBeUndefined(),
      );
      expect(woken).toEqual([sibling.runId]);
    },
  );

  it.each(["wake", "discard", "provisional kill"] as const)(
    "settles keep-cleanup bookkeeping for %s",
    async (mode) => {
      const provisionalKill = mode === "provisional kill";
      const entry = createRunEntry({
        endedAt: 4_000,
        ...(provisionalKill
          ? {
              endedReason: SUBAGENT_ENDED_REASON_KILLED,
              killReconciliation: { killedAt: 4_000 },
            }
          : {}),
      });
      const settleWake = vi.fn(async () => false);
      const controller = createSettleWakeController(entry, settleWake);
      await finishCleanup(controller, entry, {
        skipRequesterSettleWake: mode === "discard",
        provisionalKill,
      });
      expect(settleWake).toHaveBeenCalledTimes(mode === "wake" ? 1 : 0);
      if (mode === "wake") {
        expect(settleWake).toHaveBeenCalledWith(
          expect.objectContaining({
            requesterSessionKey: "agent:main:main",
            settledEntry: expect.objectContaining({
              runId: entry.runId,
              childSessionKey: entry.childSessionKey,
            }),
          }),
        );
      }
      expect(readLifecycleRun(entry).requesterSettleWake).toEqual(
        mode === "wake" ? { status: "pending", attemptCount: 0 } : undefined,
      );
      if (provisionalKill) {
        expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
      }
    },
  );

  it.each(["delete", "killed"] as const)(
    "retains %s cleanup rows until the settle wake resolves",
    async (retirement) => {
      const cleanup = retirement === "delete" ? "delete" : "keep";
      const entry = createRunEntry({
        endedAt: 4_000,
        cleanup,
        ...(retirement === "killed" ? { endedReason: SUBAGENT_ENDED_REASON_KILLED } : {}),
      });
      const runs = new Map([[entry.runId, entry]]);
      const settleWake = vi.fn<
        LifecycleControllerParams["maybeWakeRequesterAfterAllChildrenSettled"]
      >(async () => false);
      const controller = createSettleWakeController(entry, settleWake, runs);

      await finishCleanup(controller, entry, { cleanup });

      expect(runs.has(entry.runId)).toBe(true);
      expect(readLifecycleRun(entry).requesterSettleWake).toEqual({
        status: "pending",
        attemptCount: 0,
      });
      expect(readLifecycleRun(entry).retireAfterSettle).toBe(true);
      expect(settleWake).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          requesterSessionKey: "agent:main:main",
          settledEntry: expect.objectContaining({
            runId: entry.runId,
            childSessionKey: entry.childSessionKey,
          }),
        }),
      );
      const [settleParams] = settleWake.mock.calls[0]!;
      await completeSettledEntry(settleParams);
      expect(runs.has(entry.runId)).toBe(false);
    },
  );

  it.each([
    { retirement: "settle", replaced: false },
    { retirement: "settle", replaced: true },
    { retirement: "immediate", replaced: false },
    { retirement: "immediate", replaced: true },
  ])(
    "fences $retirement retirement effects against a successor (replaced=$replaced)",
    async ({ retirement, replaced }) => {
      const entry = makeRunModeCleanupEntry("internal-retirement", { generation: 1 });
      const runs = new Map([[entry.runId, entry]]);
      const notifyContextEngineSubagentEnded = vi.fn(async () => {});
      const beforeWrite = vi.fn();
      const controller = createLifecycleController({
        entry,
        runs,
        beforeWrite,
        maybeWakeRequesterAfterAllChildrenSettled: vi.fn(async () => false),
        notifyContextEngineSubagentEnded,
      });
      const suspension = tryBeginGatewaySuspendAdmission(() => {});
      expect(suspension?.commit()).toBe(true);
      const join = observeRootWork();
      try {
        await finishCleanup(controller, entry, {
          cleanup: "delete",
          skipRequesterSettleWake: retirement === "immediate",
        });
        expect(beforeWrite).toHaveBeenCalledOnce();
        if (retirement === "settle") {
          expect(readLifecycleRun(entry).retireAfterSettle).toBe(true);
          runs.delete(entry.runId);
        }
        expect(runs.has(entry.runId)).toBe(false);
        if (replaced) {
          const successor = createRunEntry({
            runId: "run-successor",
            childSessionKey: entry.childSessionKey,
            generation: 2,
            createdAt: 6_000,
            execution: { status: "running", startedAt: 6_000 },
          });
          runs.set(successor.runId, successor);
        }
      } finally {
        expect(suspension?.release()).toBe(true);
        await join();
      }
      for (const effect of [
        internalSessionEffectsMocks.removeInternalSessionEffectsSession,
        bundleMcpRuntimeMocks.retireSessionMcpRuntimeForSessionKey,
        notifyContextEngineSubagentEnded,
      ]) {
        expect(effect).toHaveBeenCalledTimes(replaced ? 0 : 1);
      }
      if (!replaced) {
        expect(
          internalSessionEffectsMocks.removeInternalSessionEffectsSession,
        ).toHaveBeenCalledWith(entry.execution.transcriptTarget);
      }
    },
  );

  it("schedules every remaining requester wave after one batch resolves", async () => {
    const first = createRunEntry({
      runId: "run-first",
      childSessionKey: "agent:main:subagent:first-wave",
      endedAt: 4_000,
    });
    const later = createRunEntry({
      runId: "run-later",
      childSessionKey: "agent:main:subagent:later-wave",
      endedAt: 8_000,
    });
    later.requesterSettleWake = { status: "pending", attemptCount: 0 };
    const runs = new Map([
      [first.runId, first],
      [later.runId, later],
    ]);
    const settleWake = vi.fn(async (params: RequesterSettleWakeParams) => {
      if (params.settledEntry.runId === first.runId) {
        await completeSettledEntry(params);
      }
      return false;
    });
    const controller = createSettleWakeController(first, settleWake, runs);

    await finishCleanup(controller, first);

    await waitForLifecycleState(() => expect(settleWake).toHaveBeenCalledTimes(2));
    expect(settleWake.mock.calls.map(([params]) => params.settledEntry.runId)).toEqual([
      "run-first",
      "run-later",
    ]);
    expect(readLifecycleRun(later).requesterSettleWake).toEqual({
      status: "pending",
      attemptCount: 0,
    });
  });

  it("does not resume a persisted settle wake until its registry row is terminal", async () => {
    const entry = createRunEntry({
      requesterSettleWake: { status: "pending", attemptCount: 0 },
    });
    const settleWake = vi.fn(async () => false);
    const controller = createSettleWakeController(entry, settleWake);

    controller.resumeRequesterSettleWake(entry.runId, entry);
    await Promise.resolve();
    expect(settleWake).not.toHaveBeenCalled();

    await mutateLifecycleRun(entry, (draft) => {
      draft.execution = { ...draft.execution, status: "terminal", endedAt: 4_000 };
    });
    controller.resumeRequesterSettleWake(entry.runId, entry);

    await waitForLifecycleState(() => expect(settleWake).toHaveBeenCalledOnce());
  });

  it("dispatches an already-yielded timeout batch when the direct announce cannot deliver", async () => {
    const entry = createPendingYieldedHandoffRun();
    entry.execution.outcome = { status: "timeout" };
    const wake = vi.fn(async (params: RequesterSettleWakeParams) => {
      await completeSettledEntry(params);
      return true;
    });
    const controller = createLifecycleController({
      entry,
      maybeWakeRequesterAfterAllChildrenSettled: wake,
      runSubagentAnnounceFlow: async () => "undelivered",
    });
    const join = observeRootWork();
    expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
    await join();

    expect(completionDeliveryMocks.settleSubagentCompletionInHistory).not.toHaveBeenCalled();
    expect(wake).toHaveBeenCalledOnce();
    expect(readLifecycleRun(entry).requesterSettleWake).toBeUndefined();
  });

  it("keeps a yielded completion parked until its requester turn settles", async () => {
    const entry = createRunEntry({
      requesterTurnRunId: "run-requester",
      requesterTurnYielded: true,
      endedAt: 4_000,
      expectsCompletionMessage: true,
      delivery: { status: "delivered" },
    });
    const settleWake = vi.fn(async (params: RequesterSettleWakeParams) => {
      await completeSettledEntry(params);
      return true;
    });
    const controller = createSettleWakeController(entry, settleWake);
    const requesterTurn = holdLiveRequesterTurns("run-requester");
    onTestFinished(requesterTurn.restore);

    await finishCleanup(controller, entry);

    await Promise.resolve();
    expect(settleWake).not.toHaveBeenCalled();

    requesterTurn.end("run-requester");
    await settleRequesterTurn(controller, entry);

    await waitForLifecycleState(() => expect(settleWake).toHaveBeenCalledOnce());
    await settleWake.mock.results[0]?.value;
    expect(readLifecycleRun(entry).requesterSettleWake).toBeUndefined();
  });

  it.each([
    "unbound",
    "closed-receipt",
    "closed-in-flight",
    "throwing-in-flight",
    "closed-rearmed",
  ] as const)(
    "credits a yielded handoff only from settled delivery evidence: %s",
    async (ownership) => {
      const entry = createPendingYieldedHandoffRun();
      let gatewayOpen = true;
      const gatewayContext = {};
      if (ownership !== "unbound") {
        bindGatewayContextResolver(entry, () => {
          if (!gatewayOpen && ownership === "throwing-in-flight") {
            throw new Error("Gateway owner unavailable");
          }
          return gatewayOpen ? (gatewayContext as never) : undefined;
        });
      }
      let settleParams: RequesterSettleWakeParams | undefined;
      const maybeWakeRequesterAfterAllChildrenSettled = vi.fn(async (params) => {
        settleParams = params;
        return false;
      });
      const runSubagentAnnounceFlow: LifecycleControllerParams["runSubagentAnnounceFlow"] = vi.fn(
        async (announceParams) => {
          expect(announceParams.controllerInput).toBeUndefined();
          await announceParams.onDeliveryResult?.({
            delivered: false,
            path: "none",
            reason: "completion_handoff_pending",
          });
          return "requester_waiting" as const;
        },
      );
      onTestFinished(seedResidentLifecycleRun(entry));
      const controller = createLifecycleController({
        entry,
        runs: subagentRuns,
        maybeWakeRequesterAfterAllChildrenSettled,
        runSubagentAnnounceFlow,
      });

      await completeRun(controller, entry, {
        triggerCleanup: true,
        terminalReply: { disposition: "empty" },
      });
      await waitForLifecycleState(() =>
        expect(maybeWakeRequesterAfterAllChildrenSettled).toHaveBeenCalledOnce(),
      );
      expect(readLifecycleRun(entry).delivery).toMatchObject({
        status: "pending",
        disposition: undefined,
        lastError: undefined,
      });
      expect(readLifecycleRun(entry).delivery?.deliveredAt).toBeUndefined();

      gatewayOpen = false;
      if (ownership === "closed-rearmed") {
        await mutateLifecycleRun(entry, (draft) => {
          if (!draft.requesterSettleWake) {
            throw new Error("Expected pending requester wake");
          }
          draft.requesterSettleWake.rearmGeneration = 2;
        });
      }
      const pendingWake = structuredClone(readLifecycleRun(entry).requesterSettleWake);
      await settleParams?.completeBatch([entry], 1, {
        delivered: true,
        path: "direct",
        deliveredAt: 8_000,
        ...(ownership === "closed-receipt" || ownership === "closed-rearmed"
          ? { requesterVisibleFinalDelivered: true as const }
          : {}),
      });
      if (ownership.endsWith("in-flight") || ownership === "closed-rearmed") {
        expect(readLifecycleRun(entry).delivery?.status).toBe("pending");
        expect(readLifecycleRun(entry).requesterSettleWake).toEqual(pendingWake);
        return;
      }

      expect(readLifecycleRun(entry).delivery).toMatchObject({
        status: "delivered",
        disposition: "delivered",
        deliveredAt: 8_000,
        announcedAt: 8_000,
      });
    },
  );

  it("records requester-suppressed cron completion without retrying or waking", async () => {
    const entry = createRunEntry({
      endedAt: 4_000,
      expectsCompletionMessage: true,
      requesterSessionKey: "agent:main:cron:job-1:run:requester",
      cleanup: "delete",
      suppressCompletionDelivery: true,
    });
    const maybeWakeRequesterAfterAllChildrenSettled = vi.fn(async () => false);
    const runSubagentAnnounceFlow = vi.fn(async () => "delivered" as const);
    const controller = createLifecycleController({
      entry,
      maybeWakeRequesterAfterAllChildrenSettled,
      runSubagentAnnounceFlow,
    });

    await completeAndJoinCleanup(controller, entry, {
      triggerCleanup: true,
      terminalReply: { disposition: "visible", text: "Generated completion" },
    });
    expect(readLifecycleRun(entry).cleanupCompletedAt).toBeDefined();

    expect(loadSubagentRegistryFromSqlite().get(entry.runId)?.completion?.resultText).toBe(
      "Generated completion",
    );
    expect(readLifecycleRun(entry).delivery).toMatchObject({ status: "not_required" });
    expect(readLifecycleRun(entry).delivery?.deliveredAt).toBeUndefined();
    expect(readLifecycleRun(entry).delivery?.nextAttemptAt).toBeUndefined();
    expect(runSubagentAnnounceFlow).not.toHaveBeenCalled();
    expect(maybeWakeRequesterAfterAllChildrenSettled).not.toHaveBeenCalled();
  });

  it.each(["committed", "failed persistence", "stale generation"] as const)(
    "retires requester cron authority only after its own wake cleanup is %s",
    async (mode) => {
      const requesterTurnRunId = "cron-authority-requester";
      const requesterSessionId = "cron-authority-session";
      const entry = createRunEntry({
        requesterTurnRunId,
        requesterAgentId: "main",
        endedAt: 4_000,
        expectsCompletionMessage: true,
        delivery: { status: "delivered" },
      });
      const requesterSessionKey = entry.requesterSessionKey;
      subagentRuns.set(entry.runId, entry);
      const runs = subagentRuns;
      const sharing = await import("../../../gateway/session-sharing-preparation.js");
      const target = {
        agentId: "main",
        canonicalKey: requesterSessionKey,
        storeKey: requesterSessionKey,
        storeKeys: [requesterSessionKey],
        storePath: "/synthetic/requester.sqlite",
      };
      const sessionFacts = vi.spyOn(sharing, "prepareSessionMutationFacts").mockResolvedValue({
        storageTarget: target,
        bindCreation: vi.fn(),
        prepareRead: () => undefined,
        readCurrent: () => ({
          target: { ...target, entry: { sessionId: requesterSessionId, updatedAt: 1 } },
          membership: new Set(),
        }),
        release: vi.fn(),
      });
      const { operationalRunInstance } = createTestAdmittedRunContext(requesterTurnRunId);
      const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
      registerAgentRunContext(requesterTurnRunId, {
        sessionKey: requesterSessionKey,
        sessionId: requesterSessionId,
        agentId: "main",
      });
      const capability = createCronCreatorAuthorityCapability(
        requesterTurnRunId,
        { kind: "unknown" },
        { source: "operator" },
      )!;
      try {
        await runWithCronCreatorAuthorityCapability(capability, () =>
          withGatewayToolCallerIdentity(
            {
              agentId: "main",
              sessionKey: requesterSessionKey,
              operationalRunInstance,
              approvalAuthority: authority,
            },
            async () => {
              expect(
                await markRequesterTurnYieldedWithAuthority({
                  requesterSessionKey,
                  requesterAgentId: "main",
                  requesterTurnRunId,
                  runs,
                  transfer: createRequesterInitialTransferFixture(runs, () => undefined),
                }),
              ).toBe(1);
            },
          ),
        );
        expect(
          await settleRequesterTurnAfterSessionSpawns({
            requesterSessionKey,
            requesterAgentId: "main",
            requesterTurnRunId,
            requesterYielded: true,
            acceptedSessionSpawns: [
              {
                runId: entry.runId,
                childSessionKey: entry.childSessionKey,
                expectsCompletionMessage: true,
              },
            ],
            runs,
            transfer: createRequesterInitialTransferFixture(runs, () => undefined),
            schedule: () => undefined,
          }),
        ).toBe(true);
        const capturedEntry = runs.get(entry.runId)!;
        const wake = capturedEntry.requesterSettleWake!;
        let settleParams: RequesterSettleWakeParams | undefined;
        const beforeWrite = vi.fn();
        const controller = createLifecycleController({
          entry,
          runs,
          beforeWrite,
          maybeWakeRequesterAfterAllChildrenSettled: vi.fn(async (params) => {
            settleParams = params;
            return false;
          }),
        });
        controller.resumeRequesterSettleWake(entry.runId, entry);
        await waitForLifecycleState(() => expect(settleParams).toBeDefined());
        const admitted = settleParams!;
        const admittedGeneration = admitted.settledEntry.requesterSettleWake?.rearmGeneration;
        if (mode === "failed persistence") {
          beforeWrite.mockImplementationOnce(() => {
            throw new Error("write failed");
          });
          await expect(
            admitted.completeBatch([admitted.settledEntry], admittedGeneration),
          ).rejects.toThrow("write failed");
        } else {
          await admitted.completeBatch(
            [admitted.settledEntry],
            mode === "stale generation" ? 0 : admittedGeneration,
          );
        }
        await captureRequesterContinuationCaller({
          requesterSessionKey,
          requesterSessionId,
          requesterAgentId: "main",
          batch: [capturedEntry],
          rearmGeneration: wake.rearmGeneration,
          runId: "cron-authority-continuation",
          isCurrent: () => true,
        }).run(async () => {
          const admission = consumeRequesterCronAuthorityAdmission({
            runId: "cron-authority-continuation",
            sessionKey: requesterSessionKey,
            sessionId: requesterSessionId,
            inputProvenance: {
              kind: "inter_session",
              sourceTool: "subagent_settle",
              sourceSessionKey: entry.childSessionKey,
            },
          });
          expect(Boolean(admission)).toBe(mode !== "committed");
        });
      } finally {
        revokeRequesterCronAuthority(requesterSessionKey);
        subagentRuns.delete(entry.runId);
        releaseAgentRunDelegatedAuthority(authority);
        clearAgentRunContext(requesterTurnRunId);
        sessionFacts.mockRestore();
      }
    },
  );

  it("keeps the complete requester batch unchanged when its atomic settlement fails", async () => {
    const entry = createRunEntry({
      endedAt: 4_000,
      outcome: { status: "ok" },
      cleanupCompletedAt: 4_000,
      expectsCompletionMessage: true,
      requesterSettleWake: { status: "pending", attemptCount: 0, rearmGeneration: 1 },
    });
    let settleParams: RequesterSettleWakeParams | undefined;
    const controller = createLifecycleController({
      entry,
      maybeWakeRequesterAfterAllChildrenSettled: vi.fn(async (params) => {
        settleParams = params;
        return false;
      }),
    });
    controller.resumeRequesterSettleWake(entry.runId, entry);
    await waitForLifecycleState(() => expect(settleParams).toBeDefined());
    const before = structuredClone(readLifecycleRun(entry));
    completionDeliveryMocks.mutateRequesterCompletionBatch.mockRejectedValueOnce(
      new Error("bookkeeping write failed"),
    );

    await expect(
      settleParams!.completeBatch([entry], 1, {
        delivered: false,
        path: "none",
        error: "requester settle wake failed",
      }),
    ).rejects.toThrow("bookkeeping write failed");
    expect(readLifecycleRun(entry)).toEqual(before);
  });

  it("keeps the final reply's route notice when it joins an early reply", async () => {
    const terminalReply = {
      disposition: "visible",
      text: "final answer",
      modelRouteChange: "Model route changed: requested/model → actual/model.",
    } as const;
    const entry = createRunEntry({
      expectsCompletionMessage: true,
      completion: { required: true, resultText: "early answer" },
    });
    const controller = createLifecycleController({ entry });

    await completeAndJoinCleanup(controller, entry, { terminalReply });

    expect(readLifecycleRun(entry).completion).toMatchObject({
      resultText: "early answer\n\nfinal answer",
      terminalReply,
    });
    expect(loadPendingFinalDeliveryPayload(readLifecycleRun(entry)).terminalReply).toEqual(
      terminalReply,
    );
  });

  it.each([true, false])(
    "retires delete cleanup after requester settlement (completion required=%s)",
    async (required) => {
      const entry = createRunEntry({
        requesterTurnRunId: "run-requester",
        cleanup: "delete",
        expectsCompletionMessage: required ? true : undefined,
        completion: { required, resultText: "delete-mode findings" },
      });
      const runs = new Map([[entry.runId, entry]]);
      const settleWake = vi.fn(async (params: RequesterSettleWakeParams) => {
        await completeSettledEntry(params);
        return false;
      });
      const runSubagentAnnounceFlow = vi.fn(async () => "delivered" as const);
      const controller = createLifecycleController({
        entry,
        runs,
        maybeWakeRequesterAfterAllChildrenSettled: settleWake,
        runSubagentAnnounceFlow,
      });

      const requesterTurn = holdLiveRequesterTurns("run-requester");
      onTestFinished(requesterTurn.restore);
      await completeAndJoinCleanup(controller, entry, {
        triggerCleanup: true,
        terminalReply: { disposition: "visible", text: "delete-mode findings" },
      });
      if (required) {
        await Promise.resolve();
        expect(readLifecycleRun(entry).completion?.resultText).toBe("delete-mode findings");
        expect(runs.has(entry.runId)).toBe(true);
        expect(readLifecycleRun(entry).requesterSettleWake).toMatchObject({ status: "pending" });
        expect(readLifecycleRun(entry).retireAfterSettle).toBe(true);
        expect(settleWake).not.toHaveBeenCalled();
        requesterTurn.end("run-requester");
        await settleRequesterTurn(controller, entry, false);
      }
      await waitForLifecycleState(() => expect(settleWake).toHaveBeenCalledTimes(1));
      await settleWake.mock.results[0]?.value;

      expect(settleWake).toHaveBeenCalledWith(
        expect.objectContaining({
          settledEntry: expect.objectContaining({
            runId: entry.runId,
            completion: expect.objectContaining({ resultText: "delete-mode findings" }),
          }),
        }),
      );
      expect(runs.has(entry.runId)).toBe(false);
    },
  );

  it("restores a delivered delete row without cleanup effects when retirement fails", async () => {
    const entry = makeRunModeCleanupEntry("internal-failed-retirement", {
      delivery: {
        status: "delivered",
        deliveredAt: 5_000,
      },
    });
    const deferredEntry = createRunEntry({
      runId: "run-2",
      childSessionKey: "agent:main:subagent:deferred-child",
      endedAt: 4_000,
      expectsCompletionMessage: true,
    });
    const runs = new Map([
      [entry.runId, entry],
      [deferredEntry.runId, deferredEntry],
    ]);
    const resumeSubagentRun = vi.fn();
    const notifyContextEngineSubagentEnded = vi.fn(async () => {});
    const controller = createLifecycleController({
      entry,
      runs,
      resumeSubagentRun,
      notifyContextEngineSubagentEnded,
      beforeWrite: vi.fn(() => {
        throw new Error("registry deletion failed");
      }),
    });

    await expect(
      finishCleanup(controller, entry, {
        cleanup: "delete",
        skipRequesterSettleWake: true,
      }),
    ).rejects.toMatchObject({
      outcome: "not-committed",
      cause: { message: "registry deletion failed" },
    });

    expect(runs.has(entry.runId)).toBe(true);
    expect(resumeSubagentRun).not.toHaveBeenCalled();
    expect(internalSessionEffectsMocks.removeInternalSessionEffectsSession).not.toHaveBeenCalled();
    expect(bundleMcpRuntimeMocks.retireSessionMcpRuntimeForSessionKey).not.toHaveBeenCalled();
    expect(notifyContextEngineSubagentEnded).not.toHaveBeenCalled();
  });

  it("re-evaluates a deferred frozen batch on an explicit resume", async () => {
    const entry = createRunEntry({ endedAt: 4_000 });
    const settleWake = vi.fn(async (params: RequesterSettleWakeParams) => {
      if (settleWake.mock.calls.length === 1) {
        await params.transitionBatch(
          [params.settledEntry],
          { status: "pending", attemptCount: 0, nextAttemptAt: 30_000, batchRunIds: [entry.runId] },
          () => {},
        );
      } else {
        await params.completeBatch([params.settledEntry]);
      }
      return false;
    });
    const controller = createSettleWakeController(entry, settleWake);
    const first = observeRootWork();
    await finishCleanup(controller, entry);
    await first();
    expect(settleWake).toHaveBeenCalledOnce();
    expect(readLifecycleRun(entry).requesterSettleWake).toMatchObject({ nextAttemptAt: 30_000 });

    const resumed = observeRootWork();
    controller.resumeRequesterSettleWake(entry.runId, readLifecycleRun(entry));
    await resumed();
    expect(settleWake).toHaveBeenCalledTimes(2);
    expect(readLifecycleRun(entry).requesterSettleWake).toBeUndefined();
  });

  it("runs a fresh yield without honoring a retired retry deadline", async () => {
    const entry = createRunEntry({
      endedAt: 4_000,
      expectsCompletionMessage: true,
      delivery: { status: "delivered" },
      requesterSettleWake: {
        status: "pending",
        attemptCount: 1,
        nextAttemptAt: Date.now() + 120_000,
        rearmGeneration: 1,
      },
    });
    const settleWake = vi.fn(async (params: RequesterSettleWakeParams) => {
      if (settleWake.mock.calls.length > 1) {
        await completeSettledEntry(params);
      }
      return true;
    });
    const controller = createSettleWakeController(entry, settleWake);
    const first = observeRootWork();
    controller.resumeRequesterSettleWake(entry.runId, entry);
    await first();
    expect(settleWake).toHaveBeenCalledOnce();

    await mutateLifecycleRun(entry, (draft) => {
      draft.requesterTurnRunId = "run-requester";
      draft.requesterTurnYielded = true;
    });
    const yielded = observeRootWork();
    expect(await settleRequesterTurn(controller, entry)).toBe(true);
    await yielded();
    expect(settleWake).toHaveBeenCalledTimes(2);
    expect(readLifecycleRun(entry).requesterSettleWake).toBeUndefined();
  });

  it("evaluates each explicit resume in a shared batch", async () => {
    const state = {
      status: "pending" as const,
      attemptCount: 1,
      nextAttemptAt: 5_000,
      batchRunIds: ["run-a", "run-b"],
    };
    const first = createRunEntry({
      runId: "run-a",
      endedAt: 4_000,
      requesterSettleWake: { ...state },
    });
    const second = createRunEntry({
      runId: "run-b",
      endedAt: 4_000,
      requesterSettleWake: { ...state },
    });
    const runs = new Map([
      [first.runId, first],
      [second.runId, second],
    ]);
    const settleWake = vi.fn(async () => false);
    const controller = createSettleWakeController(first, settleWake, runs);
    const joined = observeRootWork();
    controller.resumeRequesterSettleWake(first.runId, first);
    controller.resumeRequesterSettleWake(second.runId, second);
    await joined();
    expect(settleWake).toHaveBeenCalledTimes(2);
    expect(readLifecycleRun(first).requesterSettleWake).toMatchObject(state);
    expect(readLifecycleRun(second).requesterSettleWake).toMatchObject(state);
  });

  it("wakes a requester cohort without scanning other requesters or sorting each sibling's batch", async () => {
    const settled = createRunEntry({ runId: "settled-child", endedAt: 4_000 });
    const batchRunIds = Array.from({ length: 12 }, (_, index) => `sibling-${index}`);
    const batches = new Set<unknown>();
    for (const runId of batchRunIds) {
      const batch = [...batchRunIds];
      batches.add(batch);
      onTestFinished(
        seedResidentLifecycleRun(
          createRunEntry({
            runId,
            childSessionKey: `agent:main:subagent:${runId}`,
            requesterSessionKey: settled.requesterSessionKey,
            endedAt: 4_000,
            requesterSettleWake: { status: "pending", attemptCount: 0, batchRunIds: batch },
          }),
        ),
      );
    }
    const unrelated = createRunEntry({
      runId: "other-child",
      requesterSessionKey: "agent:other:main",
    });
    onTestFinished(seedResidentLifecycleRun(settled));
    onTestFinished(seedResidentLifecycleRun(unrelated));
    const first = subagentRuns.get(batchRunIds[0]!)!;
    subagentRuns.set(first.runId, { ...first, label: "published after the other siblings" });
    const settleWake = vi.fn(async (_params: RequesterSettleWakeParams) => false);
    const fixture = createLifecycleController({
      entry: settled,
      runs: subagentRuns,
      getLatestRunForChildSession: () => null,
    });
    const controller = new SubagentLifecycleController({
      ...fixture.options,
      maybeWakeRequesterAfterAllChildrenSettled: settleWake,
    });
    onTestFinished(() => controller.clearRuntimeState());
    const joined = observeRootWork();
    const allRuns = vi.spyOn(subagentRuns, "values");
    const sort = vi.spyOn(Array.prototype, "toSorted");
    try {
      controller.resumeAncestorCleanup(settled);
      expect(allRuns).not.toHaveBeenCalled();
      expect(sort.mock.contexts.filter((array) => batches.has(array))).toHaveLength(1);
    } finally {
      sort.mockRestore();
      allRuns.mockRestore();
      await joined();
    }
    expect(settleWake.mock.calls.map(([params]) => params.settledEntry.runId)).toEqual([
      batchRunIds[0],
      batchRunIds.at(-1),
    ]);
  });

  registerRequesterDatabaseAdmissionTests({ createLifecycleController, waitForLifecycleState });

  it.each(["yielded", "replacement"])(
    "preserves a newer %s batch when an admitted wake rejects",
    async (kind) => {
      const entry = createRunEntry({
        endedAt: 4_000,
        expectsCompletionMessage: true,
        delivery: { status: "delivered" },
      });
      const admittedWake = createDeferredCore<boolean>();
      const runs = new Map([[entry.runId, entry]]);
      const warn = vi.fn();
      let wakeCount = 0;
      const settleWake = vi.fn(async (params: RequesterSettleWakeParams) => {
        wakeCount += 1;
        if (wakeCount === 1) {
          return await admittedWake.promise;
        }
        await params.completeBatch(
          [params.settledEntry],
          params.settledEntry.requesterSettleWake?.rearmGeneration,
          {
            delivered: true,
            path: "direct",
          },
        );
        return true;
      });
      const controller = createLifecycleController({
        entry,
        runs,
        warn,
        maybeWakeRequesterAfterAllChildrenSettled: settleWake,
      });

      await finishCleanup(controller, entry);
      await waitForLifecycleState(() => expect(settleWake).toHaveBeenCalledOnce());

      let current = readLifecycleRun(entry);
      const previousWake = structuredClone(current.requesterSettleWake);
      if (kind === "replacement") {
        current = { ...structuredClone(current), generation: (current.generation ?? 0) + 1 };
        runs.set(entry.runId, current);
      } else {
        await mutateLifecycleRun(entry, (draft) => {
          draft.requesterTurnRunId = "run-requester";
          draft.requesterTurnYielded = true;
        });
        expect(await settleRequesterTurn(controller, entry)).toBe(true);
        expect(readLifecycleRun(entry).requesterSettleWake).toMatchObject({
          requesterYieldBatch: true,
          afterRequesterYield: true,
          rearmGeneration: 1,
        });
      }

      admittedWake.reject(new Error("wake exploded"));
      await waitForLifecycleState(() =>
        expect(warn).toHaveBeenCalledWith("requester settle wake failed", expect.anything()),
      );
      if (kind === "replacement") {
        expect(current.requesterSettleWake).toEqual(previousWake);
        expect(current.requesterSettleWake).toBeDefined();
        controller.resumeRequesterSettleWake(current.runId, current);
      }
      await waitForLifecycleState(() => expect(settleWake).toHaveBeenCalledTimes(2));
      await waitForLifecycleState(() =>
        expect(runs.get(current.runId)?.requesterSettleWake).toBeUndefined(),
      );
    },
  );

  it("tracks the settle wake until its admitted turn settles", async () => {
    resetGatewayWorkAdmission();
    try {
      const entry = createRunEntry({ endedAt: 4_000 });
      let releaseWake: (() => void) | undefined;
      const settleWake = vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            releaseWake = () => resolve(false);
          }),
      );
      const controller = createSettleWakeController(entry, settleWake);

      await runWithGatewayIndependentRootWorkAdmission(async () => {
        await finishCleanup(controller, entry);
      });
      expect(settleWake).toHaveBeenCalledTimes(1);
      await waitForLifecycleState(() => expect(getActiveGatewayRootWorkCount()).toBe(1));

      markGatewayRestartDraining();
      expect(getActiveGatewayRootWorkCount()).toBe(1);

      releaseWake?.();
      await waitForLifecycleState(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
    } finally {
      resetGatewayWorkAdmission();
    }
  });

  registerCleanupBurstAuthorityTest({ createRunEntry, createLifecycleController });
  registerDroppedQueuedCleanupTest({ createRunEntry, createLifecycleController });
});
