import { expectDefined } from "@openclaw/normalization-core";
import { vi } from "vitest";
import type { McpServerConfig } from "../../config/types.mcp.js";
import type { RemoteControlUiIngressContext } from "../server/client-identity-types.js";
import { mcpAppHandlers } from "./mcp-app.js";
export function createMcpAppInvoker(server: () => McpServerConfig | undefined) {
  return async function invoke(
    method: keyof typeof mcpAppHandlers,
    params: Record<string, unknown> = { viewId: "cv_app" },
    mcpAppsEnabled = true,
    config: Record<string, unknown> = {},
    scopes: string[] = ["operator.write"],
    profileId?: string,
    remoteControlUiIngress?: RemoteControlUiIngressContext,
    openclawIdTunnel = false,
  ) {
    const policyServer = server();
    const respond = vi.fn();
    const cfg = {
      ...config,
      mcp: {
        servers: policyServer ? { demo: policyServer } : {},
        apps: { enabled: mcpAppsEnabled, sandboxOrigin: "https://apps.example.com" },
      },
    };
    await expectDefined(
      mcpAppHandlers[method],
      "mcpAppHandlers[method] test invariant",
    )({
      respond,
      params: { sessionKey: "agent:main:main", viewId: "cv_app", ...params },
      client: {
        connect: { scopes },
        remoteControlUiIngress,
        browserOrigin: { openclawIdTunnel },
        ...(profileId ? { authenticatedUserProfile: { profileId } } : {}),
      },
      context: {
        getMcpAppSandboxPort: () => 18790,
        getRuntimeConfig: () => cfg,
      },
    } as never);
    return respond;
  };
}
