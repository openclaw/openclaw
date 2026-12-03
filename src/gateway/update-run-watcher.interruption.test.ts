import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { note } from "../../packages/terminal-core/src/note.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { INTERRUPTED_UPDATE_SETTLE_TIMEOUT_MS } from "../cli/daemon-cli/restart-health.constants.js";
import { noteStaleUpdateRuns } from "../commands/doctor-update-run.js";
import { createGatewayUpdateLifecycle } from "../infra/update-check-lifecycle.js";
import type { InterruptedUpdateSettlement } from "../infra/update-run-interruption-contract.js";
import { persistInterruptedUpdateObservation } from "../infra/update-run-interruption-store.js";
import { readInterruptedUpdateCandidateAsync } from "../infra/update-run-interruption-worker.js";
import { reconcileInterruptedUpdateRuns } from "../infra/update-run-interruption.js";
import {
  createUpdateRun,
  finishUpdateRun,
  getUpdateRun,
  listUpdateRunsAsync,
  recordUpdateRunPhase,
  recordUpdateRunRepairAttempt,
  recordUpdateRunStep,
  recordUpdateRunVerification,
} from "../infra/update-run-ledger.js";
import { readInterruptedUpdateCandidate } from "../infra/update-run-read.kernel.js";
import { reconcileUpdateRunsInNativeKernelForTest } from "../infra/update-run-reconciliation.test-support.js";
import { CommandProcessCleanupError } from "../process/exec-result.js";
import { retainCommandProcessCleanup } from "../process/exec-spawn.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
  reconcileOpenClawStateSchemaPublication,
} from "../state/openclaw-state-db.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { notifyUpdateRunPhase } from "./update-run-notice.runtime.js";
import { startUpdateRunWatcher, wakeUpdateRunWatcher } from "./update-run-watcher.js";

const observation = vi.hoisted(() => ({
  installedBuild: "candidate-build",
  servingBuild: "candidate-build",
  driver: "dead" as "dead" | "alive" | "unknown",
  previousDriver: "dead" as "dead" | "alive",
  context: vi.fn(),
  http: vi.fn(),
  settle: vi.fn(),
}));
// Keep the real ledger kernels; worker transport has separate boundary coverage.
vi.mock("../state/openclaw-state-schema-publication.async.js", async (original) => ({
  ...(await original<typeof import("../state/openclaw-state-schema-publication.async.js")>()),
  reconcileOpenClawStateSchemaPublicationAsync: async (
    ...args: Parameters<typeof reconcileOpenClawStateSchemaPublication>
  ) => reconcileOpenClawStateSchemaPublication(...args),
}));
vi.mock("../infra/update-run-reconciliation.js", async (original) => ({
  ...(await original<typeof import("../infra/update-run-reconciliation.js")>()),
  reconcileAbandonedUpdateRunsAsync: async (
    ...args: Parameters<typeof reconcileUpdateRunsInNativeKernelForTest>
  ) => reconcileUpdateRunsInNativeKernelForTest(...args),
}));
vi.mock("../infra/update-run-interruption-worker.js", async () => {
  const { withExistingOpenClawStateDatabaseArtifactPreservingReadOnly } =
    await import("../state/openclaw-state-db-readonly.js");
  return {
    readInterruptedUpdateCandidateAsync: vi.fn(
      async (options: import("../infra/update-run-codec.js").UpdateRunLedgerOptions) =>
        withExistingOpenClawStateDatabaseArtifactPreservingReadOnly(
          ({ db }) => readInterruptedUpdateCandidate(db),
          options,
        ),
    ),
    persistInterruptedUpdateObservationAsync: async (
      context: OpenClawStateWorkerContext,
      input: InterruptedUpdateSettlement,
      signal?: AbortSignal,
    ) => {
      signal?.throwIfAborted();
      return persistInterruptedUpdateObservation(
        input,
        { path: context.admission.databasePath },
        () => signal?.throwIfAborted(),
      );
    },
  };
});
vi.mock("../infra/update-run-reader.js", async (original) => {
  const actual = await original<typeof import("../infra/update-run-reader.js")>();
  return {
    ...actual,
    getUpdateRunAsync: async (...args: Parameters<typeof actual.getUpdateRun>) =>
      actual.getUpdateRun(...args),
    listUpdateRunsAsync: vi.fn(async (...args: Parameters<typeof actual.listUpdateRuns>) =>
      actual.listUpdateRuns(...args),
    ),
  };
});
vi.mock("../infra/update-run-driver.js", async (original) => ({
  ...(await original<typeof import("../infra/update-run-driver.js")>()),
  inspectUpdateRunDriver: (driver: { pid: number }) =>
    driver.pid === 23457 ? observation.previousDriver : observation.driver,
}));
vi.mock("../infra/openclaw-root.js", async (original) => ({
  ...(await original<typeof import("../infra/openclaw-root.js")>()),
  resolveOpenClawPackageRoot: async () => "/synthetic/openclaw",
}));
vi.mock("../infra/package-json.js", () => ({ readPackageVersion: async () => "2026.9.4" }));
vi.mock("../infra/update-git-runtime.js", () => ({
  readBuiltGatewayBuildId: async () => observation.installedBuild,
}));

