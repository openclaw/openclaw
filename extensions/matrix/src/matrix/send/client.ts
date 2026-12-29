import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import type { CoreConfig } from "../../types.js";
import { resolveMatrixAccountConfig } from "../account-config.js";
import type { MatrixRuntimeClientOptions } from "../client-bootstrap.js";
import { getMatrixMonitorTaskSignal } from "../monitor/task-runner.js";
import type { MatrixClient } from "../sdk.js";
import { withMatrixSendCurrentness } from "../sdk/send-currentness.js";

type MatrixControlClientOptions = Omit<MatrixRuntimeClientOptions, "readiness">;

const loadMatrixSendClientRuntime = createLazyRuntimeModule(() => import("../client-bootstrap.js"));

export function resolveMediaMaxBytes(
  accountId: string | null | undefined,
  cfg: CoreConfig,
): number | undefined {
  const matrixCfg = resolveMatrixAccountConfig({ cfg, accountId });
  const mediaMaxMb = matrixCfg.mediaMaxMb;
  return typeof mediaMaxMb === "number" && mediaMaxMb > 0 ? mediaMaxMb * 1024 * 1024 : undefined;
}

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
      readiness: "started",
    },
    (client, abortSignal) => {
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
