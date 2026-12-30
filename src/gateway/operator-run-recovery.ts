import {
  createAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import type { BoundParticipationCeiling } from "../agents/participation-ceiling.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  GatewayOperatorAccessUnavailableError,
  SessionAccessRefusedError,
} from "../infra/operator-authority-error.js";
import {
  intersectOperatorScopes,
  operatorScopeSatisfied,
} from "../shared/operator-scope-compat.js";
import { retainGatewayDeviceRevocation } from "./device-revocation.js";
import {
  assertProfileSignInRemains,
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
  type QueuedOperatorRecoverySource,
} from "./operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import { readGatewayRequestMutationAuthority } from "./server-methods/session-mutation-guards.js";
import type {
  GatewayRequestContext,
  GatewayRequestHandlerOptions,
} from "./server-methods/types.js";
import type { GatewayAuthenticatedUserProfile } from "./server/client-identity-types.js";
import { prepareRecoveredParticipation } from "./session-participation-recovery.js";

export type RestoredGatewayOperatorAuthority = {
  authority: AdmittedRunOperatorAuthority;
  authenticatedUserProfile?: GatewayAuthenticatedUserProfile;
  release: () => void;
};

type RestoredOperatorAdmission = RestoredGatewayOperatorAuthority & { config: OpenClawConfig };

type QueuedRecoveryParams = {
  source: unknown;
  liveAuthority?: AdmittedRunOperatorAuthority;
  held?: boolean;
  agentId?: string;
  session?: { agentId: string; sessionKey: string };
  context: OperatorAdmissionContext;
  assertCurrent: () => void;
};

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

export async function restoreGatewayQueuedOperatorRecovery(
  params: QueuedRecoveryParams & { requiredQueuedStartScope?: "operator.write" },
) {
  return admitStart(
    params,
    params.requiredQueuedStartScope ?? "operator.sessions.write",
    "run your queued request",
  );
}

export async function restoreTalkConsultOperator(params: QueuedRecoveryParams) {
  return admitStart(params, "operator.talk", "run your queued Talk request");
}

export function assertScheduledAutomationHostAllowed(
  authority: AdmittedRunOperatorAuthority,
  action = "run this automation",
): void {
  if (authority.rolePolicy?.sandboxRequired) {
    throw new OperatorRefusalError("automation-host-sandbox-required", { action });
  }
}

export async function restoreScheduledAutomationOperator(
  params: QueuedRecoveryParams & {
    requiredStartScope?: "operator.write";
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
  try {
    if (params.executionHost === "gateway") {
      assertScheduledAutomationHostAllowed(admitted.authority);
    }
    return admitted;
  } catch (error) {
    admitted.release();
    throw error;
  }
}

export async function admitPluginCommandRequester(
  params: Omit<QueuedRecoveryParams, "source"> & { source: QueuedOperatorRecoverySource },
) {
  const { source } = params;
  if (source.kind !== "gateway" || source.snapshot.sourceIngress === "principal") {
    return restoreScheduledAutomationOperator(params);
  }
  await assertProfileSignInRemains(source.snapshot.profileId, params.context);
  const snapshot = {
    ...source.snapshot,
    openclawIdPrincipal: undefined,
    sharedGeneration: undefined,
    device: undefined,
    aliasBindingIds: [],
    authPolicy: {
      generation: "",
      grantGeneration: "person",
      role: "operator",
      authMethod: "device-token",
    },
  };
  return restoreScheduledAutomationOperator({ ...params, source: { kind: "gateway", snapshot } });
}

export async function restoreWorkerProvisionOperator(
  params: QueuedRecoveryParams & { committed: boolean },
) {
  return params.committed
    ? admitQueuedSource(params)
    : admitStart(params, "operator.write", "create this worker");
}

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
  return params.session && !admitted.authority.participationCeiling
    ? admitToSession(admitted, params.session, params)
    : admitted;
}

