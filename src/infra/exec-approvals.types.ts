import type { SchemaContract } from "../../packages/gateway-protocol/src/schema-contract.js";
import type { ExecApprovalsSetParams } from "../../packages/gateway-protocol/src/schema/exec-approvals.js";

type ExecApprovalsAgent = SchemaContract<
  NonNullable<ExecApprovalsSetParams["file"]["agents"]>[string]
>;

export type McpToolGrant = NonNullable<ExecApprovalsAgent["mcpTools"]>[number];

export type ExecAllowlistEntry = NonNullable<ExecApprovalsAgent["allowlist"]>[number];

export type AllowAlwaysPattern = Pick<ExecAllowlistEntry, "pattern" | "argPattern">;
