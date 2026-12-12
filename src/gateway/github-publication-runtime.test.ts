import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../infra/database-engine/mixed-agent.conformance.test-support.js";
import * as hostMemory from "../infra/host-memory.js";
import { githubPublicationReceipts } from "../state/github-publication-receipts.js";
import { repositoryRow } from "../state/github-publication.worker.test-support.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { projectGitHubPublicationResult } from "./github-publication-receipt.js";
import * as publicationStore from "./github-publication-store-async.js";
import {
  claimGitHubPublicationExecutionFixture,
  createGitHubPublicationExecutionStoreFixture,
  insertRepositoryGitHubPublicationFixture,
  readRepositoryGitHubPublicationFixture,
} from "./github-publication-store.test-support.js";
import {
  createTestGitHubPublicationRuntime,
  githubPublicationTestMocks,
  installGitHubPublicationTestHarness,
  seedLocalPublication,
  persistPublicationTestSession,
  publicationTranscriptMessages,
} from "./github-publication.test-support.js";
import {
  insertSharedWorktreeReceipt,
  sharedPublicationSession,
} from "./github-shared-publication.test-support.js";
import { createWorkerSessionPlacementStore } from "./worker-environments/placement-store.js";

async function recoveryCoordinator(
  placements: ReturnType<typeof createWorkerSessionPlacementStore>,
  processRequest: (id: string) => Promise<void>,
) {
  const { createGitHubPublicationCoordinatorMethods } =
    await import("./github-publication-coordinator-methods.js");
  return createGitHubPublicationCoordinatorMethods({
    placements,
    assertCurrent: vi.fn(),
    requestForClaimV2: vi.fn(),
    recordRequestingRun: vi.fn(),
    signal: new AbortController().signal,
    getCommittedRuntimeConfig: () => ({}),
    processRow: async (row) => {
      await processRequest(row.request_id);
      return projectGitHubPublicationResult(row);
    },
  });
}

function createRecoveryRuntime(
  warn = vi.fn(),
  placements = withEngineStoreAdmission(() =>
    createWorkerSessionPlacementStore({ database: openOpenClawStateDatabase() }),
  ),
) {
  return createTestGitHubPublicationRuntime({
    placements,
    loadSessionRuntime: async () => {
      throw new Error("transcript reporting unavailable");
    },
    warn,
  });
}

function createRuntime() {
  const runtime = createRecoveryRuntime();
  const recovery = vi.spyOn(runtime.coordinator, "deferOrphanedRequestsAsync").mockResolvedValue();
  vi.spyOn(runtime.coordinator, "resumeSessionRequests").mockResolvedValue();
  const reports = vi.spyOn(runtime.coordinator, "listUnreportedResultsAsync").mockResolvedValue([]);
  return { runtime, recovery, reports };
}

