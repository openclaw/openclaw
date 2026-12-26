import { createCronCreatorAuthorityCapability } from "../../agents/cron-creator-authority-context.js";
import { isDashboardSessionKey } from "../../sessions/session-key-utils.js";
import { recordCronDashboardReadOrigin } from "../cron-creator-authority-grant.js";
import {
  isDirectGatewayChatUserTurn,
  resolveGatewayChatCronCreatorAuthorityAdmission,
} from "./cron-creator-authority-admission.js";

export function createGatewayChatCronCreatorAuthority(
  params: Parameters<typeof resolveGatewayChatCronCreatorAuthorityAdmission>[0],
) {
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
  return scope;
}
