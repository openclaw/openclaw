import { afterEach, assert, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { acknowledgeInternalToolResult } from "../../packages/agent-core/src/internal-hooks.js";
import { createDeferred, nextEventLoopTurn } from "../../test/helpers/promise.js";
import { shellCallReceipt } from "../config/sessions/transcript-shell-receipt.js";
import { captureExecRequestOwners, withExecRequestTurn } from "../infra/exec-request-context.js";
import * as logger from "../logger.js";
import {
  loadSupervisorLogRuntime,
  registerSandboxStop,
  stopReleasedProcesses,
} from "../process/supervisor/released-processes.js";
import { createProcessSupervisor } from "../process/supervisor/supervisor.js";
import { createStubChildAdapter } from "../process/supervisor/supervisor.test-support.js";
import type { ManagedRun, RunExit, SpawnInput } from "../process/supervisor/types.js";
import { createTestOperatorAuthority } from "./admitted-run-context.test-support.js";
import { captureExecRequestCancellation, drainAgentExecProcesses } from "./bash-process-control.js";
import { readBackgroundProcesses } from "./bash-process-observation.js";
import type { ProcessSession } from "./bash-process-registry.js";
import {
  acknowledgeNotifyOnExitFrom,
  addSession,
  appendOutput,
  deleteSession,
  getActiveBackgroundExecSessionCount,
  getFinishedSession,
  listRunningSessions,
  markBackgrounded,
  waitForExecScope,
} from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { runExecFixture } from "./bash-tools.exec-fixture.test-support.js";
import { buildExecExitOutcome, buildExecRuntimeErrorOutcome } from "./bash-tools.exec-output.js";
import { runExecProcess } from "./bash-tools.exec-runtime.js";
import { createRunExit, runtimeManagedRun } from "./bash-tools.exec-runtime.test-support.js";
import { settleExecProcessExit } from "./bash-tools.exec-settlement.js";
import { createProcessTool } from "./bash-tools.process.js";
import { createEnteredGate } from "./entered-gate.test-support.js";
import { createAgentCleanupScope } from "./run-cleanup-timeout.js";
import type { SandboxBackendHandle } from "./sandbox/backend-handle.types.js";
import { createContainerProcessCleanup, sandboxSurvivors } from "./sandbox/process-survivors.js";
import { bindShellProcess } from "./shell-call-receipt.js";
import {
  getGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "./tools/gateway-caller-context.js";
// mock-isolation: Process lifecycle tests use synthetic destinations; durable notification behavior has its own owner suite.
vi.mock("../config/sessions/session-accessor.sqlite-entry.js", () => ({
  patchSessionEntryCore: async () => null,
}));
const wakeMock = vi.hoisted(() => vi.fn());
const enqueueSystemEventWithReceiptMock = vi.hoisted(() => vi.fn());
const createChildAdapter = vi.hoisted(() => vi.fn());
// mock-isolation: Drive the real supervisor's shutdown without starting a child process.
vi.mock("../process/supervisor/adapters/child.js", () => ({ createChildAdapter }));
const supervisorMock = vi.hoisted(() => ({ spawn: vi.fn() }));
// mock-isolation: Control completion receipts while testing process cancellation and cleanup.
vi.mock("../auto-reply/reply/session-event-handoff.js", () => ({
  captureSessionEventTargetForHost: async (agentId: string, sessionKey: string) => ({
    agentId,
    sessionKey,
    sessionId: sessionKey,
    storePath: "/synthetic/sessions.json",
    generation: "test",
  }),
}));
// mock-isolation: Process tests check that a result is handed over once, not how its chat is woken.
vi.mock("../sessions/wake.js", () => ({ wakeForOwed: wakeMock }));
// mock-isolation: Owed-result storage has its own owner suite; these destinations have no store.
vi.mock("../sessions/owed.js", () => ({
  owe: async () => {},
  readPendingOwed: async () => undefined,
  withhold: async () => {},
}));
vi.mock(import("../infra/system-events.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  enqueueSystemEventWithReceipt: enqueueSystemEventWithReceiptMock,
}));
vi.mock("../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => supervisorMock,
}));

beforeEach(() => {
  resetProcessRegistryForTests();
  wakeMock.mockReset();
  enqueueSystemEventWithReceiptMock.mockReset();
  enqueueSystemEventWithReceiptMock.mockReturnValue(vi.fn(() => true));
  supervisorMock.spawn.mockReset();
});
afterEach(resetProcessRegistryForTests);

function runTestExecProcess(params: Partial<Parameters<typeof runExecProcess>[0]>) {
  return runExecFixture({ command: "sandbox-fixture", ...params });
}

function queueRun(
  wait: (() => Promise<RunExit>) | undefined,
  output = "",
  overrides: Partial<ManagedRun> | ((input: SpawnInput) => Partial<ManagedRun>) = {},
) {
  supervisorMock.spawn.mockImplementationOnce(async (input: SpawnInput) => ({
    ...runtimeManagedRun(input, output),
    ...(wait ? { wait } : {}),
    ...(typeof overrides === "function" ? overrides(input) : overrides),
  }));
}

it.each([0, 7, 126, 127])(
  "records the bound background exit %s after finalization and before releasing its waiter",
  async (exitCode) => {
    const exit = createDeferred<RunExit>();
    const taskEntered = createDeferred();
    const taskReleased = createDeferred();
    const recording = createDeferred();
    const recorded = createDeferred();
    const observed: string[] = [];
    queueRun(() => exit.promise, "retained output");
    const run = await runTestExecProcess({
      scopeKey: "receipt-finalization",
      onSettledBeforeNotify: async () => {
        taskEntered.resolve();
        await taskReleased.promise;
        observed.push("finalized");
      },
    });
    const recordDeferredOutcome = vi.fn(async () => {
      observed.push("record");
      recording.resolve();
      await recorded.promise;
    });
    bindShellProcess(
      run.session,
      { ...shellCallReceipt("owner", "command"), recordDeferredOutcome },
      { recordBackgroundExit: true },
    );
    markBackgrounded(run.session);
    const joined = waitForExecScope("receipt-finalization").then(() => observed.push("released"));
    try {
      expect(recordDeferredOutcome).not.toHaveBeenCalled();
      exit.resolve(createRunExit({ exitCode }));
      await taskEntered.promise;
      expect(recordDeferredOutcome).not.toHaveBeenCalled();
      expect(observed).toEqual([]);
      taskReleased.resolve();
      expect(
        await Promise.race([
          recording.promise.then(() => "recording"),
          run.promise.then(() => "released"),
        ]),
      ).toBe("recording");
      expect(observed).toEqual(["finalized", "record"]);
      expect(run.session).toMatchObject({ exited: true, finalizing: true, exitCode });
      expect(recordDeferredOutcome).toHaveBeenCalledExactlyOnceWith(
        { kind: "exited", exitCode },
        { requireAdmittingWriter: true },
      );
      recorded.resolve();
      await expect(run.promise).resolves.toMatchObject({
        status: exitCode === 126 || exitCode === 127 ? "failed" : "completed",
        exitCode,
      });
      await joined;
      expect(observed).toEqual(["finalized", "record", "released"]);
      expect(getFinishedSession(run.session.id)?.aggregated).toBe("retained output");
    } finally {
      exit.resolve(createRunExit({ exitCode }));
      taskReleased.resolve();
      recorded.resolve();
      await Promise.allSettled([run.promise, joined]);
    }
  },
);

