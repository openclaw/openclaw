import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  MCP_WORKSPACE_BINDING_ARGUMENT,
  type resolveMcpLoopbackClientGrant,
} from "./mcp-grant-store.js";

type ClientGrant = ReturnType<typeof resolveMcpLoopbackClientGrant>;

export function resolveMcpWorkspaceBoundRequest(
  messages: readonly unknown[],
  grant: ClientGrant,
): { messages: unknown[]; grant: ClientGrant } | undefined {
  if (!grant) {
    return { messages: [...messages], grant };
  }
  const bindings = new Set<string | undefined>();
  const sanitized = messages.map((message) => {
    if (!isRecord(message) || message.method !== "tools/call" || !isRecord(message.params)) {
      return message;
    }
    const input = isRecord(message.params.arguments) ? message.params.arguments : {};
    const binding = input[MCP_WORKSPACE_BINDING_ARGUMENT];
    if (binding !== undefined && typeof binding !== "string") {
      bindings.add("");
    } else {
      bindings.add(binding);
    }
    if (!Object.hasOwn(input, MCP_WORKSPACE_BINDING_ARGUMENT)) {
      return message;
    }
    const args = { ...input };
    delete args[MCP_WORKSPACE_BINDING_ARGUMENT];
    return { ...message, params: { ...message.params, arguments: args } };
  });
  if (bindings.size > 1) {
    return undefined;
  }
  const binding = bindings.values().next().value;
  if (binding === undefined) {
    return { messages: sanitized, grant };
  }
  const workspace = grant.resolveWorkspace(binding);
  return workspace ? { messages: sanitized, grant: { ...grant, ...workspace } } : undefined;
}
