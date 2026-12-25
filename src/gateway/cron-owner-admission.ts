import { noteActiveCronJobOperator } from "../cron/active-jobs.js";
import { tryResolveCronJobEffectiveAgentId } from "../cron/agent-id.js";
import { resolveScheduledRequester } from "../cron/execution-context.js";
import { CronHostRefusalError } from "../cron/host-refusal.js";
import {
  assertCronOccurrenceHumanOwner,
  CronHumanOwnerUnavailableError,
} from "../cron/human-owner.js";
import type { CronStoredJob } from "../cron/types.js";
import { isAbortError } from "../infra/abort-signal.js";
import { isOperatorAuthorityUnavailable } from "../infra/operator-authority-error.js";
import { GatewayDispatchUnavailableError } from "../infra/restart-recovery-errors.js";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";
import { admitScheduledRequesterGrant, assertProfileSignInRemains } from "./operator-admission.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

export async function admitCronHostRun(params: {
  job: CronStoredJob;
  context: GatewayRequestContext | undefined;
  assertCurrent?: () => void;
  signal?: AbortSignal;
  sandboxed?: boolean;
}) {
  const { job, context } = params;
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    params.assertCurrent?.();
  };
  const requester = resolveScheduledRequester(job);
  if (requester.kind === "unknown") {
    return undefined;
  }
  const action = "run this automation";
  try {
    if (!context) {
      throw new Error("Automation host access requires its live Gateway.");
    }
    assertCurrent();
    await assertCronOccurrenceHumanOwner(job);
    await assertCronOwnerSignIn(job, context);
    const agentId = tryResolveCronJobEffectiveAgentId(job, context.cron.getDefaultAgentId());
    if (!agentId) {
      throw new OperatorRefusalError("agent-not-in-role", { action });
    }
    const config = (context.getCommittedRuntimeConfig ?? context.getRuntimeConfig)();
    const admission = await admitScheduledRequesterGrant(config, agentId, requester);
    assertCurrent();
    if (!admission) {
      throw new OperatorRefusalError("requester-access-ended", { action });
    }
    const scopes = admission.ceiling?.scopes ?? ["operator.admin"];
    if (!operatorScopeSatisfied("operator.write", scopes)) {
      throw new OperatorRefusalError("role-denies", { action });
    }
    if (admission.sandboxRequired && !params.sandboxed) {
      throw new OperatorRefusalError("automation-host-sandbox-required", { action });
    }
    const profileId =
      admission.principal.kind === "profile" ? admission.principal.profileId : undefined;
    noteActiveCronJobOperator(job.id, profileId);
    return { ...admission, config, scopes, profileId };
  } catch (error) {
    if (
      isOperatorAuthorityUnavailable(error) ||
      error instanceof CronHumanOwnerUnavailableError ||
      (error instanceof GatewayDispatchUnavailableError && error.retryable) ||
      params.signal?.aborted ||
      isAbortError(error)
    ) {
      throw error;
    }
    throw new CronHostRefusalError(error);
  }
}

export async function assertCronOwnerSignIn(
  job: CronStoredJob,
  context: GatewayRequestContext | undefined,
): Promise<void> {
  const requester = resolveScheduledRequester(job);
  if (!context || requester.kind !== "profile") {
    return;
  }
  try {
    await assertProfileSignInRemains(requester.profileId, context);
  } catch (error) {
    if (isOperatorAuthorityUnavailable(error)) {
      throw new CronHumanOwnerUnavailableError("access-check-unavailable", true);
    }
    if (error instanceof OperatorRefusalError) {
      throw new CronHumanOwnerUnavailableError(error.refusal);
    }
    throw error;
  }
}
