import { setTimeout as waitForProcessTick } from "node:timers/promises";
import { vi } from "vitest";
import { getManagedProviderLocalServiceDiagnosticsForTest } from "./provider-local-service.js";

/** Runs a first acquisition that answers as soon as the spawned fixture child listens. */
export async function withSpawnReadyHealthProbe<T>(run: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    try {
      return await realFetch(input, init);
    } catch (initialError) {
      const requestUrl = input instanceof Request ? input.url : input.toString();
      const spawned = getManagedProviderLocalServiceDiagnosticsForTest().some(
        (diagnostics) => diagnostics.healthUrl === requestUrl && diagnostics.pid !== undefined,
      );
      if (!spawned || init?.signal?.aborted) {
        throw initialError;
      }

      // Production probes before and after spawn. Once diagnostics prove the
      // fixture child exists, wait for its real socket instead of its 250ms retry.
      const deadline = Date.now() + 1_000;
      let latestError = initialError;
      while (Date.now() < deadline) {
        await waitForProcessTick(5);
        try {
          return await realFetch(input, init);
        } catch (error) {
          latestError = error;
          if (init?.signal?.aborted) {
            break;
          }
        }
      }
      throw latestError;
    }
  });

  try {
    return await run();
  } finally {
    fetchSpy.mockRestore();
  }
}
