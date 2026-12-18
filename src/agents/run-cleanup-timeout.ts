import { AsyncLocalStorage } from "node:async_hooks";
import {
  parseStrictPositiveInteger,
  resolveOptionalIntegerOption,
} from "@openclaw/normalization-core/number-coercion";
import { truncateWithMarker } from "@openclaw/normalization-core/utf16-slice";
import { raceWithTimeout } from "@openclaw/retry";
import { beginCleanupStep, finishCleanupStep } from "../infra/agent-cleanup-metrics.js";
import { formatErrorMessage } from "../infra/errors.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type CleanupFailure = "rejected" | "timeout" | "unknown";

const oneShotCleanup = resolveGlobalSingleton(
  Symbol.for("openclaw.oneShotCleanupOutcome"),
  () => new AsyncLocalStorage<{ fail: (kind: CleanupFailure) => void; background: AbortSignal }>(),
);

export function getAgentBackgroundAdmissionSignal(): AbortSignal | undefined {
  return oneShotCleanup.getStore()?.background;
}

export function recordAgentCleanupFailure(): void {
  oneShotCleanup.getStore()?.fail("unknown");
}

export function captureAgentCleanupScope(): <T>(operation: () => T) => T {
  const scope = oneShotCleanup.getStore();
  return (operation) => (scope ? oneShotCleanup.run(scope, operation) : operation());
}

export function createAgentCleanupScope(options?: { ownsOfflineState: boolean }) {
  let failure: CleanupFailure | undefined;
  const admission = new AbortController();
  const timeout = new AbortController();
  const recordFailure = (kind: CleanupFailure = "unknown") => {
    if (!failure || failure === "rejected") {
      failure = kind;
    }
    // A timed-out cleanup can hold its own root even after the command
    // starts draining. A settled failure must let healthy siblings finish.
    if (kind === "timeout") {
      timeout.abort();
    }
    if (options?.ownsOfflineState) {
      admission.abort();
    }
  };
  return {
    recordFailure,
    cleanupTimeout: timeout.signal,
    stopBackgroundAdmission: () => admission.abort(),
    get outcome(): "closed" | "uncertain" {
      return failure ? "uncertain" : "closed";
    },
    get mayHavePendingCleanup(): boolean {
      return failure === "unknown" || failure === "timeout";
    },
    async run<T>(operation: () => Promise<T>): Promise<T> {
      const parent = oneShotCleanup.getStore();
      const background = parent
        ? AbortSignal.any([parent.background, admission.signal])
        : admission.signal;
      const fail = (kind: CleanupFailure) => {
        parent?.fail(kind);
        recordFailure(kind);
      };
      return await oneShotCleanup.run({ fail, background }, operation);
    },
  };
}

const AGENT_CLEANUP_STEP_TIMEOUT_MS = 10_000;
const AGENT_CLEANUP_STEP_TIMEOUT_ENV = "OPENCLAW_AGENT_CLEANUP_TIMEOUT_MS";
const TRAJECTORY_FLUSH_TIMEOUT_ENV = "OPENCLAW_TRAJECTORY_FLUSH_TIMEOUT_MS";
const CLEANUP_TIMEOUT_DETAILS_MAX_CHARS = 512;

const CLEANUP_TIMEOUT_DETAILS_TRUNCATED_SUFFIX = "...[truncated]";

type AgentCleanupLogger = {
  warn: (message: string) => void;
};

function truncateCleanupTimeoutDetails(value: string): string {
  return truncateWithMarker(value, CLEANUP_TIMEOUT_DETAILS_MAX_CHARS, {
    marker: CLEANUP_TIMEOUT_DETAILS_TRUNCATED_SUFFIX,
    reserve: CLEANUP_TIMEOUT_DETAILS_TRUNCATED_SUFFIX.length,
    trimEnd: false,
  });
}

