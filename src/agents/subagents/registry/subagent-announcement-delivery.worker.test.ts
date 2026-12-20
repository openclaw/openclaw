// oxfmt-ignore
import { runSubagentStateWorkerOperation as runWorker, useSubagentControlFixture } from "./subagent-control.test-support.js";
import fs from "node:fs/promises";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, beforeEach, expect, it, vi } from "vitest";
import { GatewayClientRequestTimeoutError } from "../../../../packages/gateway-client/src/request-error.js";
import { withinTest, withTestTimeout } from "../../../../test/helpers/promise.js";
import { getRuntimeConfig } from "../../../config/config.js";
import { setRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import {
  appendTranscriptMessage,
  loadTranscriptEvents,
  readLatestSessionTranscriptReport,
} from "../../../config/sessions/session-accessor.js";
import * as sessionAccessor from "../../../config/sessions/session-accessor.js";
import * as sessionEntryRead from "../../../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import * as lifecycleDispatch from "../../../gateway/server-lifecycle-runtime-context.js";
import { GatewayTransportError } from "../../../gateway/transport-error.js";
import { SqliteWorkerError } from "../../../infra/sqlite-worker-contract.js";
import { getActiveGatewayRootWorkCount } from "../../../process/gateway-work-admission.js";
import * as sessionControllerQueries from "../../../sessions/session-controller.queries.js";
import { createDeferredCore as createDeferred } from "../../../shared/deferred.js";
import { closeOpenClawAgentDatabasesAsync } from "../../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../../../state/openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "../../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import * as stateWorker from "../../../state/openclaw-state-worker-store.js";
import { setTestEnvValue, withEnvAsync } from "../../../test-utils/env.js";
import { mergeAcceptedSessionSpawnsForRun } from "../../accepted-session-spawn.js";
import { createEmbeddedRunHandle } from "../../embedded-agent-runner/runs.test-support.js";
import { createOperationalRunInstanceRef } from "../../operational-run-instance.js";
import {
  isSubagentRegistryWriteCommand,
  isSubagentCompletionMutation,
} from "../../subagent-test-fixtures.test-helpers.js";
import * as announceDelivery from "../announce/subagent-announce-delivery.runtime.js";
import { settleSubagentCompletionInHistory } from "../completion/subagent-completion-admission.store.js";
import * as completionStore from "../completion/subagent-completion-admission.store.js";
import {
  announcementFixture,
  completeRegistered,
  currentRun,
  holdAnnouncementCommand,
  installEndedHook,
  registerSuccessor,
  storedAnnouncement,
  updateRun,
  withUnreadableReceipt,
} from "./subagent-announcement.test-support.js";
import {
  attachActiveEmbeddedRun,
  detachActiveEmbeddedRun,
} from "./subagent-control-native.test-support.js";
import * as registryHelpers from "./subagent-registry-helpers.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { restoreSubagentRunsFromDisk } from "./subagent-registry-persistence.js";
import * as registryPersistence from "./subagent-registry-persistence.js";
import { subscribeSubagentRunChanges } from "./subagent-registry-publication.js";
import * as registryReads from "./subagent-registry-read-cache.js";
import { markSubagentRunPausedAfterYield } from "./subagent-registry-run-pause.js";
import { loadSubagentRegistryFromSqlite } from "./subagent-registry-state.fixture.test-support.js";
import * as registryState from "./subagent-registry-state.js";
import {
  adoptPausedSubagentRunForFollowUp,
  prepareSubagentSessionCleanupRevocation,
  replaceSubagentRunAfterSteerCore,
  registerSubagentRun,
  resumeSubagentRun,
  retireSubagentObligations,
} from "./subagent-registry.js";
import {
  removeSubagentSessionEntry,
  writeChildSession,
} from "./subagent-registry.persistence.test-support.js";
import { rowToSubagentRunRecord } from "./subagent-registry.store.codec.js";
import { testing } from "./subagent-registry.test-helpers.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

vi.mock("../../../state/openclaw-state-worker-store.js", { spy: true });
vi.mock("../completion/subagent-completion-admission.store.js", { spy: true });
vi.mock("./subagent-registry-helpers.js", { spy: true });
vi.mock("./subagent-registry-read-cache.js", { spy: true });
vi.mock("../../../plugins/hook-runner-global.js", { spy: true });
type AgentTurnService = ReturnType<
  (typeof import("../../../gateway/agent-turn/agent-turn-service.js"))["createAgentTurnService"]
>;
const turns = vi.hoisted(() => ({
  start: vi.fn<AgentTurnService["startTurn"]>(),
}));
// mock-isolation: Settle the requester locally while exercising the real registry worker.
vi.mock("../../../gateway/agent-turn/agent-turn-service.js", () => ({
  createAgentTurnService: () => ({ startTurn: turns.start }),
}));

const fixture = useSubagentControlFixture();
const nativeAnnounce = await vi.importActual<typeof import("../announce/subagent-announce.js")>(
  "../announce/subagent-announce.js",
);
const nativeReads = await vi.importActual<typeof registryReads>(
  "./subagent-registry-read-cache.js",
);
const nativeWake = await vi.importActual<
  typeof import("../announce/subagent-announce.requester-settle-wake.js")
>("../announce/subagent-announce.requester-settle-wake.js");

function acceptTurn(io: Parameters<AgentTurnService["startTurn"]>[0]["io"], runId: string) {
  io.emitAcceptance([
    true,
    { runId, status: "ok", result: { payloads: [{ text: "Reviewed synthetic child." }] } },
    undefined,
  ]);
}

beforeEach(() => {
  turns.start.mockReset().mockImplementation(async ({ io, assertAdmissionCurrent }) => {
    assertAdmissionCurrent?.();
    acceptTurn(io, "synthetic-requester-turn");
  });
});

const registerCompletion = announcementFixture(fixture, true);

it.each(["announce receipt delete", "announce receipt keep"] as const)(
  "persists registered %s cleanup through the worker before handing off requester settlement",
  async (mode) => {
    const deleting = mode.endsWith("delete");
    const run = await registerCompletion(`ordinary-${mode.replaceAll(" ", "-")}`, {
      cleanup: deleting ? "delete" : "keep",
    });
    const { runId } = run;
    const announceDone =
      createDeferred<Awaited<ReturnType<typeof nativeAnnounce.runSubagentAnnounceFlow>>>();
    let deliveryAllowed: (() => boolean) | undefined;
    const publicationAdmission: boolean[] = [];
    const stopObserving = subscribeSubagentRunChanges("persistence", () => {
      const current = currentRun(runId);
      if (
        deliveryAllowed &&
        current?.delivery?.status === "delivered" &&
        current.cleanupCompletedAt === undefined
      ) {
        publicationAdmission.push(deliveryAllowed());
      }
    });
    fixture.announce.mockImplementation(async (params) => {
      deliveryAllowed = params.isCompletionDeliveryAllowed;
      try {
        const outcome = await nativeAnnounce.runSubagentAnnounceFlow(params);
        announceDone.resolve(outcome);
        return outcome;
      } catch (error) {
        announceDone.reject(error);
        throw error;
      }
    });

    let deleted = false;
    let deleteDispatchedAt: number | undefined;
    fixture.gateway.mockImplementation(async (request) => {
      if (request.method === "agent.wait") {
        return await new Promise<never>(() => {});
      }
      if (request.method === "chat.history") {
        return {
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: "Synthetic completed result." }],
            },
          ],
        };
      }
      if (request.method !== "sessions.delete") {
        throw new Error(`Unexpected completion RPC ${request.method}`);
      }
      deleteDispatchedAt = storedAnnouncement(runId)?.deleteCleanupDispatchedAt;
      request.assertDispatchCurrent?.();
      request.onDispatch?.();
      deleted = true;
      return {};
    });
    let settledRecord: SubagentRunRecord | undefined;
    fixture.wake.mockImplementation(async () => {
      settledRecord = storedAnnouncement(runId);
      return false;
    });
    try {
      completeRegistered(run);
      const outcome = await announceDone.promise;
      expect(outcome).toBe("delivered");
      await fixture.settle();
      expect(deleted).toBe(deleting);
      if (deleting) {
        expect(deleteDispatchedAt).toBeTypeOf("number");
      }
      expect(settledRecord).toMatchObject({
        cleanupHandled: true,
        cleanupCompletedAt: expect.any(Number),
        execution: { status: "terminal", outcome: { status: "ok" } },
        delivery: { status: "delivered", deliveredAt: expect.any(Number) },
      });
      expect(turns.start).toHaveBeenCalledOnce();
      expect(publicationAdmission.length).toBeGreaterThan(0);
      expect(publicationAdmission.every(Boolean), JSON.stringify(publicationAdmission)).toBe(true);
    } finally {
      stopObserving();
    }
  },
);