vi.mock("../cli/daemon-cli/restart-health-probe.js", () => ({
  resolveGatewayRestartProbeContext: observation.context,
  waitForGatewayHttpReadiness: observation.http,
}));
vi.mock("../cli/daemon-cli/restart-health.js", async (original) => ({
  ...(await original<typeof import("../cli/daemon-cli/restart-health.js")>()),
  waitForGatewayHealthyRestart: observation.settle,
}));
vi.mock("./update-run-notice.runtime.js", () => ({ notifyUpdateRunPhase: vi.fn() }));
vi.mock("../../packages/terminal-core/src/note.js", () => ({ note: vi.fn() }));

// Share cold health-module preparation across cases instead of charging the first watcher wait.
await import("../infra/update-run-interruption-health.js");

const dirs = useAutoCleanupTempDirTracker(afterEach);
let watcher: ReturnType<typeof startUpdateRunWatcher> | undefined;
let scheduler: ReturnType<typeof createTestGatewayScheduler>;
let lifecycle: ReturnType<typeof createGatewayUpdateLifecycle>;
const now = Date.parse("2026-09-18T22:00:00Z");
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  scheduler = createTestGatewayScheduler();
  lifecycle = createGatewayUpdateLifecycle(scheduler);
  vi.stubEnv("OPENCLAW_STATE_DIR", dirs.make("update-interruption-"));
  observation.installedBuild = "candidate-build";
  observation.servingBuild = "candidate-build";
  observation.driver = "dead";
  observation.previousDriver = "dead";
  observation.context.mockReset().mockResolvedValue({ config: { gateway: { port: 18789 } } });
  observation.http.mockReset().mockResolvedValue({ healthz: 200, readyz: 200 });
  observation.settle.mockReset().mockImplementation(async () => health());
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.mocked(note).mockClear();
});
function health() {
  return {
    healthy: true,
    runtime: { status: "running", pid: 12345 },
    gatewayVersion: "2026.9.4",
    gatewayBuildId: observation.servingBuild,
    gatewayBootId: "replacement-boot",
    staleGatewayPids: [],
  };
}
afterEach(async () => {
  await watcher?.stop();
  await lifecycle.stop();
  watcher = undefined;
  await scheduler.stop();
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it("recovers an acknowledged terminal notice hidden by newer update history", async () => {
  openOpenClawStateDatabase();
  const previous = createUpdateRun({ trigger: "cli" });
  recordUpdateRunStep(previous.runId, { step: "notice:ack", status: "completed" });
  finishUpdateRun(previous.runId, { status: "failed", reason: "candidate failed to start" });
  for (const delivered of [true, false]) {
    const recorded = createUpdateRun({ trigger: "cli" });
    recordUpdateRunStep(recorded.runId, { step: "notice:ack", status: "completed" });
    recordUpdateRunVerification(recorded.runId, { noticeDelivered: delivered });
    if (!delivered) {
      recordUpdateRunStep(recorded.runId, { step: "notice:finished", status: "skipped" });
    }
    finishUpdateRun(recorded.runId, { status: "succeeded" });
  }
  const newer = createUpdateRun({ trigger: "cli" });
  finishUpdateRun(newer.runId, { status: "failed", reason: "no-target" });
  vi.mocked(notifyUpdateRunPhase).mockReset().mockResolvedValue(undefined);
  const broadcast = vi.fn();
  watcher = startUpdateRunWatcher({ lifecycle, broadcast, log: { warn: vi.fn() } });
  await vi.waitFor(() => expect(notifyUpdateRunPhase).toHaveBeenCalledOnce());
  await watcher.stop();
  expect(notifyUpdateRunPhase).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ runId: previous.runId, status: "failed" }),
  );
  expect(broadcast).not.toHaveBeenCalledWith(
    "update.run.changed",
    expect.objectContaining({ runId: previous.runId }),
  );
});

