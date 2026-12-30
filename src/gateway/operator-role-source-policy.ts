import { isDeepStrictEqual } from "node:util";
import type {
  GatewayOperatorRoleDefinition,
  GatewayOperatorRolesConfig,
} from "../config/types.gateway.js";

export function sourceRolePolicy(role: GatewayOperatorRoleDefinition | undefined) {
  if (!role) {
    return undefined;
  }
  return {
    sessions: role.sessions,
    agents: role.agents,
    scopes: role.scopes,
    ...(role.workerProfiles !== undefined ? { workerProfiles: role.workerProfiles } : {}),
    ...(role.accessPrograms
      ? { accessPrograms: { cyber: [...new Set(role.accessPrograms.cyber)].toSorted() } }
      : {}),
    ...(role.sandbox !== undefined ? { sandbox: role.sandbox } : {}),
    ...(role.accessPolicyPlugin !== undefined
      ? { accessPolicyPlugin: role.accessPolicyPlugin }
      : {}),
  };
}

function sourceRolePolicies(roles: GatewayOperatorRolesConfig | undefined) {
  return roles
    ? {
        ...roles,
        definitions: Object.fromEntries(
          Object.entries(roles.definitions).map(([name, role]) => [name, sourceRolePolicy(role)]),
        ),
      }
    : undefined;
}

export function haveSameOperatorRoleSourcePolicies(
  previous: GatewayOperatorRolesConfig | undefined,
  next: GatewayOperatorRolesConfig | undefined,
): boolean {
  if (!previous || !next) {
    return false;
  }
  return isDeepStrictEqual(sourceRolePolicies(previous), sourceRolePolicies(next));
}
