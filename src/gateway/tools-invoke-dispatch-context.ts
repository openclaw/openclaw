import { runWithSessionMcpToolCallAuthority } from "../agents/agent-bundle-mcp-request-context.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";

/** Run direct tools in the admitting Gateway while retaining the exact MCP I/O recheck. */
export function runWithGatewayInvocationContext<T>(
  identity: { agentId: string; sessionKey: string },
  assertMcpCurrent: (() => void) | undefined,
  run: () => T,
): Promise<T> {
  const scope = getPluginRuntimeGatewayRequestScope();
  const context = scope?.context;
  return withGatewayToolCallerIdentity(
    {
      ...identity,
      gatewayContextResolver: scope?.resolveGatewayContext ?? (context && (() => context)),
    },
    () => runWithSessionMcpToolCallAuthority(assertMcpCurrent, run),
  );
}
