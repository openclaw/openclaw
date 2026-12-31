// oxfmt-ignore
import { runSubagentStateWorkerOperation as runWorker, useSubagentControlFixture } from "./subagent-control.test-support.js";
import fs from "node:fs/promises";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, beforeEach, expect, it, vi } from "vitest";
import { GatewayClientRequestTimeoutError } from "../../../../packages/gateway-client/src/request-error.js";
import { withinTest } from "../../../../test/helpers/promise.js";
import { getRuntimeConfig } from "../../../config/config.js";
import { setRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import * as sessionAccessor from "../../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import * as lifecycleDispatch from "../../../gateway/server-lifecycle-runtime-context.js";
import { GatewayTransportError } from "../../../gateway/transport-error.js";
import { getActiveGatewayRootWorkCount } from "../../../process/gateway-work-admission.js";
import * as sessionControllerQueries from "../../../sessions/session-controller.queries.js";
import { createDeferredCore as createDeferred } from "../../../shared/deferred.js";
import { closeOpenClawAgentDatabasesAsync } from "../../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../../../state/openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "../../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import * as stateWorker from "../../../state/openclaw-state-worker-store.js";
import { setTestEnvValue, withEnvAsync } from "../../../test-utils/env.js";
import { createEmbeddedRunHandle } from "../../embedded-agent-runner/runs.test-support.js";
import { isSubagentRegistryWriteCommand } from "../../subagent-test-fixtures.test-helpers.js";
import * as announceDelivery from "../announce/subagent-announce-delivery.runtime.js";
import * as announceOutput from "../announce/subagent-announce-output.js";
import {
  announcementFixture,
  completeRegistered,
  currentRun,
  holdAnnouncementCommand,
  installEndedHook,
  markExecutionComplete,
  registerSuccessor,
  storedAnnouncement,
  stubRequesterTurns,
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
import { markSubagentRunPausedAfterYield } from "./subagent-registry-run-pause.js";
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
vi.mock("./subagent-registry-helpers.js", { spy: true });
vi.mock("../../../plugins/hook-runner-global.js", { spy: true });

const fixture = useSubagentControlFixture();
const nativeResult = await vi.importActual<typeof import("../result.js")>("../result.js");
const { buildCompactAnnounceStatsLine: describeRun } = await vi.importActual<typeof announceOutput>(
  "../announce/subagent-announce-output.js",
);
let turns: ReturnType<typeof stubRequesterTurns>;
const turnTargets = () => turns.mock.calls.map(([, { sessionKey }]) => sessionKey);

beforeEach(() => {
  turns = stubRequesterTurns();
});

const registerCompletion = announcementFixture(fixture, true);

function removeChildSession(sessionKey: string) {
  return removeSubagentSessionEntry({ stateDir: fixture.stateDir, sessionKey, agentId: "main" });
}

function mockChildDeletion(onDelete?: () => void) {
  const gateway = fixture.gateway.getMockImplementation()!;
  fixture.gateway.mockImplementation(async (request) => {
    if (request.method !== "sessions.delete") {
      return gateway(request);
    }
    await request.prepareDispatchCurrent?.();
    request.assertDispatchCurrent?.();
    request.onDispatch?.();
    onDelete?.();
    return {};
  });
}

function mockRegistryReceipt(
  run: Pick<SubagentRunRecord, "runId">,
  receipt: "known" | "lost",
  matches: (entry: ReturnType<typeof rowToSubagentRunRecord>) => boolean,
): Parameters<typeof fixture.worker.mockImplementation>[0] {
  let lost = false;
  return (context, operation, options) =>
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
          (row) => row.run_id === run.runId && matches(rowToSubagentRunRecord(row)),
        ),
      () => {
        lost = true;
      },
    );
}

