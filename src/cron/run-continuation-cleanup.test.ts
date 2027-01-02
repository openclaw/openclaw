import fs from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import * as sessionDirs from "../agents/session-dirs.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import * as sessionAccessor from "../config/sessions/session-accessor.js";
import { loadSessionEntry, upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import * as childReads from "../config/sessions/session-entry-children-read.js";
import * as preparation from "../config/sessions/session-transcript-worker-resources.js";
import * as targets from "../config/sessions/targets-runtime.js";
import { settleQueuedSessionDelivery } from "../gateway/server-restart-sentinel.js";
import { REQUEST } from "../gateway/worker-environments/placement-dispatch-test-fixtures.js";
import { createWorkerSessionPlacementStore } from "../gateway/worker-environments/placement-store.js";
import { advancePlacementFixtureToActive } from "../gateway/worker-environments/placement-test-fixtures.js";
import { drainPendingSessionDelivery } from "../infra/session-delivery-queue-recovery.js";
import * as queue from "../infra/session-delivery-queue-storage.js";
import { SessionDeliveryDeadLetteredError } from "../infra/session-delivery-queue.records.js";
import { enqueueUnclaimedSessionDeliveryFixture } from "../infra/session-delivery-queue.test-helpers.js";
import * as lifecycle from "../sessions/session-controller.lifecycle.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withAgentDatabaseCloseFence } from "../state/openclaw-agent-db-resources.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { setCanonicalUserPreferences } from "../state/user-preferences.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { beginAgentDeletionJournal } from "../test-utils/agent-deletion-journal.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { removeCronRunContinuationSessionIfIdle as removeIdle } from "./run-continuation-cleanup.js";
import { withCronStoreInventory } from "./session-registry-maintenance.js";

const base = { agentId: "main", sessionKey: "agent:main:cron:queue-race" };
const exact = { ...base, sessionKey: `${base.sessionKey}:run:run-123` };
const payload = { kind: "systemEvent" as const, sessionKey: exact.sessionKey, text: "resume" };
type QueueContext = ReturnType<typeof captureOpenClawStateWorkerContext>;
const enqueue = async (context: QueueContext) =>
  (await queue.enqueueClaimedSessionDelivery(payload, 1_000, context)).id;

async function seedContinuation() {
  setRuntimeConfigSnapshot({});
  await upsertSessionEntryCore(base, { sessionId: "run-123", updatedAt: 1 });
  await upsertSessionEntryCore(exact, {
    ...loadSessionEntry(base)!,
    cronRunContinuation: { lifecycleRevision: "fixture", phase: "ready", basePersisted: true },
  });
  return captureOpenClawStateWorkerContext();
}

const withContinuation = (run: (context: QueueContext) => Promise<void>) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => run(await seedContinuation()));

it.each(["inventory", "children", "new child"] as const)(
  "finalizes an acknowledged delivery when cleanup defers: %s",
  (failure) =>
    withContinuation(async (context) => {
      const id = await enqueueUnclaimedSessionDeliveryFixture(
        {
          kind: "agentTurn",
          sessionKey: exact.sessionKey,
          message: "generated image ready",
          messageId: "cron-image",
          expectedMediaUrls: ["/tmp/synthetic-image.png"],
        },
        context,
      );
      const unavailable = new Error("store unavailable");
      const child = { agentId: "main", sessionKey: "agent:main:dashboard:late" };
      const remove = sessionAccessor.deleteSessionEntryLifecycle;
      const attempt =
        failure === "new child"
          ? vi
              .spyOn(sessionAccessor, "deleteSessionEntryLifecycle")
              .mockImplementationOnce(async (params) => {
                await upsertSessionEntryCore(child, {
                  sessionId: "late",
                  updatedAt: 1,
                  spawnedBy: exact.sessionKey,
                });
                return remove(params);
              })
          : failure === "inventory"
            ? vi
                .spyOn(targets, "resolveAllAgentSessionStoreTargetsAsync")
                .mockRejectedValueOnce(unavailable)
            : vi
                .spyOn(childReads, "listSessionChildEntriesReadOnly")
                .mockRejectedValueOnce(unavailable);
      const deliver = vi.fn(async () => {});
      await drainPendingSessionDelivery({
        id,
        queueContext: context,
        deliver,
        onSettled: settleQueuedSessionDelivery,
        logLabel: "test",
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      });
      expect(deliver).toHaveBeenCalledOnce();
      expect(attempt).toHaveBeenCalled();
      expect(await queue.loadPendingSessionDeliveries(context)).toEqual([]);
      expect(loadSessionEntry(exact)?.sessionId).toBe("run-123");
      if (failure === "new child") {
        expect(loadSessionEntry(child)?.spawnedBy).toBe(exact.sessionKey);
        await upsertSessionEntryCore(child, { archivedAt: Date.now() });
      }
      await removeIdle(exact.sessionKey, undefined, context);
      expect(loadSessionEntry(exact)).toBeUndefined();
    }),
);

