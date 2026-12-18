import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { UPDATE_RUN_ID_ENV } from "../../infra/update-control-plane-sentinel.js";
import { UpdateDoctorError } from "../../infra/update-doctor-result.js";
import { prepareUpdateFailureReport } from "../../infra/update-failure-report-prepare.js";
import { inspectUpdateRunAbandonment } from "../../infra/update-run-activity.js";
import * as ledger from "../../infra/update-run-ledger.js";
import { getUpdateRun, listUpdateRuns } from "../../infra/update-run-ledger.js";
import { renderUpdateRunSummary } from "../../infra/update-run-notice.js";
import { isUpdateRepairRun } from "../../infra/update-run-record.js";
import {
  ABANDONED_UPDATE_RUN_MS,
  UPDATE_RUN_HEARTBEAT_MS,
} from "../../infra/update-run-timeouts.js";
import { getLogger, resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { defaultRuntime } from "../../runtime.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import * as cliExit from "../one-shot-exit.js";
import { withCliCommandCleanup, withCliProcessScope } from "../runtime-cleanup-scope.js";
import { closeCliResources } from "../runtime-cleanup.js";
import { exitAfterSignalExitBarriers, waitForCliSignalExit } from "../signal-exit-barrier.js";
import { expectMessages } from "./update-boundary.test-support.js";
import { UpdateFinalizationLifecycle } from "./update-finalization-lifecycle.js";
import { captureUpdateFinalizationDoctorOutput } from "./update-finalization-output.js";

const dirs = createTempDirTracker();

it("does not restart the Doctor phase budget after slow custody entry", async () => {
  let elapsedMs = 0;
  vi.spyOn(performance, "now").mockImplementation(() => elapsedMs);
  const lifecycle = new UpdateFinalizationLifecycle(false, 5_000, () => {});
  const doctorChild = vi.fn(async () => undefined);

  await expect(
    withCliProcessScope(() =>
      lifecycle.run("doctor", doctorChild, undefined, {
        enter: async () => {
          elapsedMs = 5_001;
        },
      }),
    ),
  ).rejects.toMatchObject({ result: { reason: "finalization-timeout" } });
  expect(doctorChild).not.toHaveBeenCalled();
});

let stderrWrite: MockInstance<typeof process.stderr.write>;

function finalization(timeoutMs: number | undefined, json = false, attach = true) {
  const stopChildren = vi.fn();
  const lifecycle = new UpdateFinalizationLifecycle(json, timeoutMs, stopChildren);
  let runId: string | undefined;
  if (attach) {
    runId = lifecycle.attachLedger();
  }
  const read = () => getUpdateRun((runId ??= listUpdateRuns()[0]!.runId), {}, true)!;
  function hold(phase: Parameters<typeof lifecycle.run>[0]) {
    const work = createDeferredCore();
    const entered = createDeferredCore();
    const running = withCliProcessScope(() =>
      lifecycle.run(phase, () => {
        entered.resolve();
        return work.promise;
      }),
    );
    return { work, entered: entered.promise, running };
  }
  return { lifecycle, stopChildren, read, hold };
}

it("does not acknowledge plugin migrations without an attached history run", () => {
  const { lifecycle } = finalization(5_000, false, false);
  expect(
    lifecycle.recordPluginConfigChanges([
      { kind: "migration", message: "Moved legacy heartbeat settings to Automations." },
    ]),
  ).toBe(false);
  expect(listUpdateRuns()).toEqual([]);
});

it("reports standalone repair as repairing before Doctor maintenance", () => {
  const lifecycle = new UpdateFinalizationLifecycle(false, undefined, () => {});
  const runId = lifecycle.attachLedger(true);
  lifecycle.recordInstallKind("package", "2026.10.5");
  expect(getUpdateRun(runId)).toMatchObject({
    phase: "repairing",
    status: "running",
    target: { kind: "package", version: "2026.10.5" },
    after: { version: "2026.10.5" },
    steps: expect.arrayContaining([
      expect.objectContaining({ step: "finalize:package-rollback-not-needed", status: "skipped" }),
    ]),
  });
});

it.each([
  ["failed", "none"],
  ["succeeded", "none"],
  ["failed", "observation"],
  ["succeeded", "observation"],
  ["failed", "receipt"],
] as const)(
  "links standalone repair only when the newest prior update %s (settlement: %s)",
  (status, settlement) => {
    const prior = ledger.createUpdateRun({
      trigger: "cli",
      target: { kind: "package", version: "2026.11.5" },
    });
    ledger.recordUpdateRunPhase(prior.runId, "staging");
    ledger.recordUpdateRunPhase(prior.runId, "activating", {
      step: {
        step: "finalize:doctor",
        status: "failed",
        detail: "SQLite migration publication could not be verified: database is locked",
      },
    });
    let latest = prior;
    if (status === "succeeded") {
      ledger.finishUpdateRun(prior.runId, { status: "failed", reason: "post-update-failed" });
      vi.advanceTimersByTime(1);
      latest = ledger.createUpdateRun({ trigger: "cli" });
      ledger.recordUpdateRunPhase(latest.runId, "staging");
      ledger.recordUpdateRunPhase(latest.runId, "activating");
    }
    if (settlement === "observation") {
      ledger.recordUpdateRunStep(latest.runId, {
        step: "reconcile:settle",
        status: "completed",
        endedAtMs: Date.now(),
        detail: "Interrupted completion observed.",
      });
    }
    ledger.finishUpdateRun(latest.runId, {
      status,
      reason: status === "failed" ? "post-update-failed" : undefined,
    });
    if (settlement === "receipt") {
      vi.advanceTimersByTime(1);
      ledger.createUpdateRun({
        trigger: "cli",
        settlement: { reason: "settled", detail: "Retained recovery settled." },
      });
    }

    vi.advanceTimersByTime(1);
    const lifecycle = new UpdateFinalizationLifecycle(false, undefined, () => {});
    const repair = getUpdateRun(lifecycle.attachLedger(true))!;
    const link = repair.steps.find((step) => step.step === "finalize:repaired-run");
    if (status === "succeeded") {
      expect(link).toBeUndefined();
    } else {
      expect(link).toMatchObject({
        status: "completed",
        endedAtMs: expect.any(Number),
        detail: `Update ${prior.runId} to 2026.11.5 failed at activating: post-update-failed. finalize:doctor: SQLite migration publication could not be verified: database is locked`,
      });
    }
  },
);

it.each([
  ["skipped", 1, true],
  ["failed", 1, true],
  ["succeeded", 1, true],
  ["skipped", 9, true],
  ["failed", 1, false],
] as const)(
  "selects the repair retry's prior update after %s standalone repair (%i attempts, install kind recorded: %s)",
  (status, attempts, recordInstallKind) => {
    const prior = ledger.createUpdateRun({ trigger: "cli" });
    ledger.finishUpdateRun(prior.runId, { status: "failed", reason: "post-update-failed" });

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      vi.advanceTimersByTime(1);
      const lifecycle = new UpdateFinalizationLifecycle(false, undefined, () => {});
      const runId = lifecycle.attachLedger(true);
      if (recordInstallKind) {
        lifecycle.recordInstallKind("package");
      }
      if (status === "failed") {
        lifecycle.fail();
      } else {
        lifecycle.complete(0, status === "skipped" ? "Run openclaw update repair." : undefined);
      }
      expect.soft(isUpdateRepairRun(getUpdateRun(runId)!)).toBe(true);
    }

    vi.advanceTimersByTime(1);
    const retry = new UpdateFinalizationLifecycle(false, undefined, () => {});
    const repair = getUpdateRun(retry.attachLedger(true))!;
    const link = repair.steps.find((step) => step.step === "finalize:repaired-run");
    if (status === "succeeded") {
      expect(link).toBeUndefined();
    } else {
      expect(link).toMatchObject({
        status: "completed",
        detail: `Update ${prior.runId} failed at requested: post-update-failed.`,
      });
    }
  },
);

