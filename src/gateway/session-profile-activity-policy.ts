import { roleScopesAllow } from "../shared/operator-scope-compat.js";
import { resolveGatewayOperatorRoleActor } from "./operator-role-policy.js";
import type { GatewayClient } from "./server-methods/types.js";

export function resolveProfileActivityViewerId(
  client: GatewayClient | null | undefined,
  roleScopes: readonly string[] | undefined,
  profileId: string | undefined,
): string | null | undefined {
  const canReadOthers =
    !client ||
    resolveGatewayOperatorRoleActor(client)?.kind === "system" ||
    roleScopesAllow({
      role: "operator",
      requestedScopes: ["operator.read"],
      allowedScopes: roleScopes ?? client.connect.scopes ?? [],
    });
  return canReadOthers ? undefined : (profileId ?? null);
}
