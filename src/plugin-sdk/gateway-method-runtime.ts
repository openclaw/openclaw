import type { SchemaContract } from "../../packages/gateway-protocol/src/schema-contract.js";
import {
  prepareResolvedSessionSend,
  type ResolvedSessionSendInput,
} from "../config/sessions/resolved-session-send.js";
import { dispatchGatewayMethodInProcessRaw } from "../gateway/server-plugins.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";

class GatewayMethodDispatchForbidden extends Error {}

export type GatewayMethodDispatchError = NonNullable<GatewayMethodDispatchResponse["error"]>;

export type GatewayMethodDispatchResponse = SchemaContract<
  Awaited<ReturnType<typeof dispatchGatewayMethodInProcessRaw>>
>;

export type GatewayMethodDispatchOptions = {
  expectFinal?: boolean;
  timeoutMs?: number;
};

export async function dispatchGatewayMethod(
  method: string,
  params?: unknown,
  options?: GatewayMethodDispatchOptions,
): Promise<GatewayMethodDispatchResponse> {
  const scope = getPluginRuntimeGatewayRequestScope();
  if (scope?.gatewayMethodDispatchAllowed !== true) {
    const pluginLabel = scope?.pluginId ? ` for plugin "${scope.pluginId}"` : "";
    throw new GatewayMethodDispatchForbidden(
      `Gateway method dispatch is reserved for authenticated plugin HTTP routes or RPC handlers that declare contracts.gatewayMethodDispatch: ["authenticated-request"]${pluginLabel}.`,
    );
  }
  return await dispatchGatewayMethodInProcessRaw(method, params, {
    disableSyntheticClient: true,
    requireScopedClient: true,
    ...(scope.signal ? { signal: scope.signal } : {}),
    ...(scope.hasCurrentClientAuthority
      ? { hasCurrentClientAuthority: scope.hasCurrentClientAuthority }
      : {}),
    ...(options?.expectFinal !== undefined ? { expectFinal: options.expectFinal } : {}),
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
}

export async function sendToResolvedSession(
  input: ResolvedSessionSendInput,
): Promise<"accepted" | "forbidden" | "unconfirmed"> {
  const send = prepareResolvedSessionSend(input);
  if (!send) {
    return "unconfirmed";
  }
  try {
    const reply = await dispatchGatewayMethod("chat.send", send.params);
    if (!reply.ok && reply.error?.code === "FORBIDDEN") {
      return "forbidden";
    }
    return reply.ok && send.acknowledged(reply.payload) ? "accepted" : "unconfirmed";
  } catch (error) {
    return error instanceof GatewayMethodDispatchForbidden ? "forbidden" : "unconfirmed";
  }
}
