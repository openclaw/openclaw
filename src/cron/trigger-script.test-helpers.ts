import { toolGrantNames } from "../shared/tool-grant.js";
import type { CronCompletionDeliveryFence } from "./delivery-attempt-fence.js";
import { makeCronJob } from "./delivery.test-helpers.js";
import type { ScheduledOccurrence } from "./scheduled-occurrence.js";
import { TEST_SCHEDULED_OCCURRENCE } from "./scheduled-occurrence.test-support.js";
import type { CronExecutionIdentityAdmission } from "./service/state.js";
import { createCronScriptRuntime } from "./trigger-script.js";
import type { CronStoredJob } from "./types.js";

type RuntimeDeps = Parameters<typeof createCronScriptRuntime>[0];
type ScriptFixture = Omit<
  Parameters<NonNullable<RuntimeDeps["prepareRuntime"]>>[0],
  "runtimeConfig" | "signal"
> & {
  script: string;
  state: unknown;
  toolsAllowExact?: true;
  declarationKey?: string;
  scribeReaders?: Extract<CronStoredJob["payload"], { kind: "agentTurn" }>["scribeReaders"];
  streamBatch?: string;
  timeoutSeconds?: number;
  toolBudget?: number;
  abortSignal?: AbortSignal;
  executionIdentity?: CronExecutionIdentityAdmission;
  deliveryAttemptFence?: CronCompletionDeliveryFence | null;
  occurrence?: ScheduledOccurrence;
};

export function createCronScriptRuntimeFixture(deps: RuntimeDeps) {
  const runtime = createCronScriptRuntime(deps);
  const job = (params: ScriptFixture, payload: CronStoredJob["payload"]): CronStoredJob => ({
    ...makeCronJob({
      id: params.jobId,
      agentId: params.agentId,
      declarationKey:
        params.declarationKey ??
        (params.scribeReaders ? "knowledge:scribe:knowledge:p-notes" : undefined),
      payload: { ...payload, toolsAllow: toolGrantNames(params.toolsAllow) },
      state: { triggerState: params.state },
      ...(params.scheduledToolPolicy?.mode === "account"
        ? {
            owner: {
              agentId: params.agentId ?? "main",
              sessionKey: params.scheduledToolPolicy.ownerSessionKey,
              accountId: params.scheduledToolPolicy.ownerAccountId,
            },
          }
        : {}),
    }),
    scheduledToolPolicy: params.scheduledToolPolicy,
    toolsAllowExecTarget: params.execTarget,
  });
  return {
    evaluateTrigger: (params: ScriptFixture) =>
      runtime.evaluateTrigger({
        occurrence: params.occurrence ?? TEST_SCHEDULED_OCCURRENCE,
        deliveryAttemptFence: params.deliveryAttemptFence ?? null,
        job: job(params, {
          kind: "agentTurn",
          message: "condition payload",
          toolsAllowExact: params.toolsAllowExact,
          scribeReaders: params.scribeReaders,
        }),
        script: params.script,
        state: params.state,
        streamBatch: params.streamBatch,
        abortSignal: params.abortSignal,
        executionIdentity: params.executionIdentity,
      }),
    executePayload: (params: ScriptFixture) =>
      runtime.executePayload({
        occurrence: params.occurrence ?? TEST_SCHEDULED_OCCURRENCE,
        deliveryAttemptFence: params.deliveryAttemptFence ?? null,
        job: job(params, {
          kind: "script",
          script: params.script,
          timeoutSeconds: params.timeoutSeconds,
          toolBudget: params.toolBudget,
        }),
        streamBatch: params.streamBatch,
        abortSignal: params.abortSignal,
        executionIdentity: params.executionIdentity,
      }),
  };
}
