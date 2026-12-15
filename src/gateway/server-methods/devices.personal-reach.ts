import { resolveGatewayOperatorRoleActor } from "../operator-role-policy.js";
import { hasGatewayAdminScope } from "../operator-scopes.js";
import type { GatewayClient } from "./types.js";

export function permittedPersonalDeviceOwner(
  client: GatewayClient | null,
): string | null | undefined {
  if (hasGatewayAdminScope(client)) {
    return undefined;
  }
  const actor = resolveGatewayOperatorRoleActor(client);
  return actor?.kind === "operator" ? actor.profileId : null;
}