it.each(["ready", "stopped"])("defers history until plugin attachment (%s)", async (outcome) => {
  const previous = createUpdateRun({ trigger: "cli" });
  recordUpdateRunStep(previous.runId, { step: "notice:ack", status: "completed" });
  finishUpdateRun(previous.runId, { status: "succeeded" });
  const active = createUpdateRun({ trigger: "cli" });
  recordUpdateRunPhase(active.runId, "activating");
  const attached = createDeferredCore();
  const broadcast = vi.fn();
  vi.mocked(notifyUpdateRunPhase).mockReset().mockResolvedValue(undefined);
  watcher = startUpdateRunWatcher({
    lifecycle,
    broadcast,
    log: { warn: vi.fn() },
    waitForNoticeRecovery: () => attached.promise,
  });
  await vi.waitFor(() =>
    expect(broadcast).toHaveBeenCalledWith(
      "update.run.changed",
      expect.objectContaining({ runId: active.runId }),
    ),
  );
  expect(notifyUpdateRunPhase).not.toHaveBeenCalled();
  if (outcome === "stopped") {
    await watcher.stop();
    expect(notifyUpdateRunPhase).not.toHaveBeenCalled();
  } else {
    attached.resolve();
    // Both notice chains can start a lazy import when the attachment gate opens.
    await vi.dynamicImportSettled();
    await vi.waitFor(() => expect(notifyUpdateRunPhase).toHaveBeenCalledTimes(2));
    expect(notifyUpdateRunPhase).toHaveBeenCalledWith(
      expect.objectContaining({ runId: previous.runId }),
    );
    expect(notifyUpdateRunPhase).toHaveBeenCalledWith(
      expect.objectContaining({ runId: active.runId, phase: "activating" }),
    );
  }
});

it("does not retry a rejected plugin-attachment barrier", async () => {
  const run = createUpdateRun({ trigger: "cli" });
  recordUpdateRunStep(run.runId, { step: "notice:ack", status: "completed" });
  finishUpdateRun(run.runId, { status: "succeeded" });
  const attached = createDeferredCore();
  const warn = vi.fn();
  vi.mocked(notifyUpdateRunPhase).mockReset().mockResolvedValue(undefined);
  watcher = startUpdateRunWatcher({
    lifecycle,
    broadcast: vi.fn(),
    log: { warn },
    waitForNoticeRecovery: () => attached.promise,
  });
  attached.reject(new Error("plugin attachment failed"));
  await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
  await vi.advanceTimersByTimeAsync(0);
  expect(warn).toHaveBeenCalledOnce();
  expect(notifyUpdateRunPhase).not.toHaveBeenCalled();
  await watcher.stop();
});