it.each(["active", "requested during lookup"] as const)(
  "keeps normal cleanup for a worker placement: %s",
  (when) =>
    withContinuation(async (context) => {
      const child = { agentId: "main", sessionKey: "agent:main:dashboard:child" };
      await upsertSessionEntryCore(child, {
        sessionId: "child",
        updatedAt: 1,
        spawnedBy: exact.sessionKey,
      });
      const database = openOpenClawStateDatabase();
      const store = createWorkerSessionPlacementStore({ database });
      const request = { ...REQUEST, ...base, sessionId: "run-123" };
      if (when === "active") {
        await advancePlacementFixtureToActive(store, database, request);
      } else {
        const read = childReads.listSessionChildEntriesReadOnly;
        vi.spyOn(childReads, "listSessionChildEntriesReadOnly").mockImplementationOnce(
          async (...args) => {
            const result = await read(...args);
            await store.startDispatch(request);
            return result;
          },
        );
      }
      await removeIdle(exact.sessionKey, undefined, context);
      expect((await store.getAsync(request.sessionId))?.state).toBe(
        when === "active" ? "active" : "requested",
      );
      expect(loadSessionEntry(exact)).toBeUndefined();
      expect(loadSessionEntry(child)?.spawnedBy).toBe(exact.sessionKey);
    }),
);

it("reports deletion failures after ancestry checks succeed", () =>
  withContinuation(async (context) => {
    const failure = new Error("write failed");
    vi.spyOn(sessionAccessor, "deleteSessionEntryLifecycle").mockRejectedValueOnce(failure);
    await expect(removeIdle(exact.sessionKey, undefined, context)).rejects.toBe(failure);
    expect(loadSessionEntry(exact)?.sessionId).toBe("run-123");
  }));

it("does not treat a denied agents directory as an empty child inventory", () =>
  withContinuation(async (context) => {
    const dirs = vi
      .spyOn(preparation, "prepareSessionStoreCandidatesInWorker")
      .mockImplementationOnce(() => {
        throw Object.assign(new Error("access denied"), { code: "EACCES" });
      });
    await removeIdle(exact.sessionKey, undefined, context);
    expect(dirs).toHaveBeenCalled();
    expect(loadSessionEntry(exact)?.sessionId).toBe("run-123");
  }));

it("settles a childless run without enumerating agent directories on the host", () =>
  withContinuation(async (context) => {
    const dirs = vi.spyOn(sessionDirs, "resolveAgentSessionDirsFromAgentsDirSync");
    await removeIdle(exact.sessionKey, undefined, context);
    expect(dirs).not.toHaveBeenCalled();
    expect(loadSessionEntry(exact)).toBeUndefined();
  }));

it("classifies both owners of a custom store without synchronous filesystem reads", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const store = state.statePath("custom/shared.json");
    const cfg = { session: { store }, agents: { entries: { main: {}, research: {} } } };
    setRuntimeConfigSnapshot(cfg, cfg);
    for (const agentId of ["main", "research"]) {
      await upsertSessionEntryCore(
        { agentId, sessionKey: `agent:${agentId}:dashboard:open`, storePath: store },
        { sessionId: agentId, updatedAt: 1 },
      );
    }
    const stats = vi.spyOn(fs, "lstatSync");
    const dirs = vi.spyOn(fs, "readdirSync");
    const owners = await withCronStoreInventory(
      { cfg, env: state.env, requireComplete: true },
      async ({ eligibleTargets }) => eligibleTargets.map((t) => t.agentId).toSorted(),
    );
    expect(owners).toEqual(["main", "research"]);
    expect(stats).not.toHaveBeenCalled();
    expect(dirs).not.toHaveBeenCalled();
  }));

it("cleans a childless run without host discovery while a deleted agent closes", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const context = await seedContinuation();
    beginAgentDeletionJournal({
      agentId: "detaching",
      operationId: "detach-op",
      agentDir: state.agentDir("detaching"),
      workspaceDir: state.path("detaching-workspace"),
      sessionsDir: state.sessionsDir("detaching"),
      deleteFiles: false,
    });
    const dirs = vi.spyOn(sessionDirs, "resolveAgentSessionDirsFromAgentsDirSync");
    await withAgentDatabaseCloseFence(
      { agentId: "detaching", path: resolveOpenClawAgentSqlitePath({ agentId: "detaching" }) },
      () => removeIdle(exact.sessionKey, undefined, context),
    );
    expect(dirs).not.toHaveBeenCalled();
    expect(loadSessionEntry(exact)).toBeUndefined();
  }));