it("writes successful finalization progress to stderr and failures as errors", async () => {
  const info = vi.spyOn(getLogger(), "info");
  const warn = vi.spyOn(getLogger(), "warn");
  const error = vi.spyOn(getLogger(), "error");
  const { lifecycle } = finalization(5_000, false, false);
  await lifecycle.run("doctor", async () => undefined);
  expectMessages(stderrWrite, "finalize:doctor: in_progress", "finalize:doctor: completed");
  expect(info).toHaveBeenCalledWith(
    expect.objectContaining({ step: "finalize:doctor", status: "completed" }),
    "[update finalize] finalize:doctor: completed",
  );
  expect(defaultRuntime.error).not.toHaveBeenCalled();
  const warning = "A plugin update was deferred. password=fixture-private-value";
  lifecycle.recordWarnings([warning]);
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({
      step: "warning:finalize:doctor:0",
      detail: warning,
    }),
    expect.stringContaining("A plugin update was deferred."),
  );
  expect(stderrWrite.mock.calls.flat().join("\n")).not.toContain("fixture-private-value");
  await expect(
    lifecycle.run("plugins", async () => {
      throw new Error("fixture failure");
    }),
  ).rejects.toThrow("fixture failure");
  expect(error).toHaveBeenCalledWith(
    expect.objectContaining({ step: "finalize:plugins", status: "failed" }),
    expect.stringContaining("fixture failure"),
  );
  expectMessages(stderrWrite, "finalize:plugins: failed");
  lifecycle.fail();
});

