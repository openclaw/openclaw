import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createCronRegressionState,
  createIsolatedRegressionJob,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
  type FixtureReceiptChannel,
} from "../../../test/helpers/fixture-receipts.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import * as commandExec from "../../process/exec.js";
import { isPidAlive } from "../../shared/pid-alive.js";
import { createCommandResult } from "../../test-utils/process-result.js";
import {
  clearCronJobActive,
  markCronJobActive,
  requestActiveCronJobCancellation,
} from "../active-jobs.js";
import { buildBackupScheduleJob } from "../backup-command.js";
import { runCronCommandJob } from "../command-runner.js";
import { isCronTimeoutErrorText } from "../execution-error-constants.js";
import * as proactiveReceipts from "../proactive-job-receipt.js";
import type { CronAgentExecutionPhase, CronAgentExecutionStarted } from "../types.js";
import {
  getSuspensionVisibleCronTaskRunCount,
  waitForActiveCronTaskRuns,
} from "./active-run-cancellation.js";
import { CRON_AGENT_SETUP_WATCHDOG_MS, createCronAgentWatchdog } from "./agent-watchdog.js";
import { preExecutionTimeoutErrorMessage } from "./execution-errors.js";
import type { CronServiceDeps } from "./state.js";
import { executeJobCoreWithTimeout } from "./timer-job-runner.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const expectDrained = () =>
  expect(waitForActiveCronTaskRuns(1_000)).resolves.toEqual({ drained: true, active: 0 });

function commandFixture(
  id: string,
  argv = ["unused"],
  runner: NonNullable<CronServiceDeps["runCommandJob"]> = runCronCommandJob,
) {
  const job = createIsolatedRegressionJob({
    id,
    name: id,
    scheduledAt: Date.now(),
    schedule: { kind: "every", everyMs: 60_000 },
    payload: { kind: "command", argv, timeoutSeconds: 1 },
  });
  const sendCronWebhook = vi.fn<NonNullable<CronServiceDeps["sendCronWebhook"]>>(async () => ({
    status: "delivered",
  }));
  let command: ReturnType<typeof runner> | undefined;
  const state = createCronRegressionState({
    storePath: path.join(tempDirs.make("cron-command-"), "jobs.json"),
    runIsolatedAgentJob: vi.fn(),
    runCommandJob: (params) => {
      command = runner(params);
      return command;
    },
    sendCronWebhook,
  });
  return { job, state, sendCronWebhook, settle: () => command };
}

it.for([
  [undefined, "declared", 86_400_000, 86_400_000],
  [1_001, "declared", 2_000, 2_000],
  [96_000_000, "declared", 96_000_000, 96_000_000],
  [undefined, undefined, 600_000, 86_400_000],
  [1_001, undefined, 600_000, 2_000],
  [96_000_000, undefined, 600_000, 96_000_000],
  [1_001, 45, 45_000, 45_000],
  [1_001, 0, 2_147_483_647, 2_147_483_647],
  [1_001, 86_400, 86_400_000, 86_400_000],
] as const)(
  "passes direct and scheduled backup waits to the process: setting=%s ms, saved=%s s",
  async ([configured, savedSeconds, directMs, scheduledMs], { onTestFinished }) => {
    using spawn = vi
      .spyOn(commandExec, "runCommandWithTimeout")
      .mockResolvedValue(createCommandResult());
    const { job, state } = commandFixture("backup-timeout");
    const backup = buildBackupScheduleJob(
      {
        mode: "offsite",
        everyMs: 60_000,
        location: "archive",
        namespace: "test",
        includeWorkspace: false,
      },
      configured === undefined ? {} : { timeouts: { "cron.backup": configured } },
    );
    if (backup.payload.kind !== "command") {
      throw new Error("expected backup command");
    }
    job.declarationKey = backup.declarationKey;
    job.delivery = backup.delivery;
    job.payload =
      savedSeconds === "declared"
        ? backup.payload
        : { ...backup.payload, timeoutSeconds: savedSeconds };
    onTestFinished(() => {
      clearRuntimeConfigSnapshot();
      vi.unstubAllEnvs();
    });
    vi.stubEnv("OPENCLAW_TIMEOUTS", undefined);
    setRuntimeConfigSnapshot(
      savedSeconds === "declared"
        ? { timeouts: { "cron.backup": 33_000 } }
        : configured === undefined
          ? {}
          : { timeouts: { "cron.backup": configured } },
    );

    await expect(runCronCommandJob({ job })).resolves.toMatchObject({ status: "ok" });
    await expect(
      executeJobCoreWithTimeout(state, job, { migrationPending: false }),
    ).resolves.toMatchObject({ status: "ok" });
    expect(spawn).toHaveBeenNthCalledWith(
      1,
      expect.any(Array),
      expect.objectContaining({ timeoutMs: directMs }),
    );
    expect(spawn).toHaveBeenNthCalledWith(
      2,
      expect.any(Array),
      expect.objectContaining({ timeoutMs: scheduledMs }),
    );
  },
);

