import { createCronCreatorAuthorityCapability } from "../../agents/cron-creator-authority-context.js";
import { resolveSessionLimitSource } from "../../config/sessions/session-entry-provenance.js";
import { isDashboardSessionKey } from "../../sessions/session-key-utils.js";
import {
  getCronDashboardReadOrigin,
  recordCronDashboardReadOrigin,
} from "../cron-creator-authority-grant.js";
import type { CronCreatorAuthorityCapability } from "../cron-creator-authority-grant.types.js";
import {
  isDirectGatewayChatUserTurn,
  resolveGatewayChatCronCreatorAuthorityAdmission,
} from "./cron-creator-authority-admission.js";

export function createGatewayChatCronCreatorAuthority(
  params: Parameters<typeof resolveGatewayChatCronCreatorAuthorityAdmission>[0],
): CronCreatorAuthorityCapability | undefined {
  const authority = resolveGatewayChatCronCreatorAuthorityAdmission(params);
  if (!authority) {
    return undefined;
  }
  const scope = createCronCreatorAuthorityCapability(
    authority.runId,
    authority.callerOrigin,
    authority.managementEntitlement,
    authority.isCurrent,
    undefined,
    authority.callerScopedCreation,
    authority,
  );
  const operator = params.operatorAuthority;
  if (
    scope &&
    operator?.clientId === "cli" &&
    operator.device &&
    !operator.ingress &&
    !operator.participationCeiling &&
    params.client?.internal?.authenticatedOperator &&
    !params.client.internal.isLocalClient &&
    !params.isIncognito &&
    isDashboardSessionKey(params.resolvedSessionKey) &&
    isDirectGatewayChatUserTurn(params)
  ) {
    recordCronDashboardReadOrigin(scope, "cli");
  }
  if (
    scope &&
    params.isReplayedUserTurn &&
    ((scope.managementEntitlement && operator?.recoverySnapshot?.automationAdmin) ||
      (operator?.recoverySnapshot?.sourceIngress === "control-ui" &&
        isDirectGatewayChatUserTurn(params)))
  ) {
    recordCronDashboardReadOrigin(scope);
  }
  if (scope) {
    scope.readmit = (runId, operatorAuthority, entry) => {
      if (!entry || operatorAuthority?.profileId !== operator?.profileId) {
        return undefined;
      }
      const next = createGatewayChatCronCreatorAuthority({
        ...params,
        runId,
        operatorAuthority,
        grant: operatorAuthority?.grant,
        spawnedBy: resolveSessionLimitSource(entry).sessionKey,
        hasRestoredCronContinuation: entry.cronRunContinuation !== undefined,
        isIncognito: params.isIncognito || entry.incognito === true,
      });
      const readOrigin = getCronDashboardReadOrigin(scope);
      if (next && readOrigin) {
        recordCronDashboardReadOrigin(next, readOrigin);
      }
      return next;
    };
  }
  return scope;
}