it("summarizes parent-held plugin deferrals once while preserving actionable warnings and history", () => {
  const info = vi.spyOn(getLogger(), "info");
  const warn = vi.spyOn(getLogger(), "warn");
  const { lifecycle, read } = finalization(5_000);
  const deferred = ["alpha", "beta"].map(
    (pluginId) =>
      `Plugin "${pluginId}" data/settings upgrade is unfinished: Package convergence must wait until the updating parent releases its install records. Your existing data and settings have been kept. Let the current update or repair finish.`,
  );
  const security =
    "core/doctor/security: WARNING: openclaw.json contains plaintext secret-bearing config fields.";
  const unresolved =
    'Plugin "gamma" data/settings upgrade is unfinished: The configured plugin package is missing or has not converged.';
  const warnings = [...deferred, security, unresolved];

  lifecycle.recordWarnings(warnings);
  lifecycle.recordWarnings(warnings);

  expect(info).toHaveBeenCalledExactlyOnceWith(
    { count: 2 },
    "[update finalize] 2 plugins will converge after the parent releases install records.",
  );
  expectMessages(stderrWrite, "2 plugins will converge after the parent releases install records.");
  expect(warn.mock.calls.map(([step]) => step)).toEqual(
    [security, unresolved, security, unresolved].map((detail) =>
      expect.objectContaining({ detail }),
    ),
  );
  expect(stderrWrite.mock.calls.flat().join("\n")).not.toContain("Package convergence must wait");
  expect(
    read()
      .steps.filter(({ step }) => step.startsWith("warning:"))
      .map(({ detail }) => detail),
  ).toEqual(warnings);

  lifecycle.recordWarnings([security, unresolved]);
  expect(info).toHaveBeenCalledTimes(1);
  expect(read().steps).toContainEqual(
    expect.objectContaining({ step: "warning:finalize:doctor:3", status: "skipped" }),
  );
});

it("preserves Doctor duration and section diagnostics in run history", () => {
  const name = "pre-plugin doctor";
  const { lifecycle, read } = finalization(5_000);
  const endedAtMs = Date.now();
  const message = "Moved legacy heartbeat settings to Automations.";
  lifecycle.recordDoctorStep({
    name,
    command: "openclaw doctor --repair",
    cwd: "/fixture",
    durationMs: 3_400,
    exitCode: 0,
    diagnostics: ["Doctor sections: config-flow 3.4 s"],
    configChanges: [{ kind: "migration", message }],
  });
  const run = read();
  expect(run.steps).toEqual(
    expect.arrayContaining(
      [name, `diagnostic:${name}`].map((step) =>
        expect.objectContaining({ step, startedAtMs: endedAtMs - 3_400, endedAtMs }),
      ),
    ),
  );
  expect(run.configMigrations).toContainEqual({ kind: "migration", message });
  expect(renderUpdateRunSummary(run)).not.toContain(message);
  ledger.finishUpdateRun(run.runId, { status: "succeeded" });
  expect(renderUpdateRunSummary(read())).toContain(message);
});