it.each([
  { label: "foreground", backgrounded: false },
  { label: "other launch owner", eligible: false },
  { label: "unadmitted", admitted: false },
  { label: "cancel requested", session: { cancellationRequested: true } },
  { label: "request cancelled", session: { requestCancelled: true } },
  { label: "independent service", session: { independentService: true as const } },
  { label: "durable", durable: true },
  { label: "restored durable", durable: true, restored: true },
  {
    label: "adopted",
    session: { adopted: { stop: async () => ({ status: "stopped" as const }) } },
  },
  { label: "manual cancellation", exit: { reason: "manual-cancel" as const } },
  { label: "signal", exit: { exitSignal: "SIGTERM" as const } },
  { label: "memory limit", exit: { reason: "memory-limit" as const } },
  { label: "deadline", exit: { reason: "overall-timeout" as const, timedOut: true } },
  {
    label: "no output deadline",
    exit: { reason: "no-output-timeout" as const, noOutputTimedOut: true },
  },
  { label: "missing exit", exit: { exitCode: null } },
  { label: "undefined exit", exit: { exitCode: undefined } },
  { label: "nonfinite exit", exit: { exitCode: Number.NaN } },
  { label: "positive infinite exit", exit: { exitCode: Number.POSITIVE_INFINITY } },
  { label: "negative infinite exit", exit: { exitCode: Number.NEGATIVE_INFINITY } },
  { label: "PTY exit", usePty: true },
  { label: "changed outcome exit", changedExit: true },
])("does not record an automatic receipt for $label", async (testCase) => {
  const exit = createDeferred<RunExit>();
  queueRun(() => exit.promise);
  const run = await runTestExecProcess({
    usePty: testCase.usePty === true,
    onSettledBeforeNotify: (outcome) => {
      if (testCase.changedExit) {
        outcome.exitCode = 8;
      }
    },
  });
  const recordDeferredOutcome = vi.fn(async () => {});
  bindShellProcess(
    run.session,
    testCase.admitted === false
      ? undefined
      : { ...shellCallReceipt("owner", "command"), recordDeferredOutcome },
    testCase.eligible === false ? undefined : { recordBackgroundExit: true },
  );
  Object.assign(run.session, testCase.session);
  if (testCase.durable) {
    run.session.durable = {
      restoredResult: testCase.restored,
      observe: async () => {},
      cancel: async () => {},
      remove: () => {},
      finalize: async () => {},
      drain: async () => {},
    };
  }
  if (testCase.backgrounded !== false) {
    markBackgrounded(run.session);
  }
  exit.resolve(createRunExit({ exitCode: 7, ...testCase.exit }));
  await run.promise;
  expect(recordDeferredOutcome).not.toHaveBeenCalled();
  expect(run.session.finalizing).toBe(false);
});

it("records an exit after process.log acknowledges notification without observing the shell receipt", async () => {
  const session = createProcessSessionFixture({ id: "logged-exit", backgrounded: true });
  session.finalizing = true;
  addSession(session);
  appendOutput(session, "stdout", "retained output");
  const recordDeferredOutcome = vi.fn(async () => {});
  bindShellProcess(
    session,
    { ...shellCallReceipt("owner", "command"), recordDeferredOutcome },
    { recordBackgroundExit: true },
  );
  const outcome = buildExecExitOutcome({
    exit: createRunExit({ exitCode: 7 }),
    aggregated: session.aggregated,
    durationMs: 1,
    timeoutSec: null,
    processContinuationAvailable: true,
  });
  await settleExecProcessExit({
    session,
    outcome,
    observedExitCode: 7,
    notifyOnExit: async () => {
      const log = await createProcessTool().execute("log", {
        action: "log",
        sessionId: session.id,
      });
      expect(log.content).toMatchObject([{ text: expect.stringContaining("retained output") }]);
      acknowledgeInternalToolResult(log);
      expect(session.terminalPollObserved).toBe(true);
      expect(recordDeferredOutcome).not.toHaveBeenCalled();
    },
    failureOutcome: (error) =>
      buildExecRuntimeErrorOutcome({ error, aggregated: session.aggregated, durationMs: 1 }),
  });
  expect(recordDeferredOutcome).toHaveBeenCalledExactlyOnceWith(
    { kind: "exited", exitCode: 7 },
    { requireAdmittingWriter: true },
  );
  expect(session.finalizationFailed).toBeUndefined();
});

it("does not retry a rejected receipt or change the completed result", async () => {
  const exit = createDeferred<RunExit>();
  queueRun(() => exit.promise, "retained output");
  const run = await runTestExecProcess({ scopeKey: "receipt-rejection" });
  const recordDeferredOutcome = vi.fn(async () => {
    throw new Error("synthetic receipt write failure");
  });
  bindShellProcess(
    run.session,
    { ...shellCallReceipt("owner", "command"), recordDeferredOutcome },
    { recordBackgroundExit: true },
  );
  markBackgrounded(run.session);
  const joined = waitForExecScope("receipt-rejection");
  exit.resolve(createRunExit({ exitCode: 7 }));
  await expect(run.promise).resolves.toMatchObject({ status: "completed", exitCode: 7 });
  await joined;
  expect(recordDeferredOutcome).toHaveBeenCalledTimes(1);
  expect(run.session.finalizationFailed).toBeUndefined();
  expect(getFinishedSession(run.session.id)?.aggregated).toBe("retained output");
});

it("keeps concurrent completions bound to their own receipt and finalization waiter", async () => {
  const firstExit = createDeferred<RunExit>();
  const secondExit = createDeferred<RunExit>();
  const recording = createDeferred();
  const commit = createDeferred();
  queueRun(() => firstExit.promise);
  queueRun(() => secondExit.promise);
  const first = await runTestExecProcess({});
  const second = await runTestExecProcess({});
  const recordFirst = vi.fn(async () => {
    recording.resolve();
    await commit.promise;
  });
  const recordSecond = vi.fn(async () => {});
  for (const [run, recordDeferredOutcome] of [
    [first, recordFirst],
    [second, recordSecond],
  ] as const) {
    bindShellProcess(
      run.session,
      { ...shellCallReceipt("owner", run.session.id), recordDeferredOutcome },
      { recordBackgroundExit: true },
    );
    markBackgrounded(run.session);
  }
  try {
    firstExit.resolve(createRunExit());
    expect(
      await Promise.race([
        recording.promise.then(() => "recording"),
        first.promise.then(() => "released"),
      ]),
    ).toBe("recording");
    secondExit.resolve(createRunExit({ exitCode: 7 }));
    await second.promise;
    expect(recordFirst).toHaveBeenCalledExactlyOnceWith(
      { kind: "exited", exitCode: 0 },
      { requireAdmittingWriter: true },
    );
    expect(recordSecond).toHaveBeenCalledExactlyOnceWith(
      { kind: "exited", exitCode: 7 },
      { requireAdmittingWriter: true },
    );
    expect(first.session.finalizing).toBe(true);
    expect(second.session.finalizing).toBe(false);
    commit.resolve();
    await first.promise;
  } finally {
    firstExit.resolve(createRunExit());
    secondExit.resolve(createRunExit({ exitCode: 7 }));
    commit.resolve();
    await Promise.allSettled([first.promise, second.promise]);
  }
});

