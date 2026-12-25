import type { GatewayAuthResult } from "./auth.js";

export function shouldUseGatewayOwnerProfile(params: {
  role: string;
  authenticatedUserId?: string;
  authMethod: GatewayAuthResult["method"];
  rolesConfigured: boolean;
  openclawIdOwner?: boolean;
}): boolean {
  return (
    params.role === "operator" &&
    !params.authenticatedUserId &&
    (!params.rolesConfigured ||
      params.authMethod === "token" ||
      params.authMethod === "password" ||
      params.openclawIdOwner === true)
  );
}