it("defers idle deletion while a possible child store is closing", () =>
  withContinuation(async (context) => {
    setRuntimeConfigSnapshot({ agents: { entries: { main: {}, research: {} } } });
    await withAgentDatabaseCloseFence({ agentId: "research" }, () =>
      removeIdle(exact.sessionKey, undefined, context),
    );
    expect(loadSessionEntry(exact)?.sessionId).toBe("run-123");
    await removeIdle(exact.sessionKey, undefined, context);
    expect(loadSessionEntry(exact)).toBeUndefined();
  }));

it("keeps the exact run while an open child still refers to it after settlement", () =>
  withContinuation(async (context) => {
    setRuntimeConfigSnapshot({ agents: { entries: { main: {}, research: {} } } });
    const child = { agentId: "research", sessionKey: "agent:research:dashboard:worker" };
    await upsertSessionEntryCore(child, {
      sessionId: "worker",
      updatedAt: 1,
      spawnedBy: exact.sessionKey,
    });
    await removeIdle(exact.sessionKey, undefined, context);
    expect(loadSessionEntry(exact)?.sessionId).toBe("run-123");
    await upsertSessionEntryCore(child, { archivedAt: Date.now() });
    await removeIdle(exact.sessionKey, undefined, context);
    expect(loadSessionEntry(exact)).toBeUndefined();
  }));

it("does not grant a private navigation reference authority over exact continuation cleanup", () =>
  withContinuation(async (context) => {
    const profile = ensureProfileForEmail("continuation@pins.test");
    expect(
      (
        await setCanonicalUserPreferences(profile.id, {
          "ui.railShortcuts": [`session:${exact.sessionKey}`],
        })
      )?.ok,
    ).toBe(true);
    await removeIdle(exact.sessionKey, undefined, context);
    expect(loadSessionEntry(exact)).toBeUndefined();
    expect(loadSessionEntry(base)?.sessionId).toBe("run-123");
  }));

function pauseAdmission() {
  const entered = createDeferredCore();
  const resume = createDeferredCore();
  const begin = lifecycle.beginSessionEffect;
  vi.spyOn(lifecycle, "beginSessionEffect").mockImplementationOnce(async (params) => {
    const lease = await begin(params);
    entered.resolve();
    await resume.promise;
    return lease;
  });
  return { entered: entered.promise, resume: () => resume.resolve() };
}

afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
});

it.each([false, true])(
  "retains the alias through claimed admission until its own delivery settles (pinned=%s)",
  async (retained) => {
    await withContinuation(async (context) => {
      const admission = pauseAdmission();
      const enqueueing = enqueue(context);
      try {
        await admission.entered;
        await removeIdle(exact.sessionKey, undefined, context);
        expect(loadSessionEntry(exact)?.sessionId).toBe("run-123");
      } finally {
        admission.resume();
        await enqueueing;
      }
      expect(await queue.loadPendingSessionDeliveries(context)).toMatchObject([
        { id: await enqueueing, sessionKey: exact.sessionKey },
      ]);
      await upsertSessionEntryCore(exact, { pinnedAt: retained ? 0 : undefined });
      await removeIdle(exact.sessionKey, undefined, context);
      expect(loadSessionEntry(exact)?.sessionId).toBe("run-123");
      await removeIdle(exact.sessionKey, await enqueueing, context);
      expect(loadSessionEntry(exact)?.sessionId).toBe(retained ? "run-123" : undefined);
      expect(loadSessionEntry(base)?.sessionId).toBe("run-123");
    });
  },
);

it("refuses a claimed enqueue that loses to continuation cleanup", async () => {
  await withContinuation(async (context) => {
    const snapshotRead = createDeferredCore();
    const resumeCleanup = createDeferredCore();
    const reserved = createDeferredCore();
    const readPending = queue.loadPendingSessionDeliveries;
    vi.spyOn(queue, "loadPendingSessionDeliveries").mockImplementationOnce(async (owner) => {
      const pending = await readPending(owner);
      snapshotRead.resolve();
      await resumeCleanup.promise;
      return pending;
    });
    const cleaning = removeIdle(exact.sessionKey, undefined, context);
    await snapshotRead.promise;
    const begin = lifecycle.beginSessionEffect;
    vi.spyOn(lifecycle, "beginSessionEffect").mockImplementationOnce((params) => {
      const pending = begin(params);
      reserved.resolve();
      return pending;
    });
    const enqueueing = enqueue(context);
    const refused = expect(enqueueing).rejects.toBeInstanceOf(SessionDeliveryDeadLetteredError);
    try {
      await reserved.promise;
    } finally {
      resumeCleanup.resolve();
      await Promise.all([cleaning, refused]);
    }
    expect(loadSessionEntry(exact)).toBeUndefined();
    expect(loadSessionEntry(base)?.sessionId).toBe("run-123");
    expect(await readPending(context)).toEqual([]);
  });
});