function createExecOperatorSource(profileId = "exec-guest") {
  const controller = new AbortController();
  const release = vi.fn();
  const retain = vi.fn(() => release);
  const authority = createTestOperatorAuthority({
    profileId,
    scopes: ["operator.write"],
    signal: controller.signal,
    retain,
  });
  return { controller, authority, retain, release };
}

const deliveryContext = { channel: "telegram", to: "synthetic-chat" };
const notificationRouting = {
  agentId: "main",
  eventRouting: { mainKey: "main", sessionScope: "per-sender" },
  notifyDeliveryContext: deliveryContext,
  notifyOnExit: true,
  notifyOnExitEmptySuccess: false,
} satisfies Partial<Parameters<typeof runExecProcess>[0]>;

function expectRoutingReleased(session: ProcessSession | undefined) {
  for (const field of [
    "sessionKey",
    "eventRouting",
    "notifyDeliveryContext",
    "notifySessionTarget",
    "notifyOnExit",
    "notifyOnExitEmptySuccess",
  ] as const) {
    expect(session?.[field], field).toBeUndefined();
  }
}

it.each(["stopped", "unconfirmed", "failed"])(
  "supervisor shutdown joins an in-flight sandbox stop (%s)",
  async (mode) => {
    const warn = vi.spyOn(await loadSupervisorLogRuntime(), "warnProcessSupervisorFailure");
    onTestFinished(() => {
      warn.mockRestore();
    });
    const supervisor = createProcessSupervisor();
    const adapter = createStubChildAdapter({
      onKill: (signal, child) => child.settle(null, signal ?? "SIGTERM"),
    });
    createChildAdapter.mockResolvedValueOnce({ adapter, ready: Promise.resolve() });
    supervisorMock.spawn.mockImplementationOnce((input: SpawnInput) => supervisor.spawn(input));
    const first = createEnteredGate();
    const probe = vi.fn(async () => true);
    const terminate = vi.fn(async () => {
      await first.wait();
      if (mode === "failed") {
        throw new Error("sandbox stop failed");
      }
      return mode === "stopped";
    });
    const run = await runTestExecProcess({
      scopeKey: "shutdown-pending",
      sandbox: {
        containerName: "shared-fixture",
        workspaceDir: "/workspace",
        containerWorkdir: "/workspace",
        prepareProcessCleanup: (env) => ({
          env,
          terminate: async () => {},
          [sandboxSurvivors]: { probe, terminate },
          interrupt: async () => false,
        }),
        buildExecSpec: async ({ env }) => ({
          argv: ["sandbox-fixture"],
          env,
          stdinMode: "pipe-closed",
        }),
      },
    });
    const draining = createDeferred();
    const unregister = registerSandboxStop(async () => {
      draining.resolve();
      return { status: "stopped" };
    });
    const done = vi.fn();
    const shutdown = supervisor.shutdown().then(done);
    try {
      await Promise.all([first.entered, draining.promise]);
      await nextEventLoopTurn();
      expect(done).not.toHaveBeenCalled();
      expect(terminate).toHaveBeenCalledOnce();
      first.release();
      await shutdown;
      const outcome = await run.promise;
      const failed = mode === "failed";
      expect(terminate).toHaveBeenCalledOnce();
      expect(probe).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(mode === "stopped" ? 0 : 1);
      expect(run.session.finalizationFailed === true).toBe(failed);
      expect(outcome.aggregated.includes("sandbox stop failed")).toBe(failed);
      expect(
        listRunningSessions().filter((item) => item.scopeKey === "shutdown-pending"),
      ).toHaveLength(0);
    } finally {
      unregister();
      first.release();
      await Promise.allSettled([shutdown, run.promise]);
      await stopReleasedProcesses();
    }
  },
);

it.each([
  "empty",
  "empty during shutdown",
  "no process",
  "stop",
  "shutdown",
  "cancel during probe",
  "shutdown during probe",
  "kill",
  "overlap",
])("sandbox launcher exit: %s", async (mode) => {
  const release = vi.fn();
  const retainSurvivors = vi.fn(() => release);
  const survives = ["stop", "shutdown", "kill", "overlap", "no process"].includes(mode);
  const identity = { runId: "sandbox-handoff", sessionKey: "agent:main:handoff" };
  const terminate = vi.fn(async () => true);
  const bestEffortTerminate = vi.fn(async () => {});

  if (mode === "empty during shutdown") {
    terminate.mockRejectedValueOnce(new Error("temporary cleanup failure"));
  }
  await withExecRequestTurn({ identity }, async () => {
    const stop = captureExecRequestCancellation(identity);
    const probeGate = createEnteredGate();
    const probe = vi.fn(async () => {
      if (mode === "cancel during probe") {
        stop.cancel();
      } else if (mode === "shutdown during probe" || mode === "empty during shutdown") {
        await probeGate.wait();
      }
      return mode !== "empty" && mode !== "empty during shutdown";
    });
    if (mode === "overlap") {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
    }
    queueRun(async () => createRunExit({ exitCode: 0 }));
    const warnings: string[] = [];
    const run = await runTestExecProcess({
      scopeKey: "sandbox-handoff",
      agentId: "main",
      processContinuationAvailable: mode !== "no process",
      requestOwners: captureExecRequestOwners(identity),
      warnings,
      sandbox: {
        containerName: "shared-fixture",
        workspaceDir: "/workspace",
        containerWorkdir: "/workspace",
        prepareProcessCleanup: (env) => ({
          env,
          terminate: bestEffortTerminate,
          [sandboxSurvivors]: { probe, terminate, retain: retainSurvivors },
          interrupt: async () => false,
        }),
        buildExecSpec: async ({ env }) => ({
          argv: ["sandbox-fixture"],
          env,
          stdinMode: "pipe-closed",
        }),
      },
    });
    if (mode === "shutdown during probe" || mode === "empty during shutdown") {
      await probeGate.waitForEntry(run.promise, "launcher did not probe");
      const done = vi.fn();
      const shutdown = stopReleasedProcesses().then(done);
      try {
        await nextEventLoopTurn();
        expect(terminate).toHaveBeenCalledOnce();
        expect(done).toHaveBeenCalledTimes(mode === "shutdown during probe" ? 1 : 0);
      } finally {
        probeGate.release();
      }
      await shutdown;
    }
    const result = await run.promise;
    if (mode === "empty during shutdown") {
      expect(result).toMatchObject({ status: "completed", exitCode: 0 });
      expect(run.session.finalizationFailed).not.toBe(true);
      const notice = warnings.join(" ");
      expect(notice).not.toContain("as session");
      expect(terminate).toHaveBeenCalledTimes(2);
      expect(retainSurvivors).not.toHaveBeenCalled();
      expect(
        listRunningSessions().filter((item) => item.scopeKey === "sandbox-handoff"),
      ).toHaveLength(0);
      return;
    }
    expect(probe).toHaveBeenCalledOnce();
    const groups = listRunningSessions().filter((item) => item.scopeKey === "sandbox-handoff");
    expect(groups).toHaveLength(survives ? 1 : 0);
    expect(retainSurvivors).toHaveBeenCalledTimes(survives ? 1 : 0);
    expect(release).not.toHaveBeenCalled();
    if (mode === "cancel during probe" || mode === "shutdown during probe") {
      await stop.settle();
      expect(terminate).toHaveBeenCalledOnce();
      return;
    }
    expect(terminate).not.toHaveBeenCalled();
    if (survives) {
      const notice = warnings.join(" ");
      expect(notice).toContain(groups[0]!.id);
      if (mode === "no process") {
        expect(notice).toContain("Use Stop on the current request");
        expect(notice).not.toContain("process kill");
      } else {
        expect(notice).toContain("process kill");
      }
      const captured = groups[0]!.adopted!.stop;
      if (mode === "kill") {
        await createProcessTool({ scopeKey: "sandbox-handoff" }).execute("kill-group", {
          action: "kill",
          sessionId: groups[0]!.id,
        });
      } else if (mode === "overlap") {
        const pending = createDeferred<boolean>();
        const cleanup = createDeferred<boolean>();
        probe.mockReturnValueOnce(pending.promise);
        terminate.mockReturnValueOnce(cleanup.promise);
        await vi.advanceTimersByTimeAsync(2000);
        expect(probe).toHaveBeenCalledTimes(2);
        const stopping = captured();
        pending.resolve(false);
        await vi.advanceTimersByTimeAsync(0);
        expect(getFinishedSession(groups[0]!.id)).toBeUndefined();
        cleanup.resolve(true);
        await stopping;
      } else if (mode === "shutdown") {
        await stopReleasedProcesses();
      } else {
        expect(stop.cancel()).toBe(true);
        await stop.settle();
      }
      expect(getFinishedSession(groups[0]!.id)).toBeDefined();
      expect(release).toHaveBeenCalledOnce();
      expect(await captured()).toEqual({ status: "stopped" });
      expect(terminate).toHaveBeenCalledOnce();
      expect(getFinishedSession(groups[0]!.id)).toBeDefined();
    }
  });
  expect(bestEffortTerminate).not.toHaveBeenCalled();
});

