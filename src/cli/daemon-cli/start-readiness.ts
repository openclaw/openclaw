import { waitForGatewayHttpReadiness } from "./restart-health.js";
import type { GatewayRestartResult } from "./restart-health.types.js";

export async function waitForGatewayStartReadiness(
  healthCheck: Promise<GatewayRestartResult>,
  http: Omit<Parameters<typeof waitForGatewayHttpReadiness>[0], "onObservation">,
) {
  const stop = new AbortController();
  let latest: Awaited<ReturnType<typeof waitForGatewayHttpReadiness>> = {
    healthz: null,
    readyz: null,
  };
  return await Promise.all([
    healthCheck.then((health) => {
      if (health.waitOutcome === "stopped-free") {
        stop.abort();
      }
      return health;
    }),
    waitForGatewayHttpReadiness({
      ...http,
      signal: http.signal ? AbortSignal.any([http.signal, stop.signal]) : stop.signal,
      onObservation: (readiness) => {
        latest = readiness;
      },
    }).catch((error: unknown) => {
      const { aborted, reason } = stop.signal;
      if (aborted && (error === reason || (error instanceof Error && error.cause === reason))) {
        http.signal?.throwIfAborted();
        return latest;
      }
      throw error;
    }),
  ]);
}
