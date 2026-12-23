import { raceWithTimeout } from "@openclaw/retry";
import { monotonicNow } from "../../shared/monotonic-time.js";
import type {
  CronAgentExecutionPhase,
  CronAgentExecutionPhaseUpdate,
  CronAgentExecutionStarted,
  CronJob,
} from "../types.js";
import {
  preExecutionTimeoutErrorMessage,
  setupTimeoutErrorMessage,
  timeoutErrorMessage,
} from "./execution-errors.js";
import type { CronServiceState } from "./state.js";

const CRON_TIMEOUT_CLEANUP_GUARD_MS = 20_000;
export const CRON_AGENT_SETUP_WATCHDOG_MS = 60_000;
const MAX_BUSY_SETUP_MS = 4 * CRON_AGENT_SETUP_WATCHDOG_MS;
const BUSY_THREAD_RATIO = 0.9;
const CRON_AGENT_PRE_EXECUTION_WATCHDOG_MS = 60_000;
const CRON_AGENT_PRE_EXECUTION_MIN_WATCHDOG_MS = 1_000;

type CronAgentWatchdogState =
  | "waiting_for_runner"
  | "waiting_for_initial_progress"
  | "waiting_for_fallback_execution"
  | "executing"
  | "timed_out"
  | "disposed";

type CronAgentPhaseWatchdogStage = "pre_execution" | "execution";

const CRON_AGENT_PHASE_WATCHDOG_STAGE = {
  runner_entered: "pre_execution",
  workspace: "pre_execution",
  runtime_plugins: "pre_execution",
  before_agent_reply: "execution",
  model_resolution: "pre_execution",
  auth: "pre_execution",
  context_engine: "pre_execution",
  attempt_dispatch: "execution",
  context_assembled: "execution",
  turn_accepted: "execution",
  process_spawned: "execution",
  tool_execution_started: "execution",
  assistant_output_started: "execution",
  model_call_started: "execution",
} as const satisfies Record<CronAgentExecutionPhase, CronAgentPhaseWatchdogStage>;

function readSetupCpuMs() {
  try {
    const { user, system } = process.threadCpuUsage();
    return (user + system) / 1_000;
  } catch {
    return undefined;
  }
}

export function createCronReplacementWait(
  watchdog: ReturnType<typeof createCronAgentWatchdog> | undefined,
  fail: (reason: Error) => void,
) {
  let remainingMs = 10 * 60_000;
  return async (pending: Promise<void>) => {
    const startedAt = monotonicNow();
    const expire = () => fail(new Error("cron: Gateway runtime replacement timed out"));
    const timer = setTimeout(expire, remainingMs);
    watchdog?.noteReplacementWait(true);
    try {
      await pending;
    } catch (cause) {
      fail(new Error("cron: Gateway runtime replacement failed", { cause }));
      throw cause;
    } finally {
      clearTimeout(timer);
      remainingMs -= monotonicNow() - startedAt;
      if (remainingMs <= 0) {
        expire();
      }
      watchdog?.noteReplacementWait(false);
    }
  };
}