it("delivers the original worker result after its session is reused while a sibling is pending", async () => {
  await withEnvAsync({ OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" }, async () => {
    const parent = await registerCompletion("ordinary-deferred-parent");
    const child = await registerCompletion("ordinary-deferred-child", {
      requesterSessionKey: parent.childSessionKey,
      expectsCompletionMessage: false,
    });
    const sibling = await registerCompletion("unfinished-sibling", {
      requesterSessionKey: parent.childSessionKey,
      expectsCompletionMessage: false,
    });
    const marker = "Original worker result";
    const originalParent = currentRun(parent.runId)!;
    const continuationRunId = "deferred-parent-continuation";
    turns.start.mockImplementation(async ({ io, assertAdmissionCurrent, preflight }) => {
      assertAdmissionCurrent?.();
      acceptTurn(
        io,
        preflight.request.sessionKey === parent.childSessionKey
          ? continuationRunId
          : "deferred-parent-outward-delivery",
      );
    });
    fixture.wake.mockResolvedValue(false);
    fixture.announce.mockImplementation(nativeAnnounce.runSubagentAnnounceFlow);
    try {
      registryState.clearSubagentRunsReadCacheForTest();
      await updateRun(child.runId, (entry) => {
        markSubagentRunPausedAfterYield({ entry });
      });
      completeRegistered(parent);
      await fixture.settle();
      const deferred = storedAnnouncement(parent.runId);
      expect(deferred).toMatchObject({
        cleanupHandled: false,
        wakeOnDescendantSettle: true,
        execution: { status: "terminal", outcome: { status: "ok" } },
      });
      expect(deferred?.cleanupCompletedAt).toBeUndefined();
      expect(turns.start).not.toHaveBeenCalled();
      expect(fixture.wake).not.toHaveBeenCalled();
      const resumed = { ...child, runId: "resumed-worker" };
      expect(await adoptPausedSubagentRunForFollowUp({ ...resumed, task: "finish" })).toBe(true);
      completeRegistered(resumed, marker);
      await fixture.settle();
      expect(
        await replaceSubagentRunAfterSteerCore({
          previousRunId: resumed.runId,
          nextRunId: "independent",
          preserveCompletedRun: true,
          sessionEntry: currentRun(resumed.runId)!.childSessionIdentity,
        }),
      ).toBe(true);
      completeRegistered(
        { runId: "independent", childSessionKey: child.childSessionKey },
        "Unrelated answer",
      );
      await fixture.settle();
      completeRegistered(sibling);
      await fixture.settle();
      expect(turns.start).toHaveBeenCalledOnce();
      expect(turns.start.mock.calls[0]?.[0].preflight.request.message).toContain(marker);
      expect(turns.start.mock.calls[0]?.[0].preflight.request.message).not.toContain(
        "Unrelated answer",
      );
      expect(turns.start.mock.calls[0]?.[0].preflight.request.sessionKey).toBe(
        parent.childSessionKey,
      );
      const afterWake = loadSubagentRegistryFromSqlite();
      expect(afterWake.has(parent.runId)).toBe(false);
      expect(subagentRuns.has(parent.runId)).toBe(false);
      expect(afterWake.get(continuationRunId)).toMatchObject({
        taskRunId: parent.runId,
        childSessionKey: parent.childSessionKey,
        requesterSessionKey: "agent:main:main",
        execution: { status: "running" },
      });
      expect(afterWake.get(continuationRunId)!.generation).toBeGreaterThan(
        originalParent.generation!,
      );
      completeRegistered(
        { runId: continuationRunId, childSessionKey: parent.childSessionKey },
        marker,
      );
      await fixture.settle();
      expect(
        turns.start.mock.calls.map(([request]) => request.preflight.request.sessionKey),
      ).toEqual([parent.childSessionKey, "agent:main:main"]);
      expect(turns.start.mock.calls[1]?.[0].preflight.request.internalEvents).toContainEqual(
        expect.objectContaining({
          childSessionKey: parent.childSessionKey,
          result: expect.stringContaining(marker),
        }),
      );
      expect(storedAnnouncement(continuationRunId)).toMatchObject({
        cleanupCompletedAt: expect.any(Number),
        delivery: { status: "delivered", deliveredAt: expect.any(Number) },
      });
      expect(storedAnnouncement(resumed.runId)?.cleanupCompletedAt).toBeTypeOf("number");
    } finally {
      await fixture.settle();
    }
  });
});

it.each([
  { privateParent: false, privateLeaf: false, resumed: true },
  { privateParent: false, privateLeaf: true, resumed: false },
  { privateParent: true, privateLeaf: false, resumed: false },
  { privateParent: true, privateLeaf: true, resumed: false },
  { privateParent: true, privateLeaf: false, resumed: true },
])(
  "delivers one reviewed conclusion (private parent: $privateParent, private leaf: $privateLeaf, resumed: $resumed)",
  async ({ privateParent, privateLeaf, resumed }) => {
    await withEnvAsync({ OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" }, async () => {
      const parent = await registerCompletion("reviewer");
      if (privateParent) {
        await updateRun(parent.runId, (row) => {
          row.completionTarget = "parent";
          row.completionRequesterSessionId = "synthetic-requester-session";
          row.completionRequesterLifecycleRevision = "original-requester";
        });
      }
      const child = await registerCompletion("reviewed-child", {
        requesterSessionKey: parent.childSessionKey,
      });
      if (privateLeaf) {
        await updateRun(child.runId, (row) => {
          row.completionTarget = "parent";
          row.completionRequesterSessionId = `${parent.runId}-session`;
          row.completionRequesterLifecycleRevision = "original-child";
        });
      }
      const instance = createOperationalRunInstanceRef(parent.runId);
      mergeAcceptedSessionSpawnsForRun(instance, [{ ...child, expectsCompletionMessage: true }]);
      const run = <T>(work: () => T) => work();
      subagentRuns.bindCompletionAuthority(
        currentRun(child.runId)!,
        {
          operatorAuthority: undefined,
          scopes: [],
          requesterOrigin: undefined,
          signal: new AbortController().signal,
          assertCurrent() {},
          release() {},
          run,
          runWithRequester: run,
        },
        instance,
      );
      const conclusion = "The middle reviewed the result and recommends shipping.";
      const privateReview = privateLeaf && !privateParent;
      let reviewAnswer = conclusion;
      let finishingChild = child;
      let reviewRunId: string | undefined;
      turns.start.mockImplementation(async ({ preflight, controllerInput, io }) => {
        const runId = preflight.request.idempotencyKey;
        await controllerInput?.onTranscriptCommitted?.(runId);
        if (preflight.request.sessionKey === parent.childSessionKey) {
          reviewRunId = runId;
          if (!privateParent && resumed && !currentRun("independent")) {
            expect(
              await replaceSubagentRunAfterSteerCore({
                previousRunId: finishingChild.runId,
                nextRunId: "independent",
                preserveCompletedRun: true,
                sessionEntry: currentRun(finishingChild.runId)!.childSessionIdentity,
              }),
            ).toBe(true);
          }
          reviewAnswer =
            privateReview && !runId.endsWith(":wake") ? "Private review notes." : conclusion;
          await appendTranscriptMessage(
            {
              agentId: "main",
              storePath: path.join(fixture.stateDir, "agents", "main", "sessions", "sessions.json"),
              sessionKey: parent.childSessionKey,
              sessionId: `${parent.runId}-session`,
            },
            {
              message: {
                role: "assistant",
                content: reviewAnswer,
                stopReason: "stop",
                __openclaw: { runId },
              },
            },
          );
        }
        io.emitAcceptance([
          true,
          {
            runId,
            status: "ok",
            inputProcessingCompleted: true,
            result: { payloads: [{ text: reviewAnswer }] },
          },
          undefined,
        ]);
      });
      const otherGatewayRequest = fixture.gateway.getMockImplementation()!;
      fixture.gateway.mockImplementation(async (request) => {
        if (
          request.method === "agent.wait" &&
          reviewRunId &&
          asOptionalRecord(request.params)?.runId === reviewRunId
        ) {
          return {
            status: "ok",
            endedAt: Date.now(),
            terminalReply: { disposition: "visible", text: reviewAnswer },
          };
        }
        return otherGatewayRequest(request);
      });
      fixture.announce.mockImplementation(nativeAnnounce.runSubagentAnnounceFlow);
      completeRegistered(parent, "Waiting for my child.");
      await fixture.settle();
      expect(storedAnnouncement(parent.runId)?.wakeOnDescendantSettle).toBe(true);
      if (resumed) {
        await updateRun(child.runId, (entry) => {
          markSubagentRunPausedAfterYield({ entry });
        });
        const runId = `${child.runId}-resumed`;
        expect(
          await adoptPausedSubagentRunForFollowUp({
            childSessionKey: child.childSessionKey,
            runId,
            task: "Continue the grandchild.",
          }),
        ).toBe(true);
        finishingChild = currentRun(runId)!;
      }
      completeRegistered(finishingChild, "Leaf data only.");
      await fixture.settle();
      const requests = turns.start.mock.calls.map(([turn]) => turn.preflight.request);
      if (privateReview) {
        expect(
          requests
            .filter((request) => request.sessionKey === "agent:main:main")
            .flatMap((request) => request.internalEvents ?? []),
        ).not.toContainEqual(expect.objectContaining({ result: "Private review notes." }));
      } else {
        expect(requests.map((request) => request.sessionKey)).toEqual([
          parent.childSessionKey,
          "agent:main:main",
        ]);
        expect(requests.at(-1)?.internalEvents).toContainEqual(
          expect.objectContaining({ childSessionKey: parent.childSessionKey, result: conclusion }),
        );
      }
      if (!privateParent && resumed) {
        completeRegistered({ ...child, runId: "independent" }, "Unrelated answer");
        await fixture.settle();
      }
    });
  },
);

async function attachActiveSessionCopy(run: { runId: string; childSessionKey: string }) {
  const child = await announceDelivery.loadRequesterSessionEntry(run.childSessionKey, "main");
  const entry = child.entry;
  assert(entry);
  const copyStore = path.join(fixture.stateDir, "active-copy.sqlite");
  const scope = { storePath: copyStore, sessionKey: run.childSessionKey, agentId: "main" };
  await sessionAccessor.replaceSessionEntry(scope, entry);
  const handle = createEmbeddedRunHandle();
  attachActiveEmbeddedRun(entry.sessionId, handle, run.childSessionKey, copyStore);
  return {
    stop: () => detachActiveEmbeddedRun(entry.sessionId, handle, run.childSessionKey),
    assertPreserved: async () => {
      expect(sessionControllerQueries.isSessionRunActive(entry.sessionId)).toBe(true);
      expect(await sessionEntryRead.readSessionEntryReadOnlyInWorker(scope)).toMatchObject({
        sessionId: entry.sessionId,
        lifecycleRevision: entry.lifecycleRevision,
      });
    },
  };
}