function installPublicationRecoveryTests(engine: "sqlite" | "postgres") {
  useMixedAgentPair(engine, engine);
  installGitHubPublicationTestHarness();
  beforeEach(() => {
    vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
  });
  afterEach(() => vi.restoreAllMocks());

  it("reports a later worktree on scheduled ticks and drains stalled recovery on close", async () => {
    const { createGatewaySchedulerClock, createTestGatewayScheduler } =
      await import("../test-utils/gateway-scheduler-clock.js");
    const clock = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(clock.clock);
    const placements = withEngineStoreAdmission(() => {
      for (const [i, id] of ["a1", "a2", "f1"].entries()) {
        const tree = id.charAt(0);
        insertSharedWorktreeReceipt(id, {
          session: {
            ...sharedPublicationSession,
            sessionId: tree,
            sessionKey: `agent:main:${tree}`,
          },
          worktreeId: tree,
          createdAtMs: 100 + i,
        });
      }
      return createWorkerSessionPlacementStore({ database: openOpenClawStateDatabase() });
    });
    const gate = Promise.withResolvers<void>();
    const exclude = placements.withWorkspaceExclusion;
    const calls = vi
      .spyOn(placements, "withWorkspaceExclusion")
      .mockImplementation(async (id, run) => {
        if (id === "f") {
          throw new Error("reservation unavailable");
        }
        if (id === "a") {
          await gate.promise;
          throw new Error("stalled reservation");
        }
        return exclude(id, run);
      });
    const { scheduleGitHubPublicationRecovery } = await import("./server-lifetime-sidecars.js");
    const { loadTranscriptEvents } = await import("../config/sessions/session-accessor.js");
    const session = await persistPublicationTestSession();
    const warn = vi.fn();
    const failures = () =>
      warn.mock.calls.filter(([message]) => message.includes("Publication f1:"));
    const runtime = createTestGitHubPublicationRuntime({
      placements,
      warn,
      loadSessionRuntime: async () => ({
        resolveCanonicalSessionEntryFromStoreKeys: (await import("./session-utils.js"))
          .resolveCanonicalSessionEntryFromStoreKeys,
        resolveGatewaySessionStoreTargetInWorker: (await import("./session-utils-store-worker.js"))
          .resolveGatewaySessionStoreTargetInWorker,
      }),
    });
    const reports = vi.spyOn(runtime.coordinator, "listUnreportedResultsAsync");
    const sidecar = scheduleGitHubPublicationRecovery(scheduler, runtime, vi.fn());
    const first = clock.wake();
    try {
      await vi.waitFor(() => expect(failures()).toHaveLength(1), { timeout: 5000 });
      expect(calls).toHaveBeenCalledTimes(2);
      withEngineStoreAdmission(() =>
        insertSharedWorktreeReceipt("b", {
          session: {
            ...sharedPublicationSession,
            lifecycleRevision: session.read().lifecycleRevision ?? null,
          },
        }),
      );
      await vi.waitFor(() => expect(scheduler.nextWakeAtMs).toBe(60_000));
      await clock.advanceBy(60_000);
      await vi.waitFor(
        async () =>
          expect(await runtime.coordinator.readAsync("b")).toMatchObject({ status: "published" }),
        { timeout: 5000 },
      );
      await clock.advanceBy(60_000);
      expect(reports).toHaveBeenCalledTimes(3);
      expect(
        publicationTranscriptMessages(await loadTranscriptEvents(sharedPublicationSession), "b"),
      ).toHaveLength(1);
      expect(await runtime.coordinator.listUnreportedResultsAsync()).toEqual([]);
      const closed = vi.fn();
      const closing = sidecar.stop().then(closed);
      await setImmediate();
      expect(closed).not.toHaveBeenCalled();
      gate.resolve();
      await closing;
      expect(scheduler.nextWakeAtMs).toBeNull();
      expect(calls.mock.calls.filter(([id]) => id !== "f").map(([id]) => id)).toEqual([
        "a",
        sharedPublicationSession.sessionId,
      ]);
      expect(calls.mock.calls.filter(([id]) => id === "f").length).toBeGreaterThan(1);
      expect(failures()).toHaveLength(1);
    } finally {
      gate.resolve();
      await first;
      await sidecar.stop();
      await scheduler.stop();
    }
  });

  it("recovers independent worktrees while preserving worktree order", async () => {
    const placements = withEngineStoreAdmission(() => {
      for (const [i, id] of ["a1", "a2", "b1", "c1", "d1", "d2"].entries()) {
        insertSharedWorktreeReceipt(id, {
          session: { ...sharedPublicationSession, sessionId: id },
          worktreeId: id.charAt(0),
          createdAtMs: 1000 + i,
        });
      }
      return createWorkerSessionPlacementStore({ database: openOpenClawStateDatabase() });
    });
    const gate = Promise.withResolvers<void>();
    // The old session still has an unsettled result on d. Its successor must wait too.
    vi.spyOn(placements, "listPendingWorkspaceResultsAsync").mockResolvedValue([
      {
        sessionId: "d1",
        environmentId: "worker",
        ownerEpoch: 1,
        placementGeneration: 1,
        claimId: "claim",
        runId: "run",
        gatewayInstanceId: "gateway",
        recoveryRequestedAtMs: null,
        workspaceAcceptedAtMs: null,
        stagedResultRef: null,
      },
    ]);
    const second = Promise.withResolvers<void>();
    const starts: string[] = [];
    const coordinator = await recoveryCoordinator(placements, async (id) => {
      starts.push(id);
      if (id === "a1") {
        await gate.promise;
      } else if (id === "b1") {
        await second.promise;
      }
    });
    const sweep = coordinator.resumeSessionRequests();
    try {
      await vi.waitFor(() => expect([...starts]).toEqual(["a1", "b1"]), { timeout: 5000 });
      await Promise.all(Array.from({ length: 10 }, () => coordinator.resumeSessionRequests()));
      expect(starts).toEqual(["a1", "b1"]);
      second.resolve();
      await vi.waitFor(() => expect([...starts]).toEqual(["a1", "b1", "c1"]));
    } finally {
      second.resolve();
      gate.resolve();
      await sweep;
    }
    expect(starts).toEqual(["a1", "b1", "c1", "a2"]);
  });

  it("keeps ownership when an older sweep reaches a worktree already draining", async () => {
    const placements = withEngineStoreAdmission(() =>
      createWorkerSessionPlacementStore({ database: openOpenClawStateDatabase() }),
    );
    const ids = ["a", "b", "c1", "d", "e", "c2"];
    const rows = withEngineStoreAdmission(() =>
      ids.map((id, i) =>
        insertSharedWorktreeReceipt(id, { worktreeId: id.charAt(0), createdAtMs: 1000 + i }),
      ),
    );
    vi.spyOn(publicationStore, "listSharedGitHubPublicationsAsync")
      .mockResolvedValueOnce(rows.slice(0, 1))
      .mockResolvedValueOnce(rows.slice(0, 3))
      .mockResolvedValueOnce(rows.slice(1))
      .mockResolvedValueOnce(rows.slice(3));
    const gates = new Map(ids.map((id) => [id, Promise.withResolvers<void>()]));
    const active = new Set<string>();
    const starts: string[] = [];
    const coordinator = await recoveryCoordinator(placements, async (id) => {
      starts.push(id);
      active.add(id);
      await gates.get(id)?.promise;
      active.delete(id);
    });
    const sweeps: Promise<void>[] = [];
    const start = async (id: string) => {
      sweeps.push(coordinator.resumeSessionRequests());
      await vi.waitFor(() => expect(active.has(id)).toBe(true), { timeout: 5000 });
    };
    try {
      await start("a");
      await start("b");
      gates.get("a")?.resolve();
      await sweeps[0];
      await start("c1");
      gates.get("b")?.resolve();
      await setImmediate();
      gates.get("c1")?.resolve();
      await sweeps[1];
      await start("d");
      expect([...active]).toEqual(["c2", "d"]);
      expect(starts).toEqual(["a", "b", "c1", "c2", "d"]);
    } finally {
      for (const gate of gates.values()) {
        gate.resolve();
      }
      await Promise.all(sweeps);
    }
    expect(starts).toEqual(["a", "b", "c1", "c2", "d", "e"]);
  });

  it("reads pending queues serially once during empty startup and still reads unreported results", async () => {
    const placements = withEngineStoreAdmission(() =>
      createWorkerSessionPlacementStore({ database: openOpenClawStateDatabase() }),
    );
    const pendingResults = vi.spyOn(placements, "listPendingWorkspaceResultsAsync");
    const runtime = createRecoveryRuntime(vi.fn(), placements);
    let activePendingReads = 0;
    let maxPendingReads = 0;
    const trackPendingRead = async <T>(read: () => Promise<T>) => {
      maxPendingReads = Math.max(maxPendingReads, ++activePendingReads);
      try {
        return await read();
      } finally {
        activePendingReads--;
      }
    };
    const listRepository = publicationStore.listRepositoryGitHubPublicationsAsync;
    const listShared = publicationStore.listSharedGitHubPublicationsAsync;
    const repositoryReads = vi
      .spyOn(publicationStore, "listRepositoryGitHubPublicationsAsync")
      .mockImplementation((input) =>
        input?.pending ? trackPendingRead(() => listRepository(input)) : listRepository(input),
      );
    const sharedReads = vi
      .spyOn(publicationStore, "listSharedGitHubPublicationsAsync")
      .mockImplementation((input) =>
        input?.pending ? trackPendingRead(() => listShared(input)) : listShared(input),
      );
    const defer = vi.spyOn(publicationStore, "deferGitHubPublicationRequestsAsync");
    await runtime.reconcilePublications();
    expect(maxPendingReads).toBe(1);
    expect(defer).not.toHaveBeenCalled();
    expect(pendingResults).not.toHaveBeenCalled();
    expect(repositoryReads.mock.calls.map(([input]) => input)).toEqual([
      { ownerProfileId: null, pending: true },
      { pending: false, unreported: true },
    ]);
    expect(sharedReads.mock.calls.map(([input]) => input)).toEqual([
      { pending: true },
      { pending: false, unreported: true },
    ]);
  });

  it.each(
    (["repository", "shared"] as const).flatMap((kind) =>
      (["load", "defer", "resume"] as const).flatMap((boundary) =>
        (["insert", "unknown"] as const).map((change) => [kind, boundary, change] as const),
      ),
    ),
  )("invalidates %s emptiness after %s receives %s", async (kind, boundary, change) => {
    let notify: Parameters<typeof githubPublicationReceipts.subscribeFacts>[0] = () => {
      throw new Error("runtime did not subscribe");
    };
    const subscribe = githubPublicationReceipts.subscribeFacts;
    vi.spyOn(githubPublicationReceipts, "subscribeFacts").mockImplementation((listener) => {
      notify = listener;
      return subscribe(listener);
    });
    const runtime = createRecoveryRuntime();
    let changed = false;
    const invalidate = () => {
      if (changed) {
        return;
      }
      changed = true;
      if (change === "insert") {
        if (kind === "shared") {
          withEngineStoreAdmission(() => insertSharedWorktreeReceipt("startup-insert"));
        } else {
          withEngineStoreAdmission(() =>
            insertRepositoryGitHubPublicationFixture(repositoryRow("startup-insert"), () => {}),
          );
        }
      } else {
        notify(
          {
            kind: "unknown",
            identity: captureOpenClawStateWorkerContext().admission.identity.key,
          },
          false,
        );
      }
    };
    const listRepository = publicationStore.listRepositoryGitHubPublicationsAsync;
    const repositoryReads = vi
      .spyOn(publicationStore, "listRepositoryGitHubPublicationsAsync")
      .mockImplementation(async (input) => {
        const rows = await listRepository(input);
        if (kind === "repository" && boundary === "load") {
          invalidate();
        }
        return rows;
      });
    const listShared = publicationStore.listSharedGitHubPublicationsAsync;
    const sharedReads = vi
      .spyOn(publicationStore, "listSharedGitHubPublicationsAsync")
      .mockImplementation(async (input) => {
        const rows = await listShared(input);
        if (kind === "shared" && boundary === "load" && input?.pending) {
          invalidate();
        }
        return rows;
      });
    const defer = runtime.coordinator.deferOrphanedRequestsAsync.bind(runtime.coordinator);
    vi.spyOn(runtime.coordinator, "deferOrphanedRequestsAsync").mockImplementation(
      async (...args) => {
        await defer(...args);
        if (boundary === "defer") {
          invalidate();
        }
      },
    );
    const resume = runtime.coordinator.resumeSessionRequests.bind(runtime.coordinator);
    vi.spyOn(runtime.coordinator, "resumeSessionRequests").mockImplementation(async (...args) => {
      if (boundary === "resume") {
        await Promise.resolve();
        invalidate();
      }
      return resume(...args);
    });

    await runtime.reconcilePublications();
    expect(changed).toBe(true);
    if (kind === "repository") {
      expect(repositoryReads).toHaveBeenCalledTimes(boundary === "load" ? 4 : 3);
    } else {
      expect(sharedReads.mock.calls.map(([input]) => input)).toEqual([
        { pending: true },
        { pending: true },
        { pending: false, unreported: true },
      ]);
    }
    if (change === "insert") {
      if (kind === "repository") {
        // The real recovery path retires the receipt whose synthetic workspace no longer exists.
        expect(
          withEngineStoreAdmission(() => readRepositoryGitHubPublicationFixture("startup-insert"))
            ?.status,
        ).toBe("failed");
      } else {
        // The sweep that observed the insert also publishes it.
        expect(await runtime.coordinator.readAsync("startup-insert")).toMatchObject({
          status: "published",
        });
      }
    } else {
      const reads = kind === "shared" ? sharedReads : repositoryReads;
      const previousReads = reads.mock.calls.length;
      await runtime.reconcilePublications();
      const pending =
        kind === "shared" ? { pending: true } : { ownerProfileId: null, pending: true };
      expect(reads.mock.calls.slice(previousReads).map(([input]) => input)).toEqual(
        boundary === "load" ? [pending] : [pending, { pending: false, unreported: true }],
      );
    }
  });

  it("defers publication scans under memory pressure and resumes pending work", async () => {
    const requestId = "memory-pressure-publication";
    withEngineStoreAdmission(() =>
      insertRepositoryGitHubPublicationFixture(repositoryRow(requestId), () => {}),
    );
    const runtime = createRecoveryRuntime();
    await runtime.ready;
    const lowMemory = vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(true);
    const shared = vi.spyOn(publicationStore, "listSharedGitHubPublicationsAsync");
    const repository = vi.spyOn(publicationStore, "listRepositoryGitHubPublicationsAsync");
    const transport = githubPublicationTestMocks().runCommand;
    const readStatus = () =>
      withEngineStoreAdmission(() => readRepositoryGitHubPublicationFixture(requestId))?.status;
    transport.mockClear();

    await runtime.reconcilePublications();
    await runtime.reconcilePublications();
    expect(shared).not.toHaveBeenCalled();
    expect(repository).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
    expect(readStatus()).toBe("requested");

    lowMemory.mockReturnValue(false);
    await runtime.reconcilePublications();
    expect(repository).toHaveBeenCalledTimes(4);
    // The normal recovery path settles the receipt whose synthetic workspace is absent.
    expect(readStatus()).toBe("failed");
  });

  it.each(["stop", "failure"] as const)(
    "does not carry an empty fact past an invocation ending in %s",
    async (ending) => {
      const runtime = createRecoveryRuntime();
      const reads = vi.spyOn(publicationStore, "listRepositoryGitHubPublicationsAsync");
      let stopped = false;
      const defer = runtime.coordinator.deferOrphanedRequestsAsync.bind(runtime.coordinator);
      vi.spyOn(runtime.coordinator, "deferOrphanedRequestsAsync").mockImplementationOnce(
        async (...args) => {
          await defer(...args);
          if (ending === "failure") {
            throw new Error("synthetic recovery failure");
          }
          stopped = true;
        },
      );
      await runtime.reconcilePublications(() => stopped);
      const previousReads = reads.mock.calls.length;
      await runtime.reconcilePublications();
      expect(reads).toHaveBeenCalledTimes(previousReads + 3);
    },
  );

  it("sleeps after an empty scan and follows committed inserts through reporting", async () => {
    const { runtime, recovery } = createRuntime();
    await runtime.reconcilePublications();
    await runtime.reconcilePublications();
    expect(recovery).toHaveBeenCalledTimes(1);

    withEngineStoreAdmission(() => insertSharedWorktreeReceipt("idle-recovery-request"));
    await runtime.reconcilePublications();
    await runtime.reconcilePublications();
    expect(recovery).toHaveBeenCalledTimes(3);

    const claimed = withEngineStoreAdmission(() =>
      claimGitHubPublicationExecutionFixture("idle-recovery-request", "instance"),
    );
    withEngineStoreAdmission(() =>
      createGitHubPublicationExecutionStoreFixture("instance").complete(claimed, {
        requestId: claimed.request_id,
        status: "failed",
        code: "unavailable",
        message: "Publication unavailable",
        nextAction: "Retry publication",
      }),
    );
    // Unreported terminal outcomes still need recovery even after execution ends.
    await runtime.reconcilePublications();
    await runtime.reconcilePublications();
    expect(recovery).toHaveBeenCalledTimes(5);

    await runtime.coordinator.markReportedAsync(claimed.request_id);
    await runtime.reconcilePublications();
    await runtime.reconcilePublications();
    expect(recovery).toHaveBeenCalledTimes(6);
  });

  it("loads pending requests from before the runtime subscribed", async () => {
    withEngineStoreAdmission(() =>
      runOpenClawStateWriteTransaction((database) =>
        seedLocalPublication(database, {
          requestId: "pending-before-runtime",
          status: "requested",
        }),
      ),
    );
    const { runtime, recovery } = createRuntime();
    await runtime.reconcilePublications();
    await runtime.reconcilePublications();
    expect(recovery).toHaveBeenCalledTimes(2);
  });

  it("retries an unreported startup result after transcript reporting fails", async () => {
    const { runtime, recovery, reports } = createRuntime();
    reports.mockResolvedValueOnce([
      {
        sessionId: "failed-report-session",
        sessionKey: "agent:main:failed-report",
        agentId: "main",
        result: {
          requestId: "failed-report-request",
          status: "failed",
          code: "unavailable",
          message: "Publication unavailable",
          nextAction: "Retry publication",
        },
      },
    ]);
    await runtime.reconcilePublications();
    await runtime.reconcilePublications();
    await runtime.reconcilePublications();
    expect(recovery).toHaveBeenCalledTimes(2);
  });
}

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !mixedAgentConnection)(
    `${engine} GitHub publication idle recovery`,
    () => installPublicationRecoveryTests(engine),
  );
}