it("observes an active update while historical notice delivery is pending", async () => {
  openOpenClawStateDatabase();
  const previous = createUpdateRun({ trigger: "cli" });
  recordUpdateRunStep(previous.runId, { step: "notice:ack", status: "completed" });
  finishUpdateRun(previous.runId, { status: "succeeded" });
  const delivery = createDeferredCore();
  vi.mocked(notifyUpdateRunPhase).mockReset().mockReturnValue(delivery.promise);
  const broadcast = vi.fn();
  watcher = startUpdateRunWatcher({ lifecycle, broadcast, log: { warn: vi.fn() } });
  try {
    await vi.waitFor(() => expect(notifyUpdateRunPhase).toHaveBeenCalledOnce());
    const active = createUpdateRun({ trigger: "cli" });
    recordUpdateRunPhase(active.runId, "activating");
    wakeUpdateRunWatcher(active.runId);
    await vi.waitFor(() =>
      expect(broadcast).toHaveBeenCalledWith(
        "update.run.changed",
        expect.objectContaining({ runId: active.runId, status: "running" }),
      ),
    );
    await vi.waitFor(() =>
      expect(notifyUpdateRunPhase).toHaveBeenCalledWith(
        expect.objectContaining({ runId: active.runId, phase: "activating" }),
      ),
    );
  } finally {
    delivery.resolve();
  }
});

it("keeps an active completion behind its activation notice", async () => {
  openOpenClawStateDatabase();
  const run = createUpdateRun({ trigger: "cli" });
  recordUpdateRunStep(run.runId, { step: "notice:ack", status: "completed" });
  recordUpdateRunPhase(run.runId, "activating");
  const activation = createDeferredCore();
  vi.mocked(notifyUpdateRunPhase)
    .mockReset()
    .mockImplementation(async (current) => {
      if (current.phase === "activating") {
        await activation.promise;
      } else {
        recordUpdateRunVerification(current.runId, { noticeDelivered: true });
      }
    });
  const broadcast = vi.fn();
  watcher = startUpdateRunWatcher({ lifecycle, broadcast, log: { warn: vi.fn() } });
  try {
    await vi.waitFor(() =>
      expect(notifyUpdateRunPhase).toHaveBeenCalledWith(
        expect.objectContaining({ phase: "activating" }),
      ),
    );
    finishUpdateRun(run.runId, { status: "succeeded" });
    wakeUpdateRunWatcher(run.runId);
    await vi.waitFor(() =>
      expect(broadcast).toHaveBeenCalledWith(
        "update.run.changed",
        expect.objectContaining({ status: "succeeded" }),
      ),
    );
    expect(
      vi.mocked(notifyUpdateRunPhase).mock.calls.some(([current]) => current.phase === "finished"),
    ).toBe(false);
    activation.resolve();
    await vi.waitFor(() =>
      expect(notifyUpdateRunPhase).toHaveBeenCalledWith(
        expect.objectContaining({ phase: "finished" }),
      ),
    );
  } finally {
    activation.resolve();
  }
});

it("recovers a previous notice settled after startup when the current update ends", async () => {
  openOpenClawStateDatabase();
  vi.mocked(notifyUpdateRunPhase).mockReset().mockResolvedValue(undefined);
  const broadcast = vi.fn();
  const warn = vi.fn();
  vi.mocked(listUpdateRunsAsync).mockClear();
  watcher = startUpdateRunWatcher({ lifecycle, broadcast, log: { warn } });
  await vi.waitFor(() =>
    expect(listUpdateRunsAsync).toHaveBeenCalledWith({
      completedStep: "notice:ack",
      pendingNotice: true,
      limit: 1,
      before: undefined,
    }),
  );
  const previous = createUpdateRun({ trigger: "cli" });
  recordUpdateRunStep(previous.runId, { step: "notice:ack", status: "completed" });
  finishUpdateRun(previous.runId, { status: "succeeded" });
  const active = createUpdateRun({ trigger: "cli" });
  wakeUpdateRunWatcher(active.runId);
  await vi.waitFor(() =>
    expect(broadcast).toHaveBeenCalledWith(
      "update.run.changed",
      expect.objectContaining({ runId: active.runId, status: "running" }),
    ),
  );
  finishUpdateRun(active.runId, { status: "failed", reason: "no-target" });
  wakeUpdateRunWatcher(active.runId);
  try {
    await vi.waitFor(() =>
      expect(notifyUpdateRunPhase).toHaveBeenCalledWith(
        expect.objectContaining({ runId: previous.runId }),
      ),
    );
  } catch (cause) {
    throw new Error(
      JSON.stringify({ broadcasts: broadcast.mock.calls, warnings: warn.mock.calls }),
      { cause },
    );
  }
});