describe("scheduled command timeouts", () => {
  let receipts: FixtureReceiptChannel;
  beforeAll(async () => {
    receipts = await openFixtureReceiptChannel();
  });
  afterAll(() => receipts.close());

  it.each([
    [undefined, undefined, 600_000],
    [923, undefined, 923],
    [1_200_003, undefined, 1_200_003],
    [923, 7, 7_000],
    [923, 0, 2_147_483_647],
  ] as const)(
    "passes cron.jobTimeoutMs=%s and job timeoutSeconds=%s to the process",
    async (configured, timeoutSeconds, expected) => {
      using spawn = vi.spyOn(commandExec, "runCommandWithTimeout").mockResolvedValue({
        code: 0,
        stdout: "",
        stderr: "",
        signal: null,
        killed: false,
        termination: "exit",
      });
      const { job, state } = commandFixture("command-default-timeout");
      job.delivery = { mode: "none" };
      job.payload = { kind: "command", argv: ["unused"], timeoutSeconds };
      state.deps.cronConfig = { jobTimeoutMs: configured, agentTurnTimeoutMs: 567 };
      await expect(
        executeJobCoreWithTimeout(state, job, { migrationPending: false }),
      ).resolves.toMatchObject({ status: "ok" });
      expect(spawn).toHaveBeenCalledWith(
        ["unused"],
        expect.objectContaining({ timeoutMs: expected }),
      );
    },
  );

  it.for(["deadline", "operator cancellation", "deadline before output"] as const)(
    "settles a real command after %s and reports only deadlines",
    async (interruption, { signal }) => {
      const source = path.join(tempDirs.make("cron-output-"), "pid");
      const outputReady = createDeferred();
      const captured = { stdout: "", stderr: "" };
      const realRun = commandExec.runCommandWithTimeout;
      const observeOutput = vi
        .spyOn(commandExec, "runCommandWithTimeout")
        .mockImplementation((argv, options) =>
          realRun(argv, {
            ...(typeof options === "number" ? { timeoutMs: options } : options),
            onOutputChunk(chunk, stream) {
              captured[stream] += chunk.toString();
              if (
                /synthetic progress pid=\d+\n/.test(captured.stdout) &&
                captured.stderr.includes("synthetic stderr\n")
              ) {
                outputReady.resolve();
              }
            },
          }),
        );
      const { job, state, sendCronWebhook, settle } = commandFixture("command-timeout", [
        process.execPath,
        "--input-type=module",
        "-e",
        [
          fixtureReceiptClientSource(receipts.endpoint),
          'import { writeFileSync, writeSync } from "node:fs";',
          "writeFileSync(" + JSON.stringify(source) + ", String(process.pid));",
          "sendReceipt(" + JSON.stringify(source) + ', "ready");',
          "await awaitRelease(" + JSON.stringify(source) + ', "emit");',
          "writeSync(1, 'synthetic progress pid=' + process.pid + '\\n');",
          "writeSync(2, 'synthetic stderr\\n');",
          "setInterval(() => {}, 1000);",
        ].join("\n"),
      ]);
      job.delivery = { mode: "webhook", to: "https://example.com/automation" };
      const activeJobMarker = markCronJobActive(job.id);
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      const run = executeJobCoreWithTimeout(state, job, { runId: job.id, activeJobMarker });
      try {
        await withinTest(
          awaitGateBeforeSettlement(
            receipts.waitFor(source, "ready"),
            run,
            "Scheduled command settled before child readiness",
          ),
          signal,
        );
        const pid = Number(await fs.readFile(source, "utf8"));
        expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
        expect(isPidAlive(pid)).toBe(true);
        if (interruption !== "deadline before output") {
          receipts.release(source, "emit");
          await withinTest(
            awaitGateBeforeSettlement(
              outputReady.promise,
              run,
              "Scheduled command settled before both output streams were captured",
            ),
            signal,
          );
        }
        if (interruption === "operator cancellation") {
          requestActiveCronJobCancellation(job.id, "Cancelled by operator.");
        } else {
          await vi.advanceTimersByTimeAsync(1_000);
        }
        vi.setTimerTickMode("interval");
        const result = await withinTest(run, signal);
        if (interruption === "operator cancellation") {
          await result.executionSettlement;
        }
        expect(sendCronWebhook.mock.calls.map(([params]) => params.event)).toEqual(
          interruption === "operator cancellation"
            ? []
            : [expect.objectContaining({ status: "error", error: "command timed out" })],
        );
        expect(isPidAlive(pid)).toBe(false);
        if (interruption === "operator cancellation") {
          expect(result).toMatchObject({ status: "error", error: "Cancelled by operator." });
          expect(result.failureNotificationDetail).toBeUndefined();
          return;
        }
        expect(result).toMatchObject({
          status: "error",
          error: "command timed out",
          errorClassification: { kind: "reason", reason: "timeout" },
          failureNotificationDetail: { kind: "command-timeout", mode: "wall-clock" },
          delivered: true,
        });
        expect(result.diagnostics?.entries).toContainEqual(
          expect.objectContaining({ source: "exec", severity: "error" }),
        );
        if (interruption === "deadline before output") {
          expect(captured).toEqual({ stdout: "", stderr: "" });
          expect(result.summary).toBeUndefined();
        } else {
          expect(result.summary).toContain("synthetic progress");
          expect(result.summary).toContain("synthetic stderr");
          expect(Number(result.summary?.match(/pid=(\d+)/)?.[1])).toBe(pid);
        }
      } finally {
        try {
          requestActiveCronJobCancellation(job.id, "Test cleanup.");
          vi.setTimerTickMode("interval");
          await run;
          await settle();
          await expectDrained();
        } finally {
          clearCronJobActive(job.id, activeJobMarker);
          observeOutput.mockRestore();
          vi.useRealTimers();
        }
      }
    },
  );

  it.each(["timeout", "revoked"] as const)(
    "preserves command timeout and live authority through delayed preflight: %s",
    async (completion) => {
      vi.useFakeTimers();
      const preflightStarted = createDeferred();
      const releasePreflight = createDeferred();
      const originalRead = proactiveReceipts.readDefaultProactiveJobReceiptsByKeyAsync;
      const readReceipt = vi
        .spyOn(proactiveReceipts, "readDefaultProactiveJobReceiptsByKeyAsync")
        .mockImplementationOnce(async (...args) => {
          preflightStarted.resolve();
          await releasePreflight.promise;
          return await originalRead(...args);
        });
      const command = createDeferred<Awaited<ReturnType<typeof runCronCommandJob>>>();
      const commandStarted = createDeferred();
      let commandSignal: AbortSignal | undefined;
      const runCommandJob = vi.fn<NonNullable<CronServiceDeps["runCommandJob"]>>((params) => {
        commandSignal = params.abortSignal;
        commandStarted.resolve();
        return command.promise;
      });
      const { job, state } = commandFixture("stuck-command", ["unused"], runCommandJob);
      job.delivery = { mode: "none" };
      const activeJobMarker = markCronJobActive(job.id);
      let settled = false;
      const run = executeJobCoreWithTimeout(state, job, { activeJobMarker }).then((result) => {
        settled = true;
        return result;
      });
      try {
        await awaitGateBeforeSettlement(
          preflightStarted.promise,
          run,
          "Scheduled command settled before its migration preflight",
        );
        await vi.advanceTimersByTimeAsync(500);
        expect(settled).toBe(false);
        expect(runCommandJob).not.toHaveBeenCalled();
        if (completion === "revoked") {
          clearCronJobActive(job.id, activeJobMarker);
        }
        releasePreflight.resolve();
        if (completion === "revoked") {
          await expect(run).rejects.toThrow("Gateway restarting.");
          expect(runCommandJob).not.toHaveBeenCalled();
          await expectDrained();
          return;
        }
        await awaitGateBeforeSettlement(
          commandStarted.promise,
          run,
          "Scheduled command settled before entering the abort-ignoring runner",
        );
        await vi.advanceTimersByTimeAsync(499);
        expect(commandSignal?.aborted).toBe(false);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(commandSignal?.aborted).toBe(true);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(await run).toMatchObject({
          status: "error",
          error: "cron: job execution timed out",
        });
        expect(getSuspensionVisibleCronTaskRunCount()).toBe(1);
        command.resolve({ status: "ok", summary: "late completion" });
        await expectDrained();
        expect(getSuspensionVisibleCronTaskRunCount()).toBe(0);
      } finally {
        releasePreflight.resolve();
        command.resolve({ status: "ok" });
        try {
          await run.catch(() => undefined);
        } finally {
          readReceipt.mockRestore();
          clearCronJobActive(job.id, activeJobMarker);
          vi.useRealTimers();
        }
      }
    },
  );
});

