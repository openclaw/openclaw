import { isDeepStrictEqual } from "node:util";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { sameScheduleLineage } from "../gateway/openclaw-id/schedule-lineage.js";
import { isSameOpenClawIdTunnelPrincipal } from "../gateway/openclaw-id/tunnel-principal.js";
import { AutomationEditError } from "../gateway/operator-refusal.js";
import {
  hasAutomationAdminDelegation,
  type OperatorRunRecoverySnapshot,
  type RestartRecoveryOperatorSource,
} from "../gateway/operator-run-recovery-source.codec.js";
import { normalizeAccountId } from "../routing/account-id.js";
import { parseSessionDeliveryRoute } from "../sessions/session-key-utils.js";
import { freezeJsonSnapshot } from "../shared/immutable-data.js";
import {
  intersectOperatorScopes,
  operatorScopeSatisfied,
} from "../shared/operator-scope-compat.js";
import { resolveScheduledPrincipal } from "./execution-context.js";
import { resolveCronAuthenticatedChannelRequester } from "./tools-allow-provenance.js";
import type { CronStoredJob } from "./types.js";

export function cronOperatorSourcesHaveSameRequester(
  previous: RestartRecoveryOperatorSource,
  fresh: RestartRecoveryOperatorSource | undefined,
) {
  if (!fresh || previous.snapshot.profileId !== fresh.snapshot.profileId) {
    return false;
  }
  if (previous.snapshot.profileId !== GATEWAY_OWNER_PROFILE_ID) {
    return true;
  }
  const a = previous.snapshot.openclawIdPrincipal;
  const b = fresh.snapshot.openclawIdPrincipal;
  if (!a || !b) {
    return a === b;
  }
  return (
    a.kind === b.kind &&
    sameScheduleLineage(a.authority, b.authority) &&
    (a.kind !== "member" || (b.kind === "member" && a.accountId === b.accountId))
  );
}

export function cronPersonalProfileMatchesOwner(
  profileId: string | undefined,
  ownerProfileId: string | undefined,
  resolveProfileId?: (profileId: string) => string | undefined,
): boolean {
  return Boolean(
    profileId &&
    ownerProfileId &&
    profileId !== GATEWAY_OWNER_PROFILE_ID &&
    ownerProfileId !== GATEWAY_OWNER_PROFILE_ID &&
    (profileId === ownerProfileId || resolveProfileId?.(ownerProfileId) === profileId),
  );
}

export function cronOperatorSnapshotMatchesOwner(
  snapshot: OperatorRunRecoverySnapshot | undefined,
  ownerProfileId: string | undefined,
  resolveProfileId?: (profileId: string) => string | undefined,
): boolean {
  if (!snapshot?.profileId || !ownerProfileId) {
    return false;
  }
  if (ownerProfileId === GATEWAY_OWNER_PROFILE_ID) {
    const principal = snapshot.openclawIdPrincipal;
    return (
      snapshot.profileId === ownerProfileId &&
      principal?.kind === "owner" &&
      Boolean(principal.authority) &&
      operatorScopeSatisfied("operator.admin", snapshot.scopes)
    );
  }
  return cronPersonalProfileMatchesOwner(snapshot.profileId, ownerProfileId, resolveProfileId);
}

function controlSourceGrant(snapshot: OperatorRunRecoverySnapshot) {
  if (snapshot.sourceIngress === "principal") {
    return {
      sourceIngress: snapshot.sourceIngress,
      grant: snapshot.grant,
      ingress: snapshot.ingress,
    };
  }
  const {
    generation: _generation,
    grantGeneration: _grantGeneration,
    fallbackCredentialGeneration: _fallbackCredentialGeneration,
    ...authPolicy
  } = snapshot.authPolicy;
  return {
    sourceIngress: snapshot.sourceIngress,
    grant: snapshot.grant,
    authPolicy,
    device: snapshot.device ? { deviceId: snapshot.device.deviceId } : undefined,
  };
}

