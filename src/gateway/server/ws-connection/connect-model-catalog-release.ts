import { parseAgentSessionKeyParts } from "@openclaw/session-url-contract";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../../../packages/gateway-protocol/src/client-info.js";
import { isWebchatClient } from "../../../utils/message-channel.js";
import type { GatewayClient } from "../../server-methods/client-types.js";
import type { GatewayWsClient } from "../ws-types.js";

const pending = new WeakMap<GatewayClient, () => void>();

/** Register before queued post-hello requests can reach the authenticated dispatcher. */
export function deferConnectModelCatalog(
  client: GatewayWsClient | null | undefined,
  schedule: () => void,
): boolean {
  const target = client?.connect.modelCatalog;
  if (
    !client ||
    client.connect.role !== "operator" ||
    client.internal?.publicationTransport ||
    !isWebchatClient(client.connect.client) ||
    !hasGatewayClientCap(client.connect.caps, GATEWAY_CLIENT_CAPS.MODEL_CATALOG_SNAPSHOT) ||
    !hasGatewayClientCap(client.connect.caps, GATEWAY_CLIENT_CAPS.MODEL_CATALOG_RELEASE) ||
    !target ||
    "shortId" in target ||
    !target.sessionKey ||
    !parseAgentSessionKeyParts(target.sessionKey)
  ) {
    return false;
  }
  pending.set(client, schedule);
  return true;
}

export function takeConnectModelCatalogRelease(client: GatewayClient | null) {
  if (!client || client.connectionSignal?.aborted) {
    return undefined;
  }
  const schedule = pending.get(client);
  pending.delete(client);
  return schedule;
}
