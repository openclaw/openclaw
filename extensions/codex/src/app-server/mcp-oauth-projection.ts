import { prepareCodexMcpOAuthProjection } from "openclaw/plugin-sdk/codex-mcp-projection";
import { parse as parseSemver } from "semver";
import type { CodexAppServerClient } from "./client.js";
import { readCodexNotificationThreadId } from "./notification-correlation.js";
import { isJsonObject } from "./protocol.js";

const routeOwners = new Map<string, (threadId: string, replacedBindingKey?: string) => void>();

export function retireReplacedCodexMcpRoutes(
  clientId: string | undefined,
  threadId: string,
  bindingKey: string,
) {
  if (clientId) {
    routeOwners.get(clientId)?.(threadId, bindingKey);
  }
}

export async function prepareNativeCodexMcpOAuthProjection(
  client: CodexAppServerClient,
  bindingKey: string,
  threadId?: string,
) {
  const version = client.getServerVersion?.();
  if (!version || (parseSemver(version)?.compare("0.180.0") ?? -1) < 0) {
    return undefined;
  }
  const projection = await prepareCodexMcpOAuthProjection({
    signal: client.disconnectSignal,
    bindingKey,
    threadId,
  });
  const clientId = client.getInstanceId();
  if (!routeOwners.has(clientId) && !client.disconnectSignal.aborted) {
    const close = projection.threadClosed;
    routeOwners.set(clientId, close);
    client.disconnectSignal.addEventListener("abort", () => routeOwners.delete(clientId), {
      once: true,
    });
    client.addNotificationHandler((notification) => {
      if (notification.method === "thread/closed" && isJsonObject(notification.params)) {
        const id = readCodexNotificationThreadId(notification.params);
        if (id) {
          close(id);
        }
      }
    });
  }
  return projection;
}