it.each(["keep", "delete"] as const)(
  "persists registered %s cleanup through the worker after its result has arrived",
  async (cleanup) => {
    const run = await registerCompletion(`ordinary-announce-${cleanup}`, { cleanup });
    fixture.announce.mockImplementation(nativeResult.deliverSubagentResult);
    const deletions: Array<SubagentRunRecord | undefined> = [];
    mockChildDeletion(() => {
      deletions.push(storedAnnouncement(run.runId));
    });
    completeRegistered(run);
    await fixture.settle();
    expect(turns).toHaveBeenCalledOnce();
    expect(turns.mock.calls[0]).toEqual([
      expect.stringContaining("Synthetic completed result."),
      expect.objectContaining({ sessionKey: "agent:main:main" }),
    ]);
    if (cleanup === "delete") {
      expect(deletions).toEqual([
        expect.objectContaining({
          deleteCleanupDispatchedAt: expect.any(Number),
          delivery: { status: "delivered", deliveredAt: expect.any(Number) },
        }),
      ]);
      expect(storedAnnouncement(run.runId)).toBeUndefined();
    } else {
      expect(deletions).toEqual([]);
      expect(storedAnnouncement(run.runId)).toMatchObject({
        cleanupHandled: true,
        cleanupCompletedAt: expect.any(Number),
        execution: { status: "terminal", outcome: { status: "ok" } },
        delivery: { status: "delivered", deliveredAt: expect.any(Number) },
      });
    }
  },
);

it("reports a run once after its last child, although a finished child's session is reused", async () => {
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
    fixture.announce.mockImplementation(nativeResult.deliverSubagentResult);
    registryState.clearSubagentRunsReadCacheForTest();
    await updateRun(child.runId, (entry) => {
      markSubagentRunPausedAfterYield({ entry });
    });
    completeRegistered(parent, "Waiting for my children.");
    await fixture.settle();
    const deferred = storedAnnouncement(parent.runId);
    expect(deferred).toMatchObject({
      cleanupHandled: false,
      wakeOnDescendantSettle: true,
      execution: { status: "terminal", outcome: { status: "ok" } },
      delivery: { status: "pending" },
    });
    expect(deferred?.cleanupCompletedAt).toBeUndefined();
    const resumed = { ...child, runId: "resumed-worker" };
    expect(await adoptPausedSubagentRunForFollowUp({ ...resumed, task: "finish" })).toBe(true);
    completeRegistered(resumed, "Original worker result");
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
    expect(turns).not.toHaveBeenCalled();
    fixture.capture.mockResolvedValue("Conclusion from both children.");
    completeRegistered(sibling);
    await fixture.settle();
    expect(turnTargets()).toEqual(["agent:main:main"]);
    const text = turns.mock.calls[0]?.[0];
    expect(text).toContain("Conclusion from both children.");
    expect(text).not.toContain("Waiting for my children.");
    expect(text).not.toContain("Unrelated answer");
    expect(storedAnnouncement(parent.runId)).toMatchObject({
      cleanupCompletedAt: expect.any(Number),
      delivery: { status: "delivered", deliveredAt: expect.any(Number) },
    });
    expect(storedAnnouncement(resumed.runId)?.cleanupCompletedAt).toBeTypeOf("number");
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
      const child = await registerCompletion("reviewed-child", {
        requesterSessionKey: parent.childSessionKey,
      });
      for (const [run, isPrivate] of [
        [parent, privateParent],
        [child, privateLeaf],
      ] as const) {
        if (isPrivate) {
          await updateRun(run.runId, (row) => {
            row.completionTarget = "parent";
          });
        }
      }
      const conclusion = "The middle reviewed the result and recommends shipping.";
      fixture.announce.mockImplementation(nativeResult.deliverSubagentResult);
      completeRegistered(parent, "Waiting for my child.");
      await fixture.settle();
      expect(storedAnnouncement(parent.runId)?.wakeOnDescendantSettle).toBe(true);
      expect(turns).not.toHaveBeenCalled();
      let finishingChild = child;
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
        finishingChild = { runId, childSessionKey: child.childSessionKey };
      }
      fixture.capture.mockResolvedValue(conclusion);
      completeRegistered(finishingChild, "Leaf data only.");
      await fixture.settle();
      expect(turnTargets()).toEqual([parent.childSessionKey, "agent:main:main"]);
      const [[leafText, leafOptions], [text, options]] = turns.mock.calls as [
        (typeof turns.mock.calls)[number],
        (typeof turns.mock.calls)[number],
      ];
      expect(leafText).toContain("Leaf data only.");
      expect(leafOptions.privateCompletion).toBe(privateLeaf || undefined);
      expect(text).toContain(conclusion);
      expect(text).not.toContain("Leaf data only.");
      expect(text).not.toContain("Waiting for my child.");
      expect(options.privateCompletion).toBe(privateParent || undefined);
    });
  },
);

