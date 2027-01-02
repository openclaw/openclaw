// oxfmt-ignore
import { mockSessionReplacementForStore } from "./subagent-control.leaf-mocks.test-support.js";
// oxfmt-ignore
import { runSubagentStateWorkerOperation, useSubagentControlFixture, useSubagentControlSessionStores } from "./subagent-control.test-support.js";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../../test/helpers/promise.js";
import { stopSubagentsForRequester } from "../../../auto-reply/reply/abort-operation.js";
import { cleanupBrowserSessionsForLifecycleEnd } from "../../../browser-lifecycle-cleanup.js";
import {
  captureRuntimeConfigAsyncReader,
  getRuntimeConfig,
  setRuntimeConfigSnapshot,
} from "../../../config/config.js";
import {
  loadSessionEntry,
  replaceSessionEntrySync,
} from "../../../config/sessions/session-accessor.js";
import { applySessionEntryExactReplacements } from "../../../config/sessions/session-accessor.sqlite-replacement-projection.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { ensureContextEnginesInitialized } from "../../../context-engine/init.js";
import { resolveContextEngine } from "../../../context-engine/registry.js";
import { createContext as createGatewayContext } from "../../../gateway/server-plugin-in-process-dispatch.test-support.js";
import {
  admittedSessionSnapshot,
  forceKillTestContext,
  forceKillWithSnapshot,
  startForceKillTestCommand,
} from "../../../gateway/session-force-kill.test-support.js";
import { SqliteWorkerError } from "../../../infra/sqlite-worker-contract.js";
import { readDatabasePathIdentitySync } from "../../../infra/sqlite-worker-identity.js";
import type { SqliteWorkerOperationAdmission } from "../../../infra/sqlite-worker-operation-admission.js";
import { publishSystemEventStoreResolver } from "../../../infra/system-event-ownership.js";
import * as systemEvents from "../../../infra/system-events.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
} from "../../../plugins/runtime/gateway-context-binding.js";
import * as controllerLifecycle from "../../../sessions/session-controller.lifecycle.js";
import {
  consumeSessionEffectHandoff,
  captureSessionTarget,
  isSessionMutationActive,
  SESSION_CONTROLLER_DRAIN_TIMEOUT_MS,
} from "../../../sessions/session-controller.lifecycle.js";
import {
  reserveSessionControllerSource,
  retireSessionControllerInput,
  releaseSessionControllerClaim,
  tryClaimSessionControllerTask,
  trackSessionControllerSourceWork,
  holdSessionControllerSourceWithdrawal,
  beginSessionControllerSourceInjection,
} from "../../../sessions/session-controller.mailbox.js";
import { registerRpcSource } from "../../../sessions/session-controller.rpc-sources.js";
import { AsyncWorkScope } from "../../../shared/async-work-scope.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { setTestEnvValue } from "../../../test-utils/env.js";
import { cleanupSessionStateForTest } from "../../../test-utils/session-state-cleanup.js";
import { loadAgentRuntimePluginRegistryHandle } from "../../runtime-plugins.js";
import {
  createSubagentRunRecord,
  isSubagentRegistryWriteCommand,
  type SubagentRunRecordOverrides,
} from "../../subagent-test-fixtures.test-helpers.js";
import { reserveSubagentCompletionControllerSource } from "../announce/subagent-announce-controller-source.js";
import * as announceSources from "../announce/subagent-announce-controller-source.js";
import * as announceDelivery from "../announce/subagent-announce-delivery.runtime.js";
import { loadRequesterSessionEntry } from "../announce/subagent-announce-delivery.runtime.js";
import { setSubagentAnnounceDeliveryDepsForTest } from "../announce/subagent-announce-overrides.test-support.js";
import * as completionAdmission from "../completion/subagent-completion-admission.store.js";
import { killSessionSubagentRuns } from "./subagent-control-kill.js";
import { startControlProducer as startProducer } from "./subagent-control-native.test-support.js";
import * as killSession from "./subagent-control-session.js";
import {
  beginControlAdmission,
  enqueueControlRun,
} from "./subagent-control.fixtures.test-support.js";
import { killAllControlledSubagentRuns, killSubagentRunAdmin } from "./subagent-control.js";
import {
  registerAdmissionDrainControlTests,
  registerLateDescendantControlTests,
  registerQueuedReservationFailureTests,
} from "./subagent-control.late-registration.test-support.js";
import { registerControlledSubagentReadTests } from "./subagent-control.reads.test-support.js";
import {
  registerQueuedStopControlTests,
  registerRequestFrontierControlTests,
} from "./subagent-control.stop-selection.test-support.js";
import { registerSuccessorAdmissionControlTests } from "./subagent-control.successor-admission.test-support.js";
import { SUBAGENT_KILL_TASK_ERROR } from "./subagent-control.types.js";
import {
  hasSubagentControllerInput,
  subagentCompletionSourceId,
} from "./subagent-controller-inputs.js";
import {
  SUBAGENT_ENDED_REASON_COMPLETE,
  SUBAGENT_ENDED_REASON_KILLED,
} from "./subagent-lifecycle-events.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import {
  mutateSubagentRuns,
  restoreSubagentRunsFromDisk,
} from "./subagent-registry-persistence.js";
import * as registryPersistence from "./subagent-registry-persistence.js";
import { subscribeSubagentRunChanges } from "./subagent-registry-publication.js";
import { readFullSubagentRuns } from "./subagent-registry-read-cache.js";
import * as registryReadCache from "./subagent-registry-read-cache.js";
import { restoreSubagentRunMetadata } from "./subagent-registry-restore-metadata.js";
import { listUnsettledRequesterChildren, startQueuedSubagentRun } from "./subagent-registry.js";
import * as subagentRegistry from "./subagent-registry.js";
import { rowToSubagentRunRecord } from "./subagent-registry.store.codec.js";
import {
  addSubagentRunForTests,
  getSubagentRunByChildSessionKey as latestRun,
} from "./subagent-registry.test-helpers.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { collectSessionSubagentTree } from "./subagent-session-tree.js";
import { markSubagentsStopping } from "./subagent-stop-mark.js";

const fixture = useSubagentControlFixture({ reuseStateDir: true });
const { cfgWithSessionStore, writeSessionStoreFixture: writeSessionStore } =
  useSubagentControlSessionStores();

function withFixtureRevision<Entry extends { sessionId?: string; lifecycleRevision?: string }>(
  entry: Entry,
): Entry {
  return entry.sessionId && !Object.hasOwn(entry, "lifecycleRevision")
    ? { ...entry, lifecycleRevision: `${entry.sessionId}-revision` }
    : entry;
}

function writeSessionStoreFixture(label: string, store: Record<string, unknown>) {
  return writeSessionStore(
    label,
    Object.fromEntries(
      Object.entries(store).map(([key, entry]) => [
        key,
        entry &&
        typeof entry === "object" &&
        "sessionId" in entry &&
        typeof entry.sessionId === "string"
          ? withFixtureRevision({ ...entry, sessionId: entry.sessionId })
          : entry,
      ]),
    ),
  );
}

type ControlRuntime = typeof import("./subagent-control.runtime.js");

const controlRuntimeMocks = vi.hoisted(() => ({
  clearSessionQueues: vi.fn<ControlRuntime["clearSessionQueues"]>(() => []),
}));

vi.mock("./subagent-control.runtime.js", () => controlRuntimeMocks);

function setSubagentControlDepsForTest(overrides: Partial<ControlRuntime> = {}) {
  controlRuntimeMocks.clearSessionQueues.mockReset();
  vi.mocked(applySessionEntryExactReplacements).mockReset();
  if (overrides.clearSessionQueues) {
    controlRuntimeMocks.clearSessionQueues.mockImplementation(overrides.clearSessionQueues);
  }
}

function controllerFor(controllerSessionKey = "agent:main:main") {
  return {
    controllerSessionKey,
    callerSessionKey: controllerSessionKey,
    callerIsSubagent: false,
    controlScope: "children" as const,
  };
}

function adminKill(
  sessionKey: string,
  storePath?: string,
  expected: Partial<Parameters<typeof killSubagentRunAdmin>[0]> = {},
) {
  return killSubagentRunAdmin({ cfg: cfgWithSessionStore(storePath), sessionKey, ...expected });
}

function controlledKill(
  runs: SubagentRunRecord[],
  storePath?: string,
  overrides: Partial<Parameters<typeof killAllControlledSubagentRuns>[0]> = {},
) {
  return killAllControlledSubagentRuns({
    cfg: cfgWithSessionStore(storePath),
    controller: controllerFor(),
    runs,
    ...overrides,
  });
}

function runOwner(
  controllerSessionKey: string,
  requesterSessionKey = controllerSessionKey,
  requesterDisplayKey = requesterSessionKey,
) {
  return { controllerSessionKey, requesterSessionKey, requesterDisplayKey };
}

const adminOwner = runOwner("agent:main:controller", "agent:main:requester", "requester");
const otherOwner = runOwner(
  "agent:main:other-controller",
  "agent:main:other-requester",
  "other-requester",
);

function resetRegistryLeafMocks() {
  vi.mocked(cleanupBrowserSessionsForLifecycleEnd).mockReset();
  vi.mocked(ensureContextEnginesInitialized).mockReset();
  vi.mocked(loadAgentRuntimePluginRegistryHandle).mockReset();
  fixture.worker.mockReset().mockImplementation(runSubagentStateWorkerOperation);
  vi.mocked(resolveContextEngine).mockReset();
}

beforeEach(async () => {
  await captureRuntimeConfigAsyncReader()();
  setSubagentControlDepsForTest();
  resetRegistryLeafMocks();
  vi.mocked(cleanupBrowserSessionsForLifecycleEnd).mockResolvedValue(undefined);
  vi.mocked(ensureContextEnginesInitialized).mockResolvedValue(undefined);
  vi.mocked(resolveContextEngine).mockImplementation(async () => ({
    info: { id: "test", name: "Test" },
    assemble: async ({ messages }) => ({ messages, estimatedTokens: 0 }),
    compact: async () => ({ ok: true, compacted: false }),
    ingest: async () => ({ ingested: false }),
  }));
});

async function addRun(overrides: SubagentRunRecordOverrides) {
  await addSubagentRunForTests({
    controllerSessionKey: "agent:main:main",
    createdAt: Date.now() - 5_000,
    startedAt: Date.now() - 4_000,
    ...overrides,
    ...(overrides.childSessionIdentity
      ? { childSessionIdentity: withFixtureRevision(overrides.childSessionIdentity) }
      : {}),
  });
  return subagentRuns.get(overrides.runId)!;
}

function writeSession(label: string, sessionKey: string, entry: Partial<SessionEntry>) {
  return writeSessionStoreFixture(label, { [sessionKey]: entry });
}

function onPersistenceWrite(onWrite: () => void, phase: "before" | "after" = "before") {
  fixture.interceptWorkerCommand((command) => {
    if (command.type === "subagents.persistChanges") {
      onWrite();
    }
  }, phase);
}

function publishRun(runId: string, update: (current: SubagentRunRecord) => SubagentRunRecord) {
  return mutateSubagentRuns([runId], (rows) => ({
    value: undefined,
    postimages: new Map([[runId, update(rows.get(runId)!)]]),
  }));
}

async function expectRunning(sessionKey: string, expected: Partial<SubagentRunRecord>) {
  const run = await latestRun(sessionKey);
  expect(run).toMatchObject({ ...expected, execution: { status: "running" } });
  expect(run?.execution.endedAt).toBeUndefined();
}

function runFixture(suffix: string, overrides: Partial<SubagentRunRecordOverrides> = {}) {
  return createSubagentRunRecord({
    runId: `run-${suffix}`,
    childSessionKey: `agent:main:subagent:${suffix}`,
    childSessionIdentity: { sessionId: `sess-${suffix}` },
    controllerSessionKey: "agent:main:main",
    createdAt: Date.now() - 5_000,
    startedAt: Date.now() - 4_000,
    ...overrides,
  });
}

async function storedRun(
  suffix: string,
  overrides: Partial<SubagentRunRecordOverrides> = {},
  session: Partial<SessionEntry> = {},
) {
  const input = runFixture(suffix, overrides);
  const storePath = await writeSession(suffix, input.childSessionKey, {
    ...input.childSessionIdentity,
    updatedAt: Date.now(),
    ...session,
  });
  const run = await addRun(input);
  return { run, storePath, childSessionKey: run.childSessionKey };
}

function pendingCompletion(endedAt: number, resultText = "completed") {
  return {
    endedAt,
    endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
    outcome: { status: "ok" },
    expectsCompletionMessage: true,
    completion: { required: true, resultText, capturedAt: endedAt },
    delivery: { status: "pending" },
  } satisfies Partial<SubagentRunRecordOverrides>;
}

function reserveCompletionNotice(
  run: SubagentRunRecord,
  storePath: string,
  incarnation: string,
  adapter?: Parameters<typeof reserveSessionControllerSource>[1]["adapter"],
) {
  return reserveSessionControllerSource(run.requesterSessionKey, {
    sourceTurnId: subagentCompletionSourceId(run),
    policy: { mode: "followup" },
    ...(adapter ? { adapter } : {}),
    target: captureSessionTarget({
      storeScope: run.requesterStorePath ?? storePath,
      physicalStorePath: run.requesterStorePath,
      sessionKey: run.requesterSessionKey,
      agentId: run.requesterAgentId ?? "main",
      incarnation,
    }),
  });
}

const controlTestDeps = {
  addRun,
  cfgWithSessionStore,
  controllerFor,
  setSubagentControlDepsForTest,
  writeSessionStoreFixture,
  resetRegistryLeafMocks,
};

