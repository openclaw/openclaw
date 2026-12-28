import type { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { resolveGatewayOperatorRoleActor } from "./operator-role-policy.js";
import type { GatewayClient } from "./server-methods/types.js";
import type { DispatchGatewayMethodInProcessOptions } from "./server-plugin-in-process-dispatch.types.js";

export function resolveSystemScopeCeiling(
  method: string,
  options: DispatchGatewayMethodInProcessOptions | undefined,
  client: GatewayClient | null | undefined,
  caller: ReturnType<typeof getGatewayToolCallerIdentity>,
): string[] | undefined {
  if (
    options?.syntheticScopeMode === undefined ||
    resolveGatewayOperatorRoleActor(client)?.kind !== "system"
  ) {
    return undefined;
  }
  const ownRunExecApproval =
    options.syntheticScopeMode === "minimum" &&
    caller?.operationalRunInstance !== undefined &&
    (method === "exec.approval.request" || method === "exec.approval.waitDecision");
  return ownRunExecApproval ? undefined : (client?.connect.scopes ?? []);
}
