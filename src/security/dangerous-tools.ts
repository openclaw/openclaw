import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { AUTOMATIONS_TOOL_NAME } from "../agents/tools/automations-tool-name.js";
// Shared tool-risk constants.
// Keep these centralized so gateway HTTP restrictions and security audits don't drift.

/**
 * Tools denied via Gateway HTTP `POST /tools/invoke` by default.
 * These are high-risk because they enable session orchestration, control-plane actions,
 * or interactive flows that don't make sense over a non-interactive HTTP surface.
 */
export const DEFAULT_GATEWAY_HTTP_TOOL_DENY = [
  // Direct command execution — immediate RCE surface
  "exec",
  // Arbitrary child process creation — immediate RCE surface
  "spawn",
  // Shell command execution — immediate RCE surface
  "shell",
  // Arbitrary file mutation on the host
  "fs_write",
  // Arbitrary file deletion on the host
  "fs_delete",
  // Arbitrary file move/rename on the host
  "fs_move",
  // Patch application can rewrite arbitrary files
  "apply_patch",
  // Shared terminal input can execute commands and scrollback can expose host secrets.
  "terminal",
  // Local HTTP exposure can publish arbitrary workspace applications.
  "portal",
  // Session orchestration — spawning agents remotely is RCE
  "sessions_spawn",
  // Cross-session injection — message injection across sessions
  "sessions_send",
  // External conversation discovery and delivery use server-held channel credentials
  "conversations_list",
  "conversations_send",
  "conversations_turn",
  // Persistent automation control plane — can create/update/remove scheduled runs
  AUTOMATIONS_TOOL_NAME,
  // Gateway config can expose secrets and host topology
  "gateway",
  "plugins",
  // Node command relay can reach system.run on paired hosts
  "nodes",
  // Desktop control on a paired Mac (pointer/keyboard) and screen reads
  "computer",
  // Android AccessibilityService reads and cross-app UI control
  "mobile_ui",
  "openclaw",
] as const;

/**
 * Sensitive control-plane tools. `automations` can persist scheduled runs; `gateway`
 * exposes config and self-update; `plugins` manages executable plugin lifecycles.
 */
export const GATEWAY_CONTROL_PLANE_TOOLS = [AUTOMATIONS_TOOL_NAME, "gateway", "plugins"] as const;

/**
 * Core tools that require owner-level authority on Gateway-scoped surfaces.
 * A live admitted admin retains interactive owner-tool eligibility without
 * changing sender attribution; standing intents still require explicit identity.
 * `gateway.tools.allow` can remove the default HTTP deny only for owner/trusted-operator
 * callers; non-owner identity-bearing callers must not receive server-credential wrappers.
 */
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

/** A participating turn cannot select another admitted person's tool identity. */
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

/** Tool delegation never includes changing the participant's own authority or its host. */
export function assertParticipationGatewayMethod(
  method: string,
  authority?: AdmittedRunOperatorAuthority,
): void {
  if (authority?.participationCeiling && participantAuthorityMethods.has(method)) {
    throw new Error(`Participating tools cannot change Gateway authority (${method}).`);
  }
}

const gatewayOwnerOnlyCoreToolNames = new Set<string>(GATEWAY_OWNER_ONLY_CORE_TOOLS);
// Retained operator custody covers these control-plane paths, not every
// owner-only executor. Other tools keep their sender or scoped admission.
const retainedOperatorToolNames = new Set<string>(GATEWAY_CONTROL_PLANE_TOOLS);

function isGatewayOwnerOnlyCoreTool(toolName: string): boolean {
  return gatewayOwnerOnlyCoreToolNames.has(toolName);
}

/** An admitted turn's grant decides owner tools; the sender flag decides only unadmitted turns. */
export function hasGatewayOwnerToolAuthority(
  senderIsOwner: boolean | undefined,
  operatorAuthority?: AdmittedRunOperatorAuthority,
  turnTainted = false,
): boolean {
  const attended = isAttendedOwner(senderIsOwner, operatorAuthority);
  return (
    (!turnTainted || attended) && (operatorAuthority ? operatorAuthority.grant.owner : attended)
  );
}

function isAttendedOwner(sender: boolean | undefined, authority?: AdmittedRunOperatorAuthority) {
  return sender === true && !authority?.roleSessionKey && !authority?.participationCeiling;
}

function deniesOwnerTool(
  name: string,
  sender: boolean | undefined,
  source: AdmittedRunOperatorAuthority,
  tainted: boolean,
) {
  return (
    !hasGatewayOwnerToolAuthority(sender, source, tainted) ||
    (!isAttendedOwner(sender, source) && !retainedOperatorToolNames.has(name))
  );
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
  if (deniesOwnerTool(toolName, senderIsOwner, operatorAuthority, turnTainted)) {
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
    return GATEWAY_OWNER_ONLY_CORE_TOOLS.filter((name) =>
      deniesOwnerTool(name, senderIsOwner, operatorAuthority, turnTainted),
    );
  }
  // Standing intents always require explicit owner identity, including on internal turns.
  return GATEWAY_OWNER_ONLY_CORE_TOOLS.filter(
    (name) => senderIsOwner !== true && (senderIsOwner === false || name === "intent"),
  );
}

/**
 * Tools an admitted operator runs under their own access (session_project lists the projects
 * their scopes allow). A turn without an admitted operator runs them only for the owner sender.
 */
export function resolveOperatorScopedToolDenylist(
  senderIsOwner: boolean | undefined,
  operatorAuthority: AdmittedRunOperatorAuthority | undefined,
): string[] {
  return operatorAuthority || senderIsOwner === true ? [] : ["session_project"];
}