function interruptedRun({ receipt = true, managed = true } = {}) {
  const run = createUpdateRun({
    trigger: "cli",
    origin: { driver: { host: "synthetic-host", pid: 23456, startIdentity: "1" } },
    before: { version: "2026.9.4" },
    target: { kind: "package", tag: "/synthetic/candidate.tgz" },
  });
  if (receipt) {
    recordUpdateRunStep(run.runId, {
      step: "finalize:installed-candidate",
      status: "completed",
      detail: JSON.stringify({ version: "2026.9.4", buildId: "candidate-build" }),
      endedAtMs: now,
    });
  }
  recordUpdateRunStep(run.runId, { step: "post-update verification", status: "completed" });
  if (managed) {
    recordUpdateRunPhase(run.runId, "restarting");
  }
  recordUpdateRunPhase(run.runId, "verifying");
  vi.setSystemTime(now + 31 * 60_000);
  return run.runId;
}

it("settles a verified abandoned CLI run", async () => {
  const runId = interruptedRun();
  reconcileUpdateRunsInNativeKernelForTest();
  const published = createDeferredCore();
  const broadcast = vi.fn((event, payload) => {
    if (
      event === "update.run.changed" &&
      payload.runId === runId &&
      payload.status === "succeeded"
    ) {
      published.resolve();
    }
  });
  watcher = startUpdateRunWatcher({ lifecycle, broadcast, log: { warn: vi.fn() } });
  await published.promise;
  expect(getUpdateRun(runId)).toMatchObject({
    status: "succeeded",
    reason: null,
    after: { version: "2026.9.4", buildId: "candidate-build" },
    verification: { versionMatch: true, readyz: true, runningBuildId: "candidate-build" },
  });
  expect(broadcast).toHaveBeenCalledWith(
    "update.run.changed",
    expect.objectContaining({ runId, status: "succeeded" }),
  );
  expect(getUpdateRun(runId)?.steps).toContainEqual(
    expect.objectContaining({
      step: "reconcile:settle",
      detail: expect.stringContaining("settle check: settled"),
    }),
  );
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("settle check: settled"));
});

it.each([
  "installed",
  "serving",
  "alive",
  "unknown",
  "failure",
  "previous-driver",
  "identity-unavailable",
  "rollback",
  "recovery",
])("preserves interrupted evidence when %s does not permit settlement", async (boundary) => {
  const runId = interruptedRun();
  if (boundary === "installed") {
    observation.installedBuild = "another-build";
  }
  if (boundary === "serving") {
    observation.servingBuild = "another-build";
  }
  if (boundary === "alive" || boundary === "unknown") {
    observation.driver = boundary;
  }
  if (boundary === "failure") {
    finishUpdateRun(runId, { status: "failed", reason: "post-update-failed" });
  }
  if (boundary === "previous-driver") {
    recordUpdateRunPhase(runId, "verifying", {
      origin: {
        previousDrivers: [{ host: "synthetic-host", pid: 23457, startIdentity: "2" }],
      },
    });
    observation.previousDriver = "alive";
  }
  if (boundary === "identity-unavailable" || boundary === "rollback") {
    recordUpdateRunStep(runId, {
      step: boundary === "rollback" ? "package rollback" : "driver:identity-unavailable",
      status: "completed",
    });
  }
  if (boundary === "recovery") {
    openOpenClawStateDatabase()
      .db.prepare(
        "INSERT INTO config_machine_state(state_key,value_json,updated_at_ms) VALUES(?,?,?)",
      )
      .run(`update.recovery.${runId}`, "{}", now);
  }
  watcher = startUpdateRunWatcher({ lifecycle, broadcast: vi.fn(), log: { warn: vi.fn() } });
  await vi.advanceTimersByTimeAsync(0);
  await watcher.stop();
  expect(getUpdateRun(runId)?.status).not.toBe("succeeded");
});