it.each([
  ["scan fails", "none"],
  ["stale workspace", "none"],
  ["finds a worker", "Stop"],
  ["finds a worker", "failed Stop"],
  ["scan fails", "Stop"],
  ["scan fails", "failed Stop"],
  ["tools missing", "request Stop"],
  ["before launcher exit", "failed Stop"],
  ["timeout", "failed Stop"],
])("opens no sandbox session without a confirmed worker: %s, %s", async (scan, stop) => {
  const scopeKey = "sandbox-untracked";
  const stopFails = stop === "failed Stop";
  const identity = { runId: "sandbox-untracked", sessionKey: "agent:main:untracked" };
  const terminate = vi.fn(async () => true);
  if (stopFails) {
    terminate.mockRejectedValue(new Error("stop scan failed"));
  }
  const finalizeExec = vi.fn(async () => {});
  const early = scan === "before launcher exit";
  const timedOut = scan === "timeout";
  let cancel: SpawnInput["onCancel"];
  await withExecRequestTurn({ identity }, async () => {
    const request = captureExecRequestCancellation(identity);
    const probe = vi.fn(async () => {
      if (stop === "request Stop") {
        request.cancel();
      } else if (stop !== "none") {
        cancel?.("manual-cancel");
      }
      if (scan === "scan fails") {
        throw new Error("engine disconnected");
      }
      return scan === "tools missing" ? undefined : true;
    });
    queueRun(
      async () =>
        early
          ? createRunExit({ reason: "manual-cancel", exitCode: null })
          : timedOut
            ? createRunExit({ reason: "overall-timeout", exitCode: null, timedOut })
            : createRunExit(),
      "",
      (input) => {
        cancel = input.onCancel;
        if (early) {
          cancel?.("manual-cancel");
        }
        return {};
      },
    );
    const warnings: string[] = [];
    const run = await runTestExecProcess({
      scopeKey,
      warnings,
      requestOwners: captureExecRequestOwners(identity),
      sandbox: {
        containerName: "shared-fixture",
        workspaceDir: "/workspace",
        containerWorkdir: "/workspace",
        prepareProcessCleanup: (env) => ({
          env,
          terminate: async () => {
            throw new Error("unexpected best-effort Stop");
          },
          [sandboxSurvivors]: {
            probe,
            terminate,
            retain: () => {
              if (scan === "stale workspace") {
                throw new Error("workspace owner changed");
              }
              return () => {};
            },
          },
          interrupt: async () => false,
        }),
        buildExecSpec: async ({ env }) => ({
          argv: ["sandbox-fixture"],
          env,
          stdinMode: "pipe-closed",
        }),
        finalizeExec,
      },
    });
    const result = await run.promise;
    expect(result.status).toBe(stopFails ? "failed" : "completed");
    if (stopFails) {
      expect(result.aggregated).toContain("stop scan failed");
    }
    expect(run.session.finalizationFailed === true).toBe(stopFails);
    expect(finalizeExec).toHaveBeenCalledOnce();
    expect(probe).toHaveBeenCalledTimes(early || timedOut ? 0 : 1);
    expect(terminate).toHaveBeenCalledTimes(stop === "none" ? 0 : 1);
    expect(run.session.cleanupUncertain).not.toBe(true);
    expect(warnings.join(" ").includes("could not check")).toBe(stop === "none");
    expect(listRunningSessions().filter((item) => item.scopeKey === scopeKey)).toEqual([]);
    await stopReleasedProcesses();
    expect(terminate).toHaveBeenCalledTimes(stop === "none" ? 0 : 1);
  });
});

it("drains a finished command after a failed sandbox scan while Stop stays unconfirmed", async () => {
  const identity = { runId: "sandbox-unchecked", sessionKey: "agent:main:unchecked" };
  const artifacts = createEnteredGate();
  queueRun(async () => createRunExit());
  await withExecRequestTurn({ identity }, async () => {
    const request = captureExecRequestCancellation(identity);
    const run = await runTestExecProcess({
      agentId: "unchecked",
      scopeKey: "sandbox-unchecked",
      requestOwners: captureExecRequestOwners(identity),
      sandbox: {
        containerName: "shared-fixture",
        workspaceDir: "/workspace",
        containerWorkdir: "/workspace",
        prepareProcessCleanup: (env) =>
          createContainerProcessCleanup(async () => {
            throw new Error("engine disconnected");
          }, env),
        buildExecSpec: async ({ env }) => ({
          argv: ["sandbox-fixture"],
          env,
          stdinMode: "pipe-closed",
        }),
        finalizeExec: () => artifacts.wait(),
      },
    });
    markBackgrounded(run.session);
    await artifacts.entered;
    artifacts.release();
    const result = await run.promise;
    expect(result.status).toBe("completed");
    expect(result.aggregated).toContain("could not check");
    expect(getFinishedSession(run.session.id)).toBe(run.session);
    await drainAgentExecProcesses("unchecked", () => {});
    request.cancel();
    await expect(request.settle()).rejects.toThrow(/command cleanup could not be confirmed/i);
  });
});

