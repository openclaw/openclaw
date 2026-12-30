import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { AUTOMATIONS_TOOL_NAME } from "../agents/tools/automations-tool-name.js";
import type { ScheduledRequesterCeiling } from "../gateway/scheduled-requester-ceiling.types.js";

export const DEFAULT_GATEWAY_HTTP_TOOL_DENY = [
  "exec",
  "spawn",
  "shell",
  "fs_write",
  "fs_delete",
  "fs_move",
  "apply_patch",
  "terminal",
  "portal",
  "sessions_create",
  "sessions_spawn",
  "sessions_send",
  "conversations_list",
  "conversations_send",
  "conversations_turn",
  AUTOMATIONS_TOOL_NAME,
  "gateway",
  "plugins",
  "nodes",
  "computer",
  "mobile_ui",
  "openclaw",
] as const;

export const GATEWAY_CONTROL_PLANE_TOOLS = [AUTOMATIONS_TOOL_NAME, "gateway", "plugins"] as const;

export const GATEWAY_OWNER_ONLY_CORE_TOOLS = [
  ...GATEWAY_CONTROL_PLANE_TOOLS,
  "sessions",
  "screen",
  "terminal",
  "portal",
  "conversations_list",
  "conversations_send",
  "conversations_turn",
  "nodes",
  "computer",
  "mobile_ui",
  "openclaw",
  "intent",
] as const;

const participantAuthorityMethods = new Set([
  "config.set",
  "config.apply",
  "config.patch",
  "plugins.install",
  "plugins.uninstall",
  "plugins.setEnabled",
  "plugins.reload",
  "users.setRole",
  "session.visibility.set",
  "session.members.add",
  "session.members.setAccess",
  "session.members.revokeToolGrant",
  "session.members.remove",
  "session.publicShare.set",
  "gateway.restart.request",
  "gateway.stop.request",
  "gateway.suspend.prepare",
  "gateway.suspend.handoff",
  "gateway.suspend.resume",
  "update.run",
  "update.recovery.cleanup",
]);

export function assertParticipationToolUser(
  profileId: string | undefined,
  authority?: AdmittedRunOperatorAuthority,
): void {
  if (
    authority?.participationCeiling &&
    profileId !== undefined &&
    profileId !== authority.profileId
  ) {
    throw new Error("Participant tools must use the admitted participant's identity.");
  }
}

export function assertParticipationGatewayMethod(
  method: string,
  authority?: AdmittedRunOperatorAuthority,
): void {
  if (authority?.participationCeiling && participantAuthorityMethods.has(method)) {
    throw new Error(`Participating tools cannot change Gateway authority (${method}).`);
  }
}

const gatewayOwnerOnlyCoreToolNames = new Set<string>(GATEWAY_OWNER_ONLY_CORE_TOOLS);
const retainedOperatorToolNames = new Set<string>(GATEWAY_CONTROL_PLANE_TOOLS);

function isGatewayOwnerOnlyCoreTool(toolName: string): boolean {
  return gatewayOwnerOnlyCoreToolNames.has(toolName);
}

export function hasGatewayOwnerToolAuthority(
  senderIsOwner: boolean | undefined,
  operatorAuthority?: AdmittedRunOperatorAuthority,
  turnTainted = false,
): boolean {
  if (turnTainted && senderIsOwner !== true) {
    return false;
  }
  return operatorAuthority ? operatorAuthority.grant.owner : senderIsOwner === true;
}

export function assertGatewayOwnerToolAuthority(
  toolName: string,
  senderIsOwner: boolean | undefined,
  operatorAuthority: AdmittedRunOperatorAuthority,
  turnTainted = false,
): void {
  if (!isGatewayOwnerOnlyCoreTool(toolName)) {
    return;
  }
  if (
    !hasGatewayOwnerToolAuthority(senderIsOwner, operatorAuthority, turnTainted) ||
    (senderIsOwner !== true && !retainedOperatorToolNames.has(toolName))
  ) {
    throw new Error(
      turnTainted && senderIsOwner !== true
        ? "Owner-level tools cannot run on a tainted turn."
        : `${toolName} requires current owner-level tool authority.`,
    );
  }
}

export function resolveGatewayOwnerOnlyToolDenylist(
  senderIsOwner?: boolean,
  operatorAuthority?: AdmittedRunOperatorAuthority,
  turnTainted = false,
): string[] {
  if (operatorAuthority) {
    const eligible = hasGatewayOwnerToolAuthority(senderIsOwner, operatorAuthority, turnTainted);
    return GATEWAY_OWNER_ONLY_CORE_TOOLS.filter(
      (name) => !eligible || (senderIsOwner !== true && !retainedOperatorToolNames.has(name)),
    );
  }
  return GATEWAY_OWNER_ONLY_CORE_TOOLS.filter(
    (name) => senderIsOwner !== true && (senderIsOwner === false || name === "intent"),
  );
}

export function resolveScheduledChildOwnerToolDenylist(turnTainted = false): string[] {
  return GATEWAY_OWNER_ONLY_CORE_TOOLS.filter(
    (name) => turnTainted || !retainedOperatorToolNames.has(name),
  );
}

export function resolveOperatorScopedToolDenylist(
  senderIsOwner: boolean | undefined,
  operator: AdmittedRunOperatorAuthority | ScheduledRequesterCeiling | undefined,
): string[] {
  return operator || senderIsOwner === true ? [] : ["session_project"];
}