it.for([
  "idle",
  "active child",
  "pending descendant",
  "canonical descendant",
  "retained descendant",
  "bare descendant",
  "late descendant",
  "expired descendant",
] as const)(
  "recovers a delivered announcement after its committed native receipt is unreadable (%s)",
  async (mode, { signal }) => {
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
    let descendant: Awaited<ReturnType<typeof registerCompletion>> | undefined;
    const busyChildChecked = createDeferred();
    const isActive = sessionControllerQueries.isSessionRunActive;
    using activity = vi.spyOn(sessionControllerQueries, "isSessionRunActive");
    activity.mockImplementation((sessionId) => {
      const active = isActive(sessionId);
      if (active && sessionId === `${run.runId}-session`) {
        busyChildChecked.resolve();
      }
      return active;
    });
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
    fixture.announce.mockImplementation(nativeResult.deliverSubagentResult);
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
      await withinTest(readbackEntered.promise, signal);
      expect(lost).toBe(true);
      expect(storedAnnouncement(run.runId)?.delivery?.status).toBe("delivered");
      expect(currentRun(run.runId)?.delivery?.status).toBe("pending");
      expect(currentRun(run.runId)?.cleanupHandled).toBe(true);
      expect(turns).toHaveBeenCalledOnce();
      expect(fixture.announce).toHaveBeenCalledOnce();
      expect(
        fixture.gateway.mock.calls.some(([request]) => request.method === "sessions.delete"),
      ).toBe(false);
      if (mode === "active child") {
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
        await withinTest(deletePrepared.promise, signal);
        descendant = await registerCompletion("late-pending-descendant", {
          requesterSessionKey: run.childSessionKey,
          expectsCompletionMessage: false,
        });
        releaseDelete.resolve();
      }
      if (mode !== "idle") {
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
      expect(storedAnnouncement(run.runId)).toBeUndefined();
      expect(deletions).toHaveLength(1);
      expect(deletions[0]?.params).toMatchObject({
        key: run.childSessionKey,
        deleteTranscript: true,
        expectedSessionId: expect.any(String),
        expectedLifecycleRevision: expect.any(String),
      });
      expect(deleteDispatchedAt).toBeTypeOf("number");
      expect(turns).toHaveBeenCalledOnce();
      expect(fixture.announce).toHaveBeenCalledOnce();
    } finally {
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
          await removeChildSession(run.childSessionKey);
        }
      }
      return {};
    });
    let replacedDatabase: { path: string; original: string } | undefined;
    let activeChild: ReturnType<typeof createEmbeddedRunHandle> | undefined;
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
      if (mode === "active child") {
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
      expect(storedAnnouncement(run.runId)).toBeUndefined();
    } finally {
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

it.for(["idle", "busy", "late child"] as const)(
  "withholds a result and finishes guarded cleanup when Stop retires it before it is sent (%s)",
  async (mode, { signal }) => {
    const run = await registerCompletion("stop-before-send", { cleanup: "delete" });
    fixture.announce.mockImplementation(nativeResult.deliverSubagentResult);
    const preparing = createDeferred();
    const releasePreparation = createDeferred();
    using stats = vi.spyOn(announceOutput, "buildCompactAnnounceStatsLine");
    stats.mockImplementation(async (...args) => {
      const result = await describeRun(...args);
      preparing.resolve();
      await releasePreparation.promise;
      return result;
    });
    let activeChild: ReturnType<typeof createEmbeddedRunHandle> | undefined;
    const attachChild = () => {
      activeChild = createEmbeddedRunHandle();
      attachActiveEmbeddedRun(`${run.runId}-session`, activeChild, run.childSessionKey);
    };
    const deletePrepared = createDeferred();
    let deletions = 0;
    const gateway = fixture.gateway.getMockImplementation()!;
    fixture.gateway.mockImplementation(async (request) => {
      if (request.method !== "sessions.delete") {
        return gateway(request);
      }
      await request.prepareDispatchCurrent?.();
      if (mode === "late child" && !activeChild) {
        attachChild();
        deletePrepared.resolve();
      }
      request.assertDispatchCurrent?.();
      request.onDispatch?.();
      deletions += 1;
      return {};
    });
    try {
      completeRegistered(run);
      await withinTest(preparing.promise, signal);
      expect(currentRun(run.runId)?.cleanupHandled).toBe(true);
      expect(
        await retireSubagentObligations(currentRun(run.runId)!, () => {}, { dropResult: true }),
      ).toBe(true);
      if (mode === "busy") {
        attachChild();
      }
      releasePreparation.resolve();
      if (mode === "late child") {
        await withinTest(deletePrepared.promise, signal);
      }
      await fixture.settle();
      expect.soft(turns).not.toHaveBeenCalled();
      if (activeChild) {
        expect(deletions).toBe(0);
        expect(currentRun(run.runId)).toBeDefined();
        expect(currentRun(run.runId)?.deleteCleanupDispatchedAt).toBeUndefined();
        await detachActiveEmbeddedRun(`${run.runId}-session`, activeChild, run.childSessionKey);
      }
      // The delete RPC returns before registry cleanup commits the removal.
      await vi.waitFor(() => expect(currentRun(run.runId)).toBeUndefined(), { timeout: 25_000 });
      await fixture.settle();
      expect(deletions).toBe(1);
      expect.soft(turns).not.toHaveBeenCalled();
    } finally {
      releasePreparation.resolve();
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
        await removeChildSession(run.childSessionKey);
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
    fixture.announce.mockImplementation(nativeResult.deliverSubagentResult);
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

it("retries native announcement cleanup after hosted deletion preparation times out", async ({
  signal,
}) => {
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
    await removeChildSession(run.childSessionKey);
    return {};
  });
  let preparations = 0;
  using binding = vi.spyOn(lifecycleDispatch, "bindGatewayLifecycleRequest");
  binding.mockImplementation((...args) => {
    const call = bind(...args);
    return <T>(request: Parameters<typeof call<T>>[0]) =>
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
  fixture.announce.mockImplementation(nativeResult.deliverSubagentResult);
  try {
    completeRegistered(run);
    await withinTest(failedPreparation.promise, signal);
    await withinTest(retryPreparation.promise, signal);
    expect(currentRun(run.runId)).toMatchObject({
      delivery: { status: "delivered" },
    });
    expect(currentRun(run.runId)?.cleanupCompletedAt).toBeUndefined();
    expect(turns).toHaveBeenCalledOnce();
    expect(
      fixture.gateway.mock.calls.filter(([request]) => request.method === "sessions.delete"),
    ).toHaveLength(0);
    releaseRetry.resolve();
    await vi.waitFor(() => expect(currentRun(run.runId)).toBeUndefined(), { timeout: 10_000 });
    await fixture.settle();
    expect(fixture.announce).toHaveBeenCalledOnce();
    expect(turns).toHaveBeenCalledOnce();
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
    markExecutionComplete(entry);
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
    await removeChildSession(run.childSessionKey);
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
        markExecutionComplete(entry);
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
      expect(turns).not.toHaveBeenCalled();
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
    return <T>(request: Parameters<typeof call<T>>[0]) =>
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
  using worker = vi.spyOn(stateWorker, "runOpenClawStateWorkerOperation");
  worker.mockImplementation(
    mockRegistryReceipt(run, "lost", (entry) => entry?.label === "pending guard readback"),
  );
  let deletions = 0;
  mockChildDeletion(() => {
    deletions += 1;
  });
  try {
    completeRegistered(run);
    await withinTest(dispatchPrepared.promise, signal);
    await expect(
      updateRun(run.runId, (entry) => {
        entry.label = "pending guard readback";
        entry.archiveAtMs = undefined;
      }),
    ).rejects.toMatchObject({ outcome: "committed" });
    await withinTest(readback.entered, signal);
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

it("keeps a stopped run's cleanup scheduled while its deletion marker awaits readback", async ({
  signal,
}) => {
  const source = captureOpenClawStateWorkerContext();
  const run = await registerCompletion("stopped-marker-readback", { cleanup: "delete" });
  await updateRun(run.runId, (entry) => {
    entry.archiveAtMs = undefined;
  });
  vi.spyOn(registryHelpers, "resolveAnnounceRetryDelayMs").mockReturnValue(60_000);
  fixture.announce.mockRejectedValue(new Error("undelivered"));
  using readback = holdRegistryReadback();
  using worker = vi.spyOn(stateWorker, "runOpenClawStateWorkerOperation");
  worker.mockImplementation(
    mockRegistryReceipt(run, "lost", (entry) => entry?.deleteCleanupDispatchedAt !== undefined),
  );
  let deletions = 0;
  mockChildDeletion(() => {
    deletions += 1;
  });
  try {
    completeRegistered(run);
    await vi.waitFor(() => expect(fixture.announce).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
    expect(currentRun(run.runId)?.delivery?.status).toBe("pending");
    const retryDelays = vi.spyOn(registryHelpers, "resolveAnnounceRetryDelayMs");
    retryDelays.mockReturnValue(5);
    expect(
      await retireSubagentObligations(currentRun(run.runId)!, () => {}, { dropResult: true }),
    ).toBe(true);
    await withinTest(readback.entered, signal);
    retryDelays.mockClear();
    await vi.waitFor(() => expect(retryDelays.mock.calls.length).toBeGreaterThanOrEqual(6));
    expect(currentRun(run.runId)?.cleanupCompletedAt).toBeUndefined();
    expect(deletions).toBe(0);
    readback.release();
    await withinTest(readback.finished, signal);
    await vi.waitFor(() =>
      expect(() =>
        registryPersistence.assertSubagentRegistryWriteOutcomeKnown([run.runId], source.admission),
      ).not.toThrow(),
    );
    await vi.waitFor(() => expect(currentRun(run.runId)).toBeUndefined(), { timeout: 10_000 });
    expect(deletions).toBe(1);
    expect(fixture.announce).toHaveBeenCalledOnce();
  } finally {
    readback.release();
    await fixture.settle();
    await restoreSubagentRunsFromDisk({ runs: subagentRuns });
  }
});

it.for(["known", "lost"] as const)(
  "finishes cleanup when Stop retires a waiting result (%s receipt)",
  async (receipt, { signal }) => {
    const run = await registerCompletion("waiting-stop-cleanup", { cleanup: "delete" });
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
      markExecutionComplete(entry);
      entry.delivery = { status: "pending" };
      entry.completion = { required: true, resultText: "retained result", capturedAt: Date.now() };
      entry.archiveAtMs = undefined;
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
    using worker = vi.spyOn(stateWorker, "runOpenClawStateWorkerOperation");
    worker.mockImplementation(
      mockRegistryReceipt(run, receipt, (entry) => entry?.delivery?.status === "not_required"),
    );
    try {
      const retirement = retireSubagentObligations(currentRun(run.runId)!, () => {}, {
        dropResult: true,
      });
      if (receipt === "lost") {
        await expect(retirement).rejects.toMatchObject({ outcome: "committed" });
        await withinTest(readbackEntered.promise, signal);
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
      expect(turns).not.toHaveBeenCalled();
    } finally {
      releaseReadback.resolve();
      await fixture.settle();
    }
  },
);

it.for([
  { priorMarker: false, requestDispatched: false, failure: "transport" },
  { priorMarker: true, requestDispatched: false, failure: "transport" },
  { priorMarker: false, requestDispatched: true, failure: "transport" },
  { priorMarker: false, requestDispatched: false, failure: "preparation" },
])(
  "keeps deletion intent only after uncertain dispatch (prior=$priorMarker, dispatched=$requestDispatched, failure=$failure)",
  async ({ priorMarker, requestDispatched, failure }, { signal }) => {
    const run = await announcementFixture(fixture, false)("failed-child-delete", {
      cleanup: "delete",
    });
    await updateRun(run.runId, (entry) => {
      markExecutionComplete(entry);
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
    await withinTest(attempted.promise, signal);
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

it.for([
  { priorMarker: false, finalGuard: false, receiptLost: false, incognito: false },
  { priorMarker: true, finalGuard: false, receiptLost: false, incognito: false },
  { priorMarker: false, finalGuard: true, receiptLost: false, incognito: false },
  { priorMarker: false, finalGuard: false, receiptLost: true, incognito: false },
  { priorMarker: false, finalGuard: false, receiptLost: true, incognito: true },
])(
  "preserves child yield after a pre-dispatch deletion deferral (prior marker=$priorMarker, final guard=$finalGuard, receipt lost=$receiptLost, incognito=$incognito)",
  async ({ priorMarker, finalGuard, receiptLost, incognito }, { signal }) => {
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
      markExecutionComplete(entry);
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
      return <T>(request: Parameters<typeof call<T>>[0]) => {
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
    const attachChild = () => {
      attachActiveEmbeddedRun(`${run.runId}-session`, active, run.childSessionKey, childStorePath);
      attached = true;
    };
    mockChildDeletion();
    try {
      if (priorMarker) {
        attachChild();
      }
      resumeSubagentRun(run.runId);
      if (readback) {
        await withinTest(readback.entered, signal);
        expect(lost).toBe(true);
        expect(
          fixture.gateway.mock.calls.some(([request]) => request.method === "sessions.delete"),
        ).toBe(false);
        attachChild();
        readback.release();
        await readback.finished;
      } else if (finalGuard) {
        await withinTest(dispatchPrepared.promise, signal);
        attachChild();
        releaseDispatch.resolve();
      } else if (!priorMarker) {
        await withinTest(ready.promise, signal);
        attachChild();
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
  fixture.announce.mockImplementation(nativeResult.deliverSubagentResult);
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
    await vi.waitFor(
      () => expect(storedAnnouncement(run.runId)?.cleanupCompletedAt).toBeTypeOf("number"),
      { timeout: 10_000 },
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
    expect(turns).toHaveBeenCalledOnce();
  } finally {
    stop();
  }
});

it.for(["current", "successor", "revoked", "source switched"] as const)(
  "records an ended hook only for the run that still owns it (%s)",
  async (change, { signal }) => {
    const run = await registerCompletion("held-ended-hook");
    const original = currentRun(run.runId)!;
    const source = captureOpenClawStateWorkerContext();
    const originalDatabase = openOpenClawStateDatabase({ path: source.admission.databasePath });
    const replacementDir = path.join(fixture.stateDir, "replacement-state");
    if (change === "source switched") {
      openOpenClawStateDatabase({
        path: path.join(replacementDir, path.basename(source.admission.databasePath)),
      });
    }
    fixture.announce.mockImplementation(nativeResult.deliverSubagentResult);
    const hookEntered = createDeferred();
    const releaseHook = createDeferred();
    const ended = vi.fn(async () => {
      hookEntered.resolve();
      await releaseHook.promise;
    });
    installEndedHook(ended);
    try {
      completeRegistered(run);
      await withinTest(hookEntered.promise, signal);
      expect(currentRun(run.runId)?.endedHookEmittedAt).toBeUndefined();
      await vi.waitFor(() =>
        expect(storedAnnouncement(run.runId, originalDatabase)?.cleanupCompletedAt).toBeTypeOf(
          "number",
        ),
      );
      let successor: SubagentRunRecord | undefined;
      if (change === "successor") {
        await registerSuccessor(original, "successor after observed hook");
        successor = currentRun(run.runId)!;
        expect(successor.generation).toBeGreaterThan(original.generation!);
      } else if (change === "revoked") {
        (await prepareSubagentSessionCleanupRevocation(run.childSessionKey))();
        expect(currentRun(run.runId)?.execution.suppressSessionEffects).toBe(true);
      } else if (change === "source switched") {
        setTestEnvValue("OPENCLAW_STATE_DIR", replacementDir);
      }
      releaseHook.resolve();
      await fixture.settle();
      const stored = storedAnnouncement(run.runId, originalDatabase);
      expect(ended).toHaveBeenCalledOnce();
      expect(turns).toHaveBeenCalledOnce();
      if (change === "current") {
        expect(stored?.endedHookEmittedAt).toBeTypeOf("number");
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
      releaseHook.resolve();
      await fixture.settle();
      setTestEnvValue("OPENCLAW_STATE_DIR", fixture.stateDir);
    }
  },
);
