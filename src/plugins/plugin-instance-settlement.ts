import { formatErrorMessage, toErrorObject } from "../infra/errors.js";
import { PluginInstanceDrainTimeoutError } from "./plugin-instance-error.js";
import type { PluginInstanceCall } from "./plugin-instance-scope.js";

/** Observers never revoke admitted work; cancellation removes only their waiter. */
export async function waitForPluginInstanceSettlement(
  pluginId: string,
  waiters: Set<() => void>,
  settled: () => boolean,
  signal: AbortSignal | number,
): Promise<void> {
  if (typeof signal === "number") {
    const timeoutMs = signal;
    const deadline = new AbortController();
    const timer = setTimeout(() => {
      deadline.abort(new Error(`Plugin ${pluginId} still has active calls after ${timeoutMs}ms`));
    }, timeoutMs);
    try {
      await waitForPluginInstanceSettlement(pluginId, waiters, settled, deadline.signal);
    } finally {
      clearTimeout(timer);
    }
    return;
  }
  signal.throwIfAborted();
  if (settled()) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      waiters.delete(wake);
      signal.removeEventListener("abort", abort);
    };
    const wake = () => {
      if (settled()) {
        cleanup();
        resolve();
      }
    };
    const abort = () => {
      cleanup();
      reject(toErrorObject(signal.reason, `Plugin ${pluginId} work drain aborted`));
    };
    waiters.add(wake);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export function createPluginRetirementTimeout(
  pluginId: string,
  timeoutMs: number,
  phase: string,
  calls: ReadonlyMap<object, PluginInstanceCall>,
  retainedConsumerCount: number,
  settled: Promise<void>,
) {
  let admissionCount = 0;
  let cleanupCount = 0;
  for (const call of calls.values()) {
    if (call.ownerLifetime) {
      admissionCount++;
    } else if (call.cleanup) {
      cleanupCount++;
    }
  }
  const fact = {
    activeCallCount: calls.size - admissionCount,
    retainedConsumerCount,
  };
  const details = [
    `Running tasks: ${fact.activeCallCount - cleanupCount}`,
    admissionCount && `Permissions still open for background work: ${admissionCount}`,
    cleanupCount && `Cleanup tasks: ${cleanupCount}`,
    fact.retainedConsumerCount &&
      `Other parts of OpenClaw still using this plugin: ${fact.retainedConsumerCount}`,
  ].filter(Boolean);
  return new PluginInstanceDrainTimeoutError(
    `The ${pluginId} plugin is still stopping after ${timeoutMs / 1000} seconds. OpenClaw is ${phase}. ${details.join(". ")}.`,
    settled,
    {},
    fact,
  );
}

export function reportPluginCleanupFailures(
  log: { warn(message: string): void },
  pluginId: string,
  failures: unknown[],
  terminalFailures: ReadonlySet<unknown>,
) {
  for (const failure of terminalFailures) {
    if (!failures.includes(failure)) {
      failures.push(failure);
    }
  }
  if (failures.length) {
    log.warn(`Plugin ${pluginId} cleanup failed: ${failures.map(formatErrorMessage).join("; ")}`);
  }
}

export function createPluginDrainFailure(error: unknown, waitForCalls: () => Promise<void>) {
  return new PluginInstanceDrainTimeoutError(formatErrorMessage(error), waitForCalls(), {
    cause: error,
  });
}