it.each(["absent", "driver-revived", "newer-completed-run"])(
  "honors a pre-read candidate that is %s without reading another",
  async (candidateState) => {
    const runId = interruptedRun();
    const candidate = candidateState === "absent" ? undefined : getUpdateRun(runId);
    vi.mocked(readInterruptedUpdateCandidateAsync).mockClear();
    if (candidateState !== "absent") {
      observation.http.mockImplementationOnce(async () => {
        if (candidateState === "driver-revived") {
          observation.driver = "alive";
        } else {
          const newer = createUpdateRun({ trigger: "cli" });
          finishUpdateRun(newer.runId, { status: "succeeded" });
        }
        return { healthz: 200, readyz: 200 };
      });
    }
    expect(await reconcileInterruptedUpdateRuns({ candidate })).toEqual([]);
    expect(readInterruptedUpdateCandidateAsync).not.toHaveBeenCalled();
    const run = getUpdateRun(runId)!;
    expect(run.status).not.toBe("succeeded");
    expect(run.steps.some((step) => step.step === "reconcile:settle")).toBe(false);
    expect(console.warn).not.toHaveBeenCalled();
    if (candidateState === "absent") {
      expect(observation.settle).not.toHaveBeenCalled();
      expect(run.status).toBe("running");
    }
  },
);

