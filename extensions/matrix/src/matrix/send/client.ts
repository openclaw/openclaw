import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import type { MatrixRuntimeClientOptions } from "../client-bootstrap.js";
import { getMatrixMonitorTaskSignal } from "../monitor/task-runner.js";
import type { MatrixClient } from "../sdk.js";
import { withMatrixSendCurrentness } from "../sdk/send-currentness.js";

type MatrixControlClientOptions = Omit<MatrixRuntimeClientOptions, "readiness">;

const loadMatrixSendClientRuntime = createLazyRuntimeModule(() => import("../client-bootstrap.js"));

export async function withResolvedMatrixSendClient<T>(
  opts: MatrixControlClientOptions & {
    signal?: AbortSignal;
    assertDirectAdapterHandoff?: () => void;
  },
  run: (client: MatrixClient, abortSignal?: AbortSignal) => Promise<T>,
): Promise<T> {
  return await withResolvedMatrixClient(
    {
      ...opts,
      // One-off outbound sends still need a started client so room encryption
      // state and live crypto sessions are available before sendMessage/sendEvent.
      readiness: "started",
    },
    (client, abortSignal) => {
      // A pre-resolved client used to skip this guard. Retirement aborts the
      // monitor signal while that client can still belong to another monitor.
      const monitorSignal = getMatrixMonitorTaskSignal();
      const signals = [opts.signal, monitorSignal, abortSignal].filter(
        (signal): signal is AbortSignal => signal !== undefined,
      );
      if (signals.length === 0 && !opts.assertDirectAdapterHandoff) {
        return run(client, abortSignal);
      }
      return withMatrixSendCurrentness(
        client,
        () => {
          opts.assertDirectAdapterHandoff?.();
          // The SDK scheduler can drain this send in another monitor's context.
          // Keep the signal captured at entry so retirement follows this send.
          monitorSignal?.throwIfAborted();
          opts.signal?.throwIfAborted();
          abortSignal?.throwIfAborted();
        },
        () => run(client, abortSignal),
        signals.length > 0 ? AbortSignal.any(signals) : undefined,
      );
    },
  );
}

export async function withResolvedMatrixControlClient<T>(
  opts: MatrixControlClientOptions,
  run: (client: MatrixClient, abortSignal?: AbortSignal) => Promise<T>,
): Promise<T> {
  return await withResolvedMatrixClient(
    {
      ...opts,
      readiness: "none",
    },
    run,
  );
}

async function withResolvedMatrixClient<T>(
  opts: MatrixControlClientOptions & { readiness: "started" | "none" },
  run: (client: MatrixClient, abortSignal?: AbortSignal) => Promise<T>,
): Promise<T> {
  if (opts.client) {
    return await run(opts.client);
  }
  const { withResolvedRuntimeMatrixClient } = await loadMatrixSendClientRuntime();
  return await withResolvedRuntimeMatrixClient(opts, run);
}