it("records a nested Doctor refusal before reporting standalone finalization", async () => {
  const { lifecycle, read } = finalization(5_000);
  const message =
    "Doctor could not enter maintenance. Error: The update parent owns Gateway activation.";
  const privatePath = "/home/example/private-doctor-input";
  await expect(
    lifecycle.run("doctor", async () => {
      const refusal = new UpdateDoctorError(
        `${message} ${privatePath}`,
        [{ check: "doctor", code: "doctor-failed", message }],
        { exitCode: 23 },
      );
      const recording = new Error("Warning output failed");
      throw new AggregateError([refusal, recording], "Doctor result recording failed", {
        cause: recording,
      });
    }),
  ).rejects.toThrow("Doctor result recording failed");
  lifecycle.fail();
  expect(stderrWrite.mock.calls.flat().join("\n")).not.toContain(privatePath);
  closeOpenClawStateDatabaseForTest();
  const run = read();
  expect(run).toMatchObject({
    status: "failed",
    reason: "doctor-failed",
    steps: expect.arrayContaining([
      expect.objectContaining({
        step: "finalize:doctor",
        status: "failed",
        exitCode: 23,
        failureFacts: [{ check: "doctor", code: "doctor-failed", message }],
      }),
    ]),
  });
  const report = await prepareUpdateFailureReport(run);
  expect(report.body).toContain("Reason code: doctor-failed");
  expect(report.body).toContain(`Failed phase finalize-doctor: exit 23 (${message})`);
  expect(report.body).not.toContain("Failed phase finalize-doctor: exit unknown");
});

it.each([false, true])(
  "settles a retained Doctor phase failure after custody (retry=%s)",
  async (retry) => {
    const { lifecycle, read } = finalization(5_000);
    const recordStep = ledger.recordUpdateRunStep;
    let doctorOwnsState = true;
    vi.spyOn(ledger, "recordUpdateRunStep").mockImplementation((runId, step, options) => {
      if (doctorOwnsState && step.step === "finalize:doctor" && step.status === "failed") {
        throw new Error("Doctor still owns the state database");
      }
      return recordStep(runId, step, options);
    });
    const message = "Doctor retained diagnostic marker";
    const failureFacts = [{ check: "doctor", code: "doctor-failed", message }];
    await expect(
      lifecycle.run("doctor", async () => {
        throw new UpdateDoctorError(message, failureFacts, { exitCode: 23 });
      }),
    ).rejects.toThrow(message);
    expect(read().steps).toContainEqual(
      expect.objectContaining({ step: "finalize:doctor", status: "in_progress" }),
    );

    doctorOwnsState = false;
    if (retry) {
      await lifecycle.run("doctor", async () => undefined);
      lifecycle.complete(0);
      expect(read()).toMatchObject({
        status: "succeeded",
        reason: null,
        steps: expect.arrayContaining([
          expect.objectContaining({ step: "finalize:doctor", status: "completed" }),
        ]),
      });
      return;
    }
    lifecycle.fail();

    expect(read()).toMatchObject({
      status: "failed",
      reason: "doctor-failed",
      steps: expect.arrayContaining([
        expect.objectContaining({
          step: "finalize:doctor",
          status: "failed",
          detail: expect.stringContaining(message),
          failureFacts,
          exitCode: 23,
          startedAtMs: expect.any(Number),
          endedAtMs: expect.any(Number),
        }),
      ]),
    });
  },
);

it("records the plugin failure reason without finishing an inherited run", async () => {
  const inherited = ledger.createUpdateRun({ trigger: "cli" });
  vi.stubEnv(UPDATE_RUN_ID_ENV, inherited.runId);
  const { lifecycle } = finalization(5_000);
  await expect(
    lifecycle.run("plugins", async () => {
      throw new Error("phase failed");
    }),
  ).rejects.toThrow("phase failed");
  lifecycle.fail();
  expect(getUpdateRun(inherited.runId)).toMatchObject({
    status: "running",
    reason: "finalize:plugins",
  });
  ledger.finishUpdateRun(inherited.runId, { status: "failed", reason: "parent-failure" });
  expect(getUpdateRun(inherited.runId)?.reason).toBe("parent-failure");
});