describe("cron agent setup watchdog", () => {
  let dispose: (() => void) | undefined;
  afterEach(() => {
    dispose?.();
    vi.useRealTimers();
  });

  function makeWatchdog(timeoutMultiplier = 3, executionKind: "agent" | "command" = "agent") {
    vi.useFakeTimers();
    const triggerTimeout = vi.fn();
    const watchdog = createCronAgentWatchdog({
      executionKind,
      deferUntilRunner: true,
      jobTimeoutMs: CRON_AGENT_SETUP_WATCHDOG_MS * timeoutMultiplier,
      triggerTimeout,
    });
    const jobId = "watchdog-job";
    const runner = (isFallback = false) =>
      watchdog.noteRunnerStarted({ jobId, phase: "runner_entered", isFallback });
    const phase = (nextPhase: CronAgentExecutionPhase) =>
      watchdog.notePhase({ jobId, phase: nextPhase });
    const advance = async (ms: number, execution?: Omit<CronAgentExecutionStarted, "jobId">) => {
      await vi.advanceTimersByTimeAsync(ms);
      expect(triggerTimeout.mock.calls).toEqual(
        execution ? [[preExecutionTimeoutErrorMessage({ jobId, ...execution })]] : [],
      );
    };
    watchdog.start();
    dispose = watchdog.dispose;
    return { triggerTimeout, watchdog, runner, phase, advance };
  }

  it("reports the remaining cron budget without counting lane waits", async () => {
    const { watchdog, runner } = makeWatchdog();
    const budget = CRON_AGENT_SETUP_WATCHDOG_MS * 3;
    runner();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(watchdog.remainingTimeoutMs()).toBe(budget - 2_000);
    watchdog.noteLaneWait();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(watchdog.remainingTimeoutMs()).toBe(budget - 2_000);
    watchdog.noteLaneAdmitted();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(watchdog.remainingTimeoutMs()).toBe(budget - 3_000);
  });

  it.each(["setup", "execution"] as const)(
    "bounds command %s without expecting agent progress",
    async (phase) => {
      const { triggerTimeout, watchdog } = makeWatchdog(3, "command");
      if (phase === "execution") {
        watchdog.noteRunnerStarted();
      }
      await vi.advanceTimersByTimeAsync(CRON_AGENT_SETUP_WATCHDOG_MS);
      if (phase === "setup") {
        expect(triggerTimeout).toHaveBeenCalledExactlyOnceWith(
          "cron: job execution timed out (command setup before runner start)",
        );
      } else {
        expect(triggerTimeout).not.toHaveBeenCalled();
        vi.setSystemTime(Date.now() + 60 * 60_000);
        watchdog.noteLaneWait();
        watchdog.noteLaneAdmitted();
        await vi.advanceTimersByTimeAsync(CRON_AGENT_SETUP_WATCHDOG_MS * 2 - 1);
        expect(triggerTimeout).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(triggerTimeout).toHaveBeenCalledExactlyOnceWith("cron: job execution timed out");
      }
      expect(isCronTimeoutErrorText(triggerTimeout.mock.calls[0]?.[0])).toBe(true);
    },
  );

  it.each([false, true])("keeps runner guard fresh (fallback=%s)", async (isFallback) => {
    const { runner, advance } = makeWatchdog();
    runner();
    if (isFallback) {
      await advance(CRON_AGENT_SETUP_WATCHDOG_MS - 1);
      runner(true);
    }
    await advance(CRON_AGENT_SETUP_WATCHDOG_MS - 1);
    await advance(1, { phase: "runner_entered", isFallback });
  });

  it("starts a fresh setup deadline after lane admission", async () => {
    const { triggerTimeout, watchdog, advance } = makeWatchdog(2);
    watchdog.noteLaneWait();
    await advance(CRON_AGENT_SETUP_WATCHDOG_MS + 1);
    expect(watchdog.observedLaneWait()).toBe(true);
    watchdog.noteLaneAdmitted();
    expect(triggerTimeout).not.toHaveBeenCalled();
    expect(watchdog.observedLaneWait()).toBe(false);
    await vi.advanceTimersByTimeAsync(CRON_AGENT_SETUP_WATCHDOG_MS + 1);
    expect(triggerTimeout).toHaveBeenCalledTimes(1);
    expect(watchdog.observedLaneWait()).toBe(false);
  });

  it("keeps the fallback watchdog armed across later setup progress", async () => {
    const { runner, phase, advance } = makeWatchdog();
    runner();
    phase("model_call_started");
    runner(true);
    phase("runtime_plugins");
    await vi.advanceTimersByTimeAsync(CRON_AGENT_SETUP_WATCHDOG_MS / 2);
    phase("model_resolution");
    phase("auth");
    await advance(CRON_AGENT_SETUP_WATCHDOG_MS / 2, { phase: "auth" });
  });
});
