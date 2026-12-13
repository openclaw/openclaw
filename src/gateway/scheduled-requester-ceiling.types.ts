import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";

/** A profile requester's live role; it caps a scheduled run's system calls, never attributes them. */
export type ScheduledRequesterCeiling = Readonly<{
  profileId: string;
  scopes: readonly string[];
  role: GatewayOperatorRoleDefinition;
}>;
