import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { PluginRuntimeCloseRetainedError } from "../plugins/runtime-close-error.js";
import {
  GatewayRetainedWorkTimeoutError,
  type AsyncWorkScope,
} from "../shared/async-work-scope.js";
import { settlesWithin } from "../shared/settle-within.js";
import { formatGatewayPendingCloseSteps, measureGatewayCloseStep } from "./restart-trace.js";
import type { GatewayCloseOptions } from "./server-public.js";

const shutdownLog = createSubsystemLogger("gateway/shutdown");
const RUNTIME_CLOSE_GRACE_MS = 5_000;

export function createGatewayCloseSteps(
  reason: string,
  warnings: string[],
  cleanupWork: AsyncWorkScope,
  exitAfterClose: boolean,
) {
  const retainedErrors: unknown[] = [];
  const measureCloseStep = async <T>(
    name: string,
    run: () => Promise<T> | T,
    timeoutMs = RUNTIME_CLOSE_GRACE_MS,
  ) => {
    const work = measureGatewayCloseStep(`restart.close.${name}`, run, [["reason", reason]]);
    if (exitAfterClose && !(await settlesWithin(work, timeoutMs))) {
      // The process watchdog bounds this join; a late success must still reach database close.
      shutdownLog.warn(`${name} resources remain after grace; waiting for cleanup`);
    }
    return await work;
  };
  const shutdownStep = async (
    name: string,
    fn: () => Promise<void> | void,
    inspectPending?: () => Readonly<Record<string, string | number | boolean | null>>,
  ) => {
    const work = cleanupWork.track(async () => {
      try {
        await measureGatewayCloseStep(
          `restart.close.${name}`,
          fn,
          inspectPending ?? [["reason", reason]],
        );
      } catch (err: unknown) {
        if (isGatewayCleanupRetainedError(err)) {
          retainedErrors.push(err);
        }
        const detail = err instanceof Error ? err.message : String(err);
        shutdownLog.warn(`${name}: ${detail}`);
        recordGatewayShutdownWarning(warnings, name);
      }
    });
    if (!exitAfterClose) {
      await work;
    } else if (!(await settlesWithin(work, RUNTIME_CLOSE_GRACE_MS))) {
      // The final persistence barrier still owns this exact operation after its grace.
      shutdownLog.warn(
        `${name}: resources remain after grace${inspectPending ? `; pending: ${JSON.stringify(inspectPending())}` : ""}`,
      );
      recordGatewayShutdownWarning(warnings, name);
    }
  };
  return { measureCloseStep, shutdownStep, retainedErrors };
}

export function recordGatewayShutdownWarning(warnings: string[], name: string): void {
  if (!warnings.includes(name)) {
    warnings.push(name);
  }
}

/** Shutdown is published before ingress closes; absent restart metadata stays absent. */
export function resolveGatewayShutdownNotice(options?: GatewayCloseOptions) {
  const restartExpectedMs = options?.restartExpectedMs;
  const updateRunId = normalizeOptionalString(options?.updateRunId);
  return {
    reason: normalizeOptionalString(options?.reason) || "gateway stopping",
    ...(typeof restartExpectedMs === "number" && Number.isFinite(restartExpectedMs)
      ? {
          restartExpectedMs: Math.max(0, Math.floor(restartExpectedMs)),
          ...(updateRunId ? { updateRunId } : {}),
        }
      : {}),
  };
}

type GatewayShutdownStep = {
  name: string;
  run: () => Promise<void> | void;
  inspectPending?: () => Readonly<Record<string, string | number | boolean>>;
  required?: true;
  joinedByLateSidecarCleanup?: true;
};

/** Cleanup leftovers require process exit, but are not a failed external stop. */
export class GatewayShutdownCleanupRetainedError extends AggregateError {
  constructor(errors: unknown[], message = "Gateway cleanup resources remain after grace") {
    super(errors, message);
    this.name = "GatewayShutdownCleanupRetainedError";
  }
}

export function isGatewayCleanupRetainedError(error: unknown): boolean {
  if (
    error instanceof GatewayShutdownCleanupRetainedError ||
    error instanceof GatewayRetainedWorkTimeoutError ||
    error instanceof PluginRuntimeCloseRetainedError
  ) {
    return true;
  }
  return (
    error instanceof AggregateError &&
    error.errors.length > 0 &&
    error.errors.every(isGatewayCleanupRetainedError)
  );
}

/** Fatal errors keep their status even when another owner still retains resources. */
export function hasGatewayCleanupRetainedError(error: unknown): boolean {
  return collectNestedErrorCandidates(error).some(isGatewayCleanupRetainedError);
}

// Healthy global retirement measured 2327ms; allow headroom without the old 80s wait.
const CLEANUP_GRACE_MS = 5_000;

