import { runCronCommandJob } from "../cron/command-runner.js";
import type { CronStoredJob } from "../cron/types.js";
import { restoreCronOperatorSource } from "./cron-operator-source.js";
import { registerOperatorStartedWork } from "./operator-started-work.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

/** Admit the saved requester once; named-person permission writers own later cancellation. */
export async function runCronCommandUnderSource(
  params: {
    job: CronStoredJob;
    abortSignal?: AbortSignal;
    deliveryAttemptFence: Parameters<typeof restoreCronOperatorSource>[0]["deliveryAttemptFence"];
  },
  resolveGatewayContext: (() => GatewayRequestContext | undefined) | undefined,
) {
  // Jobs without a stored source keep their existing profile/legacy execution path.
  const operator = await restoreCronOperatorSource({
    job: params.job,
    context: resolveGatewayContext?.(),
    signal: params.abortSignal,
    deliveryAttemptFence: params.deliveryAttemptFence,
  });
  const started = operator
    ? registerOperatorStartedWork({
        resolveGatewayContext,
        profileId: operator.authority.profileId,
        gatewayAccessGrant: operator.authority.gatewayAccessGrant,
      })
    : undefined;
  try {
    const signals = [params.abortSignal, operator?.authority.signal, started?.signal].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    );
    // Stop reaches the runner's existing pre-spawn check and process-tree cancellation.
    const abortSignal = signals.length ? AbortSignal.any(signals) : undefined;
    return await runCronCommandJob({ job: params.job, abortSignal, nowMs: Date.now });
  } finally {
    started?.release();
    operator?.release();
  }
}
