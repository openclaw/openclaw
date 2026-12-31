import { prepareCodexMcpOAuthProjection } from "openclaw/plugin-sdk/codex-mcp-projection";
import { parse as parseSemver } from "semver";
import type { CodexAppServerClient } from "./client.js";
import { readCodexNotificationThreadId } from "./notification-correlation.js";
import { isJsonObject } from "./protocol.js";

const observed = new WeakSet<CodexAppServerClient>();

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
  if (!observed.has(client)) {
    observed.add(client);
    const close = projection.threadClosed.bind(projection);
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