it.each([
  "idle",
  "active child",
  "active copy",
  "pending descendant",
  "canonical descendant",
  "retained descendant",
  "bare descendant",
  "late descendant",
  "expired descendant",
] as const)(
  "recovers a delivered announcement after its committed native receipt is unreadable (%s)",
  async (mode) => {
    const retainedKey =
      mode === "canonical descendant" ||
      mode === "retained descendant" ||
      mode === "bare descendant";
    const run = await registerCompletion("uncertain-announcement-receipt", {
      cleanup: "delete",
      ...(retainedKey
        ? {
            childSessionKey:
              mode === "bare descendant"
                ? "subagent:uncertain-announcement-receipt"
                : "AGENT:MAIN:SUBAGENT:UNCERTAIN-ANNOUNCEMENT-RECEIPT",
          }
        : {}),
    });
    let activeChild: ReturnType<typeof createEmbeddedRunHandle> | undefined;
    let activeCopy: Awaited<ReturnType<typeof attachActiveSessionCopy>> | undefined;
    let descendant: Awaited<ReturnType<typeof registerCompletion>> | undefined;
    const busyChildChecked = createDeferred();
    const isActive = sessionControllerQueries.resolveActiveSessionRunId;
    using activity = vi.spyOn(sessionControllerQueries, "resolveActiveSessionRunId");
    activity.mockImplementation((sessionKey, target) => {
      const active = isActive(sessionKey, target);
      if (active && sessionKey === run.childSessionKey) {
        busyChildChecked.resolve();
      }
      return active;
    });
    const completed = createDeferred<unknown>();
    const deletePrepared = createDeferred();
    const releaseDelete = createDeferred();
    const deletions: Array<(typeof fixture.gateway.mock.calls)[number][0]> = [];
    let deleteDispatchedAt: number | undefined;
    const gateway = fixture.gateway.getMockImplementation()!;
    fixture.gateway.mockImplementation(async (request) => {
      if (request.method === "sessions.delete") {
        await request.prepareDispatchCurrent?.();
        if (mode === "late descendant" && !descendant) {
          deletePrepared.resolve();
          await releaseDelete.promise;
        }
        deleteDispatchedAt = storedAnnouncement(run.runId)?.deleteCleanupDispatchedAt;
        request.assertDispatchCurrent?.();
        request.onDispatch?.();
        deletions.push(request);
        return {};
      }
      return gateway(request);
    });
    const readbackEntered = createDeferred();
    const releaseReadback = createDeferred();
    const restore = registryPersistence.restoreUncertainSubagentWrites;
    let heldReadback = false;
    using readback = vi.spyOn(registryPersistence, "restoreUncertainSubagentWrites");
    readback.mockImplementation((runs, runReadback) =>
      restore(runs, async (read) => {
        const gatedReadback = async () => {
          if (!heldReadback) {
            heldReadback = true;
            readbackEntered.resolve();
            await releaseReadback.promise;
          }
          return read();
        };
        return runReadback ? runReadback(gatedReadback) : gatedReadback();
      }),
    );
    let deliveryAllowed: (() => boolean) | undefined;
    fixture.announce.mockImplementation(async (params) => {
      deliveryAllowed = params.isCompletionDeliveryAllowed;
      try {
        const value = await nativeAnnounce.runSubagentAnnounceFlow(params);
        completed.resolve(value);
        return value;
      } catch (error) {
        completed.resolve(error);
        throw error;
      }
    });
    let lost = false;
    const worker = vi
      .spyOn(stateWorker, "runOpenClawStateWorkerOperation")
      .mockImplementation((context, operation, options) =>
        withUnreadableReceipt(
          runWorker,
          context,
          operation,
          options,
          (command) =>
            !lost &&
            isSubagentRegistryWriteCommand(command) &&
            command.input.values.some((row) => {
              const entry = rowToSubagentRunRecord(row);
              return (
                row.run_id === run.runId &&
                entry?.delivery?.status === "delivered" &&
                entry.cleanupCompletedAt === undefined
              );
            }),
          () => {
            lost = true;
          },
        ),
      );
    try {
      completeRegistered(run);
      const error = await completed.promise;
      assert(error instanceof Error, "Expected the retained registry write failure");
      expect(error).toMatchObject({ outcome: "committed" });
      await withTestTimeout(readbackEntered.promise, 30_000, "delivery readback was not reached");
      expect(lost).toBe(true);
      expect(storedAnnouncement(run.runId)?.delivery?.status).toBe("delivered");
      expect(currentRun(run.runId)?.delivery?.status).toBe("pending");
      expect(currentRun(run.runId)?.cleanupHandled).toBe(true);
      expect(deliveryAllowed).toBeTypeOf("function");
      expect(() => deliveryAllowed?.()).toThrow(error);
      expect(turns.start).toHaveBeenCalledOnce();
      expect(fixture.announce).toHaveBeenCalledOnce();
      expect(fixture.wake).not.toHaveBeenCalled();
      expect(
        fixture.gateway.mock.calls.some(([request]) => request.method === "sessions.delete"),
      ).toBe(false);
      if (mode === "active copy") {
        activeCopy = await attachActiveSessionCopy(run);
      } else if (mode === "active child") {
        activeChild = createEmbeddedRunHandle();
        attachActiveEmbeddedRun(`${run.runId}-session`, activeChild, run.childSessionKey);
      } else if (mode === "pending descendant" || mode === "expired descendant" || retainedKey) {
        descendant = await registerCompletion("pending-descendant", {
          requesterSessionKey:
            mode === "canonical descendant"
              ? run.childSessionKey.toLowerCase()
              : run.childSessionKey,
          expectsCompletionMessage: false,
        });
      }
      releaseReadback.resolve();
      await vi.waitFor(() => expect(currentRun(run.runId)?.delivery?.status).toBe("delivered"), {
        timeout: 10_000,
      });
      if (mode === "expired descendant") {
        await updateRun(run.runId, (entry) => {
          entry.archiveAtMs = Date.now() - 1;
        });
        await testing.sweepOnceForTests();
      }
      if (mode === "late descendant") {
        await withTestTimeout(
          deletePrepared.promise,
          30_000,
          "delete did not reach its effect check",
        );
        descendant = await registerCompletion("late-pending-descendant", {
          requesterSessionKey: run.childSessionKey,
          expectsCompletionMessage: false,
        });
        releaseDelete.resolve();
      }
      if (mode !== "idle" && mode !== "active copy") {
        if (activeChild) {
          await busyChildChecked.promise;
        }
        await fixture.settle();
        expect(currentRun(run.runId)?.cleanupCompletedAt).toBeUndefined();
        expect(storedAnnouncement(run.runId)).toBeDefined();
        expect(deletions).toHaveLength(0);
        if (retainedKey) {
          expect(
            await announceDelivery.loadSessionEntryByKey(run.childSessionKey, "main"),
          ).toMatchObject({
            sessionId: `${run.runId}-session`,
            lifecycleRevision: "original-child",
          });
        }
        if (activeChild) {
          await detachActiveEmbeddedRun(`${run.runId}-session`, activeChild, run.childSessionKey);
          activeChild = undefined;
        }
        if (descendant) {
          completeRegistered(descendant);
          descendant = undefined;
        }
        resumeSubagentRun(run.runId);
      }
      await vi.waitFor(() => expect(currentRun(run.runId)).toBeUndefined(), {
        timeout: 30_000,
      });
      await fixture.settle();
      await activeCopy?.assertPreserved();
      expect(storedAnnouncement(run.runId)).toBeUndefined();
      expect(deletions).toHaveLength(1);
      expect(deletions[0]?.params).toMatchObject({
        key: run.childSessionKey,
        deleteTranscript: true,
        expectedSessionId: expect.any(String),
        expectedLifecycleRevision: expect.any(String),
      });
      expect(deleteDispatchedAt).toBeTypeOf("number");
      expect(turns.start).toHaveBeenCalledOnce();
      expect(fixture.announce).toHaveBeenCalledOnce();
    } finally {
      await activeCopy?.stop();
      releaseReadback.resolve();
      releaseDelete.resolve();
      worker.mockRestore();
      if (activeChild) {
        await detachActiveEmbeddedRun(`${run.runId}-session`, activeChild, run.childSessionKey);
      }
      if (descendant) {
        completeRegistered(descendant);
      }
      await fixture.settle();
      await closeOpenClawStateDatabaseAsync();
      await restoreSubagentRunsFromDisk({ runs: subagentRuns });
    }
  },
);

const exhaustedCleanupModes = [
  "idle",
  "active child",
  "active copy",
  "pending descendant",
  "canonical descendant",
  "retained descendant",
  "bare descendant",
  "cold cache",
  "replaced child database",
] as const;

it.each(exhaustedCleanupModes)(
  "archives a live run after cleanup retries exhaust (%s)",
  async (mode) => {
    const retainedKey =
      mode === "canonical descendant" ||
      mode === "retained descendant" ||
      mode === "bare descendant";
    vi.spyOn(registryHelpers, "resolveAnnounceRetryDelayMs").mockReturnValue(1);
    const run = await registerCompletion("exhausted-cleanup", {
      cleanup: "delete",
      expectsCompletionMessage: false,
      ...(retainedKey
        ? {
            childSessionKey:
              mode === "bare descendant"
                ? "subagent:exhausted-cleanup"
                : "AGENT:MAIN:SUBAGENT:EXHAUSTED-CLEANUP",
          }
        : {}),
    });
    let failing = true;
    let failures = 0;
    let deletions = 0;
    const gateway = fixture.gateway.getMockImplementation()!;
    fixture.gateway.mockImplementation(async (request) => {
      if (request.method !== "sessions.delete") {
        return gateway(request);
      }
      await request.prepareDispatchCurrent?.();
      request.assertDispatchCurrent?.();
      request.onDispatch?.();
      if (asOptionalRecord(request.params)?.key === run.childSessionKey) {
        if (failing) {
          failures += 1;
          throw new Error("temporary child deletion failure");
        }
        deletions += 1;
        if (mode === "replaced child database") {
          await removeSubagentSessionEntry({
            stateDir: fixture.stateDir,
            sessionKey: run.childSessionKey,
            agentId: "main",
          });
        }
      }
      return {};
    });
    let replacedDatabase: { path: string; original: string } | undefined;
    let activeChild: ReturnType<typeof createEmbeddedRunHandle> | undefined;
    let activeCopy: Awaited<ReturnType<typeof attachActiveSessionCopy>> | undefined;
    let descendant: Awaited<ReturnType<typeof registerCompletion>> | undefined;
    try {
      completeRegistered(run);
      await vi.waitFor(() => expect(failures).toBe(4), { timeout: 20_000 });
      await fixture.settle();
      expect(currentRun(run.runId)?.cleanupHandled).toBe(false);
      expect(currentRun(run.runId)?.cleanupCompletedAt).toBeUndefined();
      expect(subagentRuns.isCompletionAuthorityRetired(currentRun(run.runId)!)).toBe(false);
      failing = false;
      if (mode === "replaced child database") {
        const child = await announceDelivery.loadRequesterSessionEntry(run.childSessionKey, "main");
        assert(child.source);
        const database = child.source.path;
        const original = `${database}.original-archive`;
        const replacement = `${database}.replacement-archive`;
        await closeOpenClawAgentDatabasesAsync(path.dirname(database));
        await fs.copyFile(database, replacement);
        await fs.rename(database, original);
        await fs.rename(replacement, database);
        replacedDatabase = { path: database, original };
      }
      if (mode === "active copy") {
        activeCopy = await attachActiveSessionCopy(run);
      } else if (mode === "active child") {
        activeChild = createEmbeddedRunHandle();
        attachActiveEmbeddedRun(`${run.runId}-session`, activeChild, run.childSessionKey);
      } else if (mode === "pending descendant" || retainedKey) {
        descendant = await registerCompletion("exhausted-cleanup-descendant", {
          requesterSessionKey:
            mode === "canonical descendant"
              ? run.childSessionKey.toLowerCase()
              : run.childSessionKey,
          expectsCompletionMessage: false,
        });
      }
      await updateRun(run.runId, (entry) => {
        entry.archiveAtMs = Date.now() - 1;
      });
      if (mode === "cold cache" || retainedKey) {
        await withEnvAsync({ OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" }, async () => {
          registryState.clearSubagentRunsReadCacheForTest();
          await testing.sweepOnceForTests();
        });
      } else {
        await testing.sweepOnceForTests();
      }
      await fixture.settle();
      if (mode === "active child" || mode === "pending descendant" || retainedKey) {
        expect(deletions).toBe(0);
        expect(storedAnnouncement(run.runId)).toBeDefined();
        if (retainedKey) {
          expect(
            await announceDelivery.loadSessionEntryByKey(run.childSessionKey, "main"),
          ).toMatchObject({
            sessionId: `${run.runId}-session`,
            lifecycleRevision: "original-child",
          });
        }
        if (activeChild) {
          await detachActiveEmbeddedRun(`${run.runId}-session`, activeChild, run.childSessionKey);
          activeChild = undefined;
        }
        if (descendant) {
          completeRegistered(descendant);
          descendant = undefined;
          await fixture.settle();
        }
        await testing.sweepOnceForTests();
        await fixture.settle();
      }
      expect(deletions).toBe(mode === "replaced child database" ? 0 : 1);
      if (mode === "replaced child database") {
        expect(
          await announceDelivery.loadSessionEntryByKey(run.childSessionKey, "main"),
        ).toMatchObject({
          sessionId: `${run.runId}-session`,
          lifecycleRevision: "original-child",
        });
      }
      expect(currentRun(run.runId)).toBeUndefined();
      await activeCopy?.assertPreserved();
      expect(storedAnnouncement(run.runId)).toBeUndefined();
    } finally {
      await activeCopy?.stop();
      if (replacedDatabase) {
        await closeOpenClawAgentDatabasesAsync(path.dirname(replacedDatabase.path));
        await fs.rm(replacedDatabase.path);
        await fs.rename(replacedDatabase.original, replacedDatabase.path);
      }
      if (activeChild) {
        await detachActiveEmbeddedRun(`${run.runId}-session`, activeChild, run.childSessionKey);
      }
      if (descendant) {
        completeRegistered(descendant);
      }
      await fixture.settle();
    }
  },
);

