import {
  createAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  intersectOperatorScopes,
  operatorScopeSatisfied,
} from "../shared/operator-scope-compat.js";
import { retainGatewayDeviceRevocation } from "./device-revocation.js";
import {
  decideChannelOwnerPrincipal,
  decideOperatorAdmission,
  decideTurnGrant,
  prepareOperatorAdmission,
  type OperatorAdmissionContext,
} from "./operator-admission.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import {
  captureChannelOperatorRunAuthority,
  prepareGatewayOperatorRunAuthority,
  type GatewayOperatorRunAdmissionInput,
  type PreparedGatewayOperatorRunAuthority,
} from "./operator-run-authority.js";
import { retainGatewayOperatorInvocation } from "./operator-run-invocation.js";
import {
  decodeQueuedOperatorRecoverySource,
  type OperatorRunRecoverySnapshot,
} from "./operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import { readGatewayRequestMutationAuthority } from "./server-methods/session-mutation-guards.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
import type { GatewayAuthenticatedUserProfile } from "./server/client-identity-types.js";
import { prepareRecoveredParticipation } from "./session-participation-recovery.js";

export type RestoredGatewayOperatorAuthority = {
  authority: AdmittedRunOperatorAuthority;
  /** Only Gateway recovery reauthenticates a Control UI profile. */
  authenticatedUserProfile?: GatewayAuthenticatedUserProfile;
  release: () => void;
};

type RestoredOperatorAdmission = RestoredGatewayOperatorAuthority & { config: OpenClawConfig };

type QueuedRecoveryParams = {
  source: unknown;
  liveAuthority?: AdmittedRunOperatorAuthority;
  agentId?: string;
  context: OperatorAdmissionContext;
  assertCurrent: () => void;
};

/** Restore owner-held saved facts at the next start, never during the admitted run. */
export async function restoreGatewayOperatorSource(params: {
  snapshot: OperatorRunRecoverySnapshot;
  agentId?: string;
  context: OperatorAdmissionContext;
  assertCurrent: () => void;
}): Promise<RestoredGatewayOperatorAuthority> {
  return restoreGatewayQueuedOperatorRecovery({
    source: { kind: "gateway", snapshot: params.snapshot },
    agentId: params.agentId,
    context: params.context,
    assertCurrent: params.assertCurrent,
  });
}

/**
 * A queued native launch reuses its original authenticated source, never profile attribution.
 * Chat-like starts need the grant a live chat.send needs: operator.sessions.write.
 */
export async function restoreGatewayQueuedOperatorRecovery(
  params: QueuedRecoveryParams & { requiredQueuedStartScope?: "operator.write" },
) {
  return admitStart(
    params,
    params.requiredQueuedStartScope ?? "operator.sessions.write",
    "run your queued request",
  );
}

/** A queued Talk consult starts on the grant that created it: operator.talk, or write. */
export async function restoreTalkConsultOperator(params: QueuedRecoveryParams) {
  return admitStart(params, "operator.talk", "run your queued Talk request");
}

/** Scheduled automations start on the grant that creates them: operator.cron, or write. */
export async function restoreScheduledAutomationOperator(
  params: QueuedRecoveryParams & {
    /** Schedule forms can require write even when their payload runs in a sandbox. */
    requiredStartScope?: "operator.write";
    /** Set only by an operation that is about to execute on the Gateway host. */
    executionHost?: "gateway";
  },
) {
  const admitted = await admitStart(
    params,
    params.executionHost === "gateway"
      ? "operator.write"
      : (params.requiredStartScope ?? "operator.cron"),
    "run this automation",
    "operator.cron",
  );
  if (params.executionHost === "gateway" && admitted.authority.rolePolicy?.sandboxRequired) {
    admitted.release();
    throw new OperatorRefusalError("automation-host-sandbox-required", {
      action: "run this automation",
    });
  }
  return admitted;
}

/** First allocation needs the create grant; an uncertain committed allocation is reconciled. */
export async function restoreWorkerProvisionOperator(
  params: QueuedRecoveryParams & { committed: boolean },
) {
  return params.committed
    ? admitQueuedSource(params)
    : admitStart(params, "operator.write", "create this worker");
}

/** Admission only narrows scopes; a start also needs its grant. Channel senders need none. */
async function admitStart(
  params: QueuedRecoveryParams,
  grant: "operator.sessions.write" | "operator.talk" | "operator.cron" | "operator.write",
  action: string,
  originStartGrant?: "operator.cron",
): Promise<RestoredOperatorAdmission> {
  const admitted = await admitQueuedSource(params, originStartGrant);
  const { channelRecoverySource, scopes } = admitted.authority;
  if (
    (!channelRecoverySource || grant === "operator.write") &&
    !operatorScopeSatisfied(
      admitted.authority.participationCeiling && grant === "operator.sessions.write"
        ? "operator.sessions.read"
        : grant,
      scopes,
    )
  ) {
    admitted.release();
    throw new OperatorRefusalError("role-denies", { action });
  }
  return admitted;
}