export function retainCronOperatorSource(params: {
  job: CronStoredJob;
  currentExecutionRevision: string;
  executionChanged: boolean;
  fresh?: RestartRecoveryOperatorSource;
  operatorSourceCaller?: CronStoredJob["owner"];
  resolveProfileId?: (profileId: string) => string | undefined;
  ownerDeviceAction?: "control" | "replace";
  renewSignIn?: boolean;
}): {
  operatorSource?: RestartRecoveryOperatorSource;
  retention: "fresh" | "narrowed" | "original";
} {
  const previous = params.job.operatorSource;
  const fresh = params.fresh;
  const controlOnly =
    !params.job.openClawIdSuspension &&
    !params.job.requiresOperatorSource &&
    !params.executionChanged;
  if (!previous) {
    const caller = params.operatorSourceCaller;
    const principal =
      fresh && caller && params.job.ownerProfileId
        ? resolveScheduledPrincipal(params.job, { trigger: "cron", agentId: fresh.agentId })
        : undefined;
    const differentConversation =
      caller &&
      principal &&
      "parent" in principal &&
      (caller.agentId !== principal.parent.agentId ||
        caller.sessionKey !== principal.parent.sessionKey ||
        (params.job.owner?.sessionKey === principal.parent.sessionKey &&
          normalizeAccountId(caller.accountId) !==
            normalizeAccountId(
              params.job.owner.accountId ??
                parseSessionDeliveryRoute(principal.parent.sessionKey)?.accountId,
            )));
    if (
      fresh &&
      params.job.ownerProfileId &&
      (differentConversation ||
        !cronOperatorSnapshotMatchesOwner(
          fresh.snapshot,
          params.job.ownerProfileId,
          params.resolveProfileId,
        ))
    ) {
      if (!controlOnly) {
        throw new AutomationEditError("requester");
      }
      return { operatorSource: undefined, retention: "original" };
    }
    return controlOnly && resolveCronAuthenticatedChannelRequester(params.job)
      ? { operatorSource: undefined, retention: "original" }
      : { operatorSource: fresh, retention: "fresh" };
  }
  const replaceRemovedDevice = params.ownerDeviceAction === "replace";
  if (replaceRemovedDevice) {
    const original = previous.source.snapshot.openclawIdPrincipal;
    const replacement = fresh?.snapshot.openclawIdPrincipal;
    if (
      !original?.authority ||
      !replacement?.authority ||
      original.kind !== replacement.kind ||
      !sameScheduleLineage(original.authority, replacement.authority) ||
      (original.kind === "member" &&
        replacement.kind === "member" &&
        original.accountId !== replacement.accountId) ||
      fresh?.snapshot.sourceIngress !== "control-ui" ||
      fresh.snapshot.participationCeiling ||
      fresh.snapshot.profileId !== previous.source.snapshot.profileId ||
      !isDeepStrictEqual(fresh.snapshot.grant, previous.source.snapshot.grant)
    ) {
      throw new AutomationEditError("device");
    }
  }
  if (controlOnly && previous.executionRevision !== params.currentExecutionRevision) {
    throw new AutomationEditError("changed");
  }
  const participantControl = controlOnly && previous.source.snapshot.participationCeiling;
  if (!controlOnly && !fresh) {
    if (params.executionChanged) {
      throw new AutomationEditError("requester");
    }
    return { operatorSource: fresh, retention: "fresh" };
  }
  const compatibleRequester =
    !participantControl && cronOperatorSourcesHaveSameRequester(previous.source, fresh);
  const sameDevice = isSameOpenClawIdTunnelPrincipal(
    previous.source.snapshot.openclawIdPrincipal,
    fresh?.snapshot.openclawIdPrincipal,
  );
  const sameParent =
    previous.source.kind !== "gateway" &&
    fresh?.kind !== "gateway" &&
    previous.source.agentId === fresh?.agentId &&
    previous.source.sessionKey === fresh?.sessionKey;
  if (compatibleRequester && !controlOnly && !replaceRemovedDevice) {
    return { operatorSource: fresh, retention: "fresh" };
  }
  const renewSignIn = Boolean(
    params.renewSignIn &&
    controlOnly &&
    fresh &&
    !previous.source.snapshot.openclawIdPrincipal &&
    !fresh.snapshot.openclawIdPrincipal &&
    !fresh.snapshot.participationCeiling &&
    previous.source.snapshot.sharedGeneration !== undefined &&
    fresh.snapshot.sharedGeneration !== undefined &&
    previous.source.snapshot.sharedGeneration !== fresh.snapshot.sharedGeneration &&
    isDeepStrictEqual(previous.source.snapshot.grant, fresh.snapshot.grant),
  );
  if (
    fresh &&
    compatibleRequester &&
    (sameDevice || replaceRemovedDevice) &&
    (replaceRemovedDevice ||
      renewSignIn ||
      ((previous.source.snapshot.sharedGeneration === undefined ||
        previous.source.snapshot.sharedGeneration === fresh.snapshot.sharedGeneration) &&
        isDeepStrictEqual(
          controlSourceGrant(previous.source.snapshot),
          controlSourceGrant(fresh.snapshot),
        ))) &&
    previous.source.agentId === fresh.agentId &&
    (previous.source.kind === "gateway" || sameParent || replaceRemovedDevice || renewSignIn)
  ) {
    const scopes = intersectOperatorScopes(fresh.snapshot.scopes, previous.source.snapshot.scopes);
    const {
      modelPolicy: _freshModelPolicy,
      automationAdmin: freshAutomationAdmin,
      ...snapshot
    } = fresh.snapshot;
    const common = {
      scopes,
      ...(previous.source.snapshot.modelPolicy
        ? { modelPolicy: previous.source.snapshot.modelPolicy }
        : {}),
    };
    const narrowed: OperatorRunRecoverySnapshot =
      snapshot.sourceIngress === "principal"
        ? { ...snapshot, ...common, localOperator: false, controlUiAdmin: false }
        : {
            ...snapshot,
            ...common,
            sourceIngress:
              renewSignIn && previous.source.snapshot.sourceIngress !== "principal"
                ? previous.source.snapshot.sourceIngress
                : snapshot.sourceIngress,
            localOperator: previous.source.snapshot.localOperator && fresh.snapshot.localOperator,
            ...(freshAutomationAdmin !== undefined ||
            previous.source.snapshot.automationAdmin !== undefined
              ? {
                  automationAdmin:
                    hasAutomationAdminDelegation(previous.source.snapshot) &&
                    hasAutomationAdminDelegation(fresh.snapshot) &&
                    operatorScopeSatisfied("operator.admin", scopes),
                }
              : {}),
            controlUiAdmin:
              previous.source.snapshot.controlUiAdmin &&
              fresh.snapshot.controlUiAdmin &&
              operatorScopeSatisfied("operator.admin", scopes),
          };
    return {
      retention: "narrowed",
      operatorSource: freezeJsonSnapshot({
        ...(replaceRemovedDevice ? fresh : previous.source),
        sourceRunId: renewSignIn ? previous.source.sourceRunId : fresh.sourceRunId,
        snapshot: narrowed,
      }),
    };
  }
  if (!controlOnly) {
    throw new AutomationEditError("requester");
  }
  return { operatorSource: previous.source, retention: "original" };
}
