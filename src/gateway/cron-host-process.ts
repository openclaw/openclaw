import { createAdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { runCronCommandJob } from "../cron/command-runner.js";
import type { CronCompletionDeliveryFence } from "../cron/delivery-attempt-fence.js";
import type { CronStoredJob } from "../cron/types.js";
import {
  captureExecRequestOwners,
  retainExecRequestProcess,
  withExecRequestTurn,
} from "../infra/exec-request-context.js";
import { admitCronHostRun } from "./cron-owner-admission.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

export async function withCronHostProcess<T>(
  params: { job: CronStoredJob; abortSignal?: AbortSignal; assertCurrent?: () => void },
  resolveGatewayContext: (() => GatewayRequestContext | undefined) | undefined,
  run: (abortSignal: AbortSignal | undefined) => Promise<T>,
) {
  const admission = await admitCronHostRun({
    job: params.job,
    context: resolveGatewayContext?.(),
    signal: params.abortSignal,
    assertCurrent: params.assertCurrent,
  });
  const identity = {
    runId: `cron:${params.job.id}`,
    ...(admission?.profileId
      ? {
          initiatingPersonalOperator: createAdmittedRunOperatorAuthority({
            profileId: admission.profileId,
            canonicalIdentity: { profileId: admission.profileId },
            scopes: admission.scopes,
            grant: admission.grant,
            gatewayAccessGrant: admission.gatewayAccessGrant,
          }),
        }
      : {}),
  };
  return await withExecRequestTurn({ identity, abortSignal: params.abortSignal }, async () => {
    const owners = captureExecRequestOwners(identity);
    const signals = [params.abortSignal, ...(owners ?? []).map((owner) => owner.signal)].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    );
    const abortSignal = signals.length ? AbortSignal.any(signals) : undefined;
    const running = run(abortSignal);
    retainExecRequestProcess(
      owners,
      running.then(() => undefined),
    );
    return await running;
  });
}

export function runCronHostCommand(
  params: {
    job: CronStoredJob;
    abortSignal?: AbortSignal;
    deliveryAttemptFence: CronCompletionDeliveryFence | null;
  },
  resolveGatewayContext: (() => GatewayRequestContext | undefined) | undefined,
) {
  return withCronHostProcess(
    {
      job: params.job,
      abortSignal: params.abortSignal,
      assertCurrent: params.deliveryAttemptFence?.assertCurrent,
    },
    resolveGatewayContext,
    (abortSignal) => runCronCommandJob({ job: params.job, abortSignal, nowMs: Date.now }),
  );
}
