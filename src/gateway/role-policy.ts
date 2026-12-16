import { isCoreNodeGatewayMethod } from "./methods/core-method-policy.js";
import type { GatewayRole } from "./role-policy.types.js";

export function parseGatewayRole(roleRaw: unknown): GatewayRole | null {
  if (roleRaw === "operator" || roleRaw === "node") {
    return roleRaw;
  }
  return null;
}

export function roleCanSkipDeviceIdentity(role: GatewayRole, sharedAuthOk: boolean): boolean {
  return role === "operator" && sharedAuthOk;
}

export function isRoleAuthorizedForMethod(role: GatewayRole, method: string): boolean {
  if (isCoreNodeGatewayMethod(method)) {
    return role === "node";
  }
  return role === "operator";
}
