import { intersectSessionPermissionModes } from "../../agents/session-permission-mode.js";
import { intersectRuntimeToolGrants } from "../../agents/tool-policy-match.js";
import { intersectSessionToolOverrides } from "../../config/sessions/session-tool-overrides.js";
import { isExactToolGrant, type ToolGrant } from "../../shared/tool-grant.js";
import type { SessionEventTarget } from "./session-event-contract.js";

export function narrowSessionEventSettings(
  retained: SessionEventTarget["settings"],
  current: SessionEventTarget["settings"],
): NonNullable<SessionEventTarget["settings"]> {
  return {
    permissionMode: intersectSessionPermissionModes(
      retained?.permissionMode,
      current?.permissionMode,
    ),
    toolOverrides: intersectSessionToolOverrides(retained?.toolOverrides, current?.toolOverrides),
  };
}

type SessionEventPolicyLayer = {
  agentId: string;
  sessionKey: string;
  sessionEventToolsAllow?: ToolGrant<readonly string[]>;
  sessionEventToolsAllowSessionScoped?: true;
  sessionEventToolsAllowHostPrepared?: true;
  sessionEventSteerEligible?: true;
};

function inheritSessionEventSteerEligible(
  sameSession: boolean,
  identity: SessionEventPolicyLayer,
  owner?: SessionEventPolicyLayer,
): true | undefined {
  if (!sameSession) {
    return undefined;
  }
  const layers = [identity, owner].filter(
    (layer): layer is SessionEventPolicyLayer =>
      layer?.sessionEventToolsAllow !== undefined || layer?.sessionEventSteerEligible === true,
  );
  return layers.length > 0 && layers.every((layer) => layer.sessionEventSteerEligible === true)
    ? true
    : undefined;
}

export function inheritSessionEventToolPolicy(
  identity: SessionEventPolicyLayer,
  owner?: SessionEventPolicyLayer,
) {
  const sameSession =
    !owner ||
    (owner.agentId === identity.agentId.trim() && owner.sessionKey === identity.sessionKey.trim());
  const callerGrant = identity.sessionEventToolsAllow;
  const ownerGrant = owner?.sessionEventToolsAllow;
  return {
    sessionEventToolsAllow:
      callerGrant && ownerGrant
        ? isExactToolGrant(callerGrant) || isExactToolGrant(ownerGrant)
          ? intersectRuntimeToolGrants(callerGrant, ownerGrant)
          : callerGrant.filter((name) => ownerGrant.includes(name))
        : (callerGrant ?? ownerGrant),
    sessionEventToolsAllowHostPrepared:
      identity.sessionEventToolsAllow && owner?.sessionEventToolsAllow
        ? (identity.sessionEventToolsAllowHostPrepared &&
            owner.sessionEventToolsAllowHostPrepared) ||
          undefined
        : identity.sessionEventToolsAllow
          ? identity.sessionEventToolsAllowHostPrepared
          : owner?.sessionEventToolsAllow
            ? owner.sessionEventToolsAllowHostPrepared
            : undefined,
    sessionEventToolsAllowSessionScoped:
      !owner ||
      (sameSession && (!owner.sessionEventToolsAllow || owner.sessionEventToolsAllowSessionScoped))
        ? identity.sessionEventToolsAllowSessionScoped
        : undefined,
    sessionEventSteerEligible: inheritSessionEventSteerEligible(sameSession, identity, owner),
  };
}
