import { AsyncLocalStorage } from "node:async_hooks";
import {
  parseStrictPositiveInteger,
  resolveOptionalIntegerOption,
} from "@openclaw/normalization-core/number-coercion";
import { truncateWithMarker } from "@openclaw/normalization-core/utf16-slice";
import { raceWithTimeout } from "@openclaw/retry";
import { beginCleanupStep, finishCleanupStep } from "../infra/agent-cleanup-metrics.js";
import { formatErrorMessage } from "../infra/errors.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type CleanupFailure =
  | "rejected"
  | "unknown"
  | { timedOut: ReturnType<typeof AsyncWorkScope.trackPending> };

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
  let failed = false;
  let unclassified = false;
  const admission = new AbortController();
  const timeout = new AbortController();
  const pending = new WeakSet<Promise<unknown>>();
  const recordFailure = (kind: CleanupFailure = "unknown") => {
    failed = true;
    if (kind === "unknown") {
      unclassified = true;
    } else if (typeof kind === "object") {
      // Keep the real Gateway hold. Only this command can skip the cleanup,
      // including when a sibling shares the same detached root.
      kind.timedOut(pending);
      timeout.abort();
    }
    if (options?.ownsOfflineState) {
      admission.abort();
    }
  };
  return {
    recordFailure,
    cleanupTimeout: { signal: timeout.signal, pending },
    stopBackgroundAdmission: () => admission.abort(),
    get outcome(): "closed" | "uncertain" {
      return failed ? "uncertain" : "closed";
    },
    get hasUnclassifiedFailure(): boolean {
      return unclassified;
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
  const excludeFromWait = AsyncWorkScope.trackPending(observedCleanupPromise);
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
    oneShotCleanup.getStore()?.fail({ timedOut: excludeFromWait });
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
