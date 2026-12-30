import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";

export type ScheduledRequesterAccess = Readonly<
  Pick<
    AdmittedRunOperatorAuthority,
    "profileId" | "scopes" | "gatewayAccessGrant" | "rolePolicy" | "modelPolicy"
  >
>;

export type ScheduledRequesterCeiling = Readonly<{
  profileId: string;
  scopes: readonly string[];
  role: GatewayOperatorRoleDefinition;
}>;
