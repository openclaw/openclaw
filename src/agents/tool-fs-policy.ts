import { resolveSessionFullAccessConsent } from "../config/sessions/permission-selection.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveAgentConfig } from "./agent-scope.js";
import type { ParticipationCeiling } from "./participation-ceiling.js";
import { pickSandboxToolPolicy } from "./sandbox-tool-policy.js";
import {
  resolveEffectiveSessionReadOnly,
  resolveSessionPermissionCoreToolPolicy,
} from "./session-permission-exec-mode.js";
import type { PreparedSessionPermissionPolicy, ToolFsPolicy } from "./tool-fs-policy.types.js";
import { isToolAllowedByPolicies } from "./tool-policy-match.js";
import { mergeAlsoAllowPolicy, resolveToolProfilePolicy } from "./tool-policy.js";

export type { PreparedSessionPermissionPolicy, ToolFsPolicy } from "./tool-fs-policy.types.js";
export { resolveSessionPermissionExecMode } from "./session-permission-exec-mode.js";

export function resolveStoredSessionPermissionPolicy(
  entry:
    | {
        permissionMode?: PreparedSessionPermissionPolicy["mode"];
        sessionRoot?: string;
        sessionId?: string;
        fullAccessConsentSessionId?: string;
      }
    | undefined,
  resolvedWorkspace: string,
): PreparedSessionPermissionPolicy | undefined {
  return entry?.permissionMode
    ? Object.freeze({
        mode: entry.permissionMode,
        root: entry.sessionRoot ?? resolvedWorkspace,
        fullAccessConsentSessionId: resolveSessionFullAccessConsent(entry),
      })
    : undefined;
}

export function resolveToolFsConfig(params: { cfg?: OpenClawConfig; agentId?: string }): {
  workspaceOnly?: boolean;
} {
  const cfg = params.cfg;
  const globalFs = cfg?.tools?.fs;
  const agentFs =
    cfg && params.agentId ? resolveAgentConfig(cfg, params.agentId)?.tools?.fs : undefined;
  return {
    workspaceOnly: agentFs?.workspaceOnly ?? globalFs?.workspaceOnly,
  };
}

type OpenClawToolsFsPolicyParams = {
  cfg?: OpenClawConfig;
  agentId?: string;
  sessionPermissionPolicy?: PreparedSessionPermissionPolicy;
  participationCeiling?: ParticipationCeiling;
  attachmentReadRoot?: string;
};

function resolveOpenClawToolsFsPolicyValues(params: OpenClawToolsFsPolicyParams): ToolFsPolicy {
  const sessionPolicy = params.sessionPermissionPolicy
    ? resolveSessionPermissionCoreToolPolicy(params.sessionPermissionPolicy)
    : undefined;
  const workspaceOnly =
    params.participationCeiling !== undefined ||
    (sessionPolicy?.workspaceOnly ?? resolveEffectiveToolFsWorkspaceOnly(params));
  return {
    workspaceOnly,
    ...(workspaceOnly ? { readOnly: resolveEffectiveSessionReadOnly(params) } : {}),
    ...(params.sessionPermissionPolicy ? { root: params.sessionPermissionPolicy.root } : {}),
    ...(params.attachmentReadRoot ? { readOnlyRoots: [params.attachmentReadRoot] } : {}),
  };
}

export function resolveOpenClawToolsFsPolicy(
  params: OpenClawToolsFsPolicyParams,
): ToolFsPolicy | undefined {
  const policy = resolveOpenClawToolsFsPolicyValues(params);
  return policy.workspaceOnly ? policy : undefined;
}

export function resolveOpenClawMediaToolsFsPolicy(
  params: OpenClawToolsFsPolicyParams,
): ToolFsPolicy {
  return resolveOpenClawToolsFsPolicyValues(params);
}

export function resolveEffectiveToolFsWorkspaceOnly(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
}): boolean {
  return resolveToolFsConfig(params).workspaceOnly === true;
}

export function resolveEffectiveToolFsRootExpansionAllowed(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
  workspaceOnly?: boolean;
}): boolean {
  if ((params.workspaceOnly ?? resolveToolFsConfig(params).workspaceOnly) === true) {
    return false;
  }
  const cfg = params.cfg;
  if (!cfg) {
    return true;
  }
  const agentTools = params.agentId ? resolveAgentConfig(cfg, params.agentId)?.tools : undefined;
  const globalTools = cfg.tools;
  const profile = agentTools?.profile ?? globalTools?.profile;
  const profileAlsoAllow = new Set(agentTools?.alsoAllow ?? globalTools?.alsoAllow ?? []);
  const profilePolicy = mergeAlsoAllowPolicy(
    resolveToolProfilePolicy(profile),
    profileAlsoAllow.size > 0 ? Array.from(profileAlsoAllow) : undefined,
  );
  const globalPolicy = pickSandboxToolPolicy(globalTools);
  const agentPolicy = pickSandboxToolPolicy(agentTools);
  return isToolAllowedByPolicies("read", [profilePolicy, globalPolicy, agentPolicy]);
}
