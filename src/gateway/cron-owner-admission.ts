import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { sessionCreatorProfileId } from "../config/sessions/session-entry-provenance.js";
import { noteActiveCronJobOperator } from "../cron/active-jobs.js";
import {
  resolveCronJobEffectiveAgentId,
  tryResolveCronJobEffectiveAgentId,
} from "../cron/agent-id.js";
import { checksCronOwnerAtStart, resolveScheduledRequester } from "../cron/execution-context.js";
import { CronHostRefusalError } from "../cron/host-refusal.js";
import {
  assertCronOccurrenceHumanOwner,
  CronHumanOwnerUnavailableError,
} from "../cron/human-owner.js";
import type { CronStoredJob } from "../cron/types.js";
import { isAbortError } from "../infra/abort-signal.js";
import {
  GatewayOperatorAccessUnavailableError,
  isOperatorAuthorityUnavailable,
} from "../infra/operator-authority-error.js";
import { GatewayDispatchUnavailableError } from "../infra/restart-recovery-errors.js";
import { resolveGatewayOperatorAccessAuthority } from "./operator-access-policy.js";
import {
  admitScheduledHostRequester,
  admitScheduledRequesterGrant,
  assertProfileSignInRemains,
} from "./operator-admission.js";
import {
  AutomationEditError,
  isOwnerAccessMissing,
  OperatorRefusalError,
} from "./operator-refusal.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

export async function admitCronHostRun(params: {
  job: CronStoredJob;
  context: GatewayRequestContext | undefined;
  assertCurrent?: () => void;
  signal?: AbortSignal;
  sandboxed?: boolean;
  watcher?: true;
}) {
  const { job, context } = params;
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    params.assertCurrent?.();
  };
  if (params.watcher ? !job.accessSource : !checksCronOwnerAtStart(job)) {
    const owner = resolveScheduledRequester(job);
    const agentId =
      context && tryResolveCronJobEffectiveAgentId(job, context.cron.getDefaultAgentId());
    if (context && agentId && owner.kind === "profile") {
      const config = (context.getCommittedRuntimeConfig ?? context.getRuntimeConfig)();
      try {
        await admitScheduledRequesterGrant(config, agentId, owner, undefined, null);
      } catch (error) {
        if (isOwnerAccessMissing(error)) {
          throw new CronHostRefusalError(error, false);
        }
      }
    }
    return undefined;
  }
  const sender = job.accessSource?.watcher;
  const requester =
    typeof sender === "object"
      ? { kind: "channel" as const, requester: sender }
      : resolveScheduledRequester(job);
  if (requester.kind === "unknown") {
    return undefined;
  }
  const needsOwnerSender =
    requester.kind === "channel" &&
    (requester.profileId === GATEWAY_OWNER_PROFILE_ID ||
      (params.watcher === true && !params.sandboxed));
  try {
    if (!context) {
      throw new GatewayOperatorAccessUnavailableError();
    }
    assertCurrent();
    await assertCronOccurrenceHumanOwner(job);
    await assertRequesterSignIn(requester, context);
    const config = (context.getCommittedRuntimeConfig ?? context.getRuntimeConfig)();
    const admission = await admitScheduledHostRequester({
      config,
      agentId: tryResolveCronJobEffectiveAgentId(job, context.cron.getDefaultAgentId()),
      requester,
      sandboxed: params.sandboxed,
      requireOwner: needsOwnerSender && !requester.scopeLimit,
      assertCurrent,
    });
    noteActiveCronJobOperator(job.id, admission.profileId);
    return { ...admission, config };
  } catch (error) {
    if (
      error instanceof CronHumanOwnerUnavailableError ||
      (error instanceof GatewayDispatchUnavailableError && error.retryable) ||
      params.signal?.aborted ||
      isAbortError(error)
    ) {
      throw error;
    }
    throw new CronHostRefusalError(
      error,
      needsOwnerSender && error instanceof OperatorRefusalError,
    );
  }
}

export async function prepareCronReportRemoval(
  job: CronStoredJob,
  context: GatewayRequestContext,
  assertCaller: () => void,
  ownsReport: () => boolean,
) {
  const readConfig = () => (context.getCommittedRuntimeConfig ?? context.getRuntimeConfig)();
  const assertCurrent = () => {
    assertCaller();
    const current = context.cron.getJob(job.id);
    const owner = current?.ownerProfileId;
    const actor = current?.createdActor;
    const creator = sessionCreatorProfileId(actor);
    if (
      !ownsReport() ||
      (actor?.type !== "agent" && !actor?.delegatedBy) ||
      current?.scheduledToolPolicy?.mode !== "account" ||
      current.pendingOwnerProfileId ||
      current.useTransferredOwnerAccount ||
      (creator && creator !== GATEWAY_OWNER_PROFILE_ID && creator !== owner)
    ) {
      throw new AutomationEditError("owner");
    }
    if (owner) {
      resolveGatewayOperatorAccessAuthority(owner, readConfig());
    }
  };
  assertCurrent();
  const requester = resolveScheduledRequester(job);
  if (requester.kind !== "unknown") {
    const agentId = resolveCronJobEffectiveAgentId(job, context.cron.getDefaultAgentId());
    await assertRequesterSignIn(requester, context);
    if (!(await admitScheduledRequesterGrant(readConfig(), agentId, requester))) {
      throw new AutomationEditError("owner");
    }
  }
  return assertCurrent;
}

export async function assertCronOwnerSignIn(
  job: CronStoredJob,
  context: GatewayRequestContext | undefined,
): Promise<void> {
  if (checksCronOwnerAtStart(job)) {
    await assertRequesterSignIn(resolveScheduledRequester(job), context);
  }
}

async function assertRequesterSignIn(
  requester: ReturnType<typeof resolveScheduledRequester>,
  context: GatewayRequestContext | undefined,
): Promise<void> {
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
