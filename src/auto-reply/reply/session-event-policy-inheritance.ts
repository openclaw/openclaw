import { intersectSessionPermissionModes } from "../../agents/session-permission-mode.js";
import { intersectRuntimeToolGrants } from "../../agents/tool-policy-match.js";
import { intersectSessionToolOverrides } from "../../config/sessions/session-tool-overrides.js";
import { type ToolGrant, isExactToolGrant, toolGrantNames } from "../../shared/tool-grant.js";
import type { SessionEventTarget } from "./session-event-contract.js";

/** A delayed producer can retain restrictions, never replace current session authority. */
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

/** Nested callers intersect ceilings; only an unrestricted same-session owner retains the exemption. */
export function inheritSessionEventToolPolicy(
  identity: {
    agentId: string;
    sessionKey: string;
    sessionEventToolsAllow?: ToolGrant<readonly string[]>;
    sessionEventToolsAllowSessionScoped?: true;
    sessionEventToolsAllowHostPrepared?: true;
  },
  owner?: {
    agentId: string;
    sessionKey: string;
    sessionEventToolsAllow?: ToolGrant<readonly string[]>;
    sessionEventToolsAllowSessionScoped?: true;
    sessionEventToolsAllowHostPrepared?: true;
  },
) {
  return {
    sessionEventToolsAllow:
      identity.sessionEventToolsAllow && owner?.sessionEventToolsAllow
        ? isExactToolGrant(identity.sessionEventToolsAllow) ||
          isExactToolGrant(owner.sessionEventToolsAllow)
          ? intersectRuntimeToolGrants(
              identity.sessionEventToolsAllow,
              owner.sessionEventToolsAllow,
            )
          : identity.sessionEventToolsAllow.filter((name) =>
              toolGrantNames(owner.sessionEventToolsAllow)!.includes(name),
            )
        : (identity.sessionEventToolsAllow ?? owner?.sessionEventToolsAllow),
    // A merged ceiling stays prepared only while every contributing surface was prepared.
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
      (owner.agentId === identity.agentId.trim() &&
        owner.sessionKey === identity.sessionKey.trim() &&
        (!owner.sessionEventToolsAllow || owner.sessionEventToolsAllowSessionScoped))
        ? identity.sessionEventToolsAllowSessionScoped
        : undefined,
  };
}
