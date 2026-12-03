import { withCommandProcessScope } from "../../process/exec-spawn.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import type { GatewayLifecycleContext } from "./lifecycle-context.js";
import { createGatewayRestartDeadline } from "./restart-health-deadline.js";
import {
  DEFAULT_RESTART_HEALTH_DELAY_MS,
  waitForGatewayHealthyRestart,
  waitForGatewayHttpReadiness,
} from "./restart-health.js";

export async function waitForGatewayStartReadiness({
  context,
  port,
  deadlineMs,
}: {
  context: GatewayLifecycleContext;
  port: number;
  deadlineMs: number;
}) {
  const deadlineAt = performance.now() + deadlineMs;
  const attempts = Math.ceil(deadlineMs / DEFAULT_RESTART_HEALTH_DELAY_MS);
  const signal = getAsyncWorkSignal();
  const stopReadiness = new AbortController();
  const readinessSignal = signal
    ? AbortSignal.any([signal, stopReadiness.signal])
    : stopReadiness.signal;
  let lastReadiness: Awaited<ReturnType<typeof waitForGatewayHttpReadiness>> = {
    healthz: null,
    readyz: null,
  };
  const healthDeadline = createGatewayRestartDeadline({ timeoutMs: deadlineMs, signal });
  return await Promise.all([
    withCommandProcessScope(
      () =>
        waitForGatewayHealthyRestart({
          service: context.probeService,
          port,
          attempts,
          delayMs: DEFAULT_RESTART_HEALTH_DELAY_MS,
          timeoutMs: deadlineMs,
          deadline: healthDeadline,
          deadlineOutcome: "snapshot",
          env: context.env,
          config: context.config ?? {},
          supervisorKeepsAlive: process.platform === "darwin",
          signal,
        }),
      healthDeadline.signal,
    )
      .then((health) => {
        if (health.waitOutcome === "stopped-free") {
          stopReadiness.abort();
        }
        return health;
      })
      .finally(() => healthDeadline.dispose()),
    waitForGatewayHttpReadiness({
      config: context.config,
      port,
      attempts,
      deadlineAt,
      delayMs: DEFAULT_RESTART_HEALTH_DELAY_MS,
      signal: readinessSignal,
      onObservation: (readiness) => {
        lastReadiness = readiness;
      },
    }).catch((error: unknown) => {
      const { aborted, reason } = stopReadiness.signal;
      if (aborted && (error === reason || (error instanceof Error && error.cause === reason))) {
        signal?.throwIfAborted();
        return lastReadiness;
      }
      throw error;
    }),
  ]);
}