it("cancels pending verification at watcher shutdown without publishing a late success", async () => {
  const runId = interruptedRun();
  const probe = createDeferredCore<ReturnType<typeof health>>();
  const started = createDeferredCore();
  observation.settle.mockImplementation(() => {
    started.resolve();
    return probe.promise;
  });
  const broadcast = vi.fn();
  watcher = startUpdateRunWatcher({ lifecycle, broadcast, log: { warn: vi.fn() } });
  await started.promise;
  let stopped = false;
  const stop = watcher.stop().then(() => {
    stopped = true;
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(true);
  } finally {
    probe.resolve(health());
    await stop;
  }
  await vi.advanceTimersByTimeAsync(0);
  expect(getUpdateRun(runId)?.status).toBe("running");
  expect(getUpdateRun(runId)?.steps.some((step) => step.step === "reconcile:settle")).toBe(false);
  expect(broadcast).not.toHaveBeenCalledWith(
    "update.run.changed",
    expect.objectContaining({ status: "succeeded" }),
  );
  expect(console.warn).not.toHaveBeenCalled();
});

it.each(["missing-receipt", "read-only", "settle", "repair", "acknowledgement"])(
  "Doctor respects interrupted-update evidence: %s",
  async (evidence) => {
    const runId = interruptedRun({ receipt: evidence !== "missing-receipt" });
    if (evidence === "repair") {
      recordUpdateRunRepairAttempt(runId, {
        attempt: 1,
        status: "succeeded",
        startedAtMs: Date.now(),
      });
    } else if (evidence === "acknowledgement") {
      recordUpdateRunStep(runId, { step: "reconcile:acknowledged", status: "completed" });
    }
    if (evidence === "repair" || evidence === "acknowledgement") {
      vi.setSystemTime(Date.now() + 31 * 60_000);
    }
    reconcileUpdateRunsInNativeKernelForTest();
    await noteStaleUpdateRuns(
      evidence === "read-only" || evidence === "settle"
        ? { migrateState: evidence === "settle" }
        : {},
    );
    expect(getUpdateRun(runId)?.status).toBe(evidence === "settle" ? "succeeded" : "failed");
    if (evidence === "settle") {
      expect(note).toHaveBeenCalledWith(
        expect.stringContaining("recorded succeeded"),
        "Update history",
      );
    } else if (evidence === "missing-receipt") {
      expect(note).toHaveBeenCalledWith(expect.stringContaining(runId), "Update history");
      expect(note).toHaveBeenCalledWith(
        expect.stringContaining("target build was not recorded"),
        "Update history",
      );
      expect(getUpdateRun(runId)?.reason).toBe("abandoned");
      expect(observation.settle).not.toHaveBeenCalled();
    } else {
      expect(observation.settle).not.toHaveBeenCalled();
      if (evidence === "repair" || evidence === "acknowledgement") {
        expect(getUpdateRun(runId)).toMatchObject({ status: "failed", reason: "abandoned" });
      }
    }
  },
);

it.each(["unverified", "timed-out"])(
  "retries a recorded %s probe when the gateway recovers",
  async (outcome) => {
    const runId = interruptedRun();
    const cleanupConfirmed = createDeferredCore();
    vi.mocked(console.warn).mockImplementation((message) => {
      if (String(message).includes("timed-out") && String(message).includes("will retry")) {
        cleanupConfirmed.resolve();
      }
    });
    observation.settle.mockImplementationOnce(async () => {
      if (outcome === "timed-out") {
        vi.advanceTimersByTime(INTERRUPTED_UPDATE_SETTLE_TIMEOUT_MS);
      }
      return { ...health(), healthy: false, waitOutcome: "timeout" };
    });
    expect(await reconcileInterruptedUpdateRuns()).toEqual([]);
    if (outcome === "timed-out") {
      await cleanupConfirmed.promise;
    }
    const pending = getUpdateRun(runId)!;
    const diagnostic = pending.steps.find((step) => step.step === "reconcile:settle");
    expect(diagnostic).toMatchObject({
      status: "completed",
      detail: expect.stringContaining(`settle check: ${outcome}`),
    });
    expect(pending.status).toBe("running");
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(diagnostic!.detail!));
    if (outcome === "timed-out") {
      expect(diagnostic?.detail).toContain(
        `after ${INTERRUPTED_UPDATE_SETTLE_TIMEOUT_MS} ms during health-wait`,
      );
    }

    expect(await reconcileInterruptedUpdateRuns()).toHaveLength(1);
    const recovered = getUpdateRun(runId)!;
    expect(recovered).toMatchObject({ status: "succeeded", verification: { versionMatch: true } });
    expect(recovered.steps.filter((step) => step.step === "reconcile:settle")).toEqual([
      expect.objectContaining({ detail: expect.stringContaining("settle check: settled") }),
    ]);
  },
);

it("does not renew abandonment activity after a recorded probe", async () => {
  const runId = interruptedRun();
  observation.settle.mockResolvedValue({ ...health(), healthy: false });
  await reconcileInterruptedUpdateRuns();
  const first = getUpdateRun(runId)!;
  const diagnostic = first.steps.find((step) => step.step === "reconcile:settle");
  expect(diagnostic).toBeDefined();
  vi.setSystemTime(Date.now() + 31 * 60_000);
  await reconcileInterruptedUpdateRuns();
  const second = getUpdateRun(runId)!;
  expect(second.updatedAtMs).toBe(first.updatedAtMs);
  expect(second.steps.filter((step) => step.step === "reconcile:settle")).toEqual([diagnostic]);
  expect(reconcileUpdateRunsInNativeKernelForTest()).toEqual([
    expect.objectContaining({ runId, status: "failed", reason: "abandoned" }),
  ]);
});

it("records an unmanaged skip when the restart step is skipped", async () => {
  const runId = interruptedRun({ managed: false });
  recordUpdateRunStep(runId, { step: "restarting", status: "skipped" });
  expect(await reconcileInterruptedUpdateRuns()).toEqual([]);
  const run = getUpdateRun(runId)!;
  expect(run.status).toBe("running");
  expect(run.steps.find((step) => step.step === "reconcile:settle")).toMatchObject({
    status: "completed",
    detail: expect.stringContaining("skipped-unmanaged after 0 ms during ownership"),
  });
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("skipped-unmanaged"));
  expect(observation.context).not.toHaveBeenCalled();
  expect(observation.settle).not.toHaveBeenCalled();
  expect(observation.http).not.toHaveBeenCalled();
});