it.each(["missing idle", "missing busy", "valid late child"] as const)(
  "finishes guarded cleanup when Stop retires a reply during requester lookup (%s)",
  async (mode) => {
    const busy = mode === "missing busy";
    const validRequester = mode === "valid late child";
    const run = await registerCompletion("stop-during-requester-lookup", { cleanup: "delete" });
    if (validRequester) {
      fixture.announce.mockImplementation(nativeAnnounce.runSubagentAnnounceFlow);
    }
    const deletePrepared = createDeferred();
    let lateChildAttached = false;
    const requesterEntered = createDeferred();
    const releaseRequester = createDeferred();
    const loadRequester = announceDelivery.loadRequesterSessionEntry;
    let heldRequester = false;
    using requester = vi.spyOn(announceDelivery, "loadRequesterSessionEntry");
    requester.mockImplementation(async (...args) => {
      const result = await loadRequester(...args);
      if (
        !heldRequester &&
        args[0] === "agent:main:main" &&
        currentRun(run.runId)?.cleanupHandled
      ) {
        heldRequester = true;
        requesterEntered.resolve();
        await releaseRequester.promise;
        return validRequester ? result : { ...result, entry: undefined };
      }
      return result;
    });
    const deletions: Array<(typeof fixture.gateway.mock.calls)[number][0]> = [];
    const gateway = fixture.gateway.getMockImplementation()!;
    fixture.gateway.mockImplementation(async (request) => {
      if (request.method === "sessions.delete") {
        await request.prepareDispatchCurrent?.();
        if (validRequester && !lateChildAttached) {
          lateChildAttached = true;
          activeChild = createEmbeddedRunHandle();
          attachActiveEmbeddedRun(`${run.runId}-session`, activeChild, run.childSessionKey);
          deletePrepared.resolve();
        }
        request.assertDispatchCurrent?.();
        request.onDispatch?.();
        deletions.push(request);
        return {};
      }
      return gateway(request);
    });
    let activeChild: ReturnType<typeof createEmbeddedRunHandle> | undefined;
    try {
      completeRegistered(run);
      await withTestTimeout(requesterEntered.promise, 10_000, "requester lookup did not start");
      expect(currentRun(run.runId)?.cleanupHandled).toBe(true);
      expect(
        await retireSubagentObligations(currentRun(run.runId)!, () => {}, {
          requesterNotified: true,
          retirePendingDelivery: true,
        }),
      ).toBe(true);
      if (busy) {
        activeChild = createEmbeddedRunHandle();
        attachActiveEmbeddedRun(`${run.runId}-session`, activeChild, run.childSessionKey);
      }
      releaseRequester.resolve();
      if (validRequester) {
        await withTestTimeout(deletePrepared.promise, 10_000, "child deletion did not prepare");
      }
      await fixture.settle();
      if (activeChild) {
        expect(deletions).toHaveLength(0);
        expect(currentRun(run.runId)).toBeDefined();
        expect(currentRun(run.runId)?.deleteCleanupDispatchedAt).toBeUndefined();
        await detachActiveEmbeddedRun(`${run.runId}-session`, activeChild, run.childSessionKey);
        activeChild = undefined;
      }
      await vi.waitFor(() => expect(deletions).toHaveLength(1), { timeout: 25_000 });
      expect(currentRun(run.runId)).toBeUndefined();
      expect(fixture.announce).toHaveBeenCalledTimes(validRequester ? 1 : 0);
      expect(turns.start).not.toHaveBeenCalled();
    } finally {
      releaseRequester.resolve();
      if (activeChild) {
        await detachActiveEmbeddedRun(`${run.runId}-session`, activeChild, run.childSessionKey);
      }
      await fixture.settle();
    }
  },
);

it.each([
  { replacement: false, incognito: false },
  { replacement: true, incognito: false },
  { replacement: false, incognito: true },
  { replacement: true, incognito: true },
])(
  "finishes cleanup after a successful delete and bookkeeping retry (replacement=$replacement, incognito=$incognito)",
  async ({ replacement, incognito }) => {
    vi.spyOn(registryHelpers, "resolveAnnounceRetryDelayMs").mockReturnValue(1);
    const run = await registerCompletion(
      incognito ? "incognito-deleted-before-bookkeeping" : "deleted-before-bookkeeping",
      { cleanup: "delete" },
    );
    const ended = vi.fn(async () => {});
    installEndedHook(ended);
    let rejected = false;
    fixture.interceptWorkerCommand((command) => {
      if (
        !rejected &&
        isSubagentRegistryWriteCommand(command) &&
        (command.input.deleteRunIds.includes(run.runId) ||
          command.input.values.some(
            (row) =>
              row.run_id === run.runId &&
              rowToSubagentRunRecord(row)?.cleanupCompletedAt !== undefined,
          ))
      ) {
        rejected = true;
        throw new Error("bookkeeping failed after deletion");
      }
    });
    let deletions = 0;
    fixture.gateway.mockImplementation(async (request) => {
      if (request.method === "agent.wait") {
        return await new Promise<never>(() => {});
      }
      if (request.method === "chat.history") {
        return {
          messages: [
            { role: "assistant", content: [{ type: "text", text: "Synthetic completed result." }] },
          ],
        };
      }
      if (request.method !== "sessions.delete") {
        throw new Error(`Unexpected completion RPC ${request.method}`);
      }
      await request.prepareDispatchCurrent?.();
      request.assertDispatchCurrent?.();
      request.onDispatch?.();
      deletions += 1;
      if (incognito) {
        const result = await sessionAccessor.deleteSessionEntryLifecycle({
          agentId: "main",
          storePath: path.join(fixture.stateDir, "agents", "main", "sessions", "sessions.json"),
          target: { canonicalKey: run.childSessionKey, storeKeys: [run.childSessionKey] },
          archiveTranscript: false,
          expectedSessionId: `${run.runId}-session`,
          expectedLifecycleRevision: "original-child",
        });
        expect(result.deleted).toBe(true);
      } else {
        await removeSubagentSessionEntry({
          stateDir: fixture.stateDir,
          sessionKey: run.childSessionKey,
          agentId: "main",
        });
      }
      expect(
        await announceDelivery.loadSessionEntryByKey(run.childSessionKey, "main"),
      ).toBeUndefined();
      if (replacement) {
        await writeChildSession(
          fixture.stateDir,
          run.childSessionKey,
          "replacement-session",
          "replacement-revision",
        );
      }
      return {};
    });
    fixture.announce.mockImplementation(nativeAnnounce.runSubagentAnnounceFlow);
    completeRegistered(run);
    await vi.waitFor(() => expect(currentRun(run.runId)).toBeUndefined(), { timeout: 10_000 });
    await fixture.settle();
    expect(rejected).toBe(true);
    expect(deletions).toBe(1);
    expect(fixture.announce).toHaveBeenCalledOnce();
    expect(ended).toHaveBeenCalledTimes(replacement ? 0 : 1);
    const session = await announceDelivery.loadSessionEntryByKey(run.childSessionKey, "main");
    if (replacement) {
      expect(session).toMatchObject({
        sessionId: "replacement-session",
        lifecycleRevision: "replacement-revision",
      });
    } else {
      expect(session).toBeUndefined();
    }
  },
);

it("retries native announcement cleanup after hosted deletion preparation times out", async () => {
  vi.spyOn(registryHelpers, "resolveAnnounceRetryDelayMs").mockReturnValue(1);
  const run = await registerCompletion("announcement-delete-preparation", { cleanup: "delete" });
  const failedPreparation = createDeferred();
  const retryPreparation = createDeferred();
  const releaseRetry = createDeferred();
  const bind = lifecycleDispatch.bindGatewayLifecycleRequest;
  const gateway = fixture.gateway.getMockImplementation()!;
  fixture.gateway.mockImplementation(async (request) => {
    if (request.method !== "sessions.delete") {
      return gateway(request);
    }
    await request.prepareDispatchCurrent?.();
    request.assertDispatchCurrent?.();
    request.onDispatch?.();
    await removeSubagentSessionEntry({
      stateDir: fixture.stateDir,
      sessionKey: run.childSessionKey,
      agentId: "main",
    });
    return {};
  });
  let preparations = 0;
  using binding = vi.spyOn(lifecycleDispatch, "bindGatewayLifecycleRequest");
  binding.mockImplementation((...args) => {
    const call = bind(...args);
    return <T>(request: Parameters<typeof call>[0]) =>
      call<T>({
        ...request,
        prepareDispatchCurrent:
          request.method === "sessions.delete"
            ? async () => {
                await request.prepareDispatchCurrent?.();
                if (++preparations === 1) {
                  failedPreparation.resolve();
                  throw new GatewayClientRequestTimeoutError({
                    method: request.method,
                    timeoutMs: request.timeoutMs ?? 10_000,
                    requestSent: false,
                  });
                }
                retryPreparation.resolve();
                await releaseRetry.promise;
              }
            : request.prepareDispatchCurrent,
      });
  });
  fixture.announce.mockImplementation(nativeAnnounce.runSubagentAnnounceFlow);
  try {
    completeRegistered(run);
    await withTestTimeout(failedPreparation.promise, 10_000, "deletion preparation did not fail");
    await withTestTimeout(retryPreparation.promise, 10_000, "deletion cleanup was not retried");
    expect(currentRun(run.runId)).toMatchObject({
      delivery: { status: "delivered" },
    });
    expect(currentRun(run.runId)?.cleanupCompletedAt).toBeUndefined();
    expect(turns.start).toHaveBeenCalledOnce();
    expect(
      fixture.gateway.mock.calls.filter(([request]) => request.method === "sessions.delete"),
    ).toHaveLength(0);
    releaseRetry.resolve();
    await vi.waitFor(() => expect(currentRun(run.runId)).toBeUndefined(), { timeout: 10_000 });
    await fixture.settle();
    expect(fixture.announce).toHaveBeenCalledOnce();
    expect(turns.start).toHaveBeenCalledOnce();
    expect(
      fixture.gateway.mock.calls.filter(([request]) => request.method === "sessions.delete"),
    ).toHaveLength(1);
  } finally {
    releaseRetry.resolve();
    await fixture.settle();
  }
});

