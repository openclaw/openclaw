import { isMemberRole } from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { roleText } from "./access-text.ts";
import { roleName } from "./people-format.ts";
import type { GuestCodeModeAgent, Role } from "./types.ts";

function sortedRoles(roles: Role[]): Array<Extract<Role, { defined: true }>> {
  return roles
    .filter((role) => role.defined)
    .toSorted((a, b) =>
      a.name === "operator"
        ? -1
        : b.name === "operator"
          ? 1
          : a.name < b.name
            ? -1
            : a.name > b.name
              ? 1
              : 0,
    );
}

export function definedRoles(roles: Role[]) {
  return sortedRoles(roles).filter((role) => isMemberRole(role.name));
}

export function unreadySandboxRoles(roles: Role[]) {
  return definedRoles(roles).filter((role) => role.sandbox?.ready === false);
}

export function guestCodeModeAgents(roles: Role[]) {
  const agents = new Map<string, GuestCodeModeAgent>();
  for (const role of definedRoles(roles)) {
    if (role.codeMode?.ready === false) {
      for (const agent of role.codeMode.agents) {
        agents.set(agent.agentId, agent);
      }
    }
  }
  return [...agents.values()];
}

export function switchableQuickjsAgents(roles: Role[]) {
  return guestCodeModeAgents(roles).flatMap((agent) =>
    agent.reason === "node_executor" && agent.quickjsUnavailable === undefined
      ? [agent.agentId]
      : [],
  );
}

export function grantableRoles(roles: Role[]) {
  return definedRoles(roles).filter((role) => role.sandbox?.ready !== false);
}

export function administratorWarning(role: string | undefined) {
  return roleText("adminConfirm", { role: roleName(role ?? "") });
}

export function roleOptions(roles: Role[]) {
  return sortedRoles(roles).map((role) => ({
    value: role.name,
    disabled: !isMemberRole(role.name) || role.sandbox?.ready === false,
    label: role.admin
      ? `${roleName(role.name)} · ${roleText("administrator")}`
      : roleName(role.name),
    description: !isMemberRole(role.name)
      ? roleText("invalidRoleName")
      : [
          role.maxInvitedAccess
            ? roleText("invitedAccess", {
                level: roleText(`invitationLevels.${role.maxInvitedAccess}`),
              }) +
              (role.maxInvitedAccess === "send"
                ? ` · ${roleText("invitedPermission", { mode: roleText(`permissions.${role.invitedPermission ?? "workspace"}`) })}`
                : "")
            : roleText(`sessions.${role.sessions}`),
          roleText(
            role.sandbox?.ready === false
              ? "sandboxNotReady"
              : role.requiresSandbox
                ? role.maxInvitedAccess
                  ? "ownSandboxRequired"
                  : "sandboxRequired"
                : "sandboxInherited",
          ),
          roleText(role.admin ? "administrator" : "noAdministrator"),
        ].join(" · "),
  }));
}