describe("killSubagentRunAdmin", () => {
  it.each(["verified", "legacy-unverified", "stale-predecessor"] as const)(
    "does not kill a finalizing %s run",
    async (authority) => {
      const suffix = `worker-finalizing-${authority}`;
      const sessionId = `sess-${suffix}`;
      const {
        run: { runId },
        storePath,
        childSessionKey,
      } = await storedRun(
        suffix,
        {
          ...otherOwner,
          task: "finish the reply",
          ...(authority === "legacy-unverified" ? { childSessionIdentity: undefined } : {}),
          ...(authority === "stale-predecessor"
            ? { endedAt: Date.now() - 1_000, outcome: { status: "ok" as const } }
            : {}),
        },
        { sessionId },
      );
      if (authority === "stale-predecessor") {
        await addRun({
          runId: "stale-predecessor",
          childSessionKey,
          childSessionIdentity: { sessionId },
          ...otherOwner,
          createdAt: 1,
          startedAt: 2,
        });
        expect(await adminKill(childSessionKey, storePath)).toMatchObject({
          found: true,
          killed: false,
          runId,
          sessionKey: childSessionKey,
          targetState: { state: "finalizing" },
        });
        return;
      }
      const { operation, cancel } = startProducer(
        childSessionKey,
        sessionId,
        storePath,
        undefined,
        runId,
      );
      operation.freezeAbort();
      const result = await adminKill(childSessionKey, storePath);
      expect(result).toMatchObject({
        found: true,
        killed: false,
        runId,
        sessionKey: childSessionKey,
      });
      expect(cancel).not.toHaveBeenCalled();
      expect(operation).toMatchObject({ abortSignal: { aborted: false }, result: null });
      expect((await latestRun(childSessionKey))?.execution.endedAt).toBeUndefined();
      expect(
        loadSessionEntry({ storePath, sessionKey: childSessionKey })?.abortedLastRun,
      ).toBeUndefined();
    },
  );

  it("returns found=false when the session key is not tracked as a subagent run", async () => {
    const result = await adminKill("agent:main:subagent:missing");

    expect(result).toEqual({ found: false, killed: false });
  });

  it.each([false, true])(
    "repairs an accepted Stop's session marker (claimed notice: %s)",
    async (claimed) => {
      const { run, storePath, childSessionKey } = await storedRun("retry-abort-marker", {
        ...adminOwner,
        expectsCompletionMessage: true,
        completion: { required: true },
      });
      const producer = startProducer(childSessionKey, "sess-retry-abort-marker", storePath);
      const persist = killSession.persistSubagentAbortedLastRun;
      using marker = vi.spyOn(killSession, "persistSubagentAbortedLastRun");
      marker.mockResolvedValueOnce(false).mockImplementation(persist);
      expect(
        await adminKill(childSessionKey, storePath, { suppressTaskDelivery: true }),
      ).toMatchObject({
        killed: true,
      });
      const killed = subagentRuns.get(run.runId)!;
      expect(killed.endedReason).toBe(SUBAGENT_ENDED_REASON_KILLED);
      expect(killed.killReconciliation?.suppressTaskDelivery).toBe(true);
      const killedAt = killed.killReconciliation?.killedAt;
      expect(loadSessionEntry({ storePath, sessionKey: childSessionKey })?.abortedLastRun).not.toBe(
        true,
      );
      const notice = claimed ? reserveCompletionNotice(run, storePath, "retry-notice") : undefined;
      const claim = notice && tryClaimSessionControllerTask(notice);
      if (claimed) {
        expect(claim).toBeDefined();
      }
      try {
        const retried = await adminKill(childSessionKey, storePath, { suppressTaskDelivery: true });
        expect(retried).not.toHaveProperty("continuationRetired");
        expect(loadSessionEntry({ storePath, sessionKey: childSessionKey })?.abortedLastRun).toBe(
          true,
        );
        expect(marker).toHaveBeenCalledTimes(2);
        expect(producer.cancel).toHaveBeenCalledOnce();
        expect(subagentRuns.get(run.runId)?.killReconciliation?.killedAt).toBe(killedAt);
        if (notice) {
          expect(notice.abortSignal.aborted).toBe(false);
          expect(notice.claim).toBe(claim);
        }
      } finally {
        if (claim) {
          releaseSessionControllerClaim(claim);
          await claim.settlement.promise;
        }
        if (notice) {
          retireSessionControllerInput(notice);
          await notice.settlement.promise;
        }
      }
    },
  );

  it.each(["kept", "suppressed", "rejected", "superseded", "claimed", "callback failed"] as const)(
    "preserves a pending cancellation notice unless suppression succeeds (%s)",
    async (mode) => {
      const suppressTaskDelivery = mode !== "kept";
      const retired = mode === "suppressed" || mode === "callback failed";
      const endedAt = Date.now() - 1_000;
      const { run, storePath, childSessionKey } = await storedRun("pending-cancellation-notice", {
        ...adminOwner,
        endedAt,
        endedReason: SUBAGENT_ENDED_REASON_KILLED,
        killReconciliation: { killedAt: endedAt },
        suppressAnnounceReason: "killed",
        outcome: { status: "error", error: "agent run aborted" },
        expectsCompletionMessage: true,
        completion: { required: true, resultText: null, capturedAt: endedAt },
        delivery: { status: "pending" },
      });
      const notice = reserveCompletionNotice(
        run,
        storePath,
        "requester-notice",
        mode === "callback failed"
          ? {
              cancel: () => {
                throw new Error("notice callback failed");
              },
            }
          : undefined,
      );
      const claim = mode === "claimed" ? tryClaimSessionControllerTask(notice) : undefined;
      if (mode === "rejected") {
        fixture.rejectRegistryWrites(
          (row) => row.delivery?.status === "not_required",
          "notice retirement rejected",
        );
      }
      const retire = subagentRegistry.retireSubagentObligations;
      using mocks = new DisposableStack();
      if (mode === "superseded") {
        mocks.use(
          vi
            .spyOn(subagentRegistry, "retireSubagentObligations")
            .mockImplementation(async (...args) => {
              await addRun(
                runFixture("notice-successor", {
                  ...adminOwner,
                  childSessionKey,
                  createdAt: Date.now(),
                  generation: 2,
                }),
              );
              return retire(...args);
            }),
        );
      }
      try {
        expect(hasSubagentControllerInput(run)).toBe(true);
        const result = await adminKill(childSessionKey, storePath, { suppressTaskDelivery });
        expect(result).toMatchObject({ found: true, killed: false });
        expect(notice.abortSignal.aborted).toBe(retired);
        if (mode === "rejected") {
          expect(result).toMatchObject({
            error: expect.stringContaining("notice retirement rejected"),
          });
        }
        if (!retired) {
          expect(subagentRuns.get(run.runId)?.delivery?.status).toBe("pending");
          expect(subagentRuns.get(run.runId)?.killReconciliation?.suppressTaskDelivery).not.toBe(
            true,
          );
          expect(result).not.toHaveProperty("continuationRetired");
        } else {
          expect(subagentRuns.get(run.runId)?.killReconciliation?.suppressTaskDelivery).toBe(true);
        }
        if (mode === "callback failed") {
          expect(result).toMatchObject({ error: expect.stringContaining("withdrawal") });
          await subagentRegistry.completeSubagentRunWithRecovery(
            {
              runId: run.runId,
              expectedEntry: subagentRuns.get(run.runId)!,
              endedAt: endedAt + 1,
              outcome: { status: "ok" },
              reason: SUBAGENT_ENDED_REASON_COMPLETE,
              triggerCleanup: false,
              suppressSessionEffects: true,
              terminalReply: { disposition: "visible", text: "late completion" },
            },
            "notice-after-withdrawal",
          );
          expect(subagentRuns.get(run.runId)?.suppressCompletionDelivery).toBe(true);
        }
      } finally {
        if (claim) {
          releaseSessionControllerClaim(claim);
          await claim.settlement.promise;
        }
        retireSessionControllerInput(notice);
        await notice.settlement.promise;
      }
    },
  );

  it("reports rejected terminal retirement while cancelling its active descendant", async () => {
    const endedAt = Date.now() - 1_000;
    const root = await addRun(
      runFixture("terminal-retirement-refusal", {
        ...adminOwner,
        ...pendingCompletion(endedAt),
        requesterSettleWake: { status: "pending", attemptCount: 0, rearmGeneration: 1 },
      }),
    );
    const child = await addRun(
      runFixture("terminal-retirement-descendant", {
        ...runOwner(root.childSessionKey),
        task: "active descendant",
      }),
    );
    const storePath = await writeSessionStoreFixture("terminal-retirement-tree", {
      [root.childSessionKey]: { ...root.childSessionIdentity, updatedAt: Date.now() },
      [child.childSessionKey]: { ...child.childSessionIdentity, updatedAt: Date.now() },
    });
    const producer = startProducer(
      child.childSessionKey,
      child.childSessionIdentity!.sessionId,
      storePath,
    );
    fixture.rejectRegistryWrites(
      (row) => row.runId === root.runId && row.suppressCompletionDelivery === true,
      "root retirement rejected",
    );
    const result = await adminKill(root.childSessionKey, storePath, { suppressTaskDelivery: true });
    expect(result).toMatchObject({
      found: true,
      killed: true,
      cascadeKilled: 1,
      error: expect.stringContaining("root retirement rejected"),
    });
    expect(result).not.toHaveProperty("continuationRetired");
    expect(subagentRuns.get(root.runId)?.delivery?.status).toBe("pending");
    expect(subagentRuns.get(root.runId)?.endedReason).toBe(SUBAGENT_ENDED_REASON_COMPLETE);
    expect(subagentRuns.get(root.runId)?.requesterSettleWake).toBeDefined();
    expect(producer.cancel).toHaveBeenCalledOnce();
    expect(subagentRuns.get(child.runId)?.endedReason).toBe(SUBAGENT_ENDED_REASON_KILLED);
  });

  it.for(["announcement", "reservation"] as const)(
    "settles a retired announcement input without replacement registry readback (%s)",
    async (phase, ctx) => {
      const requesterSessionKey = "agent:main:retired-announcement-requester";
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: requesterSessionKey },
        {
          sessionId: "retired-announcement-requester",
          lifecycleRevision: "requester-revision",
          updatedAt: Date.now(),
        },
      );
      const endedAt = Date.now() - 1_000;
      const { run, storePath, childSessionKey } = await storedRun("retired-announcement", {
        ...adminOwner,
        requesterSessionKey,
        completionTarget: "parent",
        completionRequesterSessionId: "retired-announcement-requester",
        cleanup: "keep",
        ...pendingCompletion(endedAt),
      });
      const source = captureOpenClawStateWorkerContext();
      const scratch = fs.mkdtempSync(path.join(path.dirname(fixture.stateDir), "retired-input-"));
      const replacementDir = path.join(scratch, "replacement");
      openOpenClawStateDatabase({
        path: path.join(replacementDir, path.basename(source.admission.databasePath)),
      });
      const entered = createDeferred();
      const release = createDeferred();
      const producerFinished = createDeferred();
      const cancel = vi.fn();
      let input: ReturnType<typeof reserveSessionControllerSource> | undefined;
      let successor: ReturnType<typeof reserveSessionControllerSource> | undefined;
      let claim: ReturnType<typeof tryClaimSessionControllerTask>;
      const actual = await vi.importActual<typeof import("../announce/subagent-announce.js")>(
        "../announce/subagent-announce.js",
      );
      const reserve = announceSources.reserveSubagentCompletionControllerSource;
      let reservationHeld = false;
      using reservations = new DisposableStack();
      reservations.use(
        vi
          .spyOn(announceSources, "reserveSubagentCompletionControllerSource")
          .mockImplementation(async (...args) => {
            const reserved = await reserve(...args);
            if (reserved && !input) {
              input = reserved;
              reserved.sourceAdapter = { ...reserved.sourceAdapter, cancel };
            }
            if (phase === "reservation" && !reservationHeld) {
              reservationHeld = true;
              entered.resolve();
              await release.promise;
            }
            return reserved;
          }),
      );
      fixture.announce.mockImplementation(
        async (params: Parameters<typeof actual.runSubagentAnnounceFlow>[0]) => {
          try {
            return await actual.runSubagentAnnounceFlow({
              ...params,
              prepareChildSessionEffects: async () => {
                if (phase === "announcement") {
                  entered.resolve();
                  await release.promise;
                }
                return (await params.prepareChildSessionEffects?.()) ?? true;
              },
            });
          } finally {
            producerFinished.resolve();
          }
        },
      );
      let switched = false;
      fixture.worker.mockImplementation(async (context, operation, options) => {
        let retirementCommitted = false;
        const result = await runSubagentStateWorkerOperation(
          context,
          (scope) =>
            operation({
              ...scope,
              execute: async (command, executeOptions) => {
                const value = await scope.execute(command, executeOptions);
                if (
                  isSubagentRegistryWriteCommand(command) &&
                  command.input.values.some((encodedRow) => {
                    const row = rowToSubagentRunRecord(encodedRow);
                    return row?.runId === run.runId && row.delivery?.status === "not_required";
                  })
                ) {
                  retirementCommitted = true;
                }
                return value;
              },
            }),
          options,
        );
        if (retirementCommitted && !switched) {
          switched = true;
          setTestEnvValue("OPENCLAW_STATE_DIR", replacementDir);
        }
        return result;
      });
      try {
        subagentRegistry.resumeSubagentRun(run.runId);
        await withinTest(entered.promise, ctx.signal);
        const reserved = input;
        if (!reserved) {
          throw new Error("announcement did not supply its reserved input");
        }
        await expect(
          adminKill(childSessionKey, storePath, { suppressTaskDelivery: true }),
        ).rejects.toThrow(/original database|admission|identity|source/i);
        expect(switched).toBe(true);
        await registryPersistence.restoreUncertainSubagentWrites(subagentRuns);
        expect(reserved.withdrawalHolds).toBe(1);
        expect(reserved.custody.rpcAdopted).not.toBe(true);
        release.resolve();
        if (phase === "announcement") {
          await withinTest(producerFinished.promise, ctx.signal);
        }
        await expect(fixture.settle()).rejects.toMatchObject({
          errors: [
            expect.objectContaining({ message: expect.stringMatching(/original database/) }),
          ],
        });
        if (phase === "reservation") {
          expect(fixture.announce).not.toHaveBeenCalled();
        }
        successor = reserveSessionControllerSource(requesterSessionKey, {
          sourceTurnId: "unrelated-successor",
          policy: { mode: "followup" },
          target: reserved.target,
        });
        await withinTest(reserved.settlement.promise, ctx.signal);
        expect(reserved.withdrawalHolds).toBe(0);
        expect(cancel).toHaveBeenCalledOnce();
        claim = tryClaimSessionControllerTask(successor);
        expect(claim).toBeDefined();
        setTestEnvValue("OPENCLAW_STATE_DIR", fixture.stateDir);
        fixture.worker.mockImplementation(runSubagentStateWorkerOperation);
        await restoreSubagentRunsFromDisk({ runs: subagentRuns });
        expect(cancel).toHaveBeenCalledOnce();
        expect(successor.abortSignal.aborted).toBe(false);
      } finally {
        release.resolve();
        setTestEnvValue("OPENCLAW_STATE_DIR", fixture.stateDir);
        fixture.worker.mockImplementation(runSubagentStateWorkerOperation);
        await restoreSubagentRunsFromDisk({ runs: subagentRuns });
        if (claim) {
          releaseSessionControllerClaim(claim);
          await claim.settlement.promise;
        }
        for (const reserved of [input, successor]) {
          if (reserved) {
            retireSessionControllerInput(reserved);
            await reserved.settlement.promise;
          }
        }
        await cleanupSessionStateForTest({ stateDir: replacementDir, rootPath: scratch });
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

  it.each([
    "unclaimed",
    "claimed",
    "cleanup pending",
    "late reservation",
    "withdrawal held",
    "injection accepted",
    "write rejected",
  ] as const)("respects requester input ownership (%s)", async (mode) => {
    const claimed = mode === "claimed";
    const retainedWork = mode === "cleanup pending";
    const late = mode === "late reservation" || mode === "write rejected";
    const withdrawalHeld = mode === "withdrawal held";
    const injectionAccepted = mode === "injection accepted";
    const writeRejected = mode === "write rejected";
    const retired = !claimed && !withdrawalHeld && !injectionAccepted && !writeRejected;
    const endedAt = Date.now() - 1_000;
    const { run, storePath, childSessionKey } = await storedRun("requester-claimed-completion", {
      ...adminOwner,
      ...pendingCompletion(endedAt),
    });
    const reserve = () => reserveCompletionNotice(run, storePath, "requester-claim");
    let input = late ? undefined : reserve();
    const heldWork = createDeferred();
    if (input && retainedWork) {
      trackSessionControllerSourceWork(input, heldWork.promise);
    }
    const claim = input && claimed ? tryClaimSessionControllerTask(input) : undefined;
    let probeClaim: typeof claim;
    const hold = input && withdrawalHeld ? holdSessionControllerSourceWithdrawal(input) : undefined;
    const injection =
      input && injectionAccepted ? beginSessionControllerSourceInjection(input) : undefined;
    if (injection) {
      expect(await injection.admit()).toBe(true);
      injection.accepted(true);
    }
    if (writeRejected) {
      fixture.rejectRegistryWrites(
        (row) => row.delivery?.status === "not_required",
        "retirement write rejected",
      );
    }
    const retire = subagentRegistry.retireSubagentObligations;
    using retirement = vi.spyOn(subagentRegistry, "retireSubagentObligations");
    retirement.mockImplementation((...args) => {
      const pending = retire(...args);
      if (late) {
        input = reserve();
      }
      return pending;
    });
    try {
      if (claimed) {
        expect(claim).toBeDefined();
        expect(subagentRuns.get(run.runId)?.delivery?.requesterDelivery).toBeUndefined();
      }
      expect(hasSubagentControllerInput(run)).toBe(!late);
      const result = await adminKill(childSessionKey, storePath, { suppressTaskDelivery: true });
      if (writeRejected) {
        expect(result).toMatchObject({
          error: expect.stringContaining("retirement write rejected"),
        });
      } else {
        expect(result).not.toHaveProperty("error");
      }
      if (!input) {
        throw new Error("Expected a requester input reservation");
      }
      if (retired) {
        expect(result).toMatchObject({ continuationRetired: true });
        probeClaim = tryClaimSessionControllerTask(input);
        expect(probeClaim).toBeUndefined();
      } else {
        expect(result).not.toHaveProperty("continuationRetired");
        expect(input.claim).toBe(claim);
        expect(subagentRuns.get(run.runId)?.delivery?.requesterDelivery).toBeUndefined();
      }
      expect(input.abortSignal.aborted).toBe(retired);
      expect(subagentRuns.get(run.runId)?.delivery?.status).toBe(
        retired ? "not_required" : "pending",
      );
      if (withdrawalHeld || writeRejected) {
        hold?.release();
        probeClaim = tryClaimSessionControllerTask(input);
        expect(probeClaim).toBeDefined();
      }
      if (injectionAccepted) {
        expect(input.injection?.accepted).toBe(true);
      }
    } finally {
      heldWork.resolve();
      hold?.release();
      injection?.finish(injectionAccepted);
      for (const retainedClaim of new Set([claim, probeClaim])) {
        if (retainedClaim) {
          releaseSessionControllerClaim(retainedClaim);
          await retainedClaim.settlement.promise;
        }
      }
      if (input) {
        retireSessionControllerInput(input);
        await input.settlement.promise;
      }
    }
  });

  it.each(
    ["explicit", "legacy", "configured", "reassigned", "unresolved"].flatMap((owner) =>
      [false, true].map((claimed) => ({ owner, claimed })),
    ),
  )("respects a $owner requester mailbox alias (claimed=$claimed)", async ({ owner, claimed }) => {
    const previous = getRuntimeConfig();
    const requesterKey = owner === "explicit" ? "work" : "main";
    const fixedStore = owner === "configured" || owner === "reassigned";
    const requesterStorePath = fixedStore
      ? path.join(fixture.stateDir, "shared", "sessions.json")
      : undefined;
    setRuntimeConfigSnapshot({
      ...previous,
      agents: {
        ...previous.agents,
        ownership: "explicit",
        entries: { main: {}, research: {} },
        defaults: {
          ...previous.agents?.defaults,
          systemAgent: owner === "legacy" ? { agentId: "research" } : undefined,
          sessionStore: fixedStore ? { agentId: "research" } : undefined,
        },
      },
      session: {
        ...previous.session,
        mainKey: requesterKey,
        store: requesterStorePath,
      },
    });
    replaceSessionEntrySync(
      {
        agentId: "research",
        sessionKey: `agent:research:${requesterKey}`,
        storePath: requesterStorePath,
      },
      {
        sessionId: "alias-requester",
        lifecycleRevision: "alias-revision",
        updatedAt: Date.now(),
      },
    );
    const requester = await loadRequesterSessionEntry(requesterKey, "research");
    const endedAt = Date.now() - 1_000;
    const { run, storePath, childSessionKey } = await storedRun("canonical-requester-alias", {
      ...adminOwner,
      requesterSessionKey: requesterKey,
      requesterAgentId: owner === "explicit" ? "research" : undefined,
      requesterStorePath: requester.physicalStorePath ?? requester.storePath,
      ...pendingCompletion(endedAt),
    });
    const input = await reserveSubagentCompletionControllerSource(run, undefined, { requester });
    if (!input) {
      throw new Error("Expected the canonical requester reservation");
    }
    const claim = claimed ? tryClaimSessionControllerTask(input) : undefined;
    try {
      expect(input.mailbox.key).toBe(`agent:research:${requesterKey}`);
      expect(input.target?.aliases).toContain(requesterKey);
      expect(hasSubagentControllerInput(run)).toBe(owner !== "unresolved");
      if (owner === "reassigned") {
        const current = getRuntimeConfig();
        setRuntimeConfigSnapshot({
          ...current,
          agents: {
            ...current.agents,
            defaults: { ...current.agents?.defaults, sessionStore: { agentId: "main" } },
          },
        });
      }
      const result = await adminKill(childSessionKey, storePath, { suppressTaskDelivery: true });
      const retired = !claimed && owner !== "unresolved" && owner !== "reassigned";
      if (claimed) {
        expect(claim).toBeDefined();
        expect(input.claim).toBe(claim);
      }
      if (retired) {
        expect(result).toMatchObject({ continuationRetired: true });
      } else {
        expect(result).not.toHaveProperty("continuationRetired");
      }
      expect(input.abortSignal.aborted).toBe(retired);
      expect(subagentRuns.get(run.runId)?.delivery?.status).toBe(
        retired ? "not_required" : "pending",
      );
      expect(subagentRuns.get(run.runId)?.completion?.resultText).toBe("completed");
    } finally {
      if (claim) {
        releaseSessionControllerClaim(claim);
        await claim.settlement.promise;
      }
      retireSessionControllerInput(input);
      await input.settlement.promise;
    }
  });

  it.each(["directory", "empty replacement", "matching replacement"] as const)(
    "holds requester withdrawal when the state source changes after commit (%s)",
    async (replacement) => {
      const endedAt = Date.now() - 1_000;
      const { run, storePath, childSessionKey } = await storedRun("withdrawal-source-change", {
        ...adminOwner,
        ...pendingCompletion(endedAt),
      });
      const source = captureOpenClawStateWorkerContext();
      const physicalReplacement = replacement !== "directory";
      const scratch = fs.mkdtempSync(
        path.join(path.dirname(fixture.stateDir), "openclaw-source-swap-"),
      );
      const replacementDir = path.join(scratch, "replacement");
      const originalDir = path.join(scratch, "original");
      const replacedDir = path.join(scratch, "discarded");
      const databaseName = path.basename(source.admission.databasePath);
      if (replacement !== "matching replacement") {
        openOpenClawStateDatabase({ path: path.join(replacementDir, databaseName) });
      }
      const restoreOriginal = async () => {
        if (fs.existsSync(originalDir)) {
          await closeOpenClawStateDatabaseAsync();
          fs.renameSync(fixture.stateDir, replacedDir);
          fs.renameSync(originalDir, fixture.stateDir);
          expect(readDatabasePathIdentitySync(source.admission.databasePath).key).toBe(
            source.admission.identity.key,
          );
        }
      };
      let switched = false;
      fixture.worker.mockImplementation(async (context, operation, options) => {
        let retirementCommitted = false;
        const result = await runSubagentStateWorkerOperation(
          context,
          (scope) =>
            operation({
              ...scope,
              execute: async (command, executeOptions) => {
                const value = await scope.execute(command, executeOptions);
                if (
                  isSubagentRegistryWriteCommand(command) &&
                  command.input.values.some((row) => row.run_id === run.runId)
                ) {
                  retirementCommitted = true;
                }
                return value;
              },
            }),
          options,
        );
        if (retirementCommitted && !switched) {
          switched = true;
          if (physicalReplacement) {
            await closeOpenClawStateDatabaseAsync();
            if (replacement === "matching replacement") {
              fs.cpSync(fixture.stateDir, replacementDir, { recursive: true });
            }
            fs.renameSync(fixture.stateDir, originalDir);
            fs.renameSync(replacementDir, fixture.stateDir);
            expect(readDatabasePathIdentitySync(source.admission.databasePath).key).not.toBe(
              source.admission.identity.key,
            );
          } else {
            setTestEnvValue("OPENCLAW_STATE_DIR", replacementDir);
          }
        }
        return result;
      });
      let input: ReturnType<typeof reserveSessionControllerSource> | undefined;
      const cancel = vi.fn();
      const retire = subagentRegistry.retireSubagentObligations;
      using retirement = vi.spyOn(subagentRegistry, "retireSubagentObligations");
      retirement.mockImplementation((...args) => {
        const pending = retire(...args);
        input = reserveCompletionNotice(run, storePath, "withdrawal-recovery", { cancel });
        return pending;
      });
      try {
        await expect(
          adminKill(childSessionKey, storePath, { suppressTaskDelivery: true }),
        ).rejects.toThrow(/original database|admission|identity|source/i);
        expect(switched).toBe(true);
        expect(input).toBeDefined();
        await registryPersistence.restoreUncertainSubagentWrites(subagentRuns);
        expect(input!.withdrawalHolds).toBe(1);
        expect(input!.abortSignal.aborted).toBe(false);
        expect(cancel).not.toHaveBeenCalled();
        await restoreOriginal();
        setTestEnvValue("OPENCLAW_STATE_DIR", fixture.stateDir);
        fixture.worker.mockImplementation(runSubagentStateWorkerOperation);
        await restoreSubagentRunsFromDisk({ runs: subagentRuns });
        expect(input!.withdrawalHolds).toBe(0);
        expect(input!.abortSignal.aborted).toBe(true);
        expect(cancel).toHaveBeenCalledOnce();
        expect(subagentRuns.get(run.runId)?.delivery?.status).toBe("not_required");
      } finally {
        await restoreOriginal();
        setTestEnvValue("OPENCLAW_STATE_DIR", fixture.stateDir);
        fixture.worker.mockImplementation(runSubagentStateWorkerOperation);
        await restoreSubagentRunsFromDisk({ runs: subagentRuns });
        if (input) {
          retireSessionControllerInput(input);
          await input.settlement.promise;
        }
        await cleanupSessionStateForTest({ stateDir: replacementDir, rootPath: scratch });
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

  it.for([
    "before write",
    "lost receipt",
    "live sibling",
    "held readback",
    "readback retry",
    "readback throw",
    "readback publication",
    "publication refused",
    "withdrawal callback",
  ] as const)("settles requester withdrawal after %s", async (fault, ctx) => {
    const endedAt = Date.now() - 1_000;
    const { run, storePath, childSessionKey } = await storedRun("withdrawal-outcome", {
      ...adminOwner,
      ...pendingCompletion(endedAt),
    });
    const failure = new SqliteWorkerError("withdrawal outcome unknown", "outcome-unknown");
    const uncertain =
      fault === "before write" ||
      fault === "lost receipt" ||
      fault === "readback retry" ||
      fault === "readback throw" ||
      fault === "readback publication" ||
      fault === "held readback" ||
      fault === "live sibling";
    const sibling =
      fault === "live sibling" || fault === "held readback"
        ? (
            await storedRun("readback-sibling", {
              ...adminOwner,
              ...pendingCompletion(endedAt, "sibling reply"),
              ...(fault === "held readback"
                ? { requesterSettleWake: { status: "pending" as const, attemptCount: 0 } }
                : {}),
            })
          ).run
        : undefined;
    if (sibling) {
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: run.requesterSessionKey },
        {
          sessionId: "withdrawal-recovery",
          lifecycleRevision: "requester-revision",
          updatedAt: Date.now(),
        },
      );
      fixture.announce.mockResolvedValue("delivered");
      expect(subagentRuns.isCompletionAuthorityRetired(sibling)).toBe(false);
    }
    let readbackFailed = false;
    const readbackEntered = createDeferred();
    const releaseReadback = createDeferred();
    let siblingWrite: Promise<unknown> | undefined;
    const restore = registryPersistence.restoreUncertainSubagentWrites;
    using readbackFault = new DisposableStack();
    if (fault === "held readback") {
      fixture.wake.mockResolvedValue(false);
      let held = false;
      const read = registryReadCache.readFullSubagentRuns;
      readbackFault.use(
        vi.spyOn(registryReadCache, "readFullSubagentRuns").mockImplementation(async (...args) => {
          const result = await read(...args);
          if (faulted && !held && args[1]?.kind === "ids" && args[1].runIds.includes(run.runId)) {
            held = true;
            readbackEntered.resolve();
            await releaseReadback.promise;
          }
          return result;
        }),
      );
    }
    if (fault === "readback retry" || fault === "readback throw") {
      readbackFault.use(
        vi
          .spyOn(registryPersistence, "restoreUncertainSubagentWrites")
          .mockImplementation((...args) => {
            if (!readbackFailed) {
              readbackFailed = true;
              if (fault === "readback throw") {
                throw new Error("temporary synchronous readback failure");
              }
              return Promise.reject(new Error("temporary readback failure"));
            }
            return restore(...args);
          }),
      );
    }
    let faulted = false;
    const recoveredPublications: SubagentRunRecord[] = [];
    let persistenceNotified = false;
    const stopProjection = subscribeSubagentRunChanges("projection", () => {
      const current = subagentRuns.get(run.runId);
      if (fault !== "readback publication" || current?.delivery?.status !== "not_required") {
        return;
      }
      recoveredPublications.push(structuredClone(current));
      if (recoveredPublications.length === 1) {
        throw new Error("readback projection failed");
      }
    });
    const stopPersistence = subscribeSubagentRunChanges("persistence", () => {
      if (subagentRuns.get(run.runId)?.delivery?.status === "not_required") {
        persistenceNotified = true;
      }
    });
    fixture.worker.mockImplementation((context, operation, options) => {
      let admission: SqliteWorkerOperationAdmission | undefined;
      const createAdmission = options?.createAdmission;
      return runSubagentStateWorkerOperation(
        context,
        (scope) =>
          operation({
            ...scope,
            execute: async (command, executeOptions) => {
              const selected = command.type === "subagents.persistChanges" && !faulted;
              if (selected && fault === "before write") {
                faulted = true;
                throw failure;
              }
              const value = await scope.execute(command, executeOptions);
              if (
                selected &&
                (fault === "lost receipt" ||
                  fault === "readback retry" ||
                  fault === "readback throw" ||
                  fault === "readback publication" ||
                  fault === "held readback" ||
                  fault === "live sibling")
              ) {
                faulted = true;
                if (!admission?.committed) {
                  throw new Error("Expected a native committed receipt");
                }
                Object.defineProperty(admission, "committed", { value: undefined });
                throw failure;
              }
              return value;
            },
          }),
        {
          ...options,
          ...(createAdmission
            ? {
                createAdmission: (nativeOperation) => {
                  const prepared = createAdmission(nativeOperation);
                  admission = prepared.admission;
                  return prepared;
                },
              }
            : {}),
        },
      );
    });
    const set = subagentRuns.set.bind(subagentRuns);
    using publication = vi.spyOn(subagentRuns, "set");
    publication.mockImplementation((key, row) => {
      if (
        fault === "publication refused" &&
        !faulted &&
        key === run.runId &&
        row.delivery?.status === "not_required"
      ) {
        faulted = true;
        throw new Error("local publication refused");
      }
      return set(key, row);
    });
    let input: ReturnType<typeof reserveSessionControllerSource> | undefined;
    const cancelInput = vi.fn(() => {
      if (fault === "withdrawal callback") {
        faulted = true;
        throw new Error("withdrawal callback failed");
      }
    });
    let probeClaim: ReturnType<typeof tryClaimSessionControllerTask>;
    const retire = subagentRegistry.retireSubagentObligations;
    using retirement = vi.spyOn(subagentRegistry, "retireSubagentObligations");
    retirement.mockImplementation((...args) => {
      const pending = retire(...args);
      input = reserveCompletionNotice(run, storePath, "withdrawal-recovery", {
        cancel: cancelInput,
      });
      return pending;
    });
    let restored = false;
    try {
      const stop = adminKill(childSessionKey, storePath, { suppressTaskDelivery: true });
      if (fault === "publication refused" || fault === "withdrawal callback") {
        expect(await stop).toMatchObject({
          error: expect.stringContaining(
            fault === "publication refused" ? "local publication refused" : "withdrawal",
          ),
        });
      } else {
        await expect(stop).rejects.toMatchObject({ outcome: "unknown" });
      }
      expect(faulted).toBe(true);
      if (!input) {
        throw new Error("Expected requester input");
      }
      if (uncertain) {
        expect(input.withdrawalHolds).toBe(1);
        expect(input.abortSignal.aborted).toBe(false);
        probeClaim = tryClaimSessionControllerTask(input);
        expect(probeClaim).toBeUndefined();
      } else {
        expect(input.abortSignal.aborted).toBe(true);
      }
      if (fault === "publication refused") {
        await expect(
          publishRun(run.runId, (current) => ({ ...current, task: "after failed publication" })),
        ).rejects.toMatchObject({ outcome: "committed" });
      }
      if (fault === "withdrawal callback") {
        expect(subagentRuns.get(run.runId)?.delivery?.status).toBe("not_required");
        await publishRun(run.runId, (current) => ({ ...current, task: "after callback" }));
        expect(subagentRuns.get(run.runId)?.delivery?.status).toBe("not_required");
      }
      if (fault === "held readback") {
        await withinTest(readbackEntered.promise, ctx.signal);
        if (!sibling) {
          throw new Error("Expected the independent sibling");
        }
        siblingWrite = publishRun(sibling.runId, (current) => ({
          ...current,
          task: "independent write",
        }));
        await withinTest(siblingWrite, ctx.signal);
        await vi.waitFor(() =>
          expect(fixture.wake).toHaveBeenCalledWith(
            expect.objectContaining({
              settledEntry: expect.objectContaining({ runId: sibling.runId }),
            }),
          ),
        );
        expect(input.withdrawalHolds).toBe(1);
        releaseReadback.resolve();
      }
      fixture.worker.mockImplementation(runSubagentStateWorkerOperation);
      publication.mockRestore();
      if (uncertain) {
        if (fault === "readback retry" || fault === "readback throw") {
          await vi.waitFor(() => expect(readbackFailed).toBe(true));
          expect(input.withdrawalHolds).toBe(1);
        }
        await vi.waitFor(() => expect(input?.withdrawalHolds).toBe(0), { timeout: 10_000 });
        if (fault === "readback publication") {
          await vi.waitFor(() => expect(recoveredPublications.length).toBeGreaterThan(0), {
            timeout: 15_000,
          });
          // Cleanup can publish new state; an observer failure must not replay the retired row.
          for (const published of recoveredPublications.slice(1)) {
            expect(published).not.toEqual(recoveredPublications[0]);
          }
          expect(persistenceNotified).toBe(true);
          await publishRun(run.runId, (current) => ({
            ...current,
            task: "after readback publication",
          }));
        }
      } else if (fault === "publication refused") {
        await vi.waitFor(() =>
          expect(subagentRuns.get(run.runId)?.delivery?.status).toBe("not_required"),
        );
        await publishRun(run.runId, (current) => ({ ...current, task: "after readback" }));
      } else {
        await restoreSubagentRunsFromDisk({ runs: subagentRuns });
      }
      restored = true;
      if (sibling && fault !== "held readback") {
        expect(subagentRuns.isCompletionAuthorityRetired(sibling)).toBe(false);
        subagentRegistry.resumeSubagentRun(sibling.runId);
        await vi.waitFor(() =>
          expect(fixture.announce).toHaveBeenCalledWith(
            expect.objectContaining({ childSessionKey: sibling.childSessionKey }),
          ),
        );
      }
      const committed = fault !== "before write";
      expect(input.withdrawalHolds).toBe(0);
      expect(input.abortSignal.aborted).toBe(committed);
      expect(cancelInput).toHaveBeenCalledTimes(committed ? 1 : 0);
      expect(subagentRuns.get(run.runId)?.delivery?.status).toBe(
        committed ? "not_required" : "pending",
      );
      probeClaim = tryClaimSessionControllerTask(input);
      if (committed) {
        expect(probeClaim).toBeUndefined();
      } else {
        expect(probeClaim).toBeDefined();
      }
    } finally {
      releaseReadback.resolve();
      await siblingWrite?.catch(() => {});
      stopProjection();
      stopPersistence();
      fixture.worker.mockImplementation(runSubagentStateWorkerOperation);
      publication.mockRestore();
      if (!restored) {
        await restoreSubagentRunsFromDisk({ runs: subagentRuns });
      }
      if (probeClaim) {
        releaseSessionControllerClaim(probeClaim);
        await probeClaim.settlement.promise;
      }
      if (input) {
        retireSessionControllerInput(input);
        await input.settlement.promise;
      }
    }
  });

  it.each(["first read succeeds", "first read fails"] as const)(
    "recovers a nonresident registration when its %s",
    async (readback) => {
      const endedAt = Date.now() - 1_000;
      const run = runFixture("nonresident-readback", {
        ...adminOwner,
        endedAt,
        outcome: { status: "ok" },
        cleanupHandled: true,
        cleanupCompletedAt: endedAt,
        expectsCompletionMessage: false,
        delivery: { status: "not_required" },
      });
      expect(subagentRuns.size).toBe(0);
      let refused = false;
      const set = subagentRuns.set.bind(subagentRuns);
      using publication = vi.spyOn(subagentRuns, "set");
      publication.mockImplementation((id, row) => {
        if (!refused && id === run.runId) {
          refused = true;
          throw new Error("registration publication failed");
        }
        return set(id, row);
      });
      const restore = registryPersistence.restoreUncertainSubagentWrites;
      using recovery = vi.spyOn(registryPersistence, "restoreUncertainSubagentWrites");
      recovery.mockImplementation((...args) => {
        if (readback === "first read fails" && recovery.mock.calls.length === 1) {
          throw new Error("temporary first-registration read failure");
        }
        return restore(...args);
      });
      try {
        await expect(
          mutateSubagentRuns([run.runId], () => ({
            value: undefined,
            postimages: new Map([[run.runId, run]]),
          })),
        ).rejects.toMatchObject({ outcome: "committed", publication: "superseded" });
        expect(refused).toBe(true);
        await vi.waitFor(() => expect(subagentRuns.get(run.runId)).toBeDefined(), {
          timeout: 10_000,
        });
        const recovered = subagentRuns.get(run.runId)!;
        expect(subagentRuns.isCompletionAuthorityRetired(recovered)).toBe(true);
        if (readback === "first read fails") {
          expect(recovery.mock.calls.length).toBeGreaterThanOrEqual(2);
        }
        await publishRun(run.runId, (current) => ({ ...current, label: "recovered" }));
      } finally {
        await restoreSubagentRunsFromDisk({ runs: subagentRuns });
      }
    },
  );

  it.each(["active", "newer attempt"] as const)(
    "handles a rolled-back completion after readback when the run is %s",
    async (nextState) => {
      const { run } = await storedRun(`reply-readback-${nextState}`, {
        expectsCompletionMessage: true,
        startedAt: 100,
      });
      const failure = new SqliteWorkerError("completion write interrupted", "outcome-unknown");
      onPersistenceWrite(
        vi.fn().mockImplementationOnce(() => {
          throw failure;
        }),
      );
      const terminalReply = { disposition: "visible", text: "Research complete." } as const;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await expect(
          subagentRegistry.completeSubagentRunWithRecovery(
            {
              runId: run.runId,
              startedAt: 100,
              endedAt: 150,
              outcome: { status: "ok" },
              reason: SUBAGENT_ENDED_REASON_COMPLETE,
              terminalReply,
              triggerCleanup: false,
              suppressSessionEffects: true,
            },
            "subagent-wait",
          ),
        ).rejects.toMatchObject({ cause: failure, outcome: "unknown" });
        await expect(fixture.settle()).rejects.toSatisfy(
          (error: AggregateError) =>
            error.errors.length > 0 && error.errors.every((item) => item.cause === failure),
        );
        await registryPersistence.restoreUncertainSubagentWrites(subagentRuns);
        if (nextState === "newer attempt") {
          await publishRun(run.runId, (current) => ({
            ...current,
            execution: { ...current.execution, status: "running", startedAt: 200 },
          }));
        }
        await vi.advanceTimersByTimeAsync(1_000);
        await fixture.settle();
        if (nextState === "active") {
          expect(subagentRuns.get(run.runId)).toMatchObject({
            execution: { status: "terminal", outcome: { status: "ok" } },
            completion: { terminalReply },
          });
        } else {
          expect(subagentRuns.get(run.runId)?.execution).toMatchObject({
            status: "running",
            startedAt: 200,
          });
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["unknown", "unpublished"] as const)(
    "automatically reconciles a generic %s registry write",
    async (fault) => {
      const endedAt = Date.now() - 1_000;
      const { run } = await storedRun("generic-readback", {
        ...adminOwner,
        endedAt,
        endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
        outcome: { status: "ok" },
        cleanupHandled: true,
        cleanupCompletedAt: endedAt,
        delivery: { status: "not_required" },
      });
      let faulted = false;
      fixture.interceptWorkerCommand((command) => {
        if (
          fault === "unknown" &&
          !faulted &&
          isSubagentRegistryWriteCommand(command) &&
          command.input.values.some((value) => {
            const row = rowToSubagentRunRecord(value);
            return row?.runId === run.runId && row.label === "first write";
          })
        ) {
          faulted = true;
          throw new SqliteWorkerError("generic write outcome unknown", "outcome-unknown");
        }
      });
      const set = subagentRuns.set.bind(subagentRuns);
      using publication = vi.spyOn(subagentRuns, "set");
      publication.mockImplementation((id, row) => {
        if (
          fault === "unpublished" &&
          !faulted &&
          id === run.runId &&
          row.label === "first write"
        ) {
          faulted = true;
          throw new Error("generic write publication failed");
        }
        return set(id, row);
      });
      const rename = (label: string) => publishRun(run.runId, (current) => ({ ...current, label }));
      try {
        await expect(rename("first write")).rejects.toMatchObject({
          outcome: fault === "unknown" ? "unknown" : "committed",
          ...(fault === "unpublished" ? { publication: "superseded" } : {}),
        });
        expect(faulted).toBe(true);
        await vi.waitFor(() => {
          expect(() =>
            registryPersistence.assertSubagentRegistryWriteOutcomeKnown(
              [run.runId],
              captureOpenClawStateWorkerContext().admission,
            ),
          ).not.toThrow();
          if (fault === "unpublished") {
            expect(subagentRuns.get(run.runId)?.label).toBe("first write");
          }
        });
        await rename("second write");
        const stored = await readFullSubagentRuns(
          captureOpenClawStateWorkerContext(),
          { kind: "ids", runIds: [run.runId] },
          { current: true },
        );
        expect(stored.get(run.runId)?.label).toBe("second write");
      } finally {
        // Let a red baseline release its injected fence after the automatic-recovery assertions.
        await restoreSubagentRunsFromDisk({ runs: subagentRuns });
      }
    },
  );

  it.for([
    "attempt exits first",
    "readback finishes first",
    "cleanup start pending",
    "queued follower",
    "full restore",
    "committed: attempt exits first",
    "committed: readback finishes first",
    "generic metadata",
    "delivered metadata",
    "unpublished: attempt exits first",
    "unpublished: readback finishes first",
    "unpublished: retry before readback",
  ] as const)("settles interrupted reply cleanup after readback (%s)", async (order, ctx) => {
    const genericMetadata = order.endsWith("metadata");
    const deliveredMetadata = order === "delivered metadata";
    const lostReceipt = order.startsWith("committed:");
    const publicationRefused = order.startsWith("unpublished:");
    const cancelled = lostReceipt || publicationRefused;
    const attemptExitsFirst =
      order.endsWith("attempt exits first") || order === "unpublished: retry before readback";
    const requesterSessionKey = "agent:main:recovery-requester";
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: requesterSessionKey },
      {
        sessionId: "recovery-requester",
        lifecycleRevision: "recovery-revision",
        updatedAt: Date.now(),
      },
    );
    const endedAt = Date.now() - 1_000;
    const { run, storePath, childSessionKey } = await storedRun("interrupted-reply", {
      ...adminOwner,
      requesterSessionKey,
      completionTarget: "parent",
      completionRequesterSessionId: "recovery-requester",
      ...pendingCompletion(endedAt),
    });
    const gateway = order === "full restore" ? createGatewayContext() : undefined;
    if (gateway) {
      bindGatewayContextResolver(subagentRuns.get(run.runId)!, () => gateway);
    }
    const deliveryCommitted = createDeferred();
    const releaseDelivered = createDeferred();
    const lookupEntered = createDeferred();
    const releaseLookup = createDeferred();
    const readbackEntered = createDeferred();
    const releaseReadback = createDeferred();
    const cleanupStartEntered = createDeferred();
    const releaseCleanupStart = createDeferred();
    const retirementEntered = createDeferred();
    const retryChecked = createDeferred();
    let watchRetry = false;
    const inputs: NonNullable<
      Awaited<ReturnType<typeof reserveSubagentCompletionControllerSource>>
    >[] = [];
    const lookup = announceDelivery.loadRequesterSessionEntry;
    const reserve = announceSources.reserveSubagentCompletionControllerSource;
    const restore = registryPersistence.restoreUncertainSubagentWrites;
    let firstReadback = true;
    let follower: Promise<unknown> | undefined;
    using observers = new DisposableStack();
    const assertKnown = registryPersistence.assertSubagentRegistryWriteOutcomeKnown;
    observers.use(
      vi
        .spyOn(registryPersistence, "assertSubagentRegistryWriteOutcomeKnown")
        .mockImplementation((...args) => {
          if (watchRetry && args[0]?.includes(run.runId)) {
            retryChecked.resolve();
          }
          return assertKnown(...args);
        }),
    );
    observers.use(
      vi
        .spyOn(announceDelivery, "loadRequesterSessionEntry")
        .mockImplementationOnce(async (...args) => {
          const requester = await lookup(...args);
          lookupEntered.resolve();
          if (!deliveredMetadata) {
            await releaseLookup.promise;
          }
          return requester;
        }),
    );
    observers.use(
      vi
        .spyOn(announceSources, "reserveSubagentCompletionControllerSource")
        .mockImplementation(async (...args) => {
          const input = await reserve(...args);
          if (input) {
            inputs.push(input);
            void input.settlement.promise.catch(() => {});
          }
          return input;
        }),
    );
    observers.use(
      vi
        .spyOn(registryPersistence, "restoreUncertainSubagentWrites")
        .mockImplementation((...args) => {
          if (!firstReadback) {
            return restore(...args);
          }
          firstReadback = false;
          const [runs, runReadback] = args;
          const readback = async () => {
            readbackEntered.resolve();
            await releaseReadback.promise;
            return order === "full restore"
              ? restoreSubagentRunsFromDisk({ runs })
              : (restore(runs) ?? 0);
          };
          return runReadback ? runReadback(readback) : readback();
        }),
    );
    const retire = subagentRegistry.retireSubagentObligations;
    observers.use(
      vi.spyOn(subagentRegistry, "retireSubagentObligations").mockImplementation((...args) => {
        const pending = retire(...args);
        retirementEntered.resolve();
        return pending;
      }),
    );
    const actual = await vi.importActual<typeof import("../announce/subagent-announce.js")>(
      "../announce/subagent-announce.js",
    );
    fixture.announce.mockImplementation((params) =>
      actual.runSubagentAnnounceFlow(
        deliveredMetadata
          ? {
              ...params,
              onDeliveryResult: async (delivery) => {
                await params.onDeliveryResult?.(delivery);
                if (delivery.delivered) {
                  deliveryCommitted.resolve();
                  await releaseDelivered.promise;
                }
              },
            }
          : params,
      ),
    );
    fixture.gateway.mockResolvedValue({
      status: "ok",
      inputProcessingCompleted: true,
      result: { payloads: [] },
    });
    setSubagentAnnounceDeliveryDepsForTest({ callGateway: fixture.gateway });
    let faulted = false;
    let cleanupStartHeld = false;
    const set = subagentRuns.set.bind(subagentRuns);
    observers.use(
      vi.spyOn(subagentRuns, "set").mockImplementation((id, row) => {
        if (
          publicationRefused &&
          !faulted &&
          id === run.runId &&
          row.delivery?.status === "not_required"
        ) {
          faulted = true;
          throw new Error("retirement publication failed");
        }
        return set(id, row);
      }),
    );
    fixture.worker.mockImplementation((context, operation, options) => {
      let admission: SqliteWorkerOperationAdmission | undefined;
      const createAdmission = options?.createAdmission;
      return runSubagentStateWorkerOperation(
        context,
        (scope) =>
          operation({
            ...scope,
            execute: async (command, executeOptions) => {
              if (
                order === "cleanup start pending" &&
                !cleanupStartHeld &&
                isSubagentRegistryWriteCommand(command) &&
                command.input.values.some(
                  (value) => rowToSubagentRunRecord(value)?.runId === run.runId,
                )
              ) {
                cleanupStartHeld = true;
                cleanupStartEntered.resolve();
                await releaseCleanupStart.promise;
              }
              const selected =
                !publicationRefused &&
                !faulted &&
                isSubagentRegistryWriteCommand(command) &&
                command.input.values.some((value) => {
                  const row = rowToSubagentRunRecord(value);
                  return (
                    row?.runId === run.runId &&
                    (genericMetadata
                      ? row.label === "readback metadata"
                      : row.delivery?.status === "not_required")
                  );
                });
              if (selected) {
                faulted = true;
                if (order === "queued follower") {
                  follower = mutateSubagentRuns([run.runId], () => ({ value: undefined }));
                  void follower.catch(() => {});
                }
                if (!lostReceipt) {
                  throw new SqliteWorkerError("retirement did not commit", "outcome-unknown");
                }
              }
              const result = await scope.execute(command, executeOptions);
              if (selected && lostReceipt) {
                expect(admission?.committed).toBeDefined();
                Object.defineProperty(admission, "committed", { value: undefined });
                throw new SqliteWorkerError("retirement receipt lost", "outcome-unknown");
              }
              return result;
            },
          }),
        {
          ...options,
          ...(createAdmission
            ? {
                createAdmission: (nativeOperation) => {
                  const prepared = createAdmission(nativeOperation);
                  admission = prepared.admission;
                  return prepared;
                },
              }
            : {}),
        },
      );
    });
    try {
      subagentRegistry.resumeSubagentRun(run.runId);
      let stopped: Promise<unknown>;
      if (order === "cleanup start pending") {
        await withinTest(cleanupStartEntered.promise, ctx.signal);
        stopped = expect(
          adminKill(childSessionKey, storePath, { suppressTaskDelivery: true }),
        ).rejects.toMatchObject({ outcome: "unknown" });
        await withinTest(
          awaitGateBeforeSettlement(
            retirementEntered.promise,
            stopped,
            "Stop settled before retirement began",
          ),
          ctx.signal,
        );
        releaseCleanupStart.resolve();
        await withinTest(lookupEntered.promise, ctx.signal);
      } else {
        await withinTest(
          deliveredMetadata ? deliveryCommitted.promise : lookupEntered.promise,
          ctx.signal,
        );
        if (deliveredMetadata) {
          expect(subagentRuns.get(run.runId)?.delivery?.status).toBe("delivered");
          expect(subagentRuns.get(run.runId)?.cleanupCompletedAt).toBeUndefined();
        }
        const write = genericMetadata
          ? publishRun(run.runId, (current) => ({ ...current, label: "readback metadata" }))
          : adminKill(childSessionKey, storePath, { suppressTaskDelivery: true });
        stopped = publicationRefused
          ? expect(write).resolves.toMatchObject({
              found: true,
              killed: false,
              error: expect.stringContaining("retirement publication failed"),
            })
          : expect(write).rejects.toMatchObject({ outcome: "unknown" });
      }
      await stopped;
      if (gateway) {
        expect(getGatewayContextResolver(subagentRuns.get(run.runId)!)?.()).toBe(gateway);
      }
      if (follower) {
        await expect(follower).rejects.toMatchObject({ outcome: "unknown" });
      }
      await withinTest(readbackEntered.promise, ctx.signal);
      if (attemptExitsFirst) {
        releaseLookup.resolve();
        await vi.waitFor(() => expect(inputs).toHaveLength(1));
        await Promise.allSettled([inputs[0]!.settlement.promise]);
        expect(fixture.gateway).not.toHaveBeenCalled();
        if (order === "unpublished: retry before readback") {
          await new Promise<void>((resolve) => {
            setImmediate(resolve);
          });
          watchRetry = true;
          await withinTest(retryChecked.promise, ctx.signal);
        }
        releaseReadback.resolve();
      } else {
        releaseReadback.resolve();
        await vi.waitFor(() =>
          expect(() =>
            registryPersistence.assertSubagentRegistryWriteOutcomeKnown(
              [run.runId],
              captureOpenClawStateWorkerContext().admission,
            ),
          ).not.toThrow(),
        );
        releaseLookup.resolve();
        releaseDelivered.resolve();
      }
      await vi.waitFor(
        () => expect(subagentRuns.get(run.runId)?.cleanupCompletedAt).toBeDefined(),
        {
          timeout: 30_000,
        },
      );
      expect(fixture.gateway).toHaveBeenCalledTimes(cancelled ? 0 : 1);
      if (cancelled) {
        expect(fixture.wake).not.toHaveBeenCalled();
      }
      expect(inputs).toHaveLength(
        cancelled ? Number(attemptExitsFirst) : attemptExitsFirst ? 2 : 1,
      );
      await Promise.allSettled(inputs.map((input) => input.settlement.promise));
      const stored = await readFullSubagentRuns(
        captureOpenClawStateWorkerContext(),
        { kind: "ids", runIds: [run.runId] },
        { current: true },
      );
      expect(stored.get(run.runId)?.completion?.resultText).toBe("completed");
      expect(stored.get(run.runId)?.cleanupCompletedAt).toBeDefined();
      expect(subagentRuns.get(run.runId)?.delivery?.status).toBe(
        cancelled ? "not_required" : "delivered",
      );
    } finally {
      releaseCleanupStart.resolve();
      releaseDelivered.resolve();
      releaseLookup.resolve();
      releaseReadback.resolve();
      setSubagentAnnounceDeliveryDepsForTest();
    }
  });

  it.each([
    { stop: "declines", cleanup: "delete" },
    { stop: "accepts", cleanup: "keep" },
    { stop: "accepts", cleanup: "delete" },
  ] as const)(
    "retains a waiting $cleanup result when the parent $stop Stop",
    async ({ stop, cleanup }) => {
      const accepted = stop === "accepts";
      const endedAt = Date.now() - 31 * 60_000;
      const { run, storePath, childSessionKey } = await storedRun(`parent-${stop}-${cleanup}`, {
        ...adminOwner,
        ...pendingCompletion(endedAt, "retained result"),
        cleanup,
      });
      const input = reserveCompletionNotice(run, storePath, "requester-session");
      const beforeKill = vi.fn(() => {
        expect(subagentRuns.get(run.runId)?.delivery?.status).toBe("pending");
        expect(tryClaimSessionControllerTask(input)).toBeUndefined();
        return accepted;
      });
      const stoppedAt = Date.now();
      const result = await killSessionSubagentRuns({
        cfg: cfgWithSessionStore(storePath),
        sessionKey: run.requesterSessionKey,
        agentId: "main",
        beforeKill,
      });
      expect(beforeKill).toHaveBeenCalledOnce();
      expect(result.unaddedResults).toBe(accepted ? 1 : undefined);
      const current = subagentRuns.get(run.runId);
      expect(current).toMatchObject({
        delivery: { status: accepted ? "not_required" : "pending" },
        completion: { resultText: "retained result" },
      });
      expect(loadSessionEntry({ sessionKey: childSessionKey, storePath })).toBeDefined();
      expect(hasSubagentControllerInput(current!)).toBe(!accepted);
      if (accepted && cleanup === "delete") {
        await vi.waitFor(
          () => expect(subagentRuns.get(run.runId)?.cleanupCompletedAt).toBeDefined(),
          { timeout: 30_000 },
        );
        await restoreSubagentRunMetadata(
          subagentRuns,
          captureOpenClawStateWorkerContext(),
          () => {},
        );
        const kept = subagentRuns.get(run.runId);
        expect(kept?.delivery?.discardedAt).toBeGreaterThanOrEqual(stoppedAt);
        expect(kept?.archiveAtMs).toBeGreaterThanOrEqual(stoppedAt + 60 * 60_000);
      }
      if (!accepted) {
        const claim = tryClaimSessionControllerTask(input);
        expect(claim).toBeDefined();
        releaseSessionControllerClaim(claim!);
        retireSessionControllerInput(input);
      }
    },
  );

  it.each(["accepts", "declines"] as const)(
    "holds a result that starts to queue while the parent %s Stop",
    async (stop) => {
      const requester = { sessionId: "requester-session", updatedAt: Date.now() };
      const run = await addRun(
        runFixture(`late-queue-${stop}`, {
          ...adminOwner,
          ...pendingCompletion(Date.now() - 1_000, "retained result"),
        }),
      );
      const storePath = await writeSessionStoreFixture(`late-queue-${stop}`, {
        [run.requesterSessionKey]: requester,
        [run.childSessionKey]: { ...run.childSessionIdentity, updatedAt: Date.now() },
      });
      setRuntimeConfigSnapshot(cfgWithSessionStore(storePath));
      const lookupEntered = createDeferred();
      const releaseLookup = createDeferred();
      const lookedUp = createDeferred();
      const lookup = announceDelivery.loadRequesterSessionEntry;
      const reserve = announceSources.reserveSubagentCompletionControllerSource;
      const inputs: Awaited<ReturnType<typeof reserve>>[] = [];
      using observers = new DisposableStack();
      observers.use(
        vi
          .spyOn(announceDelivery, "loadRequesterSessionEntry")
          .mockImplementationOnce(async (...args) => {
            const found = await lookup(...args);
            lookupEntered.resolve();
            await releaseLookup.promise;
            lookedUp.resolve();
            return found;
          }),
      );
      observers.use(
        vi
          .spyOn(announceSources, "reserveSubagentCompletionControllerSource")
          .mockImplementation(async (...args) => {
            const input = await reserve(...args);
            inputs.push(input);
            void input?.settlement.promise.catch(() => {});
            return input;
          }),
      );
      fixture.announce.mockResolvedValue("delivered");
      subagentRegistry.resumeSubagentRun(run.runId);
      await lookupEntered.promise;
      const result = await killSessionSubagentRuns({
        cfg: cfgWithSessionStore(storePath),
        sessionKey: run.requesterSessionKey,
        agentId: "main",
        beforeKill: async () => {
          releaseLookup.resolve();
          await lookedUp.promise;
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 50);
          });
          expect(inputs).toEqual([]);
          expect(hasSubagentControllerInput(run)).toBe(false);
          return stop === "accepts";
        },
      });
      await vi.waitFor(() => expect(inputs).toHaveLength(1), { timeout: 30_000 });
      expect(inputs[0] === undefined).toBe(stop === "accepts");
      expect(result.unaddedResults).toBe(stop === "accepts" ? 1 : undefined);
      await vi.waitFor(
        () => expect(subagentRuns.get(run.runId)?.cleanupCompletedAt).toBeDefined(),
        { timeout: 30_000 },
      );
    },
  );

  it("reports a result that is still being added after the time limit", async () => {
    const { run, storePath } = await storedRun("stuck-claim", {
      ...adminOwner,
      ...pendingCompletion(Date.now() - 1_000, "retained result"),
    });
    const input = reserveCompletionNotice(run, storePath, "requester-session");
    const claim = tryClaimSessionControllerTask(input);
    expect(claim).toBeDefined();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const stopping = killSessionSubagentRuns({
        cfg: cfgWithSessionStore(storePath),
        sessionKey: run.requesterSessionKey,
        agentId: "main",
      });
      await vi.waitFor(() => expect(input.abortSignal.aborted).toBe(true));
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(stopping).resolves.toMatchObject({ status: "error", undroppedResults: 1 });
    } finally {
      vi.useRealTimers();
      releaseSessionControllerClaim(claim!);
      retireSessionControllerInput(input);
    }
  });

  it("leaves a result the chat already picked up when Stop loses its access", async () => {
    const { run, storePath } = await storedRun("claim-after-access-lost", {
      ...adminOwner,
      ...pendingCompletion(Date.now() - 1_000, "retained result"),
    });
    const input = reserveCompletionNotice(run, storePath, "requester-session");
    const claim = tryClaimSessionControllerTask(input);
    expect(claim).toBeDefined();
    let allowed = true;
    try {
      const stopping = killSessionSubagentRuns({
        cfg: cfgWithSessionStore(storePath),
        sessionKey: run.requesterSessionKey,
        agentId: "main",
        assertCurrent: () => {
          if (!allowed) {
            throw new Error("Stop lost its access");
          }
        },
        beforeKill: () => {
          allowed = false;
          return true;
        },
      });
      const refusal = await stopping.then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(input.abortSignal.aborted).toBe(false);
      expect(input.claim).toBe(claim);
      expect(refusal).toEqual(new Error("Stop lost its access"));
    } finally {
      releaseSessionControllerClaim(claim!);
      retireSessionControllerInput(input);
    }
  });

  it.each(["waiting", "waking the parent"])(
    "reports a result %s it could not drop",
    async (state) => {
      const { run, storePath } = await storedRun(`drop-rejected-${state.split(" ")[0]}`, {
        ...adminOwner,
        ...pendingCompletion(Date.now() - 1_000, "retained result"),
        ...(state === "waiting"
          ? {}
          : { requesterSettleWake: { status: "pending" as const, attemptCount: 0 } }),
      });
      fixture.rejectRegistryWrites(
        (row) => row.suppressCompletionDelivery === true,
        "drop write rejected",
      );
      const result = await killSessionSubagentRuns({
        cfg: cfgWithSessionStore(storePath),
        sessionKey: run.requesterSessionKey,
        agentId: "main",
      });
      expect(result).toMatchObject({
        status: "error",
        failed: 1,
        error: expect.stringContaining("drop write rejected"),
      });
      expect(result).toMatchObject({ undroppedResults: 1 });
      expect(result.unaddedResults).toBeUndefined();
    },
  );

  it.each([
    { origin: "the stopped subagent", dropped: true },
    { origin: "its replacement after a reset", revision: "after-reset", dropped: false },
    { origin: "a session without a recorded version", revision: undefined, dropped: false },
    { origin: "a turn that reports to another chat", requester: "other", dropped: false },
  ])("drops a nested result only if it came from $origin: $dropped", async (testCase) => {
    const { run, storePath, childSessionKey } = await storedRun("reset-subagent", {
      ...adminOwner,
      endedAt: Date.now() - 3_000,
      cleanupCompletedAt: Date.now() - 2_000,
    });
    const identity = run.childSessionIdentity!;
    const nested = await addRun(
      runFixture("reset-subagent-helper", {
        ...runOwner(childSessionKey, testCase.requester && otherOwner.requesterSessionKey),
        ...pendingCompletion(Date.now() - 500),
        requesterTurnRunId: "a-later-turn",
        completionRequesterSessionId: identity.sessionId,
        completionRequesterLifecycleRevision:
          "revision" in testCase ? testCase.revision : identity.lifecycleRevision,
      }),
    );
    const result = await killSessionSubagentRuns({
      cfg: cfgWithSessionStore(storePath),
      sessionKey: run.requesterSessionKey,
      agentId: "main",
    });
    expect(result.status).toBe("ok");
    expect(subagentRuns.get(nested.runId)?.delivery?.status).toBe(
      testCase.dropped ? "not_required" : "pending",
    );
  });

  it.each([
    ["drops a result that finishes after Stop cleared the waiting ones", true],
    ["leaves a result that finishes after Stop lost its access", false],
  ])("%s", async (_name, keepsAccess) => {
    const inputs = [
      runFixture("finished-first", { ...adminOwner, ...pendingCompletion(Date.now() - 1_000) }),
      runFixture("finishes-late", { ...adminOwner }),
    ] as const;
    const storePath = await writeSessionStoreFixture(
      "finishes-late",
      Object.fromEntries(
        inputs.map((input) => [
          input.childSessionKey,
          { ...input.childSessionIdentity, updatedAt: Date.now() },
        ]),
      ),
    );
    const waiting = await addRun(inputs[0]);
    const running = await addRun(inputs[1]);
    let allowed = true;
    const settleSaves = vi
      .spyOn(completionAdmission, "waitForSubagentHistorySaves")
      .mockImplementationOnce(async () => {
        await publishRun(running.runId, (current) => ({
          ...current,
          endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
          expectsCompletionMessage: true,
          completion: { required: true, resultText: "late result", capturedAt: Date.now() },
          delivery: { status: "pending" },
          execution: {
            ...current.execution,
            status: "terminal",
            endedAt: Date.now(),
            outcome: { status: "ok" },
          },
        }));
        allowed = keepsAccess;
      });
    onTestFinished(() => settleSaves.mockRestore());
    const stopping = killSessionSubagentRuns({
      cfg: cfgWithSessionStore(storePath),
      sessionKey: waiting.requesterSessionKey,
      agentId: "main",
      assertCurrent: () => {
        if (!allowed) {
          throw new Error("Stop lost its access");
        }
      },
    });
    if (!keepsAccess) {
      await expect(stopping).rejects.toThrow("Stop lost its access");
      expect(subagentRuns.get(running.runId)?.delivery?.status).toBe("pending");
      return;
    }
    const result = await stopping;
    expect(result).toMatchObject({ status: "ok", killed: 0, unaddedResults: 2 });
    expect(subagentRuns.get(running.runId)).toMatchObject({
      delivery: { status: "not_required" },
      completion: { resultText: "late result" },
    });
  });

  it("leaves results of a newer run, a replaced or separate chat and another store alone", async () => {
    const { run, storePath, childSessionKey } = await storedRun("reused-subagent", {
      ...adminOwner,
      ...pendingCompletion(Date.now() - 3_000),
    });
    const successor = await addRun(
      runFixture("reused-subagent-successor", {
        ...otherOwner,
        childSessionKey,
        childSessionIdentity: run.childSessionIdentity,
        createdAt: Date.now() - 1_000,
        startedAt: Date.now() - 1_000,
      }),
    );
    const nested = (
      suffix: string,
      requesterTurnRunId: string,
      controllerStorePath?: string,
      completionRequesterLifecycleRevision?: string,
    ) =>
      addRun(
        runFixture(suffix, {
          ...runOwner(childSessionKey),
          controllerStorePath,
          completionRequesterSessionId: run.childSessionIdentity?.sessionId,
          completionRequesterLifecycleRevision,
          ...pendingCompletion(Date.now() - 500),
          requesterTurnRunId,
        }),
      );
    const own = await nested("reused-subagent-own-result", run.runId);
    const foreign = await nested("reused-subagent-newer-result", successor.runId);
    const replaced = await nested(
      "replaced-subagent-result",
      run.runId,
      undefined,
      "replacement-revision",
    );
    const chatKey = "agent:main:dashboard:own-chat";
    await addRun(
      runFixture("own-chat", {
        ...adminOwner,
        ...pendingCompletion(Date.now() - 500),
        childSessionKey: chatKey,
      }),
    );
    const helper = await addRun(
      runFixture("own-chat-helper", {
        ...runOwner(chatKey),
        ...pendingCompletion(Date.now() - 500),
        requesterTurnRunId: "run-own-chat",
      }),
    );
    publishSystemEventStoreResolver(() => run.requesterStorePath ?? storePath);
    onTestFinished(() => publishSystemEventStoreResolver(undefined));
    const elsewhere = await nested("reused-subagent-other-store", run.runId, "/other/store.sqlite");
    const earlierStore = await addRun(
      runFixture("requester-other-store", {
        ...adminOwner,
        ...pendingCompletion(Date.now() - 500),
        requesterStorePath: "/other/store.sqlite",
      }),
    );

    await killSessionSubagentRuns({
      cfg: cfgWithSessionStore(storePath),
      sessionKey: run.requesterSessionKey,
      agentId: "main",
    });

    expect(subagentRuns.get(run.runId)?.delivery?.status).toBe("not_required");
    expect(subagentRuns.get(own.runId)?.delivery?.status).toBe("not_required");
    expect(subagentRuns.get(foreign.runId)?.delivery?.status).toBe("pending");
    expect(subagentRuns.get(replaced.runId)?.delivery?.status).toBe("pending");
    expect(subagentRuns.get(elsewhere.runId)?.delivery?.status).toBe("pending");
    expect(subagentRuns.get(earlierStore.runId)?.delivery?.status).toBe("pending");
    expect(subagentRuns.get(helper.runId)?.delivery?.status).toBe("pending");
  });

  it("counts a finished result that was queued to wake the stopped parent", async () => {
    const { run, storePath } = await storedRun("parent-wake", {
      ...adminOwner,
      ...pendingCompletion(Date.now() - 1_000, "retained result"),
      requesterSettleWake: { status: "pending", attemptCount: 0 },
    });
    const result = await killSessionSubagentRuns({
      cfg: cfgWithSessionStore(storePath),
      sessionKey: run.requesterSessionKey,
      agentId: "main",
    });
    expect(result).toMatchObject({ status: "ok", killed: 0, unaddedResults: 1 });
    expect(subagentRuns.get(run.runId)).toMatchObject({
      suppressCompletionDelivery: true,
      completion: { resultText: "retained result" },
    });
  });

  it.each([
    {
      state: "delivered status",
      delivery: (at: number) => ({
        status: "delivered" as const,
        deliveredAt: at,
        announcedAt: at,
      }),
      delivered: true,
      expectedStatus: "delivered",
      expectedDisposition: undefined,
    },
    {
      state: "delivered disposition",
      delivery: () => ({
        status: "pending" as const,
        disposition: "delivered" as const,
      }),
      delivered: true,
      expectedStatus: "pending",
      expectedDisposition: "delivered",
    },
    {
      state: "consumed input",
      delivery: (at: number) => ({
        status: "pending" as const,
        requesterDelivery: { state: "consumed" as const, runId: "requester-turn", at },
      }),
      delivered: true,
      expectedStatus: "delivered",
      expectedDisposition: "delivered",
    },
    {
      state: "undelivered",
      delivery: () => ({ status: "pending" as const }),
      delivered: false,
      expectedStatus: "not_required",
      expectedDisposition: undefined,
    },
  ] as const)(
    "handles a yielded cleanup:delete subagent on Stop ($state)",
    async ({ state, delivery, delivered, expectedStatus, expectedDisposition }) => {
      const endedAt = Date.now() - 1_000;
      const suffix = `yield-stop-${state.replaceAll(" ", "-")}`;
      const runId = `run-${suffix}`;
      const { run, storePath, childSessionKey } = await storedRun(suffix, {
        ...adminOwner,
        ...pendingCompletion(endedAt, "yielded result"),
        cleanup: "delete",
        delivery: delivery(endedAt),
        requesterSettleWake: {
          status: "pending",
          attemptCount: 0,
          requesterYieldBatch: true,
          batchRunIds: [runId],
          rearmGeneration: 1,
        },
      });
      setRuntimeConfigSnapshot(cfgWithSessionStore(storePath));
      fixture.gateway.mockImplementation(async (request) => {
        if (request.method === "sessions.delete") {
          return { ok: true };
        }
        if (request.method !== "agent.wait") {
          throw new Error(`Unexpected registry RPC ${request.method}`);
        }
        return await new Promise<never>(() => {});
      });

      const stoppedAt = Date.now();
      const result = await killSessionSubagentRuns({
        cfg: cfgWithSessionStore(storePath),
        sessionKey: run.requesterSessionKey,
        agentId: "main",
      });
      expect(result).toMatchObject({
        status: "ok",
        killed: 0,
        continuationRetired: true,
      });
      expect(result.unaddedResults).toBe(delivered ? undefined : 1);

      const retired = subagentRuns.get(run.runId);
      expect(retired?.requesterSettleWake).toBeUndefined();
      expect(retired?.suppressCompletionDelivery).toBe(true);
      expect(retired?.delivery?.status).toBe(expectedStatus);
      expect(retired?.delivery?.disposition).toBe(expectedDisposition);
      if (delivered) {
        expect(retired?.delivery?.discardedAt).toBeUndefined();
        expect(retired?.archiveAtMs).toBeUndefined();
      } else {
        expect(retired?.delivery?.discardedAt).toBeGreaterThanOrEqual(stoppedAt);
        expect(retired?.archiveAtMs).toBeGreaterThanOrEqual(stoppedAt + 60 * 60_000);
      }

      subagentRegistry.resumeSubagentRun(run.runId);
      if (delivered) {
        await vi.waitFor(() => expect(subagentRuns.has(run.runId)).toBe(false), {
          timeout: 30_000,
        });
        expect(fixture.gateway).toHaveBeenCalledWith(
          expect.objectContaining({
            method: "sessions.delete",
            params: expect.objectContaining({
              key: childSessionKey,
              expectedSessionId: run.childSessionIdentity?.sessionId,
            }),
          }),
        );
      } else {
        await vi.waitFor(
          () => expect(subagentRuns.get(run.runId)?.cleanupCompletedAt).toBeDefined(),
          { timeout: 30_000 },
        );
        expect(fixture.gateway).not.toHaveBeenCalledWith(
          expect.objectContaining({ method: "sessions.delete" }),
        );
        const kept = subagentRuns.get(run.runId);
        expect(kept?.delivery?.status).toBe("not_required");
        expect(kept?.delivery?.discardedAt).toBeGreaterThanOrEqual(stoppedAt);
        expect(kept?.archiveAtMs).toBeGreaterThanOrEqual(stoppedAt + 60 * 60_000);
      }
    },
  );

  it("leaves a result dropped by a timed-out local run to normal cleanup", async () => {
    const { run, storePath, childSessionKey } = await storedRun("local-timeout", {
      ...pendingCompletion(Date.now() - 1_000),
      cleanup: "delete",
      requesterSettleWake: { status: "pending", attemptCount: 0 },
    });
    expect(
      await adminKill(childSessionKey, storePath, {
        expectedRunId: run.runId,
        suppressTaskDelivery: true,
      }),
    ).toMatchObject({ found: true, continuationRetired: true });
    expect(subagentRuns.get(run.runId)?.delivery?.discardedAt).toBeUndefined();
  });

  it("drops only results of the store a reset was started on", async () => {
    const { run, storePath } = await storedRun("reset-store", {
      ...adminOwner,
      ...pendingCompletion(Date.now() - 1_000),
    });
    const reset = (target: string) =>
      killSessionSubagentRuns({
        cfg: cfgWithSessionStore(storePath),
        sessionKey: run.requesterSessionKey,
        agentId: "main",
        storePath: target,
      });
    await reset(path.join(path.dirname(storePath), "earlier.sqlite"));
    expect(subagentRuns.get(run.runId)?.delivery?.status).toBe("pending");
    await reset(run.requesterStorePath!);
    expect(subagentRuns.get(run.runId)?.delivery?.status).toBe("not_required");
  });

  function forceKillParent(run: SubagentRunRecord, storePath?: string) {
    const cfg = cfgWithSessionStore(storePath);
    const sessionKey = run.requesterSessionKey;
    return forceKillWithSnapshot({
      context: forceKillTestContext(cfg),
      sessionKey,
      snapshot: admittedSessionSnapshot({
        sessionKey,
        sessionId: "force-kill-parent",
        storePath:
          run.controllerStorePath ??
          run.requesterStorePath ??
          storePath ??
          "/synthetic/parent.json",
        cfg,
      }),
    });
  }

  it("force-kill spares results from another session ID or store", async () => {
    const owner = runOwner("agent:main:force-kill-requester");
    const pending = { ...owner, ...pendingCompletion(Date.now() - 1_000) };
    const { run, storePath } = await storedRun("force-kill-current-store", pending);
    publishSystemEventStoreResolver(
      () => run.controllerStorePath ?? run.requesterStorePath ?? storePath,
    );
    onTestFinished(() => publishSystemEventStoreResolver(undefined));
    const earlierStore = await addRun(
      runFixture("force-kill-earlier-store", {
        ...pending,
        requesterStorePath: "/other/store.sqlite",
        controllerStorePath: "/other/store.sqlite",
      }),
    );

    const previousSession = await addRun(
      runFixture("force-kill-previous-session", {
        ...pending,
        requesterStorePath: run.requesterStorePath,
        controllerStorePath: run.controllerStorePath,
        completionRequesterSessionId: "previous-session",
      }),
    );

    await (
      await forceKillParent(run, storePath)
    ).cleanup;

    expect(subagentRuns.get(run.runId)?.delivery?.status).toBe("not_required");
    expect(subagentRuns.get(earlierStore.runId)?.delivery?.status).toBe("pending");
    expect(subagentRuns.get(previousSession.runId)?.delivery?.status).toBe("pending");
    expect(systemEvents.peekSystemEvents(owner.controllerSessionKey)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("left out results of 1 finished sub-agent."),
      ]),
    );
  });

  it("force-kill finishes helper cancellation after the request scope closes", async () => {
    const owner = runOwner("agent:main:force-kill-request");
    const { run, storePath } = await storedRun("force-kill-request-child", owner);
    const producer = startProducer(
      run.childSessionKey,
      run.childSessionIdentity!.sessionId,
      storePath,
    );
    const request = new AsyncWorkScope();
    const { cleanup } = await request.run(() => forceKillParent(run, storePath));
    await request.drain();
    await cleanup;

    expect(producer.operation.abortSignal.aborted).toBe(true);
    expect(subagentRuns.get(run.runId)?.endedReason).toBe(SUBAGENT_ENDED_REASON_KILLED);
  });

  it("force-kill stops a finished helper’s command and spares its replacement turn", async () => {
    const owner = runOwner("agent:main:force-kill-replaced-parent");
    const run = await addRun(
      runFixture("force-kill-replaced-child", {
        ...owner,
        endedAt: Date.now() - 1_000,
        expectsCompletionMessage: false,
      }),
    );
    const startCommand = (child: SubagentRunRecord) =>
      startForceKillTestCommand(
        child.childSessionKey,
        child.childSessionIdentity!.sessionId,
        child.runId,
      );
    const commands = [startCommand(run)];
    for (let i = 0; i < 6; i++) {
      commands.push(startCommand(await addRun(runFixture(`force-kill-active-${i}`, owner))));
    }
    const other = startForceKillTestCommand(run.childSessionKey, "replacement-session", run.runId);
    const replacement = reserveSessionControllerSource(run.childSessionKey, {
      target: captureSessionTarget({
        sessionKey: run.childSessionKey,
        incarnation: "replacement-session",
        storeScope: "/synthetic/force-kill-replaced",
        agentId: "main",
      }),
      protocolRunId: run.runId,
      policy: { mode: "followup" },
    });
    registerRpcSource(run.runId, { input: replacement, adapter: { kind: "agent" } });
    onTestFinished(() => retireSessionControllerInput(replacement));

    using scans = vi.spyOn(systemEvents, "peekExecRequestSystemEventEntries");
    const { receipt, cleanup } = await forceKillParent(run);
    const immediateScans = scans.mock.calls.length;
    expect(commands.every((command) => command.signal.aborted)).toBe(true);
    await cleanup;

    expect(immediateScans).toBeLessThan(commands.length);
    expect(receipt).toMatchObject({ subagentsSignalled: commands.length, subagentsPending: 0 });
    expect(other.signal.aborted).toBe(false);
    expect(replacement.abortSignal.aborted).toBe(false);
  });

  it("force-kill reaches nested subagents only through a recorded parent", async () => {
    const owner = runOwner("agent:main:force-kill-nested-parent");
    const child = await addRun(
      runFixture("force-kill-nested-child", {
        ...owner,
        childSessionKey: "agent:research:subagent:child",
        childAgentId: "research",
      }),
    );
    const nested = {
      ...runOwner(child.childSessionKey),
      requesterAgentId: "research",
      controllerStorePath: "/research/current.sqlite",
      requesterTurnRunId: child.runId,
    };
    publishSystemEventStoreResolver((key) =>
      key === child.childSessionKey ? nested.controllerStorePath : "/main/current.sqlite",
    );
    onTestFinished(() => publishSystemEventStoreResolver(undefined));
    const recorded = await addRun(runFixture("force-kill-nested-recorded", nested));
    await addRun(
      runFixture("force-kill-nested-unrecorded", { ...nested, requesterTurnRunId: undefined }),
    );
    await addRun(
      runFixture("force-kill-nested-conflicting", {
        ...nested,
        completionRequesterSessionId: "another-session",
      }),
    );
    await addRun(
      runFixture("force-kill-nested-stale", {
        ...nested,
        controllerStorePath: "/research/earlier.sqlite",
      }),
    );

    const tree = collectSessionSubagentTree({
      key: owner.controllerSessionKey,
      agentId: "main",
      storePaths: [child.controllerStorePath ?? child.requesterStorePath ?? ""],
    });

    expect(tree.live.map((entry) => entry.runId).toSorted()).toEqual(
      [child.runId, recorded.runId].toSorted(),
    );
  });

  it("retires a completed child’s pending delivery only when requested", async () => {
    const endedAt = Date.now() - 1_000;
    const { run, storePath, childSessionKey } = await storedRun("pending-completion", {
      endedAt,
      outcome: { status: "ok" },
      expectsCompletionMessage: true,
      completion: { required: true, resultText: "done", capturedAt: endedAt },
      requesterSettleWake: { status: "pending", attemptCount: 0 },
    });
    const requester = { requesterSessionKey: run.requesterSessionKey };
    const selection = { expectedRunId: run.runId, expectedOwnerKey: run.requesterSessionKey };

    await adminKill(childSessionKey, storePath, selection);
    expect(await listUnsettledRequesterChildren(requester)).toMatchObject([
      { runId: run.runId, state: "completing" },
    ]);

    expect(
      await adminKill(childSessionKey, storePath, { ...selection, suppressTaskDelivery: true }),
    ).toMatchObject({
      found: true,
      killed: false,
      continuationRetired: true,
      targetState: { state: "terminal", task: { status: "succeeded" } },
    });
    expect(await listUnsettledRequesterChildren(requester)).toEqual([]);
  });

  it.each([
    { expectedRunId: "run-stale" },
    { expectedRunId: "run-replacement", expectedGeneration: 1 },
    {
      expectedRunId: "run-replacement",
      expectedGeneration: 2,
      expectedOwnerKey: "agent:main:other",
    },
  ])("rejects mismatched admin selection %j", async (expected) => {
    const { childSessionKey } = await addRun(runFixture("replacement", { generation: 2 }));
    expect(await adminKill(childSessionKey, undefined, expected)).toEqual({
      found: false,
      killed: false,
    });
    await expectRunning(childSessionKey, { runId: "run-replacement", generation: 2 });
  });

  it.each([false, true])(
    "does not retarget a same-id admin successor (live producer=%s)",
    async (liveProducer) => {
      const childSessionKey = "agent:main:subagent:admin-same-id-successor";
      const runId = "run-admin-same-id";
      const source = await addRun({
        runId,
        childSessionKey,
        ...(liveProducer
          ? { childSessionIdentity: { sessionId: "sess-fenced-same-id-successor" } }
          : {}),
        ...adminOwner,
        task: "admin source",
        generation: 1,
      });
      const cfg = cfgWithSessionStore();
      const producer = liveProducer
        ? startProducer(
            childSessionKey,
            "sess-fenced-same-id-successor",
            cfg.session!.store!,
            undefined,
            runId,
          )
        : undefined;

      const replacementReady = createDeferred();
      let replacementPending = true;
      const pendingKill = killSubagentRunAdmin(
        {
          cfg,
          sessionKey: childSessionKey,
          ...(liveProducer ? { expectedRunId: runId } : {}),
        },
        {
          assertCurrent: () => {},
          prepareRead: () => (replacementPending ? replacementReady.promise : undefined),
        },
      );
      await addRun({
        ...source,
        task: "admin successor",
        generation: 2,
        createdAt: Date.now(),
        execution: { status: "running", startedAt: Date.now() },
      });

      replacementPending = false;
      replacementReady.resolve();
      await expect(pendingKill).resolves.toMatchObject({
        found: true,
        killed: false,
        runId,
      });
      await expectRunning(childSessionKey, { runId, generation: 2 });
      if (producer) {
        expect(producer.cancel).not.toHaveBeenCalled();
      }
    },
  );

  it("keeps a killed steer-restart run on its failed projection", async () => {
    const endedAt = Date.now() - 1_000;
    const { childSessionKey } = await addRun(
      runFixture("steer-restart", {
        ...adminOwner,
        task: "replace active run",
        createdAt: endedAt - 4_000,
        startedAt: endedAt - 3_000,
        endedAt,
        endedReason: SUBAGENT_ENDED_REASON_KILLED,
        suppressAnnounceReason: "steer-restart",
        outcome: { status: "error", error: "agent run aborted" },
        completion: { required: false, resultText: null, capturedAt: endedAt },
      }),
    );

    const result = await killSubagentRunAdmin({ cfg: {}, sessionKey: childSessionKey });

    expect(result).toMatchObject({
      found: true,
      killed: false,
      targetState: {
        state: "terminal",
        task: {
          status: "failed",
          endedAt,
          error: "agent run aborted",
        },
      },
    });
  });

  it.each([
    {
      name: "restores the recoverable task marker when abort lifecycle wins the race",
      suffix: "abort-lifecycle-race",
      task: "finish while aborting",
      completed: false,
    },
    {
      name: "reports when completion wins while Stop prepares cancellation",
      suffix: "completion-race",
      task: "finish while cancellation starts",
      completed: true,
    },
  ])("$name", async ({ suffix, task, completed }) => {
    const childSessionKey = `agent:main:subagent:${suffix}`;
    const { run, storePath } = await storedRun(suffix, { ...adminOwner, task });
    const current = loadSessionEntry({ storePath, sessionKey: childSessionKey })!;
    if (completed) {
      await addRun({
        ...run,
        runId: "run-stale-completion-race",
        task: "stale older row",
        createdAt: Date.now() - 9_000,
        execution: { status: "running", startedAt: Date.now() - 8_000 },
      });
    }
    const abortedLastRunWrites: boolean[] = [];
    let terminalPublication = Promise.resolve();
    const publishTerminal = async () => {
      const endedAt = Date.now();
      terminalPublication = publishRun(run.runId, (row) => ({
        ...row,
        ...(completed
          ? {
              endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
              completion: { required: false, resultText: "done", capturedAt: endedAt },
            }
          : {
              endedReason: SUBAGENT_ENDED_REASON_KILLED,
              suppressAnnounceReason: "killed",
              killReconciliation: { killedAt: endedAt },
            }),
        execution: {
          ...row.execution,
          status: "terminal",
          endedAt,
          outcome: completed ? { status: "ok" } : { status: "error", error: "agent run aborted" },
        },
      }));
      await terminalPublication;
    };
    const { cancel } = startProducer(childSessionKey, current.sessionId, storePath, async () => {
      if (!completed) {
        await publishTerminal();
      }
    });
    mockSessionReplacementForStore(storePath, async (params) => {
      const operation = await params.update([{ sessionKey: childSessionKey, entry: current }]);
      params.assertCommitAllowed?.();
      const replacement = [...(operation.replacements ?? [])][0]?.entry;
      if (replacement && replacement.abortedLastRun !== current.abortedLastRun) {
        abortedLastRunWrites.push(replacement.abortedLastRun === true);
      }
      return operation.result;
    });

    const result = await killSubagentRunAdmin(
      {
        cfg: cfgWithSessionStore(storePath),
        sessionKey: childSessionKey,
      },
      completed
        ? {
            assertCurrent: () => {},
            beforeSessionKill: async () => {
              await publishTerminal();
              return true;
            },
          }
        : undefined,
    );
    await terminalPublication;
    expect(result).toMatchObject({ found: true, killed: !completed });
    expect(abortedLastRunWrites).toEqual(completed ? [] : [true]);
    if (completed) {
      expect(cancel).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        targetState: {
          state: "terminal",
          task: { status: "succeeded", endedAt: expect.any(Number) },
        },
        runId: "run-completion-race",
      });
      expect(subagentRuns.get(run.runId)).toMatchObject({
        endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
        execution: { outcome: { status: "ok" } },
      });
    }
  });

  it("refreshes target completion after descendant cancellation settles", async () => {
    const childSessionKey = "agent:main:subagent:cascade-completion-race";
    const descendantSessionKey = "agent:main:subagent:cascade-completion-child";
    const storePath = await writeSessionStoreFixture("admin-kill-cascade-completion-race", {
      [childSessionKey]: {
        sessionId: "sess-cascade-completion-race",
        updatedAt: Date.now(),
      },
      [descendantSessionKey]: {
        sessionId: "sess-cascade-completion-child",
        updatedAt: Date.now(),
      },
    });
    const run = await addRun({
      runId: "run-cascade-completion-race",
      childSessionKey,
      childSessionIdentity: { sessionId: "sess-cascade-completion-race" },
      ...adminOwner,
      task: "finish while descendant cancellation settles",
    });
    const abortedLastRunWrites: boolean[] = [];
    await addRun({
      runId: "run-cascade-completion-child",
      childSessionKey: descendantSessionKey,
      childSessionIdentity: { sessionId: "sess-cascade-completion-child" },
      ...runOwner(childSessionKey, childSessionKey, "parent"),
      task: "descendant",
      createdAt: Date.now() - 3_000,
      startedAt: Date.now() - 2_000,
    });
    let terminalPublication = Promise.resolve();
    startProducer(childSessionKey, "sess-cascade-completion-race", storePath);
    startProducer(descendantSessionKey, "sess-cascade-completion-child", storePath);
    mockSessionReplacementForStore(storePath, async (params) => {
      const sessionKey = params.activeSessionKey!;
      const current = loadSessionEntry({ storePath: params.storePath, sessionKey, clone: false });
      const operation = await params.update(current ? [{ sessionKey, entry: current }] : []);
      params.assertCommitAllowed?.();
      const replacement = [...(operation.replacements ?? [])][0]?.entry;
      if (
        sessionKey === childSessionKey &&
        replacement &&
        replacement.abortedLastRun !== current?.abortedLastRun
      ) {
        abortedLastRunWrites.push(replacement.abortedLastRun === true);
      }
      if (sessionKey === descendantSessionKey) {
        const endedAt = Date.now();
        terminalPublication = publishRun(run.runId, (currentRun) => ({
          ...currentRun,
          endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
          completion: { required: false, resultText: "done", capturedAt: endedAt },
          execution: {
            ...currentRun.execution,
            status: "terminal",
            endedAt,
            outcome: { status: "ok" },
          },
        }));
      }
      await terminalPublication;
      return operation.result;
    });

    const result = await adminKill(childSessionKey, storePath);

    await terminalPublication;
    expect(result).toMatchObject({
      found: true,
      killed: true,
      targetState: { state: "terminal", task: { status: "succeeded" } },
    });
    expect(abortedLastRunWrites).toEqual([true, false]);
  });

  it("kills a run that yields while Stop prepares cancellation", async () => {
    const { run, storePath, childSessionKey } = await storedRun("yield-race", {
      ...adminOwner,
      task: "yield while cancellation starts",
    });
    const yieldedAt = Date.now() - 1_000;
    let terminalPublication = Promise.resolve();
    startProducer(childSessionKey, "sess-yield-race", storePath);
    const publishYield = async () => {
      terminalPublication = publishRun(run.runId, (current) => ({
        ...current,
        execution: {
          ...current.execution,
          status: "terminal",
          endedAt: yieldedAt,
        },
        pauseReason: "sessions_yield",
      }));
      await terminalPublication;
    };

    const result = await killSubagentRunAdmin(
      {
        cfg: cfgWithSessionStore(storePath),
        sessionKey: childSessionKey,
      },
      {
        assertCurrent: () => {},
        beforeSessionKill: async () => {
          await publishYield();
          return true;
        },
      },
    );

    await terminalPublication;
    expect(result).toMatchObject({
      found: true,
      killed: true,
      runId: "run-yield-race",
      targetState: {
        state: "terminal",
        task: { status: "cancelled", error: SUBAGENT_KILL_TASK_ERROR },
      },
    });
    expect(await latestRun(childSessionKey)).toMatchObject({
      endedReason: SUBAGENT_ENDED_REASON_KILLED,
      execution: {
        endedAt: yieldedAt,
        outcome: {
          status: "error",
          endedAt: yieldedAt,
          elapsedMs: yieldedAt - (run.execution.startedAt ?? yieldedAt),
        },
      },
    });
    expect((await latestRun(childSessionKey))?.pauseReason).toBeUndefined();
    const killedAt =
      result.found && result.targetState?.state === "terminal"
        ? result.targetState.task.endedAt
        : undefined;
    expect(killedAt).toBeGreaterThan(yieldedAt);

    const repeated = await adminKill(childSessionKey, storePath);
    expect(repeated).toMatchObject({
      found: true,
      killed: false,
      targetState: {
        state: "terminal",
        task: { status: "cancelled", endedAt: killedAt },
      },
    });
  });
});

