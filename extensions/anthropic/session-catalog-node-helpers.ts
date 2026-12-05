import { isGatewayClientRequestError } from "openclaw/plugin-sdk/gateway-runtime";

export function createNodeListFailedError(error: unknown): { code: string; message: string } {
  const detail =
    error instanceof Error ? error.message.trim() : typeof error === "string" ? error.trim() : "";
  const summary = "Paired nodes could not be listed";
  return {
    code: "NODE_LIST_FAILED",
    message: detail && detail !== summary ? `${summary}: ${detail}` : summary,
  };
}

/** Node payload errors stay generic; the Gateway's own scope rejection tells the caller what to fix. */
export function createNodeInvokeFailedError(error: unknown): { code: string; message: string } {
  const summary = "Paired node Claude sessions are unavailable";
  const missingScope =
    isGatewayClientRequestError(error) &&
    error.gatewayCode === "FORBIDDEN" &&
    error.message.startsWith("missing scope: ");
  return {
    code: "NODE_INVOKE_FAILED",
    message: missingScope ? `${summary}: ${error.message}` : summary,
  };
}

export function resolveNodeLabel(node: {
  displayName?: string;
  remoteIp?: string;
  nodeId: string;
}): string {
  return node.displayName?.trim() || node.remoteIp?.trim() || node.nodeId;
}