it("does not reacquire a replaced child database during cleanup retry", async () => {
  vi.spyOn(registryHelpers, "resolveAnnounceRetryDelayMs").mockReturnValue(1);
  const run = await registerCompletion("replaced-child-database", {
    cleanup: "delete",
    expectsCompletionMessage: false,
  });
  await updateRun(run.runId, (entry) => {
    entry.execution = {
      ...entry.execution,
      status: "terminal",
      endedAt: Date.now(),
      outcome: { status: "ok" },
    };
    entry.delivery = { status: "delivered", deliveredAt: Date.now() };
  });
  const load = announceDelivery.loadRequesterSessionEntry;
  let physicalPath: string | undefined;
  let originalPath: string | undefined;
  let replaced = false;
  using lookup = vi.spyOn(announceDelivery, "loadRequesterSessionEntry");
  lookup.mockImplementation(async (...args) => {
    const result = await load(...args);
    if (!replaced && args[0] === run.childSessionKey) {
      assert(result.source);
      physicalPath = result.source.path;
      originalPath = `${physicalPath}.original`;
      const replacement = `${physicalPath}.replacement`;
      await closeOpenClawAgentDatabasesAsync(path.dirname(physicalPath));
      await fs.copyFile(physicalPath, replacement);
      await fs.rename(physicalPath, originalPath);
      await fs.rename(replacement, physicalPath);
      replaced = true;
    }
    return result;
  });
  const gateway = fixture.gateway.getMockImplementation()!;
  let deletions = 0;
  fixture.gateway.mockImplementation(async (request) => {
    if (request.method !== "sessions.delete") {
      return gateway(request);
    }
    await request.prepareDispatchCurrent?.();
    request.assertDispatchCurrent?.();
    request.onDispatch?.();
    deletions += 1;
    await removeSubagentSessionEntry({
      stateDir: fixture.stateDir,
      sessionKey: run.childSessionKey,
      agentId: "main",
    });
    return {};
  });
  try {
    resumeSubagentRun(run.runId);
    await vi.waitFor(() => expect(currentRun(run.runId)).toBeUndefined(), { timeout: 10_000 });
    await fixture.settle();
    expect(replaced).toBe(true);
    expect(deletions).toBe(0);
    expect(await announceDelivery.loadSessionEntryByKey(run.childSessionKey, "main")).toMatchObject(
      { sessionId: `${run.runId}-session`, lifecycleRevision: "original-child" },
    );
  } finally {
    if (replaced && physicalPath && originalPath) {
      await closeOpenClawAgentDatabasesAsync(path.dirname(physicalPath));
      await fs.rm(physicalPath);
      await fs.rename(originalPath, physicalPath);
    }
    await fixture.settle();
  }
});

it.each(["retired", "reassigned", "store changed"] as const)(
  "suppresses retained-child cleanup when its bare-key owner is %s",
  async (mode) => {
    const previousConfig = getRuntimeConfig();
    const childSessionKey = "retained-child";
    const store = await writeChildSession(
      fixture.stateDir,
      childSessionKey,
      "original-child",
      "original-revision",
    );
    const activeConfig: OpenClawConfig = {
      ...previousConfig,
      session: { ...previousConfig.session, store },
      agents: {
        ...previousConfig.agents,
        ownership: "explicit",
        entries: { main: {}, other: {} },
        defaults: { ...previousConfig.agents?.defaults, sessionStore: { agentId: "main" } },
      },
    };
    const runId = "retained-bare-child";
    let stopObserving = () => {};
    try {
      setRuntimeConfigSnapshot(activeConfig);
      await registerSubagentRun({
        runId,
        childSessionKey,
        childAgentId: "main",
        sessionEntry: { sessionId: "original-child", lifecycleRevision: "original-revision" },
        requesterSessionKey: "agent:main:main",
        requesterAgentId: "main",
        requesterDisplayKey: "main",
        cleanup: "delete",
        expectsCompletionMessage: false,
        task: "retain the original child",
      });
      await updateRun(runId, (entry) => {
        entry.execution = {
          ...entry.execution,
          status: "terminal",
          endedAt: Date.now(),
          outcome: { status: "ok" },
        };
        entry.delivery = { status: "delivered", deliveredAt: Date.now() };
        entry.deleteCleanupDispatchedAt = 123;
        entry.cleanupHandled = false;
      });
      expect(await announceDelivery.loadSessionEntryByKey(childSessionKey, "main")).toMatchObject({
        sessionId: "original-child",
      });
      setRuntimeConfigSnapshot({
        ...activeConfig,
        ...(mode === "store changed"
          ? {
              session: {
                ...activeConfig.session,
                store: path.join(fixture.stateDir, "other", "sessions.json"),
              },
            }
          : {}),
        agents: {
          ...activeConfig.agents,
          entries: mode === "retired" ? { other: {} } : { main: {}, other: {} },
          defaults: {
            ...activeConfig.agents?.defaults,
            sessionStore: { agentId: mode === "reassigned" ? "other" : "main" },
          },
        },
      });
      const refusedLookup = await announceDelivery.loadRequesterSessionEntry(
        childSessionKey,
        "main",
      );
      expect(refusedLookup.agentId).toBe(mode === "store changed" ? "main" : undefined);
      expect(refusedLookup.entry).toBeUndefined();
      let suppressed = false;
      stopObserving = subscribeSubagentRunChanges("persistence", () => {
        suppressed ||= currentRun(runId)?.execution.suppressSessionEffects === true;
      });
      const ended = vi.fn(async () => {});
      installEndedHook(ended);
      resumeSubagentRun(runId);
      await vi.waitFor(() => expect(currentRun(runId)).toBeUndefined(), { timeout: 10_000 });
      await fixture.settle();
      expect(suppressed).toBe(true);
      expect(
        fixture.gateway.mock.calls.filter(([request]) => request.method === "sessions.delete"),
      ).toHaveLength(0);
      expect(fixture.announce).not.toHaveBeenCalled();
      expect(turns.start).not.toHaveBeenCalled();
      expect(ended).not.toHaveBeenCalled();
      setRuntimeConfigSnapshot(activeConfig);
      expect(await announceDelivery.loadSessionEntryByKey(childSessionKey, "main")).toMatchObject({
        sessionId: "original-child",
        lifecycleRevision: "original-revision",
      });
    } finally {
      stopObserving();
      setRuntimeConfigSnapshot(previousConfig);
      await fixture.settle();
    }
  },
);

function holdRegistryReadback() {
  const entered = createDeferred();
  const released = createDeferred();
  const finished = createDeferred();
  const restore = registryPersistence.restoreUncertainSubagentWrites;
  const readback = vi.spyOn(registryPersistence, "restoreUncertainSubagentWrites");
  readback.mockImplementation((runs, runReadback) =>
    restore(runs, async (read) => {
      const gated = async () => {
        entered.resolve();
        await released.promise;
        try {
          return await read();
        } finally {
          finished.resolve();
        }
      };
      return runReadback ? runReadback(gated) : gated();
    }),
  );
  return {
    entered: entered.promise,
    finished: finished.promise,
    release: () => released.resolve(),
    [Symbol.dispose]() {
      released.resolve();
      readback.mockRestore();
    },
  };
}

it("resumes child deletion after its dispatch guard encounters pending registry readback", async ({
  signal,
}) => {
  vi.spyOn(registryHelpers, "resolveAnnounceRetryDelayMs").mockReturnValue(1);
  const run = await registerCompletion("readback-at-delete-guard", {
    cleanup: "delete",
    expectsCompletionMessage: false,
  });
  using readback = holdRegistryReadback();
  const dispatchPrepared = createDeferred();
  const releaseDispatch = createDeferred();
  const bind = lifecycleDispatch.bindGatewayLifecycleRequest;
  let held = false;
  using binding = vi.spyOn(lifecycleDispatch, "bindGatewayLifecycleRequest");
  binding.mockImplementation((...args) => {
    const call = bind(...args);
    return <T>(request: Parameters<typeof call>[0]) =>
      call<T>({
        ...request,
        prepareDispatchCurrent:
          request.method === "sessions.delete"
            ? async () => {
                await request.prepareDispatchCurrent?.();
                if (!held) {
                  held = true;
                  dispatchPrepared.resolve();
                  await releaseDispatch.promise;
                }
              }
            : request.prepareDispatchCurrent,
      });
  });
  let lost = false;
  using worker = vi.spyOn(stateWorker, "runOpenClawStateWorkerOperation");
  worker.mockImplementation((context, operation, options) =>
    withUnreadableReceipt(
      runWorker,
      context,
      operation,
      options,
      (command) =>
        !lost &&
        isSubagentRegistryWriteCommand(command) &&
        command.input.values.some(
          (row) =>
            row.run_id === run.runId &&
            rowToSubagentRunRecord(row)?.label === "pending guard readback",
        ),
      () => {
        lost = true;
      },
    ),
  );
  const gateway = fixture.gateway.getMockImplementation()!;
  let deletions = 0;
  fixture.gateway.mockImplementation(async (request) => {
    if (request.method !== "sessions.delete") {
      return gateway(request);
    }
    await request.prepareDispatchCurrent?.();
    request.assertDispatchCurrent?.();
    request.onDispatch?.();
    deletions += 1;
    return {};
  });
  try {
    completeRegistered(run);
    await withTestTimeout(dispatchPrepared.promise, 10_000, "delete guard did not prepare");
    await expect(
      updateRun(run.runId, (entry) => {
        entry.label = "pending guard readback";
        entry.archiveAtMs = undefined;
      }),
    ).rejects.toMatchObject({ outcome: "committed" });
    await withTestTimeout(readback.entered, 10_000, "registry readback did not enter");
    releaseDispatch.resolve();
    await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(1));
    expect(deletions).toBe(0);
    expect(storedAnnouncement(run.runId)?.cleanupCompletedAt).toBeUndefined();
    readback.release();
    await withinTest(readback.finished, signal);
    await vi.waitFor(() => expect(currentRun(run.runId)).toBeUndefined(), { timeout: 5_000 });
    await fixture.settle();
    expect(deletions).toBe(1);
    expect(fixture.announce).not.toHaveBeenCalled();
  } finally {
    releaseDispatch.resolve();
    readback.release();
    await fixture.settle();
    await restoreSubagentRunsFromDisk({ runs: subagentRuns });
  }
});