export async function runOwnedAgentCleanup(params: {
  runId: string;
  sessionId: string;
  oneShotCliRun?: boolean;
  settlement?: "required";
  step: string;
  cleanup: () => Promise<void>;
  log: AgentCleanupLogger;
}): Promise<void> {
  if (!params.oneShotCliRun) {
    try {
      await params.cleanup();
    } catch (error) {
      oneShotCleanup.getStore()?.fail("rejected");
      throw error;
    }
    return;
  }
  const outcome = await settleAgentCleanupStep({
    runId: params.runId,
    sessionId: params.sessionId,
    step: params.step,
    log: params.log,
    cleanup: params.cleanup,
  });
  if (typeof outcome === "object") {
    throw outcome.error;
  }
  if (outcome === "timeout" && params.settlement === "required") {
    throw new Error(
      `Agent cleanup timed out before ${params.step} settled; resource replacement refused.`,
    );
  }
}

type AgentCleanupStepParams = {
  runId: string;
  sessionId: string;
  step: string;
  cleanup: () => Promise<void>;
  getTimeoutDetails?: () => string | undefined;
  log: AgentCleanupLogger;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
};

export async function runAgentCleanupStep(params: AgentCleanupStepParams): Promise<void> {
  await settleAgentCleanupStep(params);
}

type AgentCleanupStepOutcome = "done" | "timeout" | { error: unknown };

function trackCleanupPromise(promise: Promise<AgentCleanupStepOutcome>): void {
  void trackAsyncWork(() => promise).catch(() => {});
}

async function settleAgentCleanupStep(
  params: AgentCleanupStepParams,
): Promise<AgentCleanupStepOutcome> {
  let timeoutMs = resolveOptionalIntegerOption(params.timeoutMs, { min: 1 });
  if (timeoutMs === undefined) {
    const env = params.env ?? process.env;
    timeoutMs =
      (params.step === "openclaw-trajectory-flush"
        ? parseStrictPositiveInteger(env[TRAJECTORY_FLUSH_TIMEOUT_ENV])
        : undefined) ??
      parseStrictPositiveInteger(env[AGENT_CLEANUP_STEP_TIMEOUT_ENV]) ??
      AGENT_CLEANUP_STEP_TIMEOUT_MS;
  }
  const ticket = beginCleanupStep(params.step);
  let timedOut = false;
  const cleanupPromise = Promise.resolve().then(params.cleanup);
  const observedCleanupPromise = cleanupPromise
    .then(() => {
      finishCleanupStep(ticket, timedOut ? "success" : undefined);
      return "done" as const;
    })
    .catch((error: unknown) => {
      oneShotCleanup.getStore()?.fail("rejected");
      finishCleanupStep(ticket, timedOut ? "rejection" : undefined);
      const phase = timedOut ? "rejected after timeout" : "failed";
      params.log.warn(
        `agent cleanup ${phase}: runId=${params.runId} sessionId=${params.sessionId} step=${params.step} error=${formatErrorMessage(error)}`,
      );
      return { error };
    });
  trackCleanupPromise(observedCleanupPromise);
  const result = await raceWithTimeout(
    observedCleanupPromise,
    timeoutMs,
    () => {
      timedOut = true;
      if (ticket) {
        ticket.counts.timeouts++;
      }
      return "timeout" as const;
    },
    { ref: false },
  );
  if (result === "timeout") {
    oneShotCleanup.getStore()?.fail("timeout");
    const getTimeoutDetails = params.getTimeoutDetails;
    let details: string;
    try {
      const timeoutDetails = getTimeoutDetails?.()?.trim();
      details = timeoutDetails ? ` details=${truncateCleanupTimeoutDetails(timeoutDetails)}` : "";
    } catch (error) {
      details = ` detailsError=${truncateCleanupTimeoutDetails(formatErrorMessage(error))}`;
    }
    params.log.warn(
      `agent cleanup timed out: runId=${params.runId} sessionId=${params.sessionId} step=${params.step} timeoutMs=${timeoutMs}${details}`,
    );
  }
  return result;
}