export function createCronAgentWatchdog(params: {
  executionKind?: "agent" | "isolated" | "command";
  deferUntilRunner: boolean;
  jobTimeoutMs: number;
  triggerTimeout: (reason: string) => void;
}) {
  let state: CronAgentWatchdogState = params.deferUntilRunner ? "waiting_for_runner" : "executing";
  let timeoutId: NodeJS.Timeout | undefined;
  let timeoutStartedAt = 0;
  let remainingTimeoutMs = params.jobTimeoutMs;
  let setupTimeoutId: NodeJS.Timeout | undefined;
  let setupTimeoutMs = CRON_AGENT_SETUP_WATCHDOG_MS;
  let setupStartedAt = 0;
  let setupElapsedMs = 0;
  let waitingForReplacement = false;
  let preExecutionTimeoutId: NodeJS.Timeout | undefined;
  let activeExecution: CronAgentExecutionStarted | undefined;
  let waitingForLane = false;
  let executionDeadlineExceeded = false;

  const setTimedOut = (reason: string, executionDeadline = false) => {
    if (state === "timed_out" || state === "disposed") {
      return;
    }
    state = "timed_out";
    executionDeadlineExceeded = executionDeadline;
    params.triggerTimeout(reason);
  };
  const startTimeout = () => {
    if (timeoutId || waitingForLane || state === "disposed" || state === "timed_out") {
      return;
    }
    timeoutStartedAt = monotonicNow();
    timeoutId = setTimeout(() => {
      const phase = activeExecution?.phase;
      setTimedOut(
        timeoutErrorMessage(activeExecution),
        state === "executing" &&
          params.executionKind !== "command" &&
          phase !== undefined &&
          CRON_AGENT_PHASE_WATCHDOG_STAGE[phase] === "execution",
      );
    }, remainingTimeoutMs);
  };
  const clearSetupTimeout = () => {
    if (!setupTimeoutId) {
      return;
    }
    clearTimeout(setupTimeoutId);
    setupTimeoutId = undefined;
  };
  const startSetupTimeout = () => {
    if (
      setupTimeoutId ||
      waitingForReplacement ||
      state !== "waiting_for_runner" ||
      waitingForLane
    ) {
      return;
    }
    setupStartedAt = monotonicNow();
    let windowStart = setupStartedAt;
    let cpuStart = params.executionKind === "isolated" ? readSetupCpuMs() : undefined;
    const onSetupTimeout = () => {
      if (state === "waiting_for_runner" && !waitingForLane) {
        const now = monotonicNow();
        const elapsed = setupElapsedMs + now - setupStartedAt;
        const cpu = cpuStart === undefined ? undefined : readSetupCpuMs();
        if (
          cpuStart !== undefined &&
          cpu !== undefined &&
          setupTimeoutMs < MAX_BUSY_SETUP_MS &&
          elapsed < MAX_BUSY_SETUP_MS &&
          now > windowStart &&
          cpu - cpuStart >= BUSY_THREAD_RATIO * (now - windowStart)
        ) {
          cpuStart = cpu;
          windowStart = now;
          setupTimeoutMs = Math.min(
            MAX_BUSY_SETUP_MS,
            Math.ceil(elapsed) + CRON_AGENT_SETUP_WATCHDOG_MS,
          );
          setupTimeoutId = setTimeout(onSetupTimeout, setupTimeoutMs - elapsed);
          return;
        }
        setTimedOut(
          params.executionKind === "command"
            ? `${timeoutErrorMessage()} (command setup before runner start)`
            : setupTimeoutErrorMessage(activeExecution),
        );
      }
    };
    setupTimeoutId = setTimeout(onSetupTimeout, setupTimeoutMs - setupElapsedMs);
  };
  const noteReplacementWait = (waiting: boolean) => {
    if (state !== "waiting_for_runner" || waiting === waitingForReplacement) {
      return;
    }
    waitingForReplacement = waiting;
    if (waiting && setupTimeoutId) {
      setupElapsedMs += monotonicNow() - setupStartedAt;
      clearSetupTimeout();
      if (setupElapsedMs >= setupTimeoutMs) {
        setTimedOut(setupTimeoutErrorMessage(activeExecution));
      }
    } else if (!waiting) {
      startSetupTimeout();
    }
  };
  const clearPreExecutionTimeout = () => {
    if (!preExecutionTimeoutId) {
      return;
    }
    clearTimeout(preExecutionTimeoutId);
    preExecutionTimeoutId = undefined;
  };
  const isWaitingForExecution = () =>
    state === "waiting_for_initial_progress" || state === "waiting_for_fallback_execution";
  const startPreExecutionTimeout = () => {
    if (preExecutionTimeoutId || waitingForLane || !isWaitingForExecution()) {
      return;
    }
    preExecutionTimeoutId = setTimeout(() => {
      if (isWaitingForExecution()) {
        setTimedOut(preExecutionTimeoutErrorMessage(activeExecution));
      }
    }, resolveCronAgentPreExecutionWatchdogMs(params.jobTimeoutMs));
  };
  const noteExecutionProgress = (info?: CronAgentExecutionStarted) => {
    if (!info) {
      return;
    }
    activeExecution = { ...activeExecution, ...info };
    const stage = info.phase ? CRON_AGENT_PHASE_WATCHDOG_STAGE[info.phase] : undefined;
    const observedInitialProgress =
      state === "waiting_for_initial_progress" &&
      info.phase !== undefined &&
      info.phase !== "runner_entered";
    const observedFallbackExecution =
      state === "waiting_for_fallback_execution" && stage === "execution";
    if (observedInitialProgress || observedFallbackExecution) {
      state = "executing";
      clearPreExecutionTimeout();
    }
  };

  return {
    start: () => {
      startTimeout();
      if (params.deferUntilRunner) {
        startSetupTimeout();
      }
    },
    noteReplacementWait,
    noteLaneWait: () => {
      waitingForLane = true;
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
        remainingTimeoutMs -= monotonicNow() - timeoutStartedAt;
      }
      clearSetupTimeout();
      clearPreExecutionTimeout();
    },
    noteLaneAdmitted: () => {
      waitingForLane = false;
      setupElapsedMs = 0;
      setupTimeoutMs = CRON_AGENT_SETUP_WATCHDOG_MS;
      startTimeout();
      startSetupTimeout();
      startPreExecutionTimeout();
    },
    noteRunnerStarted: (info?: CronAgentExecutionStarted) => {
      if (state === "disposed" || state === "timed_out") {
        return;
      }
      clearSetupTimeout();
      startTimeout();
      if (params.executionKind === "command") {
        state = "executing";
        clearPreExecutionTimeout();
        noteExecutionProgress(info);
        return;
      }
      if (info?.isFallback === true) {
        clearPreExecutionTimeout();
        state = "waiting_for_fallback_execution";
      } else if (state === "waiting_for_runner") {
        state = "waiting_for_initial_progress";
      }
      noteExecutionProgress(info);
      startPreExecutionTimeout();
    },
    notePhase: (info: CronAgentExecutionPhaseUpdate) => {
      if (state === "disposed" || state === "timed_out") {
        return;
      }
      noteExecutionProgress(info);
    },
    activeExecution: () => activeExecution,
    executionDeadlineExceeded: () => executionDeadlineExceeded,
    setupTimeoutMs: () => setupTimeoutMs,
    observedLaneWait: () => waitingForLane,
    remainingTimeoutMs: () =>
      Math.max(0, remainingTimeoutMs - (timeoutId ? monotonicNow() - timeoutStartedAt : 0)),
    dispose: () => {
      state = "disposed";
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
      clearSetupTimeout();
      clearPreExecutionTimeout();
    },
  };
}

export async function settleTimedOutCronRun(
  state: CronServiceState,
  job: CronJob,
  timeoutMs: number,
  execution?: CronAgentExecutionStarted,
  commandSettlement?: Promise<unknown>,
): Promise<void> {
  const cleanupPromise = state.deps.cleanupTimedOutAgentRun?.({ job, timeoutMs, execution });
  if (!cleanupPromise && !commandSettlement) {
    return;
  }
  const cleanup = cleanupPromise?.catch((err: unknown) => {
    state.deps.log.warn(
      { jobId: job.id, err: String(err) },
      "cron: timed-out agent cleanup failed",
    );
  });
  await raceWithTimeout(
    Promise.allSettled([cleanup, commandSettlement]),
    CRON_TIMEOUT_CLEANUP_GUARD_MS,
    () => undefined,
  );
}

function resolveCronAgentPreExecutionWatchdogMs(jobTimeoutMs: number): number {
  return Math.max(
    CRON_AGENT_PRE_EXECUTION_MIN_WATCHDOG_MS,
    Math.min(CRON_AGENT_PRE_EXECUTION_WATCHDOG_MS, Math.floor(jobTimeoutMs / 2)),
  );
}
