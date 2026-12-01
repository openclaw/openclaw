import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { GatewayRequestHandlerOptions } from "openclaw/plugin-sdk/gateway-runtime";
import { vi } from "vitest";
import { handleCodexAccountUsage } from "./account-usage-runtime.js";
import * as request from "./app-server/request.js";

type Client = GatewayRequestHandlerOptions["client"];

export const settingsAdmin: NonNullable<Client> = {
  connect: {
    minProtocol: 3,
    maxProtocol: 3,
    client: { id: "openclaw-control-ui", version: "test", platform: "web", mode: "webchat" },
    role: "operator",
    scopes: ["operator.admin"],
  },
  connId: "operator-ui",
  internal: { controlUiAdmin: true },
};

export function codexAccountRequest(
  config: OpenClawConfig,
  params: Record<string, unknown>,
  method = "codex.accountUsage",
  client: Client = settingsAdmin,
  connected: Client = client,
) {
  const context: Partial<GatewayRequestHandlerOptions["context"]> = {
    getRuntimeConfig: () => config,
    getClientConnIds: (filter) =>
      new Set(connected?.connId && (!filter || filter(connected)) ? [connected.connId] : []),
  };
  return {
    req: { type: "req", id: "usage-request", method, params },
    params,
    client,
    isWebchatConnect: () => false,
    respond: vi.fn<GatewayRequestHandlerOptions["respond"]>(),
    context: context as GatewayRequestHandlerOptions["context"],
    hasCurrentClientAuthority: () => true,
  } satisfies GatewayRequestHandlerOptions;
}

export function createCodexAccountUsageTestFixture() {
  return {
    async readUsage(config: OpenClawConfig, params: Record<string, unknown>, client?: Client) {
      const options = codexAccountRequest(config, params, "codex.accountUsage", client);
      await handleCodexAccountUsage(options);
      return options.respond;
    },
    readCodexAppServerUsage: vi
      .spyOn(request, "readCodexAppServerUsage")
      .mockRejectedValue(new Error("Unexpected native Codex request")),
  };
}