it("records the accepted CLI stop cause after admitted plugin work settles", async () => {
  const previousExitCode = process.exitCode;
  const { lifecycle, read } = finalization(5_000);
  const entered = createDeferredCore<AbortSignal>();
  const settle = createDeferredCore();
  const released = vi.fn(async () => {});
  const running = withCliProcessScope(() =>
    withCliCommandCleanup(false, async (cleanup) => {
      const resources = cleanup!.pluginResources!;
      resources.adopt({ release: released });
      try {
        await resources.run(() =>
          lifecycle.run("plugins", async () => {
            const signal = getAsyncWorkSignal()!;
            expect(signal).toBeDefined();
            entered.resolve(signal);
            await settle.promise;
            signal.throwIfAborted();
          }),
        );
      } finally {
        lifecycle.fail();
        await closeCliResources(cleanup);
        await resources.release();
      }
    }),
  ).catch((error: unknown) => error);
  try {
    const signal = await Promise.race([
      entered.promise,
      running.then((error) => {
        throw error;
      }),
    ]);
    exitAfterSignalExitBarriers(7, "unhandled rejection");
    exitAfterSignalExitBarriers(1, "uncaught exception");
    expect(signal.reason).toMatchObject({
      name: "AbortError",
      code: 20,
      message: "CLI stopping (unhandled rejection)",
    });
    expect(read().steps).toContainEqual(
      expect.objectContaining({ step: "finalize:plugins", status: "in_progress" }),
    );
    expect(released).not.toHaveBeenCalled();
    settle.resolve();
    expect(await running).toBe(signal.reason);
    await expect(waitForCliSignalExit()).resolves.toBe(7);
    expect(released).toHaveBeenCalledOnce();
    expect(read()).toMatchObject({
      status: "failed",
      steps: expect.arrayContaining([
        expect.objectContaining({
          step: "finalize:plugins",
          status: "failed",
          failureFacts: [
            {
              check: "plugins",
              code: "20",
              message: "CLI stopping (unhandled rejection)",
            },
            { check: "update", code: "update-failed" },
          ],
        }),
      ]),
    });
  } finally {
    settle.resolve();
    await running;
    await waitForCliSignalExit();
    process.exitCode = previousExitCode;
  }
});

it("records a returned failed outcome without requiring an exception", async () => {
  const { lifecycle, read } = finalization(5_000);
  await lifecycle.run(
    "plugins",
    async () => undefined,
    () => ({
      outcome: "failed",
      failureFacts: [{ check: "plugin-update", code: "plugin-update-failed" }],
    }),
  );
  lifecycle.complete(1);
  expect(read()).toMatchObject({ status: "failed", reason: "plugin-update-failed" });
});

it.each(["failed", "completed"] as const)(
  "settles a late completion-cache result without hiding its outcome (%s)",
  async (outcome) => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    const writeJson = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    const { lifecycle, read } = finalization(1_000, true);
    const entered = createDeferredCore();
    const work = createDeferredCore<typeof outcome>();
    const running = withCliProcessScope(() =>
      lifecycle.run(
        "completionCache",
        async () => {
          entered.resolve();
          return await work.promise;
        },
        (result) => result,
      ),
    ).then(
      (value) => ({ value, error: undefined }),
      (error: unknown) => ({ value: undefined, error }),
    );
    await entered.promise;
    expect(read()?.status).toBe("running");
    vi.setSystemTime(Date.now() + 1_001);
    work.resolve(outcome);
    const result = await running;
    if (outcome === "completed") {
      expect(result.error).toMatchObject({
        message: expect.stringContaining("timed out in completionCache after 1000ms"),
      });
      lifecycle.fail();
      return;
    }
    expect(result).toEqual({ error: undefined, value: "failed" });
    lifecycle.complete(0);
    expect(writeJson).not.toHaveBeenCalled();
    expect(read()).toMatchObject({
      status: "succeeded",
      steps: expect.arrayContaining([
        expect.objectContaining({ step: "finalize:completionCache", status: "failed" }),
        expect.objectContaining({ step: "warning:finalize:completionCache:deadline" }),
      ]),
    });
  },
);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("OPENCLAW_STATE_DIR", dirs.make("openclaw-finalize-heartbeat-"));
  vi.stubEnv(UPDATE_RUN_ID_ENV, undefined);
  vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetLogger();
  setLoggerOverride(null);
  closeOpenClawStateDatabaseForTest();
  vi.unstubAllEnvs();
  dirs.cleanup();
});