it("keeps retired history cleanup scheduled while its deletion marker awaits readback", async ({
  signal,
}) => {
  vi.spyOn(registryHelpers, "resolveAnnounceRetryDelayMs").mockReturnValue(
    registryHelpers.MIN_ANNOUNCE_RETRY_DELAY_MS,
  );
  const source = captureOpenClawStateWorkerContext();
  const run = await registerCompletion("retired-history-marker-readback", { cleanup: "delete" });
  await updateRun(run.runId, (entry) => {
    entry.archiveAtMs = undefined;
  });
  fixture.announce.mockResolvedValue("undelivered");
  using settlement = vi.spyOn(completionStore, "settleSubagentCompletionInHistory");
  settlement.mockClear().mockResolvedValueOnce("requesterBusy");
  using readback = holdRegistryReadback();
  using warnings = vi.spyOn(subagentRegistryLog, "warn").mockImplementation(() => {});
  let lost = false;
  using worker = vi.spyOn(stateWorker, "runOpenClawStateWorkerOperation");
  worker.mockImplementation((context, operation, options) =>
    withUnreadableReceipt(
      runWorker,
      context,
      operation,
      options,
      (command) =>
        !lost &&
        isSubagentRegistryWriteCommand(command) &&
        command.input.values.some(
          (row) =>
            row.run_id === run.runId &&
            rowToSubagentRunRecord(row)?.deleteCleanupDispatchedAt !== undefined,
        ),
      () => {
        lost = true;
      },
    ),
  );
  const gateway = fixture.gateway.getMockImplementation()!;
  let deletions = 0;
  fixture.gateway.mockImplementation(async (request) => {
    if (request.method !== "sessions.delete") {
      return gateway(request);
    }
    await request.prepareDispatchCurrent?.();
    request.assertDispatchCurrent?.();
    request.onDispatch?.();
    deletions += 1;
    return {};
  });
  const releaseHistory = createDeferred();
  const setTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
    if (delay !== registryHelpers.MIN_ANNOUNCE_RETRY_DELAY_MS) {
      return setTimeout(callback, delay, ...args);
    }
    return setTimeout(() => {
      void releaseHistory.promise.then(() => callback(...args));
    }, 5);
  });
  try {
    completeRegistered(run);
    await vi.waitFor(() => {
      expect(settlement).toHaveBeenCalledOnce();
      expect(settlement.mock.calls[0]?.[0].subagent.runId).toBe(run.runId);
    });
    await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
    expect(
      await retireSubagentObligations(currentRun(run.runId)!, () => {}, {
        requesterNotified: true,
        retirePendingDelivery: true,
      }),
    ).toBe(true);
    releaseHistory.resolve();
    await withinTest(readback.entered, signal);
    await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(1));
    await vi.waitFor(() =>
      expect(
        warnings.mock.calls.filter(
          ([message]) => message === "subagent history settlement retry failed",
        ).length,
      ).toBeGreaterThanOrEqual(6),
    );
    expect(currentRun(run.runId)?.cleanupCompletedAt).toBeUndefined();
    expect(deletions).toBe(0);
    expect(settlement).toHaveBeenCalledOnce();
    expect(fixture.announce).toHaveBeenCalledOnce();
    readback.release();
    await withinTest(readback.finished, signal);
    await vi.waitFor(() =>
      expect(() =>
        registryPersistence.assertSubagentRegistryWriteOutcomeKnown([run.runId], source.admission),
      ).not.toThrow(),
    );
    await vi.waitFor(() => expect(currentRun(run.runId)).toBeUndefined());
    expect(deletions).toBe(1);
  } finally {
    releaseHistory.resolve();
    readback.release();
    await fixture.settle().catch((error: unknown) => {
      assert(error instanceof AggregateError);
      // The root observer also records rejections handled by the history retry owner.
      const retryErrors = warnings.mock.calls.flatMap(([message, meta]) =>
        message === "subagent history settlement retry failed"
          ? [asOptionalRecord(meta)?.error]
          : [],
      );
      for (const failure of error.errors) {
        expect(retryErrors).toContain(failure);
      }
    });
    await restoreSubagentRunsFromDisk({ runs: subagentRuns });
  }
});

it.each(["known", "lost"] as const)(
  "finishes cleanup when Stop retires a suspended reply (%s receipt)",
  async (receipt) => {
    const run = await registerCompletion("suspended-stop-cleanup", { cleanup: "delete" });
    const gateway = fixture.gateway.getMockImplementation()!;
    fixture.gateway.mockImplementation(async (request) => {
      if (request.method === "sessions.delete") {
        request.assertDispatchCurrent?.();
        request.onDispatch?.();
        return {};
      }
      return gateway(request);
    });
    await updateRun(run.runId, (entry) => {
      entry.execution = {
        ...entry.execution,
        status: "terminal",
        endedAt: Date.now(),
        outcome: { status: "ok" },
      };
      entry.delivery = { status: "suspended", suspendedAt: Date.now(), suspendedReason: "expiry" };
      entry.completion = { required: true, resultText: "retained result", capturedAt: Date.now() };
      entry.archiveAtMs = undefined;
      entry.requesterSettleWake = undefined;
    });
    const readbackEntered = createDeferred();
    const releaseReadback = createDeferred();
    const restore = registryPersistence.restoreUncertainSubagentWrites;
    using readback = vi.spyOn(registryPersistence, "restoreUncertainSubagentWrites");
    readback.mockImplementation((runs, runReadback) =>
      restore(runs, async (read) => {
        const gated = async () => {
          readbackEntered.resolve();
          await releaseReadback.promise;
          return read();
        };
        return runReadback ? runReadback(gated) : gated();
      }),
    );
    let lost = false;
    using worker = vi.spyOn(stateWorker, "runOpenClawStateWorkerOperation");
    worker.mockImplementation((context, operation, options) =>
      withUnreadableReceipt(
        runWorker,
        context,
        operation,
        options,
        (command) =>
          receipt === "lost" &&
          !lost &&
          isSubagentRegistryWriteCommand(command) &&
          command.input.values.some(
            (row) =>
              row.run_id === run.runId &&
              rowToSubagentRunRecord(row)?.delivery?.status === "not_required",
          ),
        () => {
          lost = true;
        },
      ),
    );
    try {
      const retirement = retireSubagentObligations(currentRun(run.runId)!, () => {}, {
        requesterNotified: true,
        retirePendingDelivery: true,
      });
      if (receipt === "lost") {
        await expect(retirement).rejects.toMatchObject({ outcome: "committed" });
        await withTestTimeout(
          readbackEntered.promise,
          10_000,
          "suspended retirement did not request readback",
        );
        expect(
          fixture.gateway.mock.calls.some(([request]) => request.method === "sessions.delete"),
        ).toBe(false);
      } else {
        expect(await retirement).toBe(true);
      }
      releaseReadback.resolve();
      await vi.waitFor(() => expect(currentRun(run.runId)).toBeUndefined(), { timeout: 10_000 });
      await fixture.settle();
      expect(
        fixture.gateway.mock.calls.filter(([request]) => request.method === "sessions.delete"),
      ).toHaveLength(1);
      expect(fixture.announce).not.toHaveBeenCalled();
      expect(turns.start).not.toHaveBeenCalled();
    } finally {
      releaseReadback.resolve();
      await fixture.settle();
    }
  },
);

it.each(["subagent-completion", "subagent-completion-notice"])(
  "preserves committed %s history when Stop withdraws the remaining delivery",
  async (customType) => {
    const run = await registerCompletion(`history-stop-after-${customType}`);
    await updateRun(run.runId, (entry) => {
      entry.execution = {
        ...entry.execution,
        status: "terminal",
        endedAt: Date.now(),
        outcome: { status: "ok" },
      };
      entry.delivery = { status: "pending", generation: 1 };
      entry.completion = { required: true, resultText: "saved result", capturedAt: Date.now() };
    });
    const entered = createDeferred();
    const release = createDeferred();
    const append = sessionAccessor.appendSessionTranscriptReport;
    using writer = vi.spyOn(sessionAccessor, "appendSessionTranscriptReport");
    writer.mockImplementation(async (...args) => {
      const result = await append(...args);
      if (args[1].kind === "custom" && args[1].customTypes.includes(customType)) {
        entered.resolve();
        await release.promise;
      }
      return result;
    });
    const settling = settleSubagentCompletionInHistory({ subagent: currentRun(run.runId)! });
    void settling.catch(() => {});
    try {
      await withTestTimeout(entered.promise, 10_000, "history append did not commit");
      expect(
        await retireSubagentObligations(currentRun(run.runId)!, () => {}, {
          requesterNotified: true,
          retirePendingDelivery: true,
        }),
      ).toBe(true);
      release.resolve();
      expect(await settling).toBe(false);
      await fixture.settle();
      const events = await loadTranscriptEvents({
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionId: "synthetic-requester-session",
        storePath: path.join(fixture.stateDir, "agents", "main", "sessions", "sessions.json"),
      });
      expect(
        events.filter((event) => asOptionalRecord(event)?.customType === "subagent-completion"),
      ).toHaveLength(1);
      expect(
        events.filter(
          (event) => asOptionalRecord(event)?.customType === "subagent-completion-notice",
        ),
      ).toHaveLength(customType === "subagent-completion-notice" ? 1 : 0);
      expect(storedAnnouncement(run.runId)?.completion?.resultText).toBe("saved result");
      expect(fixture.announce).not.toHaveBeenCalled();
      expect(turns.start).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await settling.catch(() => {});
      await fixture.settle();
    }
  },
);

