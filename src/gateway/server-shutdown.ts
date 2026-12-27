import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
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
const getRuntimeCloseGraceMs = () =>
  resolveTimeoutMs("gateway.server-shutdown.runtime-close-grace", 5_000);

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
    timeoutMs = getRuntimeCloseGraceMs(),
  ) => {
    const work = measureGatewayCloseStep(`restart.close.${name}`, run, [["reason", reason]]);
    if (exitAfterClose && !(await settlesWithin(work, timeoutMs))) {
      shutdownLog.warn(`${name} resources remain after grace; waiting for cleanup`);
    }
    return await work;
  };
  const shutdownStep = async (
    name: string,
    fn: () => Promise<void> | void,
    inspectPending?: () => Readonly<Record<string, string | number | boolean | null>>,
    inspectDetails?: Parameters<typeof measureGatewayCloseStep>[3],
  ) => {
    const work = cleanupWork.track(async () => {
      try {
        await measureGatewayCloseStep(
          `restart.close.${name}`,
          fn,
          inspectPending ?? [["reason", reason]],
          inspectDetails,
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
    } else if (!(await settlesWithin(work, getRuntimeCloseGraceMs()))) {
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
  required?: true;
  joinedByLateSidecarCleanup?: true;
};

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

export function hasGatewayCleanupRetainedError(error: unknown): boolean {
  return collectNestedErrorCandidates(error).some(isGatewayCleanupRetainedError);
}

const CLEANUP_GRACE_MS = 5_000;

export async function runGatewayCloseSteps(params: {
  owner: {
    connectionWork: { drain: () => Promise<void> };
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
    { name: "received connection work", run: () => owner.connectionWork.drain(), required: true },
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
  const errors: Error[] = [];
  const leftovers: unknown[] = [];
  for (const step of steps) {
    try {
      const phase = `shutdown.${step.name.replace(/\s+/gu, "-")}`;
      const pending = measureGatewayCloseStep(phase, () => step.run());
      if (!params.exitAfterClose) {
        await pending;
        continue;
      }
      const graceMs =
        step.name === "gateway close"
          ? resolveTimeoutMs("gateway.server-shutdown.gateway-close-steps", 10_000)
          : resolveTimeoutMs("gateway.server-shutdown.cleanup-grace", CLEANUP_GRACE_MS);
      if (!(await settlesWithin(pending, graceMs))) {
        const message = `${step.name} cleanup exceeded ${graceMs}ms; resources remain; pending: ${formatGatewayPendingCloseSteps()}`;
        params.onError(message);
        if (step.required) {
          await pending;
          continue;
        }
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