it.each(["doctor", "targetConfigConvergence"] as const)(
  "keeps default %s work owned without writing to its child's maintenance database",
  async (phase) => {
    const { lifecycle, stopChildren, read, hold } = finalization(undefined, false, false);
    expect(lifecycle.budget(phase)).toBeUndefined();
    lifecycle.attachLedger();
    const initial = read();
    expect(initial).toBeDefined();
    const heartbeat = vi.spyOn(ledger, "heartbeatUpdateRun");
    const { work, entered, running } = hold(phase);
    await entered;
    try {
      const admitted = read();
      expect(admitted?.origin.driver?.pid).toBe(process.pid);

      await vi.advanceTimersByTimeAsync(ABANDONED_UPDATE_RUN_MS + UPDATE_RUN_HEARTBEAT_MS);
      expect(stopChildren).not.toHaveBeenCalled();
      const observed = read();
      expect(observed).toEqual(admitted);
      if (!observed) {
        throw new Error("Finalization lost its update run.");
      }
      expect(inspectUpdateRunAbandonment(observed)).toBeUndefined();
    } finally {
      work.resolve();
      await expect(running).resolves.toBeUndefined();
    }
    heartbeat.mockClear();
    await vi.advanceTimersByTimeAsync(UPDATE_RUN_HEARTBEAT_MS * 2);
    expect(heartbeat).not.toHaveBeenCalled();
    lifecycle.complete(0);
    expect(read()?.status).toBe("succeeded");
  },
);

it("still cancels owned children when stalled-finalization diagnostics fail", async () => {
  let onStall: (() => void) | undefined;
  vi.spyOn(cliExit, "watchCliExitAfterOutput").mockImplementation((report) => {
    onStall = report;
  });
  const { lifecycle, stopChildren } = finalization(undefined, false, false);
  await withCliProcessScope(async () => {
    lifecycle.complete(0);
    lifecycle.finishRecovery();
  });
  expect(onStall).toBeDefined();
  vi.spyOn(process, "getActiveResourcesInfo").mockImplementation(() => {
    throw new Error("resource inspection failed");
  });
  expect(() => onStall!()).not.toThrow();
  expect(stopChildren).toHaveBeenCalledOnce();
});

it("uses generous state and plugin budgets while preserving explicit operator budgets", () => {
  const defaults = new UpdateFinalizationLifecycle(false, undefined, () => {});
  const explicit = new UpdateFinalizationLifecycle(false, 5_000, () => {});
  for (const [phase, budget] of [
    ["preflight", 300_000],
    ["targetConfigValidation", 300_000],
    ["configSnapshot", 300_000],
    ["plugins", 1_200_000],
    ["completionCache", 300_000],
    ["doctor", undefined],
    ["targetConfigConvergence", undefined],
  ] as const) {
    expect(defaults.budget(phase)).toBe(budget);
    expect(explicit.budget(phase)).toBe(5_000);
  }
});

it("allows plugins to finish beyond their former aggregate deadline", async () => {
  const phase = "plugins";
  const databasePath = resolveOpenClawStateSqlitePath(process.env);
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  for (const file of [databasePath, `${databasePath}-wal`]) {
    fs.writeFileSync(file, "");
    fs.truncateSync(file, 1024 ** 3);
  }
  vi.spyOn(defaultRuntime, "exit").mockImplementation(() => {
    throw new Error("Finalization exited before the measured work completed");
  });
  const { lifecycle, stopChildren, hold } = finalization(undefined, false, false);
  const { work, entered, running } = hold(phase);
  await entered;
  try {
    await vi.advanceTimersByTimeAsync(600_001);
    expect(stopChildren).not.toHaveBeenCalled();
  } finally {
    work.resolve();
    await running;
  }
  expect(lifecycle.phaseTimings).toContainEqual(
    expect.objectContaining({ phase, outcome: "completed" }),
  );
});

it("renews a long finalization phase and releases its heartbeat after failure", async () => {
  const { lifecycle, read } = finalization(ABANDONED_UPDATE_RUN_MS * 2);
  const initial = read();
  expect(initial).toBeDefined();
  expect(initial.origin.driver?.pid).toBe(process.pid);
  const phase = createDeferredCore();
  const heartbeat = vi.spyOn(ledger, "heartbeatUpdateRun");
  const running = lifecycle.run("plugins", () => phase.promise);
  const settled = expect(running).rejects.toThrow("plugin repair failed");

  await vi.advanceTimersByTimeAsync(ABANDONED_UPDATE_RUN_MS + UPDATE_RUN_HEARTBEAT_MS);
  const observed = read();
  expect(observed?.status).toBe("running");
  expect(observed?.updatedAtMs).toBeGreaterThan(initial.updatedAtMs + ABANDONED_UPDATE_RUN_MS);
  phase.reject(new Error("plugin repair failed"));
  await settled;
  expect(heartbeat).toHaveBeenCalled();
  heartbeat.mockClear();
  const finishedPhase = read();
  expect(finishedPhase?.steps).toContainEqual(
    expect.objectContaining({
      step: "finalize:plugins",
      status: "failed",
      failureFacts: [
        { check: "plugins", code: "finalization-failed", message: "plugin repair failed" },
      ],
    }),
  );
  await vi.advanceTimersByTimeAsync(UPDATE_RUN_HEARTBEAT_MS * 2);
  expect(heartbeat).not.toHaveBeenCalled();
  expect(read()).toEqual(finishedPhase);
  lifecycle.complete(1);
});