it("stops a tracked worker when operator access is revoked during finalization", async () => {
  const scopeKey = "sandbox-revoked";
  const { controller, authority } = createExecOperatorSource("revoked");
  const artifacts = createEnteredGate();
  const terminate = vi.fn(async () => true);
  queueRun(async () => createRunExit());
  const run = await withGatewayToolCallerIdentity(
    { agentId: "main", sessionKey: "agent:main:revoked", operatorAuthority: authority },
    () =>
      runTestExecProcess({
        scopeKey,
        sandbox: {
          containerName: "shared-fixture",
          workspaceDir: "/workspace",
          containerWorkdir: "/workspace",
          prepareProcessCleanup: (env) => ({
            env,
            terminate: async () => {},
            [sandboxSurvivors]: { probe: async () => true, terminate },
            interrupt: async () => false,
          }),
          buildExecSpec: async ({ env }) => ({
            argv: ["sandbox-fixture"],
            env,
            stdinMode: "pipe-closed",
          }),
          finalizeExec: async () => {
            await artifacts.wait();
          },
        },
      }),
  );
  try {
    await artifacts.waitForEntry(run.promise, "launcher did not finalize");
    expect(terminate).not.toHaveBeenCalled();
    controller.abort(new Error("access revoked"));
    await nextEventLoopTurn();
    expect(terminate).toHaveBeenCalledOnce();
    expect(listRunningSessions().filter((item) => item.adopted)).toEqual([]);
  } finally {
    artifacts.release();
    await run.promise;
  }
});

it.each([false, true])(
  "joins a Stop that overlaps an empty scan through workspace settlement (fails=%s)",
  async (fails) => {
    const identity = { runId: "sandbox-empty-stop", sessionKey: "agent:main:empty-stop" };
    const checkpoint = createDeferred();
    const scan = createEnteredGate();
    const terminate = vi.fn(async () => {
      await checkpoint.promise;
      if (fails) {
        throw new Error("checkpoint failed");
      }
      return true;
    });
    queueRun(async () => createRunExit());
    await withExecRequestTurn({ identity }, async () => {
      const request = captureExecRequestCancellation(identity);
      const run = await runTestExecProcess({
        requestOwners: captureExecRequestOwners(identity),
        sandbox: {
          containerName: "shared-fixture",
          workspaceDir: "/workspace",
          containerWorkdir: "/workspace",
          prepareProcessCleanup: (env) => ({
            env,
            terminate: async () => {},
            [sandboxSurvivors]: {
              probe: async () => {
                await scan.wait();
                return false;
              },
              terminate,
            },
            interrupt: async () => false,
          }),
          buildExecSpec: async ({ env }) => ({
            argv: ["sandbox-fixture"],
            env,
            stdinMode: "pipe-closed",
          }),
        },
      });
      const settled = vi.fn();
      try {
        await scan.waitForEntry(run.promise, "launcher did not probe");
        request.cancel();
        const stopped = request.settle();
        void stopped.then(settled, settled);
        scan.release();
        await nextEventLoopTurn();
        expect(settled).not.toHaveBeenCalled();
        expect(run.session.exited).toBe(false);
        checkpoint.resolve();
        if (fails) {
          await expect(stopped).rejects.toThrow("command cleanup could not be confirmed");
        } else {
          await expect(stopped).resolves.toBeUndefined();
        }
        await run.promise;
        expect(run.session.finalizationFailed === true).toBe(fails);
      } finally {
        scan.release();
        checkpoint.resolve();
        await run.promise;
      }
    });
  },
);