it("records cleanup uncertainty instead of settling an interrupted update", async () => {
  const runId = interruptedRun();
  observation.settle.mockRejectedValue(new CommandProcessCleanupError());
  expect(await reconcileInterruptedUpdateRuns()).toEqual([]);
  const run = getUpdateRun(runId)!;
  expect(run.status).toBe("running");
  expect(run.steps.find((step) => step.step === "reconcile:settle")).toMatchObject({
    status: "failed",
    detail: expect.stringContaining("cleanup-unknown"),
  });
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("cleanup outcome unknown"));
  observation.settle.mockResolvedValue(health());
  expect(await reconcileInterruptedUpdateRuns()).toEqual([]);
  expect(observation.settle).toHaveBeenCalledTimes(1);
  expect(getUpdateRun(runId)?.status).toBe("running");
});

it.each(["uncertain", "forced"] as const)(
  "retains a deadline timeout and the later %s cleanup outcome",
  async (outcome) => {
    const runId = interruptedRun();
    const started = createDeferredCore();
    const cleanup = createDeferredCore<"uncertain" | "forced">();
    observation.settle.mockImplementationOnce(async () => {
      retainCommandProcessCleanup(cleanup.promise);
      started.resolve();
      return health();
    });
    let completed = false;
    const pending = reconcileInterruptedUpdateRuns().then((value) => {
      completed = true;
      return value;
    });
    await started.promise;
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(completed).toBe(false);
      await vi.advanceTimersByTimeAsync(INTERRUPTED_UPDATE_SETTLE_TIMEOUT_MS);
      expect(completed).toBe(true);
      expect(await pending).toEqual([]);
      const timedOut = getUpdateRun(runId)!;
      const diagnostic = timedOut.steps.find((step) => step.step === "reconcile:settle")!;
      expect(diagnostic).toMatchObject({ status: "failed" });
      expect(diagnostic.detail).toContain("Command cleanup is still pending");
      expect(diagnostic.detail).toContain(
        `timed-out after ${INTERRUPTED_UPDATE_SETTLE_TIMEOUT_MS} ms`,
      );
      expect(await reconcileInterruptedUpdateRuns()).toEqual([]);
      expect(observation.settle).toHaveBeenCalledTimes(1);
      cleanup.resolve(outcome);
      await vi.advanceTimersByTimeAsync(0);
      const recorded = getUpdateRun(runId)!;
      const terminal = recorded.steps.find((step) => step.step === "reconcile:settle")!;
      expect(recorded.updatedAtMs).toBe(timedOut.updatedAtMs);
      expect(terminal.endedAtMs).toBe(diagnostic.endedAtMs);
      expect(terminal.detail).toContain(
        `timed-out after ${INTERRUPTED_UPDATE_SETTLE_TIMEOUT_MS} ms`,
      );
      if (outcome === "uncertain") {
        expect(terminal.status).toBe("failed");
        expect(terminal.detail).toContain("cleanup-unknown");
        expect(console.warn).toHaveBeenCalledWith(
          expect.stringContaining("Command cleanup failed"),
        );
        expect(await reconcileInterruptedUpdateRuns()).toEqual([]);
        expect(getUpdateRun(runId)?.status).toBe("running");
      } else {
        expect(terminal.status).toBe("completed");
        expect(terminal.detail).not.toContain("cleanup outcome unknown");
        expect(await reconcileInterruptedUpdateRuns()).toHaveLength(1);
        expect(getUpdateRun(runId)?.status).toBe("succeeded");
      }
    } finally {
      cleanup.resolve("forced");
      await pending;
    }
  },
);
