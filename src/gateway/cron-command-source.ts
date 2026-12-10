import { runCronCommandJob } from "../cron/command-runner.js";
import type { CronStoredJob } from "../cron/types.js";
import {
  captureExecRequestOwners,
  retainExecRequestProcess,
  withExecRequestTurn,
} from "../infra/exec-request-context.js";
import { restoreCronOperatorSource } from "./cron-operator-source.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

/** Admit the saved requester once; named-person permission writers own later cancellation. */
export async function withCronHostProcessSource<T>(
  params: {
    job: CronStoredJob;
    abortSignal?: AbortSignal;
    deliveryAttemptFence: Parameters<typeof restoreCronOperatorSource>[0]["deliveryAttemptFence"];
    sourceGuard?: () => void;
  },
  resolveGatewayContext: (() => GatewayRequestContext | undefined) | undefined,
  run: (abortSignal: AbortSignal | undefined) => Promise<T>,
) {
  // Jobs without a stored source keep their existing profile/legacy execution path.
  const operator = await restoreCronOperatorSource({
    job: params.job,
    context: resolveGatewayContext?.(),
    signal: params.abortSignal,
    executionHost: "gateway",
    deliveryAttemptFence: params.deliveryAttemptFence,
    sourceGuard: params.sourceGuard,
  });
  const identity = {
    runId: `cron:${params.job.id}`,
    initiatingPersonalOperator: operator?.authority,
  };
  try {
    return await withExecRequestTurn({ identity, abortSignal: params.abortSignal }, async () => {
      const owners = captureExecRequestOwners(identity);
      const signals = [
        params.abortSignal,
        operator?.authority.signal,
        ...(owners ?? []).map((owner) => owner.signal),
      ].filter((signal): signal is AbortSignal => signal !== undefined);
      const abortSignal = signals.length ? AbortSignal.any(signals) : undefined;
      const running = run(abortSignal);
      retainExecRequestProcess(
        owners,
        running.then(() => undefined),
      );
      return await running;
    });
  } finally {
    operator?.release();
  }
}

export function runCronCommandUnderSource(
  params: {
    job: CronStoredJob;
    abortSignal?: AbortSignal;
    deliveryAttemptFence: Parameters<typeof restoreCronOperatorSource>[0]["deliveryAttemptFence"];
  },
  resolveGatewayContext: (() => GatewayRequestContext | undefined) | undefined,
) {
  return withCronHostProcessSource(params, resolveGatewayContext, (abortSignal) =>
    runCronCommandJob({ job: params.job, abortSignal, nowMs: Date.now }),
  );
}