it.each([
  { priorMarker: false, requestDispatched: false, failure: "transport" },
  { priorMarker: true, requestDispatched: false, failure: "transport" },
  { priorMarker: false, requestDispatched: true, failure: "transport" },
  { priorMarker: false, requestDispatched: false, failure: "preparation" },
])(
  "keeps deletion intent only after uncertain dispatch (prior=$priorMarker, dispatched=$requestDispatched, failure=$failure)",
  async ({ priorMarker, requestDispatched, failure }) => {
    const run = await announcementFixture(fixture, false)("failed-child-delete", {
      cleanup: "delete",
    });
    await updateRun(run.runId, (entry) => {
      entry.execution = {
        ...entry.execution,
        status: "terminal",
        endedAt: Date.now(),
        outcome: { status: "ok" },
      };
      entry.delivery = { status: "delivered", deliveredAt: Date.now() };
      entry.deleteCleanupDispatchedAt = priorMarker ? 123 : undefined;
    });
    const attempted = createDeferred();
    let preparingDispatch = false;
    const prepareRead = registryState.prepareSubagentSessionListReadCache;
    using preparation = vi.spyOn(registryState, "prepareSubagentSessionListReadCache");
    preparation.mockImplementation(async (...args) => {
      if (failure === "preparation" && preparingDispatch) {
        throw new Error("Synthetic descendant refresh failure");
      }
      return prepareRead(...args);
    });
    fixture.gateway.mockImplementation(async (request) => {
      expect(request.method).toBe("sessions.delete");
      preparingDispatch = true;
      try {
        await request.prepareDispatchCurrent?.();
      } finally {
        attempted.resolve();
      }
      request.assertDispatchCurrent?.();
      if (requestDispatched) {
        request.onDispatch?.();
      }
      throw new GatewayTransportError({
        kind: "closed",
        requestDispatched,
        message: "Synthetic connection failure",
        connectionDetails: {
          url: "ws://localhost:18789",
          urlSource: "test",
          message: "Synthetic Gateway",
        },
      });
    });
    resumeSubagentRun(run.runId);
    await withTestTimeout(attempted.promise, 10_000, "child deletion was not attempted");
    await vi.waitFor(() => expect(currentRun(run.runId)?.cleanupHandled).toBe(false));
    await fixture.settle();
    const retained = priorMarker || requestDispatched;
    const marker = currentRun(run.runId)?.deleteCleanupDispatchedAt;
    if (priorMarker) {
      expect(marker).toBe(123);
    } else if (requestDispatched) {
      expect(marker).toBeTypeOf("number");
    } else {
      expect(marker).toBeUndefined();
    }
    await updateRun(run.runId, (entry) => {
      expect(markSubagentRunPausedAfterYield({ entry, endedAt: Date.now() })).toBe(!retained);
    });
    expect(fixture.announce).not.toHaveBeenCalled();
  },
);

it.each([
  { priorMarker: false, finalGuard: false, receiptLost: false, incognito: false },
  { priorMarker: true, finalGuard: false, receiptLost: false, incognito: false },
  { priorMarker: false, finalGuard: true, receiptLost: false, incognito: false },
  { priorMarker: false, finalGuard: false, receiptLost: true, incognito: false },
  { priorMarker: false, finalGuard: false, receiptLost: true, incognito: true },
])(
  "preserves child yield after a pre-dispatch deletion deferral (prior marker=$priorMarker, final guard=$finalGuard, receipt lost=$receiptLost, incognito=$incognito)",
  async ({ priorMarker, finalGuard, receiptLost, incognito }) => {
    if (receiptLost) {
      vi.spyOn(registryHelpers, "resolveAnnounceRetryDelayMs").mockReturnValue(1);
    }
    const run = await registerCompletion(
      incognito ? "incognito-deferred-child-delete" : "deferred-child-delete",
      { cleanup: "delete" },
    );
    const child = await announceDelivery.loadRequesterSessionEntry(run.childSessionKey, "main");
    expect(child.entry?.sessionId).toBe(`${run.runId}-session`);
    assert(child.storePath);
    const childStorePath = child.storePath;
    const marker = priorMarker ? 123 : undefined;
    await updateRun(run.runId, (entry) => {
      entry.execution = {
        ...entry.execution,
        status: "terminal",
        endedAt: Date.now(),
        outcome: { status: "ok" },
      };
      entry.delivery = { status: "delivered", deliveredAt: Date.now() };
      entry.deleteCleanupDispatchedAt = marker;
    });
    const active = createEmbeddedRunHandle();
    using readback = receiptLost ? holdRegistryReadback() : undefined;
    const { ready, release, worker } = holdAnnouncementCommand(
      (command) =>
        !receiptLost &&
        !priorMarker &&
        !finalGuard &&
        isSubagentRegistryWriteCommand(command) &&
        command.input.values.some(
          (row) =>
            row.run_id === run.runId &&
            rowToSubagentRunRecord(row)?.deleteCleanupDispatchedAt !== undefined,
        ),
    );
    let lost = false;
    if (receiptLost) {
      worker.mockImplementation((context, operation, options) =>
        withUnreadableReceipt(
          runWorker,
          context,
          operation,
          options,
          (command) =>
            !lost &&
            isSubagentRegistryWriteCommand(command) &&
            command.input.values.some(
              (row) =>
                row.run_id === run.runId &&
                rowToSubagentRunRecord(row)?.deleteCleanupDispatchedAt !== undefined,
            ),
          () => {
            lost = true;
          },
        ),
      );
    }
    const dispatchPrepared = createDeferred();
    const releaseDispatch = createDeferred();
    const bind = lifecycleDispatch.bindGatewayLifecycleRequest;
    using binding = vi.spyOn(lifecycleDispatch, "bindGatewayLifecycleRequest");
    binding.mockImplementation((...args) => {
      const call = bind(...args);
      return <T>(request: Parameters<typeof call>[0]) => {
        if (!finalGuard || request.method !== "sessions.delete") {
          return call<T>(request);
        }
        return call<T>({
          ...request,
          prepareDispatchCurrent: async () => {
            await request.prepareDispatchCurrent?.();
            dispatchPrepared.resolve();
            await releaseDispatch.promise;
          },
        });
      };
    });
    let attached = false;
    const gateway = fixture.gateway.getMockImplementation()!;
    fixture.gateway.mockImplementation(async (request) => {
      if (request.method === "sessions.delete") {
        await request.prepareDispatchCurrent?.();
        request.assertDispatchCurrent?.();
        request.onDispatch?.();
        return {};
      }
      return gateway(request);
    });
    try {
      if (priorMarker) {
        attachActiveEmbeddedRun(
          `${run.runId}-session`,
          active,
          run.childSessionKey,
          childStorePath,
        );
        attached = true;
      }
      resumeSubagentRun(run.runId);
      if (readback) {
        await withTestTimeout(readback.entered, 10_000, "marker readback did not start");
        expect(lost).toBe(true);
        expect(
          fixture.gateway.mock.calls.some(([request]) => request.method === "sessions.delete"),
        ).toBe(false);
        attachActiveEmbeddedRun(
          `${run.runId}-session`,
          active,
          run.childSessionKey,
          childStorePath,
        );
        attached = true;
        readback.release();
        await readback.finished;
      } else if (finalGuard) {
        await withTestTimeout(
          dispatchPrepared.promise,
          10_000,
          "hosted dispatch preparation was not reached",
        );
        attachActiveEmbeddedRun(
          `${run.runId}-session`,
          active,
          run.childSessionKey,
          childStorePath,
        );
        attached = true;
        releaseDispatch.resolve();
      } else if (!priorMarker) {
        await withTestTimeout(ready.promise, 10_000, "deletion marker did not reach the worker");
        attachActiveEmbeddedRun(
          `${run.runId}-session`,
          active,
          run.childSessionKey,
          childStorePath,
        );
        attached = true;
        release.resolve();
      }
      await vi.waitFor(
        () => expect(storedAnnouncement(run.runId)).toMatchObject({ cleanupHandled: false }),
        { timeout: 10_000 },
      );
      await fixture.settle();
      await vi.waitFor(
        () => expect(storedAnnouncement(run.runId)?.deleteCleanupDispatchedAt).toBe(marker),
        { timeout: 10_000 },
      );
      await updateRun(run.runId, (entry) => {
        expect(markSubagentRunPausedAfterYield({ entry, endedAt: Date.now() })).toBe(!priorMarker);
      });
      if (!priorMarker) {
        expect(storedAnnouncement(run.runId)?.pauseReason).toBe("sessions_yield");
      }
      expect(fixture.announce).not.toHaveBeenCalled();
    } finally {
      readback?.release();
      release.resolve();
      releaseDispatch.resolve();
      worker.mockRestore();
      if (attached) {
        await detachActiveEmbeddedRun(`${run.runId}-session`, active, run.childSessionKey);
      }
      await fixture.settle();
    }
  },
);

it("continues announced cleanup after a persistence observer fails", async () => {
  const run = await registerCompletion("cleanup-observer-failure");
  fixture.announce.mockImplementation(nativeAnnounce.runSubagentAnnounceFlow);
  let failed = false;
  const stop = subscribeSubagentRunChanges("persistence", ({ runIds }) => {
    if (!failed && runIds?.includes(run.runId) && currentRun(run.runId)?.cleanupHandled) {
      failed = true;
      throw new Error("cleanup observer failed");
    }
  });
  using log = vi.spyOn(subagentRegistryLog, "warn").mockImplementation(() => {});
  try {
    completeRegistered(run);
    await vi.waitFor(() => expect(fixture.announce).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(storedAnnouncement(run.runId)?.cleanupCompletedAt).toBeTypeOf("number"),
    );
    await fixture.settle();
    expect(failed).toBe(true);
    expect(log).toHaveBeenCalledWith(
      "Subagent registry notification failed",
      expect.objectContaining({ message: "cleanup observer failed" }),
    );
    resumeSubagentRun(run.runId);
    await fixture.settle();
    expect(fixture.announce).toHaveBeenCalledOnce();
    expect(turns.start).toHaveBeenCalledOnce();
  } finally {
    stop();
  }
});

it("refuses an old registered wake after its descendant read outlives a successor", async () => {
  await withEnvAsync({ OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" }, async () => {
    const run = await registerCompletion("held-descendant-read", {
      expectsCompletionMessage: false,
    });
    const original = currentRun(run.runId)!;
    const ready = createDeferred();
    const release = createDeferred();
    const completedRuns: SubagentRunRecord[] = [];
    fixture.wake.mockImplementation(async (params) => {
      registryState.clearSubagentRunsReadCacheForTest();
      return nativeWake.maybeWakeRequesterAfterAllChildrenSettled({
        ...params,
        completeBatch: async (...args) => {
          completedRuns.push(params.settledEntry);
          return params.completeBatch(...args);
        },
      });
    });
    let held = false;
    const reader = vi
      .spyOn(registryReads, "readCompactSubagentRuns")
      .mockImplementation(async (context) => {
        const result = await nativeReads.readCompactSubagentRuns(context);
        if (!held && currentRun(run.runId)?.cleanupCompletedAt !== undefined) {
          held = true;
          ready.resolve();
          await release.promise;
        }
        return result;
      });
    try {
      completeRegistered(run);
      await ready.promise;
      expect(storedAnnouncement(run.runId)?.requesterSettleWake).toBeDefined();
      await registerSuccessor(original, "legitimate successor after the held wake");
      const successor = currentRun(run.runId)!;
      expect(successor).not.toBe(original);
      const durableSuccessor = storedAnnouncement(run.runId);
      expect(durableSuccessor?.execution.status).toBe("running");
      release.resolve();
      await fixture.settle();
      expect(completedRuns).toEqual([]);
      expect(currentRun(run.runId)).toBe(successor);
      expect(storedAnnouncement(run.runId)).toEqual(durableSuccessor);

      completeRegistered(run);
      await fixture.settle();
      expect(completedRuns.map(({ runId, generation }) => ({ runId, generation }))).toEqual([
        { runId: successor.runId, generation: successor.generation },
      ]);
      const completed = storedAnnouncement(run.runId);
      expect(completed).toMatchObject({
        task: "legitimate successor after the held wake",
        execution: { status: "terminal", outcome: { status: "ok" } },
        cleanupCompletedAt: expect.any(Number),
      });
      expect(completed?.requesterSettleWake).toBeUndefined();
      expect(fixture.announce).not.toHaveBeenCalled();
      expect(turns.start).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await fixture.settle();
      reader.mockRestore();
    }
  });
});