it.each([false, true])(
  "leaves an unscannable image untracked without hiding a failed Stop (%s)",
  async (stopFails) => {
    queueRun(
      async () =>
        createRunExit(stopFails ? { reason: "manual-cancel", exitCode: null } : { exitCode: 0 }),
      "",
      (input) => {
        if (stopFails) {
          input.onCancel?.("manual-cancel");
        }
        return {};
      },
    );
    const run = await runTestExecProcess({
      scopeKey: "unscannable",
      sandbox: {
        containerName: "shared-fixture",
        workspaceDir: "/workspace",
        containerWorkdir: "/workspace",
        prepareProcessCleanup: (env) =>
          createContainerProcessCleanup(async ({ script }) => {
            if (script.startsWith("command -v tr")) {
              return { code: 69, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
            }
            throw new Error("engine disconnected");
          }, env),
        buildExecSpec: async ({ env }) => ({
          argv: ["sandbox-fixture"],
          env,
          stdinMode: "pipe-closed",
        }),
      },
    });
    const outcome = await run.promise;
    expect(run.session.finalizationFailed === true).toBe(stopFails);
    expect(outcome.status).toBe(stopFails ? "failed" : "completed");
    expect(listRunningSessions().filter((item) => item.scopeKey === "unscannable")).toEqual([]);
  },
);

it.each([
  ["manual-cancel", false, false, "none"],
  ["overall-timeout", true, false, "none"],
  ["manual-cancel", false, true, "none"],
  ["manual-cancel", false, true, "capture"],
  ["manual-cancel", true, true, "capture"],
  ["manual-cancel", true, true, "capture after empty probe"],
] as const)(
  "starts and joins targeted sandbox cleanup for %s (cleanupFails=%s, duringFinalize=%s, requestStop=%s)",
  async (reason, cleanupFails, duringFinalize, requestStop) => {
    const termination = createDeferred();
    const artifacts = createEnteredGate();
    const guestExit = createDeferred<ReturnType<typeof createRunExit>>();
    const otherExit = createDeferred<ReturnType<typeof createRunExit>>();
    const {
      controller: originalSource,
      release: releaseSource,
      authority,
    } = createExecOperatorSource("guest");
    const cleanupError = new Error("targeted process cleanup failed");
    const probe = vi.fn(async () => false);
    const makeSandbox = (marker: string) => {
      const terminate = vi.fn(async () => {
        await termination.promise;
        if (cleanupFails && marker === "guest") {
          throw cleanupError;
        }
      });
      return {
        containerName: "shared-fixture",
        workspaceDir: "/workspace",
        containerWorkdir: "/workspace",
        prepareProcessCleanup: (env: Record<string, string>) => ({
          env: { ...env, CODEX_SANDBOX_EXEC_ID: marker },
          terminate,
          ...(requestStop === "capture after empty probe"
            ? {
                terminate: async () => {
                  throw new Error("unexpected best-effort Stop");
                },
                [sandboxSurvivors]: {
                  probe,
                  terminate: async () => {
                    await terminate();
                    return true;
                  },
                },
              }
            : {}),
          interrupt: async () => false,
        }),
        buildExecSpec: vi.fn(
          async ({ env }: Parameters<SandboxBackendHandle["buildExecSpec"]>[0]) => ({
            argv: ["sandbox-fixture"],
            env,
            stdinMode: "pipe-closed" as const,
            finalizeToken: marker,
          }),
        ),
        finalizeExec: vi.fn(async () => {
          if (marker === "guest" && duringFinalize) {
            await artifacts.wait();
          }
        }),
        terminate,
      };
    };
    const sandbox = makeSandbox("guest");
    const otherSandbox = makeSandbox("independent");
    let guestInput: SpawnInput | undefined;
    const cancelOther = vi.fn();
    queueRun(
      () => guestExit.promise,
      "",
      (input) => {
        guestInput = input;
        return { cancel: () => input.onCancel?.("manual-cancel") };
      },
    );
    queueRun(() => otherExit.promise, "", { cancel: cancelOther });
    const requestIdentity = {
      runId: "sandbox-request-stop",
      sessionKey: "agent:main:targeted-cleanup",
    };
    const request =
      requestStop !== "none"
        ? await withExecRequestTurn({ identity: requestIdentity }, async () => {
            const owner = captureExecRequestOwners(requestIdentity)?.[0];
            if (!owner) {
              throw new Error("Expected the sandbox command's request owner");
            }
            return { owner, cancellation: captureExecRequestCancellation(requestIdentity) };
          })
        : undefined;
    const guest = await withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey: "agent:main:targeted-cleanup", operatorAuthority: authority },
      () =>
        runTestExecProcess({
          scopeKey: "targeted-cleanup:guest",
          sandbox,
          requestOwners: request ? [request.owner] : undefined,
        }),
    );
    const other = await runTestExecProcess({ sandbox: otherSandbox });
    markBackgrounded(guest.session);
    markBackgrounded(other.session);
    try {
      expect(guest.session.sandboxContainerName).toBe("shared-fixture");
      expect(sandbox.buildExecSpec).toHaveBeenCalledWith(
        expect.objectContaining({
          env: expect.objectContaining({ CODEX_SANDBOX_EXEC_ID: "guest" }),
        }),
      );
      if (duringFinalize) {
        guestExit.resolve(createRunExit());
        await artifacts.entered;
        if (requestStop === "capture after empty probe") {
          expect(probe).toHaveBeenCalledOnce();
        }
        if (request) {
          expect(request.cancellation.cancel()).toBe(true);
          expect(originalSource.signal.aborted).toBe(false);
          expect(guest.session.requestCancelled).toBe(true);
        } else {
          originalSource.abort(
            new Error("original invitation revoked during artifact finalization"),
          );
        }
      } else if (reason === "manual-cancel") {
        guest.kill();
      } else {
        guestInput?.onCancel?.(reason);
      }
      await Promise.resolve();
      expect(sandbox.terminate).toHaveBeenCalledOnce();
      expect(otherSandbox.terminate).not.toHaveBeenCalled();
      expect(cancelOther).not.toHaveBeenCalled();
      guestExit.resolve(
        createRunExit({ reason, exitCode: null, timedOut: reason === "overall-timeout" }),
      );
      let settled = false;
      const joined = guest.promise.then((outcome) => {
        settled = true;
        return outcome;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(guest.session.exited).toBe(false);
      expect(sandbox.finalizeExec).toHaveBeenCalledTimes(duringFinalize ? 1 : 0);
      expect(releaseSource).not.toHaveBeenCalled();
      if (duringFinalize) {
        artifacts.release();
        otherExit.resolve(createRunExit());
        await other.promise;
        expect(settled).toBe(false);
        expect(guest.session.exited).toBe(false);
        expect(releaseSource).not.toHaveBeenCalled();
      }
      termination.resolve();
      const outcome = await joined;
      expect(outcome.status).toBe(duringFinalize && !cleanupFails ? "completed" : "failed");
      expect(sandbox.terminate).toHaveBeenCalledTimes(
        requestStop === "capture after empty probe" ? 2 : 1,
      );
      expect(sandbox.finalizeExec).toHaveBeenCalledOnce();
      expect(releaseSource).toHaveBeenCalledOnce();
      if (cleanupFails) {
        expect(guest.session.finalizationFailed).toBe(true);
        expect(outcome.aggregated).toContain(cleanupError.message);
      }
      if (request) {
        deleteSession(guest.session.id);
        expect(getFinishedSession(guest.session.id)).toBeUndefined();
        if (cleanupFails) {
          await expect(request.cancellation.settle()).rejects.toThrow(
            "command cleanup could not be confirmed",
          );
        } else {
          await expect(request.cancellation.settle()).resolves.toBeUndefined();
        }
      }
      expect(other.session.exited).toBe(duringFinalize);
      otherExit.resolve(createRunExit());
      await expect(other.promise).resolves.toMatchObject({ status: "completed" });
      expect(otherSandbox.terminate).not.toHaveBeenCalled();
      expect(otherSandbox.finalizeExec).toHaveBeenCalledOnce();
    } finally {
      artifacts.release();
      termination.resolve();
      guestExit.resolve(createRunExit());
      otherExit.resolve(createRunExit());
      await Promise.all([guest.promise, other.promise]);
    }
  },
);

it.each([
  { fails: false, beforeJoin: false, commandCode: 0 },
  { fails: true, beforeJoin: true, commandCode: 0 },
  { fails: true, beforeJoin: false, commandCode: 127 },
])(
  "joins sandbox artifacts and retains cleanup failure (fails=$fails, beforeJoin=$beforeJoin, commandCode=$commandCode)",
  async ({ fails, beforeJoin, commandCode }) => {
    const finalization = createEnteredGate();
    const cleanupScope = createAgentCleanupScope();
    const scopeKey = "scope:sandbox-artifact-cleanup";
    const cleanupFailure = "sandbox artifact cleanup failed";
    const secret = `ghp_${"a".repeat(36)}`;
    queueRun(async () => createRunExit({ exitCode: commandCode }), "saved process output");
    let run: Awaited<ReturnType<typeof runExecProcess>> | undefined;
    const finalizeExec = vi.fn(async () => {
      await finalization.wait();
      if (fails) {
        throw new Error(`${cleanupFailure}: token=${secret}`);
      }
    });
    try {
      await cleanupScope.run(async () => {
        run = await runTestExecProcess({
          scopeKey,
          sandbox: {
            containerName: "fixture",
            workspaceDir: "/workspace",
            containerWorkdir: "/workspace",
            buildExecSpec: async () => ({
              argv: ["sandbox-fixture"],
              env: {},
              stdinMode: "pipe-closed",
            }),
            finalizeExec,
          },
        });
        const recordDeferredOutcome = vi.fn(async () => {});
        bindShellProcess(
          run.session,
          { ...shellCallReceipt("owner", "sandbox"), recordDeferredOutcome },
          { recordBackgroundExit: true },
        );
        markBackgrounded(run.session);
        await finalization.entered;
        if (beforeJoin) {
          finalization.release();
          await run.promise;
        }
        let joined = false;
        const join = waitForExecScope(scopeKey).then(() => {
          joined = true;
        });
        if (!beforeJoin) {
          await Promise.resolve();
          expect(joined).toBe(false);
          expect(run.session.finalizing).toBe(true);
          finalization.release();
        }
        await join;
        const outcome = await run.promise;
        expect(outcome.status).toBe(fails || commandCode !== 0 ? "failed" : "completed");
        if (fails) {
          assert(outcome.status === "failed");
          expect(outcome.aggregated).toContain(cleanupFailure);
          expect(run.session.aggregated).toContain(cleanupFailure);
          expect(outcome.message).toContain(cleanupFailure);
          expect(outcome.message).not.toContain("saved process output");
          expect(outcome.reason).toContain("saved process output");
          expect(outcome.reason.split(cleanupFailure)).toHaveLength(2);
          expect(JSON.stringify(outcome)).not.toContain(secret);
        }
        expect(finalizeExec).toHaveBeenCalledOnce();
        expect(recordDeferredOutcome).not.toHaveBeenCalled();
      });
      expect(cleanupScope.outcome).toBe(fails ? "uncertain" : "closed");
    } finally {
      finalization.release();
      await run?.promise;
    }
  },
);

const descendantCleanupFailure = "service child cleanup did not complete before its hard deadline";

const unconfirmedCleanupNote = expect.stringContaining("OpenClaw could not confirm");

it.each(["rejects", "succeeds", "absent"] as const)(
  "keeps the timeout as the result when cleanup then expires (extinction join %s)",
  async (extinctionJoin) => {
    const expired = new Error(descendantCleanupFailure);
    queueRun(undefined, "@1\n", (input) => ({
      wait: async () => {
        input.onCancel?.("overall-timeout");
        throw expired;
      },
      ...(extinctionJoin === "absent"
        ? {}
        : {
            waitForExtinction: async () => {
              if (extinctionJoin === "rejects") {
                throw expired;
              }
            },
          }),
    }));
    const cleanupScope = createAgentCleanupScope();
    const warn = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
    try {
      await cleanupScope.run(async () => {
        const run = await runTestExecProcess({
          command: "sleep 60 --token=synthetic-secret",
          timeoutSec: 5,
          sessionKey: "agent:main:cleanup-expiry",
        });
        const outcome = await run.promise;
        assert(outcome.status === "failed");
        const cleanupWarnings = warn.mock.calls
          .map(([message]) => message)
          .filter((message) => message.includes("finalization after process failure"));
        expect(cleanupWarnings).toHaveLength(1);
        expect(cleanupWarnings[0]).toContain(
          `process session ${run.session.id}, agent session agent:main:cleanup-expiry.`,
        );
        expect(cleanupWarnings[0]).not.toContain("synthetic-secret");
        expect(outcome).toMatchObject({ failureKind: "overall-timeout", timedOut: true });
        expect(outcome.reason).toMatch(/^@1\n\nCommand timed out after 5 seconds\./);
        const [beforeFailure, ...afterFailure] = outcome.reason.split(descendantCleanupFailure);
        expect(beforeFailure).toContain("Command timed out");
        expect(afterFailure).toHaveLength(1);
      });
      expect(cleanupScope.outcome).toBe("uncertain");
    } finally {
      warn.mockRestore();
    }
  },
);

it.each([
  { exitCode: 0, status: "completed", backgrounded: false, aggregated: "@1" },
  {
    exitCode: 3,
    status: "completed",
    backgrounded: false,
    aggregated: "@1\n\n(Command exited with code 3)",
  },
  { exitCode: 0, status: "completed", backgrounded: true, aggregated: unconfirmedCleanupNote },
  {
    exitCode: 127,
    status: "failed",
    backgrounded: false,
    aggregated: expect.stringContaining(descendantCleanupFailure),
  },
])(
  "keeps the observed exit when descendant cleanup is unconfirmed (exitCode=$exitCode, backgrounded=$backgrounded)",
  async ({ exitCode, status, backgrounded, aggregated }) => {
    const cleanupScope = createAgentCleanupScope();
    const settled = createDeferred();
    queueRun(async () => createRunExit({ exitCode }), "@1\n", {
      waitForExtinction: async () => {
        await settled.promise;
        throw new Error(descendantCleanupFailure);
      },
    });
    const warnings: string[] = [];
    await cleanupScope.run(async () => {
      const run = await runTestExecProcess({ command: "tmux new -d", warnings });
      const recordDeferredOutcome = vi.fn(async () => {});
      bindShellProcess(
        run.session,
        { ...shellCallReceipt("owner", "uncertain-cleanup"), recordDeferredOutcome },
        { recordBackgroundExit: true },
      );
      if (backgrounded) {
        markBackgrounded(run.session);
      }
      settled.resolve();
      await expect(run.promise).resolves.toMatchObject({ status, exitCode, aggregated });
      const warned = status === "completed" && !backgrounded;
      expect(warnings).toEqual(warned ? [unconfirmedCleanupNote] : []);
      expect(run.session.aggregated).toContain("@1");
      expect(run.session.aggregated.includes("OpenClaw could not confirm")).toBe(backgrounded);
      expect(run.session.cleanupUncertain || run.session.finalizationFailed).toBe(true);
      expect(recordDeferredOutcome).not.toHaveBeenCalled();
    });
    expect(cleanupScope.outcome).toBe("uncertain");
  },
);

it.each([
  { path: "notify", trace: ["task", "enqueue"] },
  { path: "quiet", trace: ["task"] },
  { path: "unrouted", trace: ["task"] },
  { path: "observed", trace: ["task"] },
  { path: "disabled", trace: ["task"] },
])("releases routing after $path without changing notification order", async ({ path, trace }) => {
  const exit = createDeferred<RunExit>();
  const observed: string[] = [];
  const removal = vi.fn(() => true);
  const delivery = createDeferred<boolean>();
  wakeMock.mockImplementation(({ options }) => {
    observed.push("enqueue");
    expect(options.deliveryContext).toEqual(deliveryContext);
    return { withdraw: removal, settled: delivery.promise };
  });
  const output = path === "quiet" ? "" : "retained output\n";
  queueRun(() => exit.promise, output);
  const sessionKey = path === "unrouted" ? undefined : "agent:main:main";
  const run = await runTestExecProcess({
    ...notificationRouting,
    notifyOnExit: path !== "disabled",
    command: "context-release",
    scopeKey: "global",
    sessionKey,
    onSettledBeforeNotify: () => void observed.push("task"),
  });
  const recordDeferredOutcome = vi.fn(async () => void observed.push("record"));
  bindShellProcess(
    run.session,
    { ...shellCallReceipt("owner", "notification"), recordDeferredOutcome },
    { recordBackgroundExit: true },
  );
  markBackgrounded(run.session);
  const scope = { scopeKeys: ["global"], agentId: "main" };
  if (path === "observed") {
    acknowledgeNotifyOnExitFrom(run.session, { agentId: notificationRouting.agentId, sessionKey });
  }
  exit.resolve(createRunExit());
  const outcome = await run.promise;
  expect(observed).toEqual([...trace, "record"]);
  expect(recordDeferredOutcome).toHaveBeenCalledExactlyOnceWith(
    { kind: "exited", exitCode: 0 },
    { requireAdmittingWriter: true, noticeStored: path === "notify" ? true : undefined },
  );
  expect(outcome.status).toBe("completed");
  const retained = getFinishedSession(run.session.id);
  expect(retained).toMatchObject({ scopeKey: "global", terminalStatus: "completed" });
  expect(readBackgroundProcesses({ ...scope, agentId: "other" }).processes).toEqual([]);
  expectRoutingReleased(retained);
  expect(retained?.stdin).toBeUndefined();
  expect(retained?.notifyOnExitRemoval).toBe(trace.includes("enqueue") ? removal : undefined);
  delivery.resolve(true);
  await vi.waitFor(() => expect(retained?.notifyOnExitRemoval).toBeUndefined());
  expect(getFinishedSession(run.session.id)).toMatchObject({ aggregated: output });
  expect(removal).not.toHaveBeenCalled();
});
it.each(["task", "persistent task", "stdin"])(
  "settles asynchronous %s failure before releasing the exec scope",
  async (boundary) => {
    const exit = createDeferred<RunExit>();
    const settlementStarted = createDeferred();
    const settlement = createDeferred();
    const correctionStarted = createDeferred();
    const correction = createDeferred();
    const observed: string[] = [];
    const identities: Array<ReturnType<typeof getGatewayToolCallerIdentity>> = [];
    const scopeKey = `settlement-recovery:${boundary}:true`;
    const failure = new Error("process settlement failed");
    wakeMock.mockImplementation(() => {
      observed.push("enqueue");
      return { withdraw: () => true, settled: Promise.resolve(true) };
    });
    queueRun(() => exit.promise, "process output\n");
    const run = await withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey: "agent:main:settlement-recovery" },
      () =>
        runTestExecProcess({
          ...notificationRouting,
          command: "settlement-recovery",
          scopeKey,
          sessionKey: "agent:main:settlement-recovery",
          onSettledBeforeNotify: (outcome) => {
            observed.push(`task:${outcome.status}`);
            identities.push(getGatewayToolCallerIdentity());
            if (outcome.status === "failed") {
              correctionStarted.resolve();
              return correction.promise.then(() => {
                if (boundary === "persistent task") {
                  throw failure;
                }
              });
            }
            settlementStarted.resolve();
            const pending = settlement.promise.then(() => {
              if (boundary === "task" || boundary === "persistent task") {
                throw failure;
              }
            });
            void pending.catch(() => {});
            return pending;
          },
        }),
    );
    if (boundary === "stdin") {
      run.session.stdin = {
        write: vi.fn(),
        end: vi.fn(),
        destroy() {
          observed.push("stdin");
          throw failure;
        },
      };
    }
    const recordDeferredOutcome = vi.fn(async () => {});
    bindShellProcess(
      run.session,
      { ...shellCallReceipt("owner", "failed-finalization"), recordDeferredOutcome },
      { recordBackgroundExit: true },
    );
    markBackgrounded(run.session);
    const joined = waitForExecScope(scopeKey).then(() => observed.push("scope-released"));
    exit.resolve(createRunExit());
    try {
      await settlementStarted.promise;
      expect(run.session).toMatchObject({ finalizing: true, exited: false });
      expect(getActiveBackgroundExecSessionCount()).toBe(1);
      expect(observed).toEqual(["task:completed"]);
      settlement.resolve();
      await correctionStarted.promise;
      expect(run.session.finalizing).toBe(true);
      expect(getActiveBackgroundExecSessionCount()).toBe(1);
      expect(observed).not.toContain("scope-released");
      correction.resolve();
      if (boundary === "persistent task") {
        await expect(run.promise).rejects.toBe(failure);
      } else {
        await expect(run.promise).resolves.toMatchObject({ status: "failed" });
      }
      await joined;
      expect(observed).toEqual([
        "task:completed",
        ...(boundary === "stdin" ? ["stdin"] : []),
        "task:failed",
        "scope-released",
      ]);
      expect(identities).toEqual([undefined, undefined]);
      expect(recordDeferredOutcome).not.toHaveBeenCalled();
      expect(getActiveBackgroundExecSessionCount()).toBe(0);
      expect(run.session).toMatchObject({
        finalizing: false,
        terminalStatus: "completed",
        agentId: "main",
      });
      if (boundary !== "stdin") {
        expect(getFinishedSession(run.session.id)).toMatchObject({
          terminalStatus: "completed",
          aggregated: "process output\n",
        });
      }
      expectRoutingReleased(run.session);
    } finally {
      settlement.resolve();
      correction.resolve();
      await Promise.allSettled([run.promise, joined]);
    }
  },
);