async function admitQueuedSource(
  params: QueuedRecoveryParams,
  originStartGrant = params.liveAuthority?.originStartGrant,
): Promise<RestoredOperatorAdmission> {
  params.assertCurrent();
  const captured = decodeQueuedOperatorRecoverySource(params.source);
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
  const capturedFacts = live
    ? ({ kind: "live", authority: live, held: params.held } as const)
    : captured;
  if (capturedFacts.kind === "unavailable" || capturedFacts.kind === "channel-owner") {
    throw new OperatorRefusalError("requester-source-unavailable", {
      action: "run your saved work",
    });
  }
  const facts = { ...capturedFacts, agentId: params.agentId, originStartGrant };
  const prepared = await prepareOperatorAdmission(facts, params.context);
  try {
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
  return ceiling
    ? admitParticipation(admitted, ceiling, params.context.resolveGatewayContext?.(), params.held)
    : admitted;
}

export async function admitCronGuest(
  agentId: string,
  ceiling: BoundParticipationCeiling,
  context: GatewayRequestContext | undefined,
  startScope: "operator.cron" | "operator.write",
  scopeLimit: readonly string[] | undefined,
) {
  if (!context) {
    throw new GatewayOperatorAccessUnavailableError();
  }
  const facts = { kind: "person", snapshot: { profileId: ceiling.profileId }, agentId } as const;
  const admitted = decideOperatorAdmission(facts, await prepareOperatorAdmission(facts, context));
  if (
    ![admitted.authority.scopes, scopeLimit ?? admitted.authority.scopes].every((scopes) =>
      operatorScopeSatisfied(startScope, scopes),
    )
  ) {
    admitted.release();
    throw new OperatorRefusalError("role-denies", { action: "run this automation" });
  }
  return admitParticipation(admitted, ceiling, context, false, scopeLimit).catch(
    (error: unknown) => {
      throw error instanceof SessionAccessRefusedError
        ? new OperatorRefusalError("invitation-ended", { action: "run this automation" })
        : error;
    },
  );
}

async function admitParticipation<T extends RestoredGatewayOperatorAuthority>(
  admitted: T,
  ceiling: BoundParticipationCeiling,
  context: GatewayRequestContext | undefined,
  held?: boolean,
  scopeLimit?: readonly string[],
) {
  try {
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
      ...retainGatewayOperatorInvocation(
        admitted,
        {
          participationCeiling: participation.ceiling,
          scopeLimit,
          assertCurrent: participation.assertCurrent,
          assertFenceCurrent: participation.assertCurrent,
          release: participation.release,
        },
        held,
      ),
    };
  } catch (error) {
    admitted.release();
    throw error;
  }
}

async function admitToSession(
  admitted: RestoredOperatorAdmission,
  session: { agentId: string; sessionKey: string },
  params: QueuedRecoveryParams,
) {
  const context = params.context.resolveGatewayContext?.();
  if (!context) {
    admitted.release();
    throw new GatewayOperatorAccessUnavailableError();
  }
  const access = await import("./session-sharing-authorization-async.js");
  const { authority, release } = await access.prepareSessionPrincipalRunAuthority({
    ...session,
    context,
    profileId: admitted.authority.profileId,
    retainForRun: true,
    restored: admitted,
    assertCurrent: params.assertCurrent,
  });
  return { ...admitted, authority, release };
}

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

export async function captureGatewayOperatorContinuation(
  input: GatewayOperatorRunAdmissionInput,
): Promise<PreparedGatewayOperatorRunAuthority | undefined> {
  const inherited = input.client?.internal?.operatorRunAuthority;
  if (!inherited) {
    return prepareGatewayOperatorRunAuthority(input);
  }
  const facts = captureQueuedOperatorRecoverySource(inherited) ?? { kind: "unavailable" };
  const context = input.context.resolveGatewayContext?.() ?? input.context;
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
  const authority = createAdmittedRunOperatorAuthority({
    ...restored.authority,
    source: inherited.source,
    scopes,
    grant: decideTurnGrant(scopes),
  });
  return retainGatewayOperatorInvocation(
    { authority, release: restored.release },
    input.invocationAuthority,
  );
}
