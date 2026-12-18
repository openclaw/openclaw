import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";

export type ScheduledRequesterCeiling = Readonly<{
  profileId: string;
  scopes: readonly string[];
  role: GatewayOperatorRoleDefinition;
}>;
