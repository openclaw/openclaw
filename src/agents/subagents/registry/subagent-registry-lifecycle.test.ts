import { AsyncLocalStorage } from "node:async_hooks";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../../../test/helpers/promise.js";
import { getRuntimeConfig } from "../../../config/config.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../../config/io.js";
import * as sessionAccessor from "../../../config/sessions/session-accessor.js";
import {
  resolvePhysicalSessionStorePath,
  resolveSessionStorePathForScope,
} from "../../../config/sessions/session-store-path.js";
import { LegacyContextEngine } from "../../../context-engine/legacy.js";
import {
  listContextEngineQuarantines,
  registerContextEngineInRegistry,
} from "../../../context-engine/registry.js";
import * as engineTest from "../../../context-engine/registry.test-support.js";
import type { CallGatewayOptions } from "../../../gateway/call.js";
import * as sessionsDelete from "../../../gateway/server-methods/sessions-delete.js";
import { createContext as createGatewayContext } from "../../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";
import { PluginRegistryInspectionResources } from "../../../plugins/registry-inspection-resources.js";
import { retireInspectionInstances } from "../../../plugins/registry-inspection.test-support.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
} from "../../../plugins/runtime/gateway-request-scope.js";
import {
  getActiveGatewayRootWorkCount,
  getActiveGatewayRootWorkHolders,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
  runWithGatewayIndependentRootWorkAdmission,
  tryBeginGatewayRootWorkAdmission,
  tryBeginGatewaySuspendAdmission,
} from "../../../process/gateway-work-admission.js";
import { withSessionControllerOwner } from "../../../sessions/session-controller.context.js";
import {
  AsyncWorkScope,
  getAsyncWorkSignal,
  trackAsyncWork,
} from "../../../shared/async-work-scope.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { getOpenClawStateWorkerOwner } from "../../../state/openclaw-state-worker-owner.js";
import { expectLiveObjects } from "../../../test-utils/retention.js";
import { createEnteredGate } from "../../entered-gate.test-support.js";
import { loadAgentRuntimePluginRegistryHandle } from "../../runtime-plugins.js";
import { createStructuredOutputTool } from "../../tools/structured-output-tool.js";
import { readSubagentRunAnnounceResultUsing } from "../announce/subagent-announce-result.js";
import { SUBAGENT_KILL_TASK_ERROR } from "./subagent-control.types.js";
import {
  SUBAGENT_ENDED_REASON_COMPLETE,
  SUBAGENT_ENDED_REASON_ERROR,
  SUBAGENT_ENDED_REASON_KILLED,
} from "./subagent-lifecycle-events.js";
import { createSubagentRegistryCompletionRuntime } from "./subagent-registry-completion-runtime.js";
import { resolveSubagentKillTargetState } from "./subagent-registry-completion.js";
import { createSubagentRegistryContextCleanup } from "./subagent-registry-context-cleanup.js";
import {
  registerCleanupBurstAuthorityTest,
  registerDroppedQueuedCleanupTest,
  registerDetachedCleanupAuthorityTest,
  registerDeliveryRetryOwnerTests,
  registerDirectSessionCleanupAuthorityTests,
} from "./subagent-registry-lifecycle-cleanup.test-support.js";
import {
  makeSubagentCompletion,
  makeKilledSubagentCompletion,
  registerPrivateCompletionSettlementTests,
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
import { registerLifecycleDeliveryReceiptCases } from "./subagent-registry-lifecycle-delivery.test-support.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";
import {
  SubagentLifecycleController,
  type SubagentLifecycleOptions,
} from "./subagent-registry-lifecycle.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { publishSubagentRunChanges } from "./subagent-registry-publication.js";
import { getLatestLiveSubagentRunByChildSessionKey } from "./subagent-registry-read.js";
import { markSubagentRunPausedAfterYield } from "./subagent-registry-run-pause.js";
import { loadSubagentRegistryFromSqlite } from "./subagent-registry-state.fixture.test-support.js";
import { registerTerminalStateSignalAuthorityTests } from "./subagent-registry-terminal-state.test-support.js";
import { observeRootWork } from "./subagent-registry.browser-cleanup.test-support.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { admitRequesterTurnForTest } from "./subagent-requester-turn-liveness.test-support.js";
import {
  copySubagentRunRuntimeOwner,
  getSubagentRunRuntimeKey,
} from "./subagent-run-generation.js";
import { shouldSuppressSubagentSessionEffects } from "./subagent-session-effects-policy.js";

type LifecycleControllerParams = SubagentLifecycleOptions;
type LifecycleController = SubagentLifecycleController;
type SubagentCompletionParams = Parameters<LifecycleController["completeSubagentRun"]>[0];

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

const gatewayMocks = vi.hoisted(() => ({
  callGateway: vi.fn(async (_opts: Pick<CallGatewayOptions, "method">) => ({})),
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
}));

// mock-isolation: Lifecycle cases control retry timing, persistence, and attachment cleanup without touching real session files.
vi.mock("./subagent-registry-helpers.js", () => ({
  FROZEN_RESULT_TEXT_MAX_BYTES: 100 * 1024,
  GATEWAY_ADMISSION_RETRY_DELAY_MS: 1_000,
  MIN_ANNOUNCE_RETRY_DELAY_MS: 1_000,
  PROVISIONAL_KILL_RECONCILIATION_MS: 5 * 60_000,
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
    callGateway: async <T = Record<string, unknown>>(opts: CallGatewayOptions<T>): Promise<T> =>
      (await gatewayMocks.callGateway(opts)) as T,
    cleanupBrowserSessionsForLifecycleEnd:
      browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd,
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
      const deliverSubagentResult = vi.fn<LifecycleControllerParams["deliverSubagentResult"]>(
        async () => {},
      );
      const controller = createLifecycleController({
        entry,
        captureSubagentCompletionReply,
        deliverSubagentResult,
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
        expect(deliverSubagentResult).not.toHaveBeenCalled();
        expect(readLifecycleRun(entry).execution.outcome).toMatchObject({ status: "ok" });
        expect(readLifecycleRun(entry).delivery).toMatchObject({
          status: "not_required",
        });
        expect(readLifecycleRun(entry).suppressCompletionDelivery).toBeUndefined();
        expect(resolveSubagentKillTargetState(readLifecycleRun(entry))).toMatchObject({
          state: "terminal",
          task: { status: "succeeded" },
        });
      } else {
        expect(deliverSubagentResult).toHaveBeenCalledOnce();
        expect(deliverSubagentResult.mock.calls[0]?.[0].completion).toMatchObject({
          terminalReply,
        });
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
    const deliverSubagentResult = vi.fn<LifecycleControllerParams["deliverSubagentResult"]>(
      async () => {},
    );
    onTestFinished(seedResidentLifecycleRun(entry));
    const controller = createLifecycleController({
      entry,
      runs: subagentRuns,
      deliverSubagentResult,
    });

    await completeAndJoinCleanup(controller, entry, { triggerCleanup: true });

    const [delivered] = expectDefined(deliverSubagentResult.mock.calls[0], "delivery");
    expect(getGatewayContextResolver(delivered)).toBe(hasOwner ? resolveGatewayContext : undefined);
    expect(delivered.runTimeoutSeconds).toBe(600);
  });

  it("hands announce dispatch the durable requester agent id on a multi-agent roster", async () => {
    const cfg = { agents: { ownership: "explicit" as const, entries: { alpha: {}, beta: {} } } };
    const entry = createRunEntry({
      expectsCompletionMessage: true,
      requesterSessionKey: "main",
      requesterAgentId: "beta",
    });
    const deliverSubagentResult = vi.fn<LifecycleControllerParams["deliverSubagentResult"]>(
      async () => {},
    );
    const controller = createLifecycleController({
      entry,
      getRuntimeConfig: () => cfg,
      deliverSubagentResult,
    });

    await completeAndJoinCleanup(controller, entry, { triggerCleanup: true });
    expect(deliverSubagentResult).toHaveBeenCalledOnce();

    expect(deliverSubagentResult.mock.calls[0]?.[0].requesterAgentId).toBe("beta");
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
    const deliverSubagentResult = vi.fn(async () => {
      await announce.wait();
    });
    const controller = createLifecycleController({ entry, deliverSubagentResult });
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
      expect(deliverSubagentResult).toHaveBeenCalledOnce();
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
      deliverSubagentResult: async () => {
        await announce.wait();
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
    const deliverSubagentResult = vi.fn(async () => {
      await announce.wait();
    });
    const controller = createLifecycleController({ entry, deliverSubagentResult });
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
      expect(deliverSubagentResult).toHaveBeenCalledOnce();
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

  it("retires resources but leaves the result owed during a restart drain", async () => {
    const entry = createRunEntry({ expectsCompletionMessage: true });
    const browserCleanupGate = createEnteredGate();
    browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd.mockImplementationOnce(
      browserCleanupGate.wait,
    );
    const deliverSubagentResult = vi.fn(async () => {});
    const controller = createLifecycleController({ entry, deliverSubagentResult });
    const completion = completeAndJoinCleanup(controller, entry, { triggerCleanup: true });
    try {
      await browserCleanupGate.entered;
      markGatewayRestartDraining();
      expect(tryBeginGatewayRootWorkAdmission()).toBeNull();
      browserCleanupGate.release();
      await completion;
      expect(loadSubagentRegistryFromSqlite().get(entry.runId)?.delivery?.status).toBe("pending");
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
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

  it("keeps a live cleanup's claim when a readback resets the stored flag", async () => {
    const entry = createRunEntry({ endedAt: 4_000, expectsCompletionMessage: true });
    const delivery = createEnteredGate();
    const deliverSubagentResult = vi.fn(async () => {
      await delivery.wait();
    });
    const controller = createLifecycleController({ entry, deliverSubagentResult });
    const join = observeRootWork();
    try {
      expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
      await delivery.entered;
      const current = readLifecycleRun(entry);
      const restore = controller.captureActiveCleanupForReadback(current);
      controller.options.runs.set(
        current.runId,
        copySubagentRunRuntimeOwner(current, { ...current, cleanupHandled: false }),
      );
      restore();
      expect(readLifecycleRun(entry).cleanupHandled).toBe(true);
    } finally {
      delivery.release();
      await join();
    }
    expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
    expect(deliverSubagentResult).toHaveBeenCalledOnce();
  });

  it("releases earlier attempts' async scopes while a result keeps failing to arrive", async () => {
    // Fake timers drop the async context a real timer inherits, so shorten the real retry delay instead.
    const setTimer = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", (run: () => void, delayMs?: number) =>
      setTimer(run, delayMs !== undefined && delayMs >= 1_000 && delayMs <= 8_000 ? 0 : delayMs),
    );
    const entry = createRunEntry({ endedAt: Date.now() - 1_000, expectsCompletionMessage: true });
    const lastAttempt = createEnteredGate();
    const scopes: WeakRef<AbortSignal>[] = [];
    const controller = createLifecycleController({
      entry,
      deliverSubagentResult: async () => {
        const signal = getAsyncWorkSignal();
        if (signal) {
          scopes.push(new WeakRef(signal));
        }
        if (scopes.length === 8) {
          await lastAttempt.wait();
        }
        throw new Error("undelivered");
      },
      resumeSubagentRun: () => {
        controller.startSubagentAnnounceCleanupFlow(readLifecycleRun(entry));
      },
    });
    try {
      expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
      await lastAttempt.entered;
      await expectLiveObjects(scopes, 1);
    } finally {
      vi.unstubAllGlobals();
      // A cleared controller does not arm another retry when this attempt fails.
      controller.clearRuntimeState();
      lastAttempt.release();
    }
  });

  it.each([
    { cleanup: "keep", killed: false, pendingDescendants: 0 },
    { cleanup: "delete", killed: false, pendingDescendants: 0 },
    { cleanup: "delete", killed: true, pendingDescendants: 0 },
    { cleanup: "delete", killed: true, pendingDescendants: 1 },
  ] as const)(
    "drops a result that waits for its next try when Stop cancels it (cleanup=$cleanup, killed=$killed, descendants=$pendingDescendants)",
    async ({ cleanup, killed, pendingDescendants }) => {
      vi.useFakeTimers();
      const entry = createRunEntry({
        cleanup,
        childSessionIdentity,
        endedAt: Date.now() - 1_000,
        expectsCompletionMessage: true,
        requesterTurnRunId: "requester-turn",
        outcome: { status: "ok" },
        endedReason: killed ? SUBAGENT_ENDED_REASON_KILLED : SUBAGENT_ENDED_REASON_COMPLETE,
        completion: { required: true, resultText: "child result" },
        retainAttachmentsOnKeep: true,
      });
      const runs = new Map([[entry.runId, entry]]);
      let pending = 0;
      const deliverSubagentResult = vi.fn(async () => {
        throw new Error("undelivered");
      });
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
        deliverSubagentResult,
      });
      const join = observeRootWork();
      try {
        expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
        await join(true);
        expect(deliverSubagentResult).toHaveBeenCalledOnce();
        const completion = structuredClone(readLifecycleRun(entry).completion);
        expect(
          await controller.retireSubagentObligations(readLifecycleRun(entry), () => {}, {
            dropResult: true,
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
        expect(deliverSubagentResult).toHaveBeenCalledOnce();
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
      } finally {
        controller.clearRuntimeState();
        await join();
        vi.useRealTimers();
      }
    },
  );

  it("doesn't send a delivered result again after failed bookkeeping and a restart drain", async () => {
    vi.useFakeTimers();
    const entry = createRunEntry({
      endedAt: Date.now() - 1_000,
      expectsCompletionMessage: true,
      outcome: { status: "ok" },
      endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
      retainAttachmentsOnKeep: false,
    });
    const deliverSubagentResult = vi.fn(async () => {});
    const controller = createLifecycleController({
      entry,
      deliverSubagentResult,
      resumeSubagentRun: () => {
        controller.startSubagentAnnounceCleanupFlow(readLifecycleRun(entry));
      },
    });
    const bookkeeping = vi
      .spyOn(controller, "completeCleanupBookkeeping")
      .mockRejectedValueOnce(new Error("cleanup bookkeeping failed"));
    try {
      await startFailedCleanup(controller, entry);
      expect(bookkeeping).toHaveBeenCalledOnce();
      expect(readLifecycleRun(entry).delivery?.status).toBe("delivered");
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
      markGatewayRestartDraining();
      try {
        await vi.advanceTimersByTimeAsync(8_000);
        expect(bookkeeping).toHaveBeenCalledOnce();
      } finally {
        resetGatewayWorkAdmission();
      }
      expect(controller.startSubagentAnnounceCleanupFlow(readLifecycleRun(entry))).toBe(true);
      await vi.waitFor(
        async () => {
          await vi.advanceTimersByTimeAsync(1_000);
          expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
        },
        { timeout: 10_000, interval: 50 },
      );
      expect(readLifecycleRun(entry).delivery?.status).toBe("delivered");
      expect(bookkeeping).toHaveBeenCalledTimes(2);
      expect(deliverSubagentResult).toHaveBeenCalledOnce();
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
    const deliverSubagentResult = vi.fn(async () => {});
    const countPendingDescendantRuns = vi
      .fn(async () => pendingDescendants)
      .mockRejectedValueOnce(new Error("descendant count failed"));
    const controller = createLifecycleController({
      entry,
      runs,
      countPendingDescendantRuns,
      deliverSubagentResult,
      resumeSubagentRun: (runId) => {
        const current = runs.get(runId);
        if (current) {
          controller.startSubagentAnnounceCleanupFlow(current);
        }
      },
    });

    try {
      await startFailedCleanup(controller, entry);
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
      });
      await waitForLifecycleState(() =>
        expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number"),
      );
      expect(deliverSubagentResult).not.toHaveBeenCalled();
    } finally {
      controller.clearRuntimeState();
      vi.useRealTimers();
    }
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
      });

      expect(runs.has(settled.runId)).toBe(false);
      expect(resumeSubagentRun).toHaveBeenCalledExactlyOnceWith(ancestor.runId);
    },
  );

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
      const finishAnnounce = createDeferredCore<void>();
      const deliverSubagentResult = vi.fn(() => {
        announceEntered.resolve();
        return finishAnnounce.promise;
      });
      const controller = createLifecycleController({
        entry,
        runs,
        deliverSubagentResult,
        captureSubagentCompletionReply: vi.fn(async () => "premature terminal reply"),
      });

      const joinCleanup = observeRootWork();
      try {
        await completeRun(controller, entry, { triggerCleanup: true });
        await withinTest(announceEntered.promise, signal);
        expect(deliverSubagentResult).toHaveBeenCalledOnce();
        expect(readLifecycleRun(entry).cleanupHandled).toBe(true);

        await mutateLifecycleRun(entry, (draft) => {
          expect(
            markSubagentRunPausedAfterYield({ entry: draft, startedAt: 2_000, endedAt: 4_001 }),
          ).toBe(true);
        });
      } finally {
        finishAnnounce.resolve();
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

  it("deletes the child chat only after its result has arrived", async () => {
    const entry = createRunEntry({
      cleanup: "delete",
      expectsCompletionMessage: true,
      childSessionIdentity: { ...childSessionIdentity },
    });
    const runs = new Map([[entry.runId, entry]]);
    const delivery = createEnteredGate();
    let deliveryWhenDeleted: SubagentRunRecord["delivery"];
    gatewayMocks.callGateway.mockImplementation(async (opts) => {
      if (opts.method === "sessions.delete") {
        deliveryWhenDeleted = loadSubagentRegistryFromSqlite().get(entry.runId)?.delivery;
      }
      return {};
    });
    const controller = createLifecycleController({
      entry,
      runs,
      deliverSubagentResult: async () => {
        await delivery.wait();
      },
    });
    const join = observeRootWork();
    try {
      await completeRun(controller, entry, { triggerCleanup: true });
      await delivery.entered;
      expect(gatewayMocks.callGateway).not.toHaveBeenCalled();
      expect(readLifecycleRun(entry).deleteCleanupDispatchedAt).toBeUndefined();
      expect(loadSubagentRegistryFromSqlite().get(entry.runId)).toMatchObject({
        completion: { required: true, resultText: "final completion reply" },
        delivery: { status: "pending" },
      });
    } finally {
      delivery.release();
      await join();
    }
    expect(gatewayMocks.callGateway).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ method: "sessions.delete" }),
    );
    expect(deliveryWhenDeleted?.status).toBe("delivered");
    expect(runs.has(entry.runId)).toBe(false);
  });

  it.each(["the result did not arrive", "its arrival could not be saved"] as const)(
    "keeps the child chat while %s",
    async (failure) => {
      const entry = createRunEntry({
        cleanup: "delete",
        endedAt: 4_000,
        expectsCompletionMessage: true,
        childSessionIdentity: { ...childSessionIdentity },
      });
      const runs = new Map([[entry.runId, entry]]);
      const controller = createLifecycleController({
        entry,
        runs,
        beforeWrite: ({ postimages }) => {
          if (postimages.get(entry.runId)?.delivery?.status === "delivered") {
            throw new Error("registry store boom");
          }
        },
        deliverSubagentResult: async () => {
          if (failure === "the result did not arrive") {
            throw new Error("undelivered");
          }
        },
      });

      await startFailedCleanup(controller, entry);

      expect(gatewayMocks.callGateway).not.toHaveBeenCalled();
      expect(readLifecycleRun(entry).deleteCleanupDispatchedAt).toBeUndefined();
      expect(readLifecycleRun(entry).delivery?.status).toBe("pending");
      expect(controller.scheduledResumeTimers.size).toBe(1);
    },
  );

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
    const deliverSubagentResult = vi.fn<LifecycleControllerParams["deliverSubagentResult"]>(
      async () => {},
    );
    const controller = createLifecycleController({
      entry,
      deliverSubagentResult,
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
    expect(deliverSubagentResult).toHaveBeenCalledOnce();
    expect(deliverSubagentResult.mock.calls[0]?.[0]).toMatchObject({
      execution: { outcome: { status: "ok" } },
      completion: { resultText: "Canonical success." },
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
    const deliverSubagentResult = vi.fn<LifecycleControllerParams["deliverSubagentResult"]>(
      async () => {},
    );
    const emitSubagentEndedHookForRun = vi.fn(async () => {});
    const controller = createLifecycleController({
      entry,
      deliverSubagentResult,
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
    expect(deliverSubagentResult).not.toHaveBeenCalled();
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
        delivery: { status: "delivered", deliveredAt: 4_000 },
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
    const deliverSubagentResult = vi.fn(async () => {});
    const controller = createLifecycleController({ entry, deliverSubagentResult });

    await controller.completeSubagentRun(
      makeKilledSubagentCompletion(entry, { triggerCleanup: true }),
    );

    expect(readLifecycleRun(entry).killReconciliation).toBeUndefined();
    expect(readLifecycleRun(entry)).toEqual(original);
    expect(deliverSubagentResult).not.toHaveBeenCalled();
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
    const deliverSubagentResult = vi.fn<LifecycleControllerParams["deliverSubagentResult"]>(
      async () => {},
    );
    const controller = createLifecycleController({
      entry,
      runs,
      retireSupersededRun,
      shouldEmitEndedHookForRun: () => true,
      emitSubagentEndedHookForRun,
      deliverSubagentResult,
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
    expect(deliverSubagentResult).not.toHaveBeenCalled();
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
  });

  it("persists collector completion and skips announce delivery", async () => {
    const entry = createRunEntry({
      childSessionIdentity: { ...childSessionIdentity },
      expectsCompletionMessage: false,
      retainAttachmentsOnKeep: true,
      collect: true,
      groupId: "swarm:test",
    });
    const deliverSubagentResult = vi.fn(async () => {});

    const controller = createLifecycleController({
      entry,
      deliverSubagentResult,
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
    expect(deliverSubagentResult).not.toHaveBeenCalled();
    expect(readLifecycleRun(entry).delivery?.status === "delivered").toBe(false);
    await waitForLifecycleState(() =>
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number"),
    );
    expect(loadSubagentRegistryFromSqlite().get(entry.runId)?.completion?.resultText).toBe(
      "raw collector result",
    );
    expect(readLifecycleRun(entry).collectorCompletion).toEqual({ status: "done" });
    expect(readLifecycleRun(entry).delivery?.status).toBe("not_required");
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
    const deliverSubagentResult = vi.fn(async () => {});

    const controller = createLifecycleController({
      entry,
      runs,
      beforeWrite: persist,
      deliverSubagentResult,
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
    expect(deliverSubagentResult).not.toHaveBeenCalled();
    expect(finalPostimage?.delivery?.status === "delivered").toBe(false);
    expect(runs.has(entry.runId)).toBe(false);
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
    expect(runs.has(entry.runId)).toBe(false);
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
        deliverSubagentResult: vi.fn(async () => {
          throw new Error("undelivered");
        }),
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
        delivery: { status: "delivered", deliveredAt: 3_500 },
        endedAt: 4_000,
        expectsCompletionMessage,
        ...(waitsForDescendants
          ? { suppressCompletionDelivery: true, wakeOnDescendantSettle: true }
          : {}),
      });
      const persist = vi.fn();
      const deliverSubagentResult = vi.fn(async () => {});
      const notifyContextEngineSubagentEnded = vi.fn(async () => {});
      const emitSubagentEndedHookForRun = vi.fn(async () => {});

      const controller = createLifecycleController({
        entry,
        beforeWrite: persist,
        countPendingDescendantRuns: async () => pendingDescendants,
        notifyContextEngineSubagentEnded,
        deliverSubagentResult,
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
        expect(deliverSubagentResult).not.toHaveBeenCalled();
        expect(notifyContextEngineSubagentEnded).not.toHaveBeenCalled();
        pendingDescendants = 0;
        await completeAndJoinCleanup(controller, entry, { triggerCleanup: true });
      }
      expect(deliverSubagentResult).not.toHaveBeenCalled();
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
      delivery: { status: "delivered", deliveredAt: 3_500 },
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

  it("waits for as long as the parent needs to read the result", async () => {
    vi.useFakeTimers();
    const entry = createRunEntry({
      endedAt: Date.now(),
      endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
      expectsCompletionMessage: true,
      completion: { required: true, resultText: "final answer" },
      outcome: { status: "ok" },
      retainAttachmentsOnKeep: true,
    });
    const reading = createEnteredGate();
    const deliverSubagentResult = vi.fn(async () => {
      await reading.wait();
    });
    const controller = createLifecycleController({ entry, deliverSubagentResult });
    const join = observeRootWork();
    try {
      expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
      await reading.entered;
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(readLifecycleRun(entry).delivery?.status).toBe("pending");
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
      reading.release();
      await join();
      expect(readLifecycleRun(entry).delivery?.status).toBe("delivered");
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
      expect(deliverSubagentResult).toHaveBeenCalledOnce();
    } finally {
      reading.release();
      await join();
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
  ])("reports a $name run to its parent once", async ({ endedReason, outcome }) => {
    const entry = createRunEntry({
      endedAt: 4_000,
      endedReason,
      expectsCompletionMessage: true,
      outcome,
      retainAttachmentsOnKeep: true,
    });
    const runs = new Map([[entry.runId, entry]]);
    const deliverSubagentResult = vi.fn<LifecycleControllerParams["deliverSubagentResult"]>(
      async () => {},
    );
    const controller = createLifecycleController({ entry, runs, deliverSubagentResult });

    const join = observeRootWork();
    expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
    await join();

    expect(deliverSubagentResult).toHaveBeenCalledOnce();
    expect(deliverSubagentResult.mock.calls[0]?.[0]).toMatchObject({
      runId: entry.runId,
      endedReason,
    });
    expect(deliverSubagentResult.mock.calls[0]?.[0].execution.outcome).toEqual(outcome);
    if (endedReason === SUBAGENT_ENDED_REASON_KILLED) {
      expect(runs.has(entry.runId)).toBe(false);
    } else {
      expect(readLifecycleRun(entry)).toMatchObject({
        cleanupCompletedAt: expect.any(Number),
        delivery: { status: "delivered" },
        execution: { outcome },
      });
    }
  });

  registerNativeCompletionAuthorityTest({
    createRunEntry,
    createLifecycleController,
    completeRun,
    helperMocks,
  });

  registerPrivateCompletionSettlementTests({ createRunEntry, createLifecycleController });

  it("skips browser cleanup when steer restart suppresses cleanup flow", async () => {
    const entry = createRunEntry({
      expectsCompletionMessage: false,
    });
    const deliverSubagentResult = vi.fn(async () => {});

    const controller = createLifecycleController({
      entry,
      suppressAnnounceForSteerRestart: () => true,
      deliverSubagentResult,
    });

    await expect(completeRun(controller, entry, { triggerCleanup: true })).resolves.toBeUndefined();

    expect(
      browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd,
    ).not.toHaveBeenCalled();
    expect(deliverSubagentResult).not.toHaveBeenCalled();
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
    const deliverSubagentResult = vi.fn(async () => {
      announceEntered.resolve();
    });
    const controller = createLifecycleController({ entry, deliverSubagentResult });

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
      expect(deliverSubagentResult).toHaveBeenCalled();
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
    const deliverSubagentResult = vi.fn<LifecycleControllerParams["deliverSubagentResult"]>(
      async () => {},
    );
    const controller = createLifecycleController({ entry, deliverSubagentResult });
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

    expect(deliverSubagentResult).toHaveBeenCalledOnce();
    expect(deliverSubagentResult.mock.calls[0]?.[0]).toMatchObject({
      execution: { outcome: { status: "timeout" } },
    });
  });
});

describe("cleanup bookkeeping", () => {
  beforeEach(() => {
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
        await continuation(() => finishCleanup(controller, entry, {}));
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

      await finishCleanup(controller, entry, {});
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

  it("keeps a provisional kill open when its cleanup is booked", async () => {
    const entry = createRunEntry({
      endedAt: 4_000,
      endedReason: SUBAGENT_ENDED_REASON_KILLED,
      killReconciliation: { killedAt: 4_000 },
    });
    const controller = createLifecycleController({ entry });
    await finishCleanup(controller, entry, { provisionalKill: true });
    expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
  });

  it.each([false, true])(
    "fences retirement effects against a successor (replaced=%s)",
    async (replaced) => {
      const entry = makeRunModeCleanupEntry("internal-retirement", { generation: 1 });
      const runs = new Map([[entry.runId, entry]]);
      const notifyContextEngineSubagentEnded = vi.fn(async () => {});
      const beforeWrite = vi.fn();
      const controller = createLifecycleController({
        entry,
        runs,
        beforeWrite,
        notifyContextEngineSubagentEnded,
      });
      const suspension = tryBeginGatewaySuspendAdmission(() => {});
      expect(suspension?.commit()).toBe(true);
      const join = observeRootWork();
      try {
        await finishCleanup(controller, entry, { cleanup: "delete" });
        expect(beforeWrite).toHaveBeenCalledOnce();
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

  it("records requester-suppressed cron completion without retrying or waking", async () => {
    const entry = createRunEntry({
      endedAt: 4_000,
      expectsCompletionMessage: true,
      requesterSessionKey: "agent:main:cron:job-1:run:requester",
      cleanup: "delete",
      suppressCompletionDelivery: true,
    });
    const deliverSubagentResult = vi.fn(async () => {});
    const controller = createLifecycleController({
      entry,
      deliverSubagentResult,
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
    expect(deliverSubagentResult).not.toHaveBeenCalled();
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
  });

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

  it.each(["same", "other", "unbound"] as const)(
    "drops a stopped child's result only for its physically admitted requester (%s store)",
    async (store) => {
      const requester = { agentId: "main", sessionKey: "agent:main:main" };
      const physicalStore = resolvePhysicalSessionStorePath(requester);
      const entry = createRunEntry({
        requesterSessionKey: requester.sessionKey,
        requesterAgentId: requester.agentId,
        requesterStorePath:
          store === "unbound" ? undefined : physicalStore + (store === "other" ? ".other" : ""),
        endedAt: 4_000,
        expectsCompletionMessage: true,
      });
      const controller = createLifecycleController({ entry });
      const admitted = await admitRequesterTurnForTest(
        requester.sessionKey,
        resolveSessionStorePathForScope(requester),
      );
      try {
        await withSessionControllerOwner(admitted.operation, () =>
          controller.retireSubagentObligations(entry, () => {}),
        );
        const dropped = store === "same";
        expect(readLifecycleRun(entry).suppressCompletionDelivery).toBe(dropped ? true : undefined);
        expect(readLifecycleRun(entry).delivery?.status).toBe(dropped ? "not_required" : "pending");
      } finally {
        admitted.operation.complete();
        await admitted.operation.ownerSettlement;
      }
    },
  );

  it.each([
    { helper: "paused", endedAt: 4_000, confirmations: 1 },
    { helper: "running", endedAt: 5_000, confirmations: 0 },
  ])(
    "confirms the kill of a helper that was $helper at once $confirmations time(s)",
    async ({ endedAt, confirmations }) => {
      const entry = createRunEntry({
        endedAt,
        endedReason: "subagent-killed",
        outcome: { status: "error", error: "killed" },
        expectsCompletionMessage: true,
        killReconciliation: { killedAt: 5_000, taskCancellationAccepted: true },
      });
      const confirmProvisionalKill = vi.fn();
      const controller = createLifecycleController({ entry, confirmProvisionalKill });

      await controller.retireSubagentObligations(entry, () => {});

      expect(confirmProvisionalKill).toHaveBeenCalledTimes(confirmations);
      expect(readLifecycleRun(entry).delivery?.status).not.toBe("not_required");
    },
  );

  it.each(["delivered", "pending"] as const)(
    "keeps what is known about a %s result when Stop drops it from a delete run",
    async (status) => {
      const entry = createRunEntry({
        cleanup: "delete",
        endedAt: 4_000,
        expectsCompletionMessage: true,
        requesterTurnRunId: "requester-turn",
        requesterTurnYielded: true,
        retireAfterSettle: true,
        completion: { required: true, resultText: "child result" },
        delivery: status === "delivered" ? { status, deliveredAt: 5_000 } : { status },
      });
      const controller = createLifecycleController({ entry });
      expect(
        await controller.retireSubagentObligations(entry, () => {}, {
          dropResult: true,
          keepUndeliveredResult: true,
        }),
      ).toBe(status === "pending");
      const retired = readLifecycleRun(entry);
      expect(retired.suppressCompletionDelivery).toBe(true);
      expect(retired.requesterTurnYielded).toBeUndefined();
      expect(retired.completion?.resultText).toBe("child result");
      if (status === "delivered") {
        expect(retired.delivery).toEqual({ status, deliveredAt: 5_000 });
        expect(retired.retireAfterSettle).toBe(true);
      } else {
        expect(retired.delivery).toMatchObject({
          status: "not_required",
          discardedAt: expect.any(Number),
        });
        expect(retired.retireAfterSettle).toBeUndefined();
      }
    },
  );

  registerCleanupBurstAuthorityTest({ createRunEntry, createLifecycleController });
  registerDroppedQueuedCleanupTest({ createRunEntry, createLifecycleController });
});
