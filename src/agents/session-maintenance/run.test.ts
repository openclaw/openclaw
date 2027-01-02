import { setImmediate as drainContinuations } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { buildEmbeddedRunExecutionParams } from "../../auto-reply/reply/agent-runner-utils.js";
import { createTestFollowupRun } from "../../auto-reply/reply/agent-runner.test-fixtures.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { PluginInstance } from "../../plugins/plugin-instance.js";
import { PluginInvocationScope } from "../../plugins/plugin-invocation-scope.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  createPluginRegistryOwner,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import {
  getPluginRegistryForContext,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { createPluginRecord } from "../../plugins/status.test-helpers.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { isCurrentSessionControllerOperation } from "../../sessions/session-controller.identity.js";
import { reserveSessionControllerSource } from "../../sessions/session-controller.mailbox.js";
import { waitForSessionRunEnd } from "../../sessions/session-controller.native-runtime.js";
import { isSessionRunActive } from "../../sessions/session-controller.queries.js";
import { AsyncWorkScope, getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import {
  owesIdleSummaryNotes,
  appliedIdleSummary,
  readOwedNotesSource,
} from "../prompt-cache-idle-summary-store.js";
import {
  promptCacheKeepWarmCandidateKey,
  promptCacheKeepWarmState,
} from "../prompt-cache-keep-warm-candidates.js";
import { waitForSessionMaintenance } from "./coordinator.js";
import { scheduleOwedNotes } from "./owed-notes.js";
import { createSessionMaintenanceFollowup, scheduleSessionMaintenance } from "./run.js";
import {
  blockFlush,
  createOwedNotesAttempt,
  expectEffects,
  memory,
  setup,
} from "./run.test-support.js";

// mock-isolation: Real admission stores; only optional memory effects are inert.
vi.mock("../command/runtime-loaders.js", () => ({
  loadAgentRunnerMemoryRuntime: async () => (await import("./run.test-support.js")).memory,
  loadSessionStoreRuntime: () => import("../command/session-store.runtime.js"),
}));

vi.mock("../../utils/provider-utils.js", () => ({
  isReasoningTagProvider: () => {
    throw new Error("Prepared runtime hints must not be rediscovered");
  },
}));

it("preserves prepared model facts and restrictive policy without foreground authority", async () => {
  const model = { provider: "test-provider", model: "test-model" };
  const { run } = createTestFollowupRun({
    ...model,
    thinkingCatalog: [{ provider: model.provider, id: model.model, input: ["text", "image"] }],
    senderIsOwner: true,
    conversationToolPolicy: { deny: ["read"] },
    toolOverrides: { webSearch: false },
  });
  const maintenance = createSessionMaintenanceFollowup({
    run,
    ...model,
    sessionEntry: { sessionId: "maintenance", updatedAt: 1 },
    sessionKey: "agent:main:maintenance",
    cfg: run.config,
    auth: {},
  });
  const embedded = await buildEmbeddedRunExecutionParams({
    run: maintenance.run,
    ...model,
    runId: "maintenance-run",
    sessionCtx: {},
    hasRepliedRef: undefined,
  });
  expect(embedded).toMatchObject({ modelHasVision: true, senderIsOwner: false });
  expect(embedded.conversationToolPolicy).toEqual({ deny: ["read"] });
  expect(embedded.toolOverrides).toBeUndefined();
  expect(embedded.runtimePluginToolGrant).toBeUndefined();
  expect(maintenance.userTurnTranscriptRecorder).toBeUndefined();
});

it.each([false, true])(
  "reads before maintenance and drains cleanup (wait for owner: %s)",
  (waitForOwner) =>
    withOpenClawTestState({ label: "maintenance-queued-read" }, async ({ env }) => {
      const { scope, schedule } = await setup(env, "maintenance-queued-read");
      const events: string[] = [];
      const record = (event: string) => events.push(event);
      let scheduler: ReplyOperation | undefined;
      const flush = blockFlush(() => record("flush"));
      try {
        await withSessionTurn(scope, async (operation) => {
          scheduler = operation;
          const ownerSettles = operation?.ownerSettlement.then(
            () => operation.result?.kind === "completed",
          );
          schedule(waitForOwner ? ownerSettles : undefined);
          const checkpoint = waitForSessionMaintenance(scope.sessionKey).then(() => record("read"));
          await drainContinuations();
          expect(events).toEqual(["read"]);
          await checkpoint;
        });
        expect(scheduler?.result?.kind).toBe("completed");
        const drained = waitForSessionMaintenance(scope.sessionKey).then(() => record("drained"));
        await flush.started;
        const params = memory.runMemoryFlushIfNeeded.mock.calls[0]?.[0];
        expect(params).toMatchObject({ backgroundMaintenance: true });
        const operation = params?.replyOperation;
        expect(operation !== undefined && isCurrentSessionControllerOperation(operation)).toBe(
          true,
        );
        expect(operation).not.toBe(scheduler);
        expect(events).toEqual(["read", "flush"]);
        flush.release();
        await drained;
        expect(events).toEqual(["read", "flush", "drained"]);
        expectEffects(1);
      } finally {
        flush.release();
        await waitForSessionMaintenance(scope.sessionKey);
      }
    }),
);

it.each(["during its turn", "after maintenance took the session"])(
  "settles a wait for the finished run while maintenance continues (wait starts %s)",
  (start) =>
    withOpenClawTestState({ label: "maintenance-run-wait" }, async ({ env }) => {
      const { scope, schedule } = await setup(env, "maintenance-run-wait");
      const runId = "finished-run";
      const waitForRun = () => waitForSessionRunEnd(scope.sessionId, 1_000, runId);
      const controllerInput = reserveSessionControllerSource(scope.sessionKey, {
        protocolRunId: runId,
        policy: { mode: "followup" },
      });
      const flush = blockFlush();
      try {
        const early = await withSessionTurn({ ...scope, controllerInput }, async () => {
          schedule();
          return { settled: start === "during its turn" ? waitForRun() : undefined };
        });
        await flush.started;
        await expect(early.settled ?? waitForRun()).resolves.toBe(true);
        expect(isSessionRunActive(scope.sessionId)).toBe(true);
      } finally {
        flush.release();
        await waitForSessionMaintenance(scope.sessionKey);
      }
      expectEffects(1);
    }),
);

function summaryWithDueNotes(scope: Awaited<ReturnType<typeof setup>>["scope"]) {
  return appliedIdleSummary({
    source: {
      ...scope,
      generation: "1",
      entryId: "reply",
      rawSeq: 2,
      effectiveParentId: null,
      activeMessagePosition: 1,
    },
    route: { provider: "test-provider", model: "test-model" },
    expiresAt: 1,
    endedAt: 1,
    notesDue: true,
    result: { summary: "Summary", firstKeptEntryId: "reply", tokensBefore: 1 },
  });
}

async function oweNotes(scope: Awaited<ReturnType<typeof setup>>["scope"]) {
  await upsertSessionEntryCore(scope, { idleSummary: summaryWithDueNotes(scope) });
  promptCacheKeepWarmState.owedNotes.add(
    promptCacheKeepWarmCandidateKey(scope.agentId, scope.sessionKey),
  );
}

it.each([
  { outcome: "completed", idle: true, kept: false, retire: false },
  { outcome: "completed", idle: true, kept: false, retire: true },
  { outcome: "failed", idle: true, kept: true, retire: false },
  { outcome: "failed", idle: false, kept: true, retire: false },
])(
  "runs the notes an applied idle summary owes ($outcome, idle $idle, foreground retires $retire)",
  ({ outcome, idle, kept, retire }) =>
    withOpenClawTestState({ label: "maintenance-owed-notes" }, async ({ env }) => {
      const { scope, schedule, request } = await setup(env, "maintenance-owed-notes");
      request.prepared.cfg = { agents: { defaults: { compaction: { idle } } } };
      request.owedNotes = true;
      await oweNotes(scope);
      const foreground = retire ? new AsyncWorkScope() : undefined;
      memory.runMemoryFlushIfNeeded.mockImplementationOnce(async () => {
        foreground?.beginClose();
        getAsyncWorkSignal()?.throwIfAborted();
        return { outcome };
      });
      if (foreground) {
        foreground.run(() => schedule());
      } else {
        schedule();
      }
      await waitForSessionMaintenance(scope.sessionKey);
      await foreground?.drain();
      expect(memory.runMemoryFlushIfNeeded.mock.calls[0]?.[0]).toMatchObject({
        compactionPending: true,
        sessionEntry: { idleSummary: { applied: true, source: { entryId: "reply" } } },
      });
      const stored = await readSessionEntryReadOnlyInWorker(scope);
      expect(readOwedNotesSource(stored) !== undefined).toBe(kept);
      expect(owesIdleSummaryNotes(scope.agentId, scope.sessionKey)).toBe(kept);
    }),
);

it.each([
  { flushed: "up to an entry", through: "earlier", due: true },
  { flushed: "the whole cycle", through: undefined, due: false },
])(
  "leaves the notes of a prepared summary due: $due when the cycle's flush saved $flushed",
  ({ through, due }) =>
    withOpenClawTestState({ label: "maintenance-prepared-notes" }, async ({ env }) => {
      const { scope, schedule, request } = await setup(env, "maintenance-prepared-notes");
      request.earlySummaryReady = 0;
      const { applied: _applied, ...prepared } = summaryWithDueNotes(scope);
      await upsertSessionEntryCore(scope, {
        idleSummary: prepared,
        memoryFlush: { kind: "succeeded", compactionCount: 0, through },
      });
      memory.runMemoryFlushIfNeeded.mockResolvedValueOnce({ outcome: "skipped" });
      schedule();
      await waitForSessionMaintenance(scope.sessionKey);
      expect(memory.runMemoryFlushIfNeeded.mock.calls[0]?.[0]).toMatchObject({
        compactionPending: true,
      });
      expect((await readSessionEntryReadOnlyInWorker(scope))?.idleSummary?.notesOwed).toBe(due);
    }),
);

it("admits maintenance on its Gateway successor after the foreground plugin scope closes", async () => {
  await withOpenClawTestState({ label: "maintenance-plugin-handoff" }, async ({ env }) => {
    const { scope, request } = await setup(env, "maintenance-plugin-handoff");
    const snapshot = captureActivePluginRegistrySnapshot();
    const previous = createEmptyPluginRegistry();
    const next = createEmptyPluginRegistry();
    const record = createPluginRecord({ id: "maintenance-plugin", status: "loaded" });
    previous.plugins.push(record);
    next.plugins.push(record);
    const instance = new PluginInstance(record.id, { record, registry: previous });
    const foreground = new PluginInvocationScope(previous, [instance], { retained: true });
    const finished = createDeferredCore<boolean>();
    const effects: string[] = [];
    const callable = instance.wrap(() => effects.push("maintenance"));
    let selected: ReturnType<typeof getPluginRegistryForContext> = null;
    memory.runMemoryFlushIfNeeded.mockImplementationOnce(async () => {
      selected = getPluginRegistryForContext();
      callable();
      return {};
    });
    setActivePluginRegistry(previous);
    const owner = createPluginRegistryOwner(previous);
    try {
      foreground.run(() =>
        withPluginRuntimeGatewayRequestScope(
          { pluginRegistry: previous, isWebchatConnect: () => false },
          () => scheduleSessionMaintenance(request, finished.promise),
        ),
      );
      foreground.release();
      setActivePluginRegistry(next);
      owner.publish(next, async () => {});
      finished.resolve(true);
      await waitForSessionMaintenance(scope.sessionKey);
      expect(effects).toEqual(["maintenance"]);
      expect(selected).toBe(next);
    } finally {
      foreground.release();
      finished.resolve(false);
      await waitForSessionMaintenance(scope.sessionKey);
      await owner.close();
      restoreActivePluginRegistrySnapshot(snapshot);
    }
  });
});

it("runs owed notes on the Gateway's plugins, not on the ones of the turn", async () => {
  await withOpenClawTestState({ label: "maintenance-owed-plugins" }, async ({ env }) => {
    const { scope, request } = await setup(env, "maintenance-owed-plugins");
    await oweNotes(scope);
    const snapshot = captureActivePluginRegistrySnapshot();
    const gateway = createEmptyPluginRegistry();
    const selected: ReturnType<typeof getPluginRegistryForContext>[] = [];
    memory.runMemoryFlushIfNeeded.mockImplementationOnce(async () => {
      selected.push(getPluginRegistryForContext());
      return { outcome: "completed" };
    });
    setActivePluginRegistry(gateway);
    try {
      await withPluginRuntimeGatewayRequestScope(
        { pluginRegistry: createEmptyPluginRegistry(), isWebchatConnect: () => false },
        () =>
          scheduleOwedNotes(
            { agentId: scope.agentId, agentDir: request.followupRun.run.agentDir },
            createOwedNotesAttempt(scope, request),
          ),
      );
      await waitForSessionMaintenance(scope.sessionKey);
      expect(selected).toHaveLength(1);
      expect(selected[0]).toBe(gateway);
    } finally {
      restoreActivePluginRegistrySnapshot(snapshot);
    }
  });
});

it("keeps an explicitly passed operator authority on the maintenance run", () => {
  const model = { provider: "test-provider", model: "test-model" };
  const { run } = createTestFollowupRun({ ...model });
  const operatorAuthority = createTestOperatorAuthority({ profileId: "proof", scopes: [] });
  const maintenance = createSessionMaintenanceFollowup({
    run,
    ...model,
    sessionEntry: { sessionId: "maintenance-authority", updatedAt: 1 },
    sessionKey: "agent:main:maintenance-authority",
    cfg: run.config,
    auth: {},
    operatorAuthority,
  });
  expect(maintenance.operatorAuthority).toBe(operatorAuthority);
});