it("continues finalization after heartbeat errors and warns once for the run", async () => {
  const { lifecycle, stopChildren, read } = finalization(ABANDONED_UPDATE_RUN_MS * 2);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(ledger, "heartbeatUpdateRun").mockImplementation(() => {
    throw new Error("SQLITE_BUSY: database is locked");
  });
  for (const phase of ["plugins", "completionCache"] as const) {
    const work = createDeferredCore();
    const running = lifecycle.run(phase, () => work.promise);
    await vi.advanceTimersByTimeAsync(UPDATE_RUN_HEARTBEAT_MS * 2);
    expect(stopChildren).not.toHaveBeenCalled();
    work.resolve();
    await expect(running).resolves.toBeUndefined();
  }
  lifecycle.complete(0);
  expect(read()?.status).toBe("succeeded");
  expect(warning).toHaveBeenCalledTimes(1);
  expectMessages(warning, "SQLITE_BUSY");
});

it.each([false, true])(
  "expires Doctor work at its deadline after custody and despite progress=%s",
  async (progress) => {
    vi.useFakeTimers({
      toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const writeJson = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    const lifecycle = new UpdateFinalizationLifecycle(true, 1_000, () => {});
    const custodyEntered = createDeferredCore();
    const custodyReady = createDeferredCore();
    const workEntered = createDeferredCore<{
      signal: AbortSignal;
      capture: NonNullable<ReturnType<typeof captureUpdateFinalizationDoctorOutput>>;
    }>();
    const settled = createDeferredCore();
    let finished = false;
    const running = withCliProcessScope(() =>
      lifecycle.run(
        "doctor",
        async ({ signal }) => {
          const capture = captureUpdateFinalizationDoctorOutput("pre-plugin")!;
          capture(Buffer.from("STEP active fixture-validation"), "stderr");
          workEntered.resolve({ signal, capture });
          await settled.promise;
        },
        undefined,
        {
          enter: async () => {
            custodyEntered.resolve();
            await custodyReady.promise;
          },
        },
      ),
    ).then(
      () => {
        finished = true;
        return undefined;
      },
      (error: unknown) => {
        finished = true;
        return error;
      },
    );
    const beforeCompletion = <T>(admission: Promise<T>) =>
      Promise.race([
        admission,
        running.then((error) => {
          throw error instanceof Error
            ? error
            : new Error("Doctor work completed before fixture admission", { cause: error });
        }),
      ]);
    try {
      await beforeCompletion(custodyEntered.promise);
      await vi.advanceTimersByTimeAsync(350);
      expect(finished).toBe(false);
      custodyReady.resolve();
      const { signal, capture } = await beforeCompletion(workEntered.promise);
      await vi.advanceTimersByTimeAsync(649);
      expect(signal.aborted).toBe(false);
      if (progress) {
        capture(Buffer.from("\nPROGRESS fixture-validation"), "stderr");
      }
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      expect(signal.reason.message).toContain("timed out in doctor after 1000ms");
      expect(finished).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      settled.resolve();
      expect(await running).toBe(signal.reason);
      expect(vi.getTimerCount()).toBe(0);
      expect(lifecycle.phaseTimings).toEqual([
        { phase: "doctor", startedOffsetMs: 0, durationMs: 1_100, outcome: "failed" },
      ]);
      lifecycle.complete(1);
      expect(writeJson).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "failed",
          stuckPhase: "doctor",
          doctorOutput: expect.objectContaining({
            stderr: expect.objectContaining({
              excerpt: expect.stringContaining(
                progress ? "PROGRESS fixture-validation" : "STEP active fixture-validation",
              ),
            }),
          }),
        }),
      );
    } finally {
      custodyReady.resolve();
      settled.resolve();
      await running;
    }
  },
);