describe("operator source lifetime", () => {
  afterEach(() => {
    expect(wakeMock).not.toHaveBeenCalled();
    expect(enqueueSystemEventWithReceiptMock).not.toHaveBeenCalled();
  });
  const caller = (source: ReturnType<typeof createExecOperatorSource>, sessionKey: string) => ({
    agentId: "main",
    sessionKey,
    operatorAuthority: source.authority,
  });

  it("retains the original operator source through background cancellation and finalization", async () => {
    const source = createExecOperatorSource();
    const turn = new AbortController();
    const guestExit = createDeferred<RunExit>();
    const staffExit = createDeferred<RunExit>();
    const cleanup = createEnteredGate();
    const cancelGuest = vi.fn(() => {
      guestExit.resolve(createRunExit({ reason: "manual-cancel", exitCode: null }));
    });
    const cancelStaff = vi.fn();
    queueRun(undefined, "saved guest output\n", {
      cancel: cancelGuest,
      wait: () => guestExit.promise,
      waitForExtinction: cleanup.wait,
    });
    queueRun(undefined, "independent output\n", {
      cancel: cancelStaff,
      wait: () => staffExit.promise,
    });
    const guest = await withGatewayToolCallerIdentity(
      {
        ...caller(source, "agent:main:retained-exec"),
        receiptAuthority: () => turn.signal.throwIfAborted(),
      },
      () => runTestExecProcess({ command: "retained-source-command", startupSignal: turn.signal }),
    );
    const staff = await runTestExecProcess({ command: "retained-source-command" });
    markBackgrounded(guest.session);
    markBackgrounded(staff.session);
    try {
      turn.abort();
      guest.disableUpdates();
      expect(cancelGuest).not.toHaveBeenCalled();
      expect(guest.session.exited).toBe(false);

      source.controller.abort(new Error("original invitation revoked"));
      expect(cancelGuest).toHaveBeenCalledWith("manual-cancel");
      expect(cancelStaff).not.toHaveBeenCalled();
      await cleanup.entered;
      expect(guest.session).toMatchObject({ finalizing: true, exited: false });
      expect(source.release).not.toHaveBeenCalled();

      expect(source.authority.signal?.aborted).toBe(true);
      expect(staff.session.exited).toBe(false);
      cleanup.release();
      await expect(guest.promise).resolves.toMatchObject({
        status: "failed",
        exitReason: "manual-cancel",
        aggregated: expect.stringContaining("saved guest output"),
      });
      expect(source.retain).toHaveBeenCalledOnce();
      expect(source.release).toHaveBeenCalledOnce();
      staffExit.resolve(createRunExit());
      await expect(staff.promise).resolves.toMatchObject({ status: "completed" });
      expect(cancelStaff).not.toHaveBeenCalled();
    } finally {
      cleanup.release();
      guestExit.resolve(createRunExit());
      staffExit.resolve(createRunExit());
      await Promise.all([guest.promise, staff.promise]);
    }
  });

  it.each([false, true])(
    "releases the original operator source after startup failure=%s",
    async (fails) => {
      const source = createExecOperatorSource();
      const cancel = vi.fn();
      if (fails) {
        supervisorMock.spawn.mockRejectedValueOnce(new Error("process startup failed"));
      } else {
        queueRun(undefined, "", { cancel });
      }
      const pending = withGatewayToolCallerIdentity(
        caller(source, "agent:main:source-release"),
        () => runTestExecProcess({ command: "source-release-command" }),
      );
      if (fails) {
        await expect(pending).rejects.toThrow("process startup failed");
      } else {
        const run = await pending;
        await expect(run.promise).resolves.toMatchObject({ status: "completed" });
      }
      expect(source.retain).toHaveBeenCalledOnce();
      expect(source.release).toHaveBeenCalledOnce();
      source.controller.abort();
      expect(cancel).not.toHaveBeenCalled();
    },
  );
});