/** Startup failure and public close share the same ordered dependency joins. */
export async function runGatewayCloseSteps(params: {
  owner: {
    connectionWork: {
      drain: () => Promise<void>;
      inspectPending?: () => Readonly<Record<string, string | number | boolean>>;
    };
    stopConnectionDependentSidecars: GatewayShutdownStep["run"];
    stopRegisteredGatewayLifetimeSidecars: GatewayShutdownStep["run"];
    stopRegisteredPostReadySidecars: GatewayShutdownStep["run"];
    runClosePrelude: GatewayShutdownStep["run"];
    sealAndJoinRegisteredSidecarStops: GatewayShutdownStep["run"];
  };
  exitAfterClose?: boolean;
  close: GatewayShutdownStep["run"];
  disposeTerminalSessions?: GatewayShutdownStep["run"];
  runStopHooks?: GatewayShutdownStep["run"];
  onError: (message: string) => void;
}): Promise<void> {
  const { owner } = params;
  const steps: GatewayShutdownStep[] = [
    {
      name: "connection-dependent sidecars",
      run: owner.stopConnectionDependentSidecars,
      required: true,
    },
    {
      name: "received connection work",
      run: () => owner.connectionWork.drain(),
      inspectPending: () => owner.connectionWork.inspectPending?.() ?? {},
      required: true,
    },
    ...(params.disposeTerminalSessions
      ? [{ name: "terminal sessions", run: params.disposeTerminalSessions }]
      : []),
    {
      name: "gateway lifetime sidecars",
      run: owner.stopRegisteredGatewayLifetimeSidecars,
      joinedByLateSidecarCleanup: true,
    },
    {
      name: "post-ready sidecars",
      run: owner.stopRegisteredPostReadySidecars,
      joinedByLateSidecarCleanup: true,
    },
    ...(params.runStopHooks
      ? [{ name: "gateway_stop plugin hooks", run: params.runStopHooks }]
      : []),
    { name: "gateway close prelude", run: owner.runClosePrelude },
    {
      name: "late sidecar cleanup",
      run: owner.sealAndJoinRegisteredSidecarStops,
      required: true,
    },
    { name: "gateway close", run: params.close, required: true },
  ];
  // Collect owner failures, but never release dependencies beyond a failed required join.
  const errors: Error[] = [];
  const leftovers: unknown[] = [];
  for (const step of steps) {
    try {
      // Trace consumers parse one phase token; keep the human label for errors.
      const phase = `shutdown.${step.name.replace(/\s+/gu, "-")}`;
      const pending = measureGatewayCloseStep(phase, () => step.run(), step.inspectPending);
      // Embedded hosts retain the runtime and must join every owned cleanup operation.
      if (!params.exitAfterClose) {
        await pending;
        continue;
      }
      const graceMs = step.name === "gateway close" ? 10_000 : CLEANUP_GRACE_MS;
      if (!(await settlesWithin(pending, graceMs))) {
        const message = `${step.name} cleanup exceeded ${graceMs}ms; resources remain; pending: ${formatGatewayPendingCloseSteps()}`;
        params.onError(message);
        // Grace is diagnostic for required joins: releasing the Gateway lock
        // invalidates state admission while their accepted finalizers still write.
        if (step.required) {
          await pending;
          continue;
        }
        // The required late join owns these sidecars' final settlement, including rejection.
        if (!step.joinedByLateSidecarCleanup) {
          leftovers.push(new Error(message));
        }
      }
    } catch (error) {
      const message = `shutdown step failed (${step.name}): ${formatErrorMessage(error)}`;
      params.onError(message);
      if (isGatewayCleanupRetainedError(error)) {
        leftovers.push(error);
        if (step.required) {
          break;
        }
        continue;
      }
      errors.push(new Error(message, { cause: error }));
      if (step.required) {
        break;
      }
    }
  }
  if (leftovers.length > 0) {
    const retained = new GatewayShutdownCleanupRetainedError(
      leftovers,
      leftovers.map(formatErrorMessage).join("; "),
    );
    if (errors.length === 0) {
      throw retained;
    }
    errors.push(retained);
  }
  if (errors.length > 0) {
    throw new AggregateError(
      errors,
      `Gateway shutdown did not complete cleanly: ${errors.map(formatErrorMessage).join("; ")}`,
    );
  }
}

/** Failed acquisition retains its owner when native cleanup cannot finish. */
export class GatewayStartupCleanupError extends AggregateError {
  constructor(startupError: unknown, cleanupError: unknown) {
    super([startupError, cleanupError], formatErrorMessage(startupError), { cause: startupError });
    this.name = "GatewayStartupCleanupError";
  }
}

export async function rethrowGatewayStartupError(
  error: unknown,
  cleanup: () => Promise<void> | void,
): Promise<never> {
  try {
    await cleanup();
  } catch (cleanupError) {
    throw new GatewayStartupCleanupError(error, cleanupError);
  }
  throw error;
}