describe("controlled subagent cancellation races", () => {
  it("does not let 24 in-flight kills cross into same-id successor generations", async () => {
    const count = 24;
    const controllerSessionKey = "agent:main:main";
    const oldRuns = Array.from({ length: count }, (_, index) =>
      runFixture(`generation-race-${index}`, {
        runId: `run-old-${index}`,
        requesterSessionKey: controllerSessionKey,
        task: `old task ${index}`,
        generation: 1,
      }),
    );
    const storePath = await writeSessionStoreFixture(
      "generation-race",
      Object.fromEntries(
        oldRuns.map((entry, index) => [
          entry.childSessionKey,
          { sessionId: `sess-generation-race-${index}`, updatedAt: Date.now() },
        ]),
      ),
    );
    for (const [index, entry] of oldRuns.entries()) {
      oldRuns[index] = await addRun(entry);
    }

    const { clearSessionQueues: clearQueues } = controlRuntimeMocks;

    const replacementsReady = createDeferred();
    const killsEntered = oldRuns.map(() => createDeferred());
    const pendingKills = oldRuns.map((entry, index) =>
      controlledKill([entry], storePath, {
        controller: controllerFor(controllerSessionKey),
        beforeKill: async () => {
          killsEntered[index]!.resolve();
          await replacementsReady.promise;
          return true;
        },
      }),
    );

    await Promise.all(killsEntered.map((entered) => entered.promise));
    const successorProducers: ReturnType<typeof startProducer>[] = [];
    const successorKeys: string[] = [];
    const descendantKeys: string[] = [];
    for (const [index, entry] of oldRuns.entries()) {
      successorKeys.push(entry.childSessionKey);
      descendantKeys.push(`${entry.childSessionKey}:subagent:leaf`);
      await addRun({
        ...entry,
        runId: entry.runId,
        task: `successor task ${index}`,
        generation: 2,
        createdAt: Date.now(),
        execution: { status: "running", startedAt: Date.now() },
      });
      await addRun({
        ...entry,
        runId: `run-successor-leaf-${index}`,
        childSessionKey: descendantKeys[index]!,
        childSessionIdentity: { sessionId: `generation-leaf-${index}` },
        ...runOwner(entry.childSessionKey),
        task: `successor leaf ${index}`,
        generation: 1,
        createdAt: Date.now(),
        execution: { status: "running", startedAt: Date.now() },
      });
      successorProducers.push(
        startProducer(entry.childSessionKey, entry.childSessionIdentity!.sessionId, storePath),
        startProducer(descendantKeys[index]!, "generation-leaf-" + index, storePath),
      );
    }

    replacementsReady.resolve();
    const results = await Promise.all(pendingKills);

    expect(results.every((result) => result.status === "ok" && result.killed === 0)).toBe(true);
    expect(successorProducers.every(({ operation }) => !operation.abortSignal.aborted)).toBe(true);
    expect(clearQueues).not.toHaveBeenCalled();
    for (const [index, childSessionKey] of successorKeys.entries()) {
      await expectRunning(childSessionKey, {
        runId: `run-old-${index}`,
        controllerSessionKey,
        generation: 2,
      });
      await expectRunning(descendantKeys[index]!, {
        runId: `run-successor-leaf-${index}`,
      });
    }
  });

  it("fences a successor that appears while kill persistence is pending", async () => {
    const controllerSessionKey = "agent:main:main";
    const {
      run: oldRun,
      storePath,
      childSessionKey,
    } = await storedRun("persist-generation-race", {
      runId: "run-persist-old",
      requesterSessionKey: controllerSessionKey,
      task: "old persisted task",
      generation: 1,
    });
    const descendantSessionKey = `${childSessionKey}:subagent:leaf`;
    const { cancel } = startProducer(childSessionKey, "sess-persist-generation-race", storePath);

    const persistenceStarted = createDeferred();
    const persistenceRelease = createDeferred();
    const persistMarker = killSession.persistSubagentAbortedLastRun;
    using markerSpy = vi.spyOn(killSession, "persistSubagentAbortedLastRun");
    markerSpy.mockImplementation(async (params) => {
      if (params.childSessionKey === childSessionKey && params.abortedLastRun) {
        persistenceStarted.resolve();
        await persistenceRelease.promise;
      }
      return persistMarker(params);
    });

    const pendingKill = controlledKill([oldRun], storePath, {
      controller: controllerFor(controllerSessionKey),
    });
    try {
      await persistenceStarted.promise;

      await addRun({
        ...oldRun,
        runId: "run-persist-successor",
        ...runOwner("agent:foreign:controller"),
        task: "successor persisted task",
        generation: 2,
        createdAt: Date.now(),
        execution: { status: "running", startedAt: Date.now() },
      });
      await addRun({
        ...oldRun,
        runId: "run-persist-successor-leaf",
        childSessionKey: descendantSessionKey,
        childSessionIdentity: { sessionId: "persist-successor-leaf-session" },
        ...runOwner(childSessionKey),
        task: "successor persisted leaf",
        createdAt: Date.now(),
        execution: { status: "running", startedAt: Date.now() },
      });
    } finally {
      persistenceRelease.resolve();
      await pendingKill;
    }

    await expect(pendingKill).resolves.toMatchObject({
      status: "ok",
      killed: 1,
      labels: ["old persisted task"],
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(controlRuntimeMocks.clearSessionQueues).toHaveBeenCalledOnce();
    for (const [sessionKey, runId] of [
      [childSessionKey, "run-persist-successor"],
      [descendantSessionKey, "run-persist-successor-leaf"],
    ] as const) {
      await expectRunning(sessionKey, { runId });
    }
  });

  it("finishes the claimed original run after the child session incarnation resets", async () => {
    const {
      run: entry,
      storePath,
      childSessionKey,
    } = await storedRun("kill-session-reset", {
      childSessionIdentity: {
        sessionId: "sess-kill-session-reset",
        lifecycleRevision: "revision-before-reset",
      },
      task: "old session work",
    });
    const { cancel: abort } = startProducer(childSessionKey, "sess-kill-session-reset", storePath);
    const clearQueues = controlRuntimeMocks.clearSessionQueues;
    onPersistenceWrite(() => {
      replaceSessionEntrySync(
        { storePath, sessionKey: childSessionKey },
        {
          sessionId: "sess-kill-session-reset",
          lifecycleRevision: "revision-after-reset",
          updatedAt: Date.now(),
        },
      );
    }, "after");

    await expect(controlledKill([entry], storePath)).resolves.toMatchObject({
      status: "ok",
      killed: 1,
    });

    expect(abort).toHaveBeenCalledOnce();
    expect(clearQueues).toHaveBeenCalledOnce();
    expect(await latestRun(childSessionKey)).toMatchObject({
      runId: entry.runId,
      killIntent: undefined,
      execution: { status: "terminal" },
    });
  });

  it("does not patch the replacement session after the killed row commits", async () => {
    const {
      run: entry,
      storePath,
      childSessionKey,
    } = await storedRun("kill-session-patch-reset", {
      childSessionIdentity: {
        sessionId: "sess-kill-session-patch-reset",
        lifecycleRevision: "revision-before-reset",
      },
      task: "do not patch successor",
    });
    const patches: Array<Partial<SessionEntry> | null> = [];
    mockSessionReplacementForStore(storePath, async (params) => {
      const replacement: SessionEntry = {
        sessionId: "sess-kill-session-patch-reset",
        lifecycleRevision: "revision-after-reset",
        updatedAt: Date.now(),
      };
      const operation = await params.update([{ sessionKey: childSessionKey, entry: replacement }]);
      params.assertCommitAllowed?.();
      patches.push([...(operation.replacements ?? [])][0]?.entry ?? null);
      return operation.result;
    });

    await expect(controlledKill([entry], storePath)).resolves.toMatchObject({
      status: "ok",
      killed: 1,
    });

    expect(patches).toEqual([null, null]);
    expect(await latestRun(childSessionKey)).toMatchObject({
      endedReason: SUBAGENT_ENDED_REASON_KILLED,
      execution: { status: "terminal" },
    });
  });

  it.each([false, true])(
    "cascades only through the current child owner (moved: %s)",
    async (moved) => {
      const now = Date.now();
      const parent = await addRun(
        runFixture("old-parent", {
          createdAt: now - 8_000,
          startedAt: now - 7_000,
          endedAt: now - 6_000,
          outcome: { status: "ok" },
        }),
      );
      const newParent = runFixture("new-parent");
      if (moved) {
        await addRun(newParent);
      }
      const child = runFixture("child-stale", {
        childSessionKey: moved
          ? "agent:main:subagent:shared-child"
          : `${parent.childSessionKey}:subagent:child`,
        ...runOwner(parent.childSessionKey),
        createdAt: now - (moved ? 4_000 : 5_000),
        startedAt: now - (moved ? 3_500 : 4_000),
        ...(moved ? { endedAt: now - 3_000, outcome: { status: "ok" as const } } : {}),
      });
      await addRun(child);
      await addRun({
        ...child,
        runId: "run-child-current",
        ...runOwner(moved ? newParent.childSessionKey : parent.childSessionKey),
        createdAt: now - (moved ? 2_000 : 3_000),
        execution: moved
          ? { status: "running", startedAt: now - 1_500 }
          : {
              status: "terminal",
              startedAt: now - 2_000,
              endedAt: now - 1_500,
              outcome: { status: "ok" },
            },
      });
      const leaf = await addRun(
        runFixture("leaf-active", {
          childSessionKey: `${child.childSessionKey}:subagent:leaf`,
          ...runOwner(child.childSessionKey),
          task: "leaf task",
          createdAt: now - 1_000,
          startedAt: now - 900,
          ...(!moved ? { endedAt: now - 800, pauseReason: "sessions_yield" as const } : {}),
        }),
      );
      expect(await controlledKill([parent])).toEqual({
        status: "ok",
        killed: moved ? 0 : 1,
        labels: moved ? [] : ["leaf task"],
      });
      const currentLeaf = await latestRun(leaf.childSessionKey);
      expect(currentLeaf).toBeDefined();
      if (moved) {
        expect(currentLeaf?.execution.endedAt).toBeUndefined();
      } else {
        expect(currentLeaf?.execution.endedAt).toEqual(expect.any(Number));
      }
    },
  );

  registerSuccessorAdmissionControlTests({
    addRun,
    runFixture,
    writeSession,
    adminKill,
    controlledKill,
    expectRunning,
    adminOwner,
  });

  registerAdmissionDrainControlTests(controlTestDeps);

  it.each(["intent", "tombstone"] as const)(
    "preserves the original run when the kill %s cannot persist",
    async (phase) => {
      const sessionId = "sess-kill-write-failure";
      const { run, storePath, childSessionKey } = await storedRun(
        "kill-write-failure",
        {
          ...(phase === "intent" ? otherOwner : runOwner("agent:main:main")),
        },
        { abortedLastRun: true },
      );
      const abortedLastRunWrites: boolean[] = [];
      let persistenceWrites = 0;
      mockSessionReplacementForStore(storePath, async (params) => {
        const current = { sessionId, updatedAt: 1, abortedLastRun: true };
        const operation = await params.update([{ sessionKey: childSessionKey, entry: current }]);
        for (const { entry: replacement } of operation.replacements ?? []) {
          abortedLastRunWrites.push(replacement.abortedLastRun === true);
        }
        return operation.result;
      });
      resetRegistryLeafMocks();
      onPersistenceWrite(() => {
        if (++persistenceWrites === (phase === "intent" ? 1 : 2)) {
          throw new Error("sqlite busy");
        }
      });

      const result =
        phase === "intent"
          ? await adminKill(childSessionKey, storePath)
          : await controlledKill([run], storePath);
      expect(result).toMatchObject({
        ...(phase === "intent"
          ? { found: true, killed: false, runId: run.runId, sessionKey: childSessionKey }
          : { status: "error" }),
        error: expect.stringContaining(`Failed to persist subagent kill ${phase}`),
      });

      expect(abortedLastRunWrites).toEqual([]);
      const persisted = await latestRun(childSessionKey);
      expect(persisted).toMatchObject({
        runId: run.runId,
        execution: { status: "running" },
      });
      expect(persisted?.killIntent).toEqual(
        phase === "intent" ? undefined : expect.objectContaining({ reason: "killed", sessionId }),
      );
      expect(persisted?.execution.endedAt).toBeUndefined();
    },
  );

  it.for([
    { mode: "admin", blockedDepth: 0 },
    { mode: "controlled", blockedDepth: 1 },
  ] as const)(
    "cancels descendants while reporting pending ancestor cleanup ($mode)",
    async ({ mode, blockedDepth }, ctx) => {
      const runs: SubagentRunRecord[] = [];
      for (const role of ["root", "child", "leaf"]) {
        const parent = runs.at(-1);
        runs.push(
          await addRun(
            runFixture(`unsettled-${role}`, {
              ...runOwner(parent?.childSessionKey ?? "agent:main:main"),
              task: role,
            }),
          ),
        );
      }
      const storePath = await writeSessionStoreFixture(
        "kill-unsettled-tree",
        Object.fromEntries(
          runs.map((run) => [
            run.childSessionKey,
            { ...run.childSessionIdentity, updatedAt: Date.now() },
          ]),
        ),
      );
      const cleanup = createDeferred();
      const producers = runs.map((run, depth) =>
        startProducer(
          run.childSessionKey,
          run.childSessionIdentity!.sessionId,
          storePath,
          () => (depth === blockedDepth ? cleanup.promise : undefined),
          run.runId,
        ),
      );
      const blockedRun = runs[blockedDepth]!;
      const blockedProducer = producers[blockedDepth]!;
      const mutationReleased = createDeferred();
      const mutate = controllerLifecycle.runSessionMutation;
      using mutationObserver = vi.spyOn(controllerLifecycle, "runSessionMutation");
      mutationObserver.mockImplementation((params) => {
        const mutation = mutate(params);
        if (
          "scope" in params &&
          params.scope === storePath &&
          [...params.identities].includes(blockedRun.childSessionKey)
        ) {
          void mutation.then(
            () => mutationReleased.resolve(),
            (error: unknown) => mutationReleased.reject(error),
          );
        }
        return mutation;
      });
      let producerSettled = false;
      void blockedProducer.operation.ownerSettlement.then(() => {
        producerSettled = true;
      });
      vi.useFakeTimers();
      const pendingKill =
        mode === "admin"
          ? adminKill(runs[0]!.childSessionKey, storePath)
          : controlledKill([runs[0]!], storePath);
      try {
        await withinTest(
          awaitGateBeforeSettlement(
            mutationReleased.promise,
            pendingKill,
            "Stop returned before releasing its selected mutation",
          ),
          ctx.signal,
        );
        expect(blockedProducer.operation.abortSignal.aborted).toBe(true);
        expect(
          isSessionMutationActive(storePath, [
            blockedRun.childSessionKey,
            blockedRun.childSessionIdentity!.sessionId,
          ]),
        ).toBe(false);
        await vi.advanceTimersByTimeAsync(SESSION_CONTROLLER_DRAIN_TIMEOUT_MS);

        const result = await withinTest<Awaited<typeof pendingKill>>(pendingKill, ctx.signal);
        expect(result).toMatchObject({
          error: expect.stringContaining(
            "Subagent execution settlement failed: Subagent execution cleanup remains pending after its drain deadline.",
          ),
          ...(mode === "admin"
            ? { found: true, killed: true, cascadeKilled: 2, cascadeLabels: ["child", "leaf"] }
            : { status: "error", killed: 3, failed: 1, labels: ["root", "child", "leaf"] }),
        });
        expect(producerSettled).toBe(false);
        for (const [index, run] of runs.entries()) {
          expect(producers[index]!.cancel).toHaveBeenCalledOnce();
          expect(producers[index]!.operation.abortSignal.aborted).toBe(true);
          expect(await latestRun(run.childSessionKey)).toMatchObject({
            endedReason: SUBAGENT_ENDED_REASON_KILLED,
            execution: { status: "terminal" },
          });
        }
      } finally {
        cleanup.resolve();
        vi.useRealTimers();
        await pendingKill;
        await blockedProducer.operation.ownerSettlement;
      }
    },
  );
});

describe("killAllControlledSubagentRuns", () => {
  registerLateDescendantControlTests(controlTestDeps);

  registerQueuedStopControlTests(controlTestDeps);

  registerQueuedReservationFailureTests(controlTestDeps);

  registerRequestFrontierControlTests(fixture);

  it.each([false, true])(
    "preserves exactRunId=%s authority when an in-flight launch remaps the same row",
    async (exactRunId) => {
      const runId = "launch-before-admission";
      const childSessionKey = "agent:main:subagent:launch-remap";
      const sessionId = "launch-remap-session";
      const controllerSessionKey = "agent:main:main";
      const entry = await addRun({
        runId,
        childSessionKey,
        childSessionIdentity: { sessionId },
        controllerSessionKey,
        requesterSessionKey: controllerSessionKey,
        task: "launch remap",
        createdAt: 1,
        collect: true,
        swarmLaunchPending: true,
        schedulerSlotId: runId,
        execution: { status: "queued" },
      });
      const storePath = await writeSession("launch-remap", childSessionKey, {
        sessionId,
        updatedAt: 1,
      });
      const admission = await beginControlAdmission(
        storePath,
        childSessionKey,
        sessionId,
        undefined,
        runId,
      );
      const response = createDeferred();
      const started = createDeferred();
      const launchDone = createDeferred();
      const lease = consumeSessionEffectHandoff({
        handoffId: admission.createHandoff(),
        scope: storePath,
        identities: [childSessionKey, sessionId],
        onInterrupt: () => {
          response.resolve();
          return { runId };
        },
      });
      enqueueControlRun("remapping", runId, [], async () => {
        started.resolve();
        try {
          await response.promise;
          expect(await startQueuedSubagentRun(runId, "accepted-launch")).toBe(true);
        } finally {
          lease?.release();
          launchDone.resolve();
        }
      });
      try {
        await started.promise;
        const cfg = cfgWithSessionStore(storePath);
        if (exactRunId) {
          expect(
            await killSubagentRunAdmin({ cfg, sessionKey: childSessionKey, expectedRunId: runId }),
          ).toMatchObject({ killed: true });
        } else {
          expect(
            await killAllControlledSubagentRuns({
              cfg,
              controller: controllerFor(controllerSessionKey),
              runs: [entry],
            }),
          ).toMatchObject({ killed: 1 });
        }
        expect((await latestRun(childSessionKey))?.runId).toBe("accepted-launch");
      } finally {
        response.resolve();
        await launchDone.promise;
        lease?.release();
      }
    },
  );

  it("checks controller agent identity before holding or cancelling bare-session children", async () => {
    const entries = ["main", "work"].map((requesterAgentId) =>
      createSubagentRunRecord({
        runId: `agent-owned-${requesterAgentId}`,
        childSessionKey: `agent:${requesterAgentId}:subagent:worker`,
        childSessionIdentity: { sessionId: `${requesterAgentId}-worker-session` },
        controllerSessionKey: "global",
        requesterSessionKey: "global",
        requesterAgentId,
        requesterDisplayKey: "global",
        task: requesterAgentId,
        createdAt: 1,
        collect: true,
        execution: { status: "queued" },
      }),
    );
    const started: string[] = [];
    for (const [index, entry] of entries.entries()) {
      entries[index] = await addRun(entry);
    }
    for (const entry of entries) {
      enqueueControlRun(entry.runId, entry.runId, [], async () => {
        started.push(entry.requesterAgentId!);
      });
    }
    const result = await killAllControlledSubagentRuns({
      cfg: cfgWithSessionStore(),
      controller: {
        controllerSessionKey: "global",
        controllerAgentId: "main",
        callerSessionKey: "global",
        callerIsSubagent: false,
        controlScope: "children",
      },
      runs: entries,
      beforeKill: async () => {
        await Promise.resolve();
        expect(started).toEqual(["work"]);
        return true;
      },
    });
    expect(result).toMatchObject({ killed: 1, labels: ["main"] });
    expect(started).toEqual(["work"]);
  });

  it("continues channel stop cancellation after one registry persistence failure", async () => {
    let failNextPersistence = true;
    const firstFixture = runFixture("bulk-persistence-failure-first", {
      childSessionIdentity: { sessionId: "bulk-persistence-first-session" },
      task: "first bulk task",
      createdAt: Date.now() - 2_000,
      startedAt: Date.now() - 1_900,
    });
    const secondFixture = createSubagentRunRecord({
      ...firstFixture,
      runId: "run-bulk-persistence-failure-second",
      childSessionKey: "agent:main:subagent:bulk-persistence-failure-second",
      childSessionIdentity: { sessionId: "bulk-persistence-second-session" },
      task: "second bulk task",
      createdAt: Date.now() - 1_000,
      execution: { status: "running", startedAt: Date.now() - 900 },
    });
    const first = await addRun(firstFixture);
    const second = await addRun(secondFixture);
    onPersistenceWrite(() => {
      if (failNextPersistence) {
        failNextPersistence = false;
        throw new Error("sqlite busy");
      }
    });

    expect(
      await stopSubagentsForRequester({
        cfg: cfgWithSessionStore(),
        requesterSessionKey: "agent:main:main",
      }),
    ).toEqual({ stopped: 1, failed: 1 });
    expect((await latestRun(first.childSessionKey))?.execution.endedAt).toBeUndefined();
    expect((await latestRun(second.childSessionKey))?.execution.endedAt).toBeTypeOf("number");
  });

  it.each(["still running", "just finished"] as const)(
    "stops a waiting subagent whose task resumed while Stop began and is %s",
    async (state) => {
      const { run, storePath, childSessionKey } = await storedRun(`resumed-${state}`, {
        ...adminOwner,
        createdAt: Date.now() - 9_000,
        startedAt: Date.now() - 8_000,
        endedAt: Date.now() - 2_000,
        pauseReason: "sessions_yield",
      });
      const resumedRunId = `${run.runId}-resumed`;
      const result = await killSessionSubagentRuns({
        cfg: cfgWithSessionStore(storePath),
        sessionKey: run.requesterSessionKey,
        agentId: "main",
        beforeKill: async () => {
          expect(
            await subagentRegistry.replaceSubagentRunAfterSteerCore({
              previousRunId: run.runId,
              nextRunId: resumedRunId,
              expected: run,
              allowEndedSource: true,
              preserveRequesterSettleWake: true,
            }),
          ).toBe(true);
          if (state === "just finished") {
            await publishRun(resumedRunId, (current) => ({
              ...current,
              endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
              expectsCompletionMessage: true,
              completion: { required: true, resultText: "late result", capturedAt: Date.now() },
              delivery: { status: "pending" },
              execution: {
                ...current.execution,
                status: "terminal",
                endedAt: Date.now(),
                outcome: { status: "ok" },
              },
            }));
          }
          return true;
        },
      });
      const current = await latestRun(childSessionKey);
      expect(current?.runId).toBe(resumedRunId);
      expect(current?.execution.status).toBe("terminal");
      if (state === "still running") {
        expect(result).toMatchObject({ status: "ok", killed: 1 });
        expect(current?.endedReason).toBe(SUBAGENT_ENDED_REASON_KILLED);
      } else {
        expect(result).toMatchObject({ status: "ok", killed: 0, unaddedResults: 1 });
        expect(current?.delivery?.status).toBe("not_required");
        expect(current?.completion?.resultText).toBe("late result");
      }
    },
  );

  it("drops the result of a direct subagent registered after Stop began", async () => {
    const input = runFixture("registered-late", {
      ...adminOwner,
      ...pendingCompletion(Date.now() - 1_000),
    });
    const storePath = await writeSession("registered-late", input.childSessionKey, {
      ...input.childSessionIdentity,
      updatedAt: Date.now(),
    });
    const result = await controlledKill([], storePath, {
      suppressTaskDelivery: true,
      requestSelection: {
        runs: [],
        ownsRoot: (entry) => entry.runId === input.runId,
        selectPublishedRoot: (entry) => entry.runId === input.runId,
      },
      beforeKill: async () => {
        await addRun(input);
        return true;
      },
    });
    expect(result).toMatchObject({ status: "ok", unaddedResults: 1 });
    expect(subagentRuns.get(input.runId)?.delivery?.status).toBe("not_required");
  });

  it("refuses resumes and starts in a stopped tree, but not new work", async () => {
    const { run, childSessionKey } = await storedRun("stop-mark", {
      ...adminOwner,
      createdAt: Date.now() - 9_000,
      startedAt: Date.now() - 8_000,
      endedAt: Date.now() - 2_000,
      pauseReason: "sessions_yield",
    });
    const start = (suffix: string, requesterSessionKey: string) =>
      subagentRegistry.registerSubagentRun({
        runId: `run-${suffix}`,
        childSessionKey: `agent:main:subagent:${suffix}`,
        childAgentId: "main",
        sessionEntry: { sessionId: `session-${suffix}` },
        requesterSessionKey,
        requesterAgentId: "main",
        requesterDisplayKey: requesterSessionKey,
        completionRequesterSessionId: run.childSessionIdentity?.sessionId,
        completionRequesterLifecycleRevision: run.childSessionIdentity?.lifecycleRevision,
        task: "work",
        cleanup: "keep",
      });
    const resume = () =>
      subagentRegistry.replaceSubagentRunAfterSteerCore({
        previousRunId: run.runId,
        nextRunId: `${run.runId}-resumed`,
        expected: run,
        allowEndedSource: true,
      });
    const mark = markSubagentsStopping([run], {});
    onTestFinished(() => mark.lift());

    await start("before-stop", childSessionKey);
    mark.accept();
    expect(await resume()).toBe(false);
    await expect(start("after-stop", childSessionKey)).rejects.toThrow("is being stopped");
    await start("other-work", run.requesterSessionKey);
    mark.lift();

    expect(await resume()).toBe(true);
  });

  it("does not let a stale bulk entry suppress the current yielded entry", async () => {
    const {
      childSessionKey,
      storePath,
      run: stale,
    } = await storedRun("stale-kill-all-shadow-worker", {
      runId: "run-stale-shadow",
      childSessionIdentity: { sessionId: "shadow-session" },
      task: "stale shadow task",
      createdAt: Date.now() - 9_000,
      startedAt: Date.now() - 8_000,
    });
    const currentShadowRun = await addRun({
      runId: "run-current-shadow",
      childSessionKey,
      childSessionIdentity: { sessionId: "shadow-session" },
      task: "current shadow task",
      createdAt: Date.now() - 4_000,
      startedAt: Date.now() - 3_000,
      endedAt: Date.now() - 2_000,
      pauseReason: "sessions_yield",
    });

    const result = await controlledKill([stale, currentShadowRun], storePath);

    expect(result).toEqual({
      status: "ok",
      killed: 1,
      labels: ["current shadow task"],
    });
    expect(subagentRuns.get(currentShadowRun.runId)).toMatchObject({
      endedReason: SUBAGENT_ENDED_REASON_KILLED,
      execution: { status: "terminal", endedAt: expect.any(Number) },
    });
    expect(subagentRuns.get(stale.runId)).toEqual(stale);
  });
});

registerControlledSubagentReadTests(addRun);