async function admitQueuedSource(
  params: QueuedRecoveryParams,
  originStartGrant = params.liveAuthority?.originStartGrant,
): Promise<RestoredOperatorAdmission> {
  params.assertCurrent();
  const captured = decodeQueuedOperatorRecoverySource(params.source);
  // Same-process work keeps its live facts; a saved channel owner is admitted again from config.
  let live =
    captured.kind === "unavailable" || captured.kind === "channel-owner"
      ? params.liveAuthority
      : undefined;
  if (!live && captured.kind === "channel-owner") {
    const getConfig = params.context.getCommittedRuntimeConfig ?? params.context.getRuntimeConfig;
    const principal = decideChannelOwnerPrincipal(getConfig(), captured.sender);
    if (!principal) {
      throw new OperatorRefusalError("owner-removed", { action: "run your saved work" });
    }
    live = captureChannelOperatorRunAuthority({ ...principal, getRuntimeConfig: getConfig });
  }
  const capturedFacts = live ? ({ kind: "live", authority: live } as const) : captured;
  if (capturedFacts.kind === "unavailable" || capturedFacts.kind === "channel-owner") {
    throw new OperatorRefusalError("requester-source-unavailable", {
      action: "run your saved work",
    });
  }
  const facts = { ...capturedFacts, agentId: params.agentId, originStartGrant };
  const prepared = await prepareOperatorAdmission(facts, params.context);
  try {
    // This producer's custody fence checks the claim/occurrence, not requester policy.
    params.assertCurrent();
  } catch (error) {
    prepared.ingress?.release();
    prepared.identity?.release();
    throw error;
  }
  const admitted = { ...decideOperatorAdmission(facts, prepared), config: prepared.config };
  const ceiling =
    facts.kind === "gateway"
      ? facts.snapshot.participationCeiling
      : facts.kind === "live"
        ? facts.authority.participationCeiling
        : undefined;
  if (!ceiling) {
    return admitted;
  }
  try {
    const context = params.context.resolveGatewayContext?.();
    if (!context) {
      throw new OperatorRefusalError("sign-in-ended");
    }
    const participation = await prepareRecoveredParticipation({
      context,
      authority: admitted.authority,
      ceiling,
    });
    return {
      ...admitted,
      ...retainGatewayOperatorInvocation(admitted, {
        participationCeiling: participation.ceiling,
        assertCurrent: participation.assertCurrent,
        assertFenceCurrent: participation.assertCurrent,
        release: participation.release,
      }),
    };
  } catch (error) {
    admitted.release();
    throw error;
  }
}

/** A manual wake needs its actual submitter; missing authority cannot fall back to the destination. */
export async function captureManualWakeRequester(
  request: GatewayRequestHandlerOptions,
  agentId?: string,
) {
  const { client, context, signal, hasCurrentClientAuthority } = request;
  const requestAuthority = readGatewayRequestMutationAuthority(request);
  const assertCurrent =
    requestAuthority.assertAdmittedInputCurrent ?? requestAuthority.assertLifetimeCurrent;
  const release = retainGatewayDeviceRevocation(hasCurrentClientAuthority);
  try {
    const requester = await captureGatewayOperatorContinuation({
      client,
      context,
      agentId,
      hasCurrentClientAuthority,
      invocationAuthority: {
        signal,
        assertCurrent: requestAuthority.assertCurrent,
        release,
      },
    });
    if (!requester) {
      throw new OperatorRefusalError("requester-source-unavailable", {
        action: "start this system event",
      });
    }
    return { ...requester, assertCurrent };
  } catch (error) {
    release?.();
    throw error;
  }
}

/** Accepted work runs on its origin's saved facts and current policy, not its accepting request. */
export async function captureGatewayOperatorContinuation(
  input: GatewayOperatorRunAdmissionInput,
): Promise<PreparedGatewayOperatorRunAuthority | undefined> {
  const inherited = input.client?.internal?.operatorRunAuthority;
  if (!inherited) {
    return prepareGatewayOperatorRunAuthority(input);
  }
  const facts = captureQueuedOperatorRecoverySource(inherited) ?? { kind: "unavailable" };
  const context = input.context.resolveGatewayContext?.() ?? input.context;
  // In-run continuations re-admit without a start grant: a started run finishes.
  const restored = await admitQueuedSource({
    source: facts,
    liveAuthority: inherited,
    agentId: input.agentId,
    context,
    assertCurrent: () => {},
  });
  const scopes = intersectOperatorScopes(
    restored.authority.scopes,
    input.client?.connect.scopes ?? [],
  );
  // Only the source cancellation survives an in-process handoff. A request or
  // invocation can end normally while the accepted child is still running.
  const sourceSignal = inherited.invocation ? undefined : inherited.signal;
  const restoredSignal = restored.authority.signal;
  const authority = createAdmittedRunOperatorAuthority({
    ...restored.authority,
    signal:
      sourceSignal && restoredSignal && sourceSignal !== restoredSignal
        ? AbortSignal.any([sourceSignal, restoredSignal])
        : (sourceSignal ?? restoredSignal),
    // One origin keeps one comparable source identity, as completion batches require.
    source: inherited.source,
    scopes,
    grant: decideTurnGrant(scopes),
  });
  return retainGatewayOperatorInvocation(
    { authority, release: restored.release },
    input.invocationAuthority,
  );
}