it.for(["current", "successor", "revoked", "source switched"] as const)(
  "retains ended-hook authority through a registered requester-wake acknowledgement (%s)",
  async (change, { signal }) => {
    const run = await registerCompletion("hook-wake-ack");
    const original = currentRun(run.runId)!;
    const source = captureOpenClawStateWorkerContext();
    const originalDatabase = openOpenClawStateDatabase({ path: source.admission.databasePath });
    const replacementDir = path.join(fixture.stateDir, "replacement-state");
    if (change === "source switched") {
      openOpenClawStateDatabase({
        path: path.join(replacementDir, path.basename(source.admission.databasePath)),
      });
    }
    fixture.announce.mockImplementation(nativeAnnounce.runSubagentAnnounceFlow);
    const pluginEntered = createDeferred();
    const releaseHook = createDeferred();
    fixture.wake.mockImplementation(async (params) => {
      await pluginEntered.promise;
      return nativeWake.maybeWakeRequesterAfterAllChildrenSettled(params);
    });
    const ended = vi.fn(async () => {
      pluginEntered.resolve();
      await releaseHook.promise;
    });
    const {
      ready: mutationReady,
      release,
      worker,
    } = holdAnnouncementCommand(
      (command) =>
        command.type === "sessionDelivery.mutateSubagentCompletion" &&
        currentRun(run.runId)?.cleanupCompletedAt !== undefined,
      true,
    );
    const releaseCancelledTest = () => {
      pluginEntered.resolve();
      mutationReady.resolve();
      release.resolve();
      releaseHook.resolve();
    };
    signal.addEventListener("abort", releaseCancelledTest, { once: true });
    installEndedHook(ended);
    try {
      completeRegistered(run);
      await mutationReady.promise;
      expect(ended).toHaveBeenCalledOnce();
      expect(currentRun(run.runId)?.endedHookEmittedAt).toBeUndefined();
      const committed = storedAnnouncement(run.runId, originalDatabase);
      expect(committed?.cleanupCompletedAt).toBeTypeOf("number");
      expect(committed?.requesterSettleWake).toBeUndefined();
      let successor: SubagentRunRecord | undefined;
      let authorityChange: Promise<unknown> | undefined;
      if (change === "successor") {
        authorityChange = registerSuccessor(original, "successor after observed hook");
      } else if (change === "revoked") {
        authorityChange = prepareSubagentSessionCleanupRevocation(run.childSessionKey).then(
          (guard) => guard(),
        );
      } else if (change === "source switched") {
        setTestEnvValue("OPENCLAW_STATE_DIR", replacementDir);
      }
      release.resolve();
      await authorityChange;
      if (change === "successor") {
        successor = currentRun(run.runId)!;
        expect(successor.generation).toBeGreaterThan(original.generation!);
      } else if (change === "revoked") {
        expect(currentRun(run.runId)?.execution.suppressSessionEffects).toBe(true);
      }
      releaseHook.resolve();
      await fixture.settle();
      const stored = storedAnnouncement(run.runId, originalDatabase);
      expect(ended).toHaveBeenCalledOnce();
      expect(turns.start).toHaveBeenCalledOnce();
      if (change === "current") {
        expect(stored?.endedHookEmittedAt).toBeTypeOf("number");
        expect(stored?.requesterSettleWake).toBeUndefined();
        resumeSubagentRun(run.runId);
        await fixture.settle();
        expect(ended).toHaveBeenCalledOnce();
      } else {
        expect(currentRun(run.runId)?.endedHookEmittedAt).toBeUndefined();
        expect(stored?.endedHookEmittedAt).toBeUndefined();
        if (successor) {
          expect(currentRun(run.runId)).toBe(successor);
          expect(stored).toMatchObject({
            task: "successor after observed hook",
            generation: successor.generation,
            execution: { status: "running" },
          });
        }
      }
    } finally {
      release.resolve();
      releaseHook.resolve();
      await fixture.settle();
      setTestEnvValue("OPENCLAW_STATE_DIR", fixture.stateDir);
      worker.mockRestore();
      signal.removeEventListener("abort", releaseCancelledTest);
    }
  },
);

it("keeps history settlement separate from announcement after an unknown registry write", async () => {
  const run = await registerCompletion("history-registry-readback");
  fixture.announce.mockResolvedValue("undelivered");
  let failed = false;
  let historyCommits = 0;
  const worker = vi
    .spyOn(stateWorker, "runOpenClawStateWorkerOperation")
    .mockImplementation((context, operation, options) =>
      runWorker(
        context,
        (scope) =>
          operation({
            ...scope,
            execute: async (command, executeOptions) => {
              if (
                isSubagentCompletionMutation(command) &&
                command.input.mutation.kind === "settleInHistory"
              ) {
                historyCommits += 1;
                if (!failed) {
                  failed = true;
                  throw new SqliteWorkerError(
                    "history registry receipt unavailable",
                    "outcome-unknown",
                  );
                }
              }
              return scope.execute(command, executeOptions);
            },
          }),
        options,
      ),
    );
  try {
    completeRegistered(run);
    await vi.waitFor(
      () =>
        expect(
          storedAnnouncement(run.runId)?.cleanupCompletedAt,
          JSON.stringify({
            failed,
            historyCommits,
            announcements: fixture.announce.mock.calls.length,
            delivery: currentRun(run.runId)?.delivery?.status,
            cleanupHandled: currentRun(run.runId)?.cleanupHandled,
          }),
        ).toBeTypeOf("number"),
      {
        timeout: 20_000,
      },
    );
    await fixture.settle();
    expect(failed).toBe(true);
    expect(historyCommits).toBe(2);
    expect(fixture.announce).toHaveBeenCalledOnce();
    const events = await loadTranscriptEvents({
      agentId: "main",
      sessionKey: "agent:main:main",
      sessionId: "synthetic-requester-session",
      storePath: path.join(fixture.stateDir, "agents", "main", "sessions", "sessions.json"),
    });
    expect(
      events.filter((event) => asOptionalRecord(event)?.customType === "subagent-completion"),
    ).toHaveLength(1);
  } finally {
    worker.mockRestore();
    await fixture.settle();
  }
});

it.each(["known", "lost"] as const)(
  "withdraws a history reply when Stop occurs during requester lookup (%s receipt)",
  async (receipt) => {
    const run = await registerCompletion("history-lookup-stop");
    await updateRun(run.runId, (entry) => {
      entry.execution = {
        ...entry.execution,
        status: "terminal",
        endedAt: Date.now(),
        outcome: { status: "ok" },
      };
      entry.delivery = { status: "pending", generation: 1 };
      entry.requesterSettleWake =
        receipt === "known"
          ? { status: "pending", attemptCount: 0, rearmGeneration: 1 }
          : undefined;
      entry.completion = { required: true, resultText: "withdrawn result", capturedAt: Date.now() };
    });
    const entered = createDeferred();
    const release = createDeferred();
    const readbackEntered = createDeferred();
    const releaseReadback = createDeferred();
    const originalRead = sessionEntryRead.readSessionEntryReadOnlyInWorker;
    let held = false;
    using read = vi.spyOn(sessionEntryRead, "readSessionEntryReadOnlyInWorker");
    read.mockImplementation(async (scope) => {
      const result = await originalRead(scope);
      if (!held && scope.sessionKey === "agent:main:main") {
        held = true;
        entered.resolve();
        await release.promise;
      }
      return result;
    });
    const restore = registryPersistence.restoreUncertainSubagentWrites;
    using readback = vi.spyOn(registryPersistence, "restoreUncertainSubagentWrites");
    readback.mockImplementation((runs, runReadback) =>
      restore(runs, async (restoreRows) => {
        const gatedReadback = async () => {
          readbackEntered.resolve();
          await releaseReadback.promise;
          return restoreRows();
        };
        return runReadback ? runReadback(gatedReadback) : gatedReadback();
      }),
    );
    let lost = false;
    using worker = vi.spyOn(stateWorker, "runOpenClawStateWorkerOperation");
    worker.mockImplementation((context, operation, options) =>
      withUnreadableReceipt(
        runWorker,
        context,
        operation,
        options,
        (command) =>
          receipt === "lost" &&
          !lost &&
          isSubagentRegistryWriteCommand(command) &&
          command.input.values.some(
            (row) =>
              row.run_id === run.runId &&
              rowToSubagentRunRecord(row)?.delivery?.status === "not_required",
          ),
        () => {
          lost = true;
        },
      ),
    );
    const settling = settleSubagentCompletionInHistory({ subagent: currentRun(run.runId)! });
    void settling.catch(() => {});
    const target = {
      agentId: "main",
      sessionKey: "agent:main:main",
      sessionId: "synthetic-requester-session",
      storePath: path.join(fixture.stateDir, "agents", "main", "sessions", "sessions.json"),
    };
    try {
      await entered.promise;
      const retiring = retireSubagentObligations(currentRun(run.runId)!, () => {}, {
        requesterNotified: true,
        retirePendingDelivery: receipt === "lost",
      });
      if (receipt === "lost") {
        await expect(retiring).rejects.toMatchObject({ outcome: "committed" });
        await readbackEntered.promise;
      } else {
        await retiring;
      }
      release.resolve();
      if (receipt === "lost") {
        await expect(settling).rejects.toThrow();
      } else {
        expect(await settling).toBe(false);
      }
      const report = await readLatestSessionTranscriptReport(target, [
        "subagent-completion",
        "subagent-completion-notice",
      ]);
      expect(report).toMatchObject({ ok: true, value: undefined });
      if (receipt === "lost") {
        expect(currentRun(run.runId)?.delivery?.status).toBe("pending");
        releaseReadback.resolve();
        await fixture.settle();
        expect(await settleSubagentCompletionInHistory({ subagent: currentRun(run.runId)! })).toBe(
          false,
        );
        expect(
          await readLatestSessionTranscriptReport(target, [
            "subagent-completion",
            "subagent-completion-notice",
          ]),
        ).toMatchObject({ ok: true, value: undefined });
      } else {
        expect(storedAnnouncement(run.runId)?.delivery?.status).toBe("pending");
      }
    } finally {
      release.resolve();
      releaseReadback.resolve();
      await settling.catch(() => {});
      await fixture.settle();
    }
  },
);
