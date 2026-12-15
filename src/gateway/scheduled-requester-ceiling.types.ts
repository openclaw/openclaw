import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";
import type { OperatorRefusalCause } from "./operator-refusal.js";

export type ScheduledRequesterCeiling = Readonly<{
  profileId: string;
  scopes: readonly string[];
  role: GatewayOperatorRoleDefinition;
  refusal?: OperatorRefusalCause;
}>;
