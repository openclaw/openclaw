import { expectDefined } from "@openclaw/normalization-core";
import { vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { gatewayRequest } from "../request-frame.test-support.js";
import { handleGatewayRequest } from "../server-methods.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import { restartHandlers } from "./restart.js";

export async function invokeRestartRequestThroughGateway(
  params: unknown,
  getRuntimeConfig?: () => OpenClawConfig,
) {
  const respond = vi.fn();
  const handler = expectDefined(
    restartHandlers["gateway.restart.request"],
    'restartHandlers["gateway.restart.request"] test invariant',
  );
  await handleGatewayRequest({
    req: gatewayRequest(`request-${crypto.randomUUID()}`, "gateway.restart.request", params),
    respond,
    client: {
      connId: `conn-${crypto.randomUUID()}`,
      clientIp: "127.0.0.1",
      connect: gatewayConnect(["operator.admin"], { id: "cli", platform: "linux", mode: "cli" }),
    },
    isWebchatConnect: () => false,
    context: { getRuntimeConfig, logGateway: { warn: vi.fn() } } as unknown as Parameters<
      typeof handleGatewayRequest
    >[0]["context"],
    extraHandlers: { "gateway.restart.request": handler },
  });
  return respond;
}
