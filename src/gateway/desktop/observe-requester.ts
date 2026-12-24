import type { IncomingMessage } from "node:http";
import {
  readGatewayDeviceRevocationSignal,
  retainGatewayDeviceRevocation,
} from "../device-revocation.js";
import {
  getRemoteControlUiIngressContext,
  hasCurrentRemoteControlUiIngress,
  readGatewayIngressTransport,
} from "../ingress-attribution.js";
import type { GatewayClient } from "../server-methods/client-types.js";
import type { RemoteIngressPrincipalSnapshot } from "../server/client-identity-types.js";
import { gatewayTransportInvalidationSignal } from "../server/ws-policy-close.js";

export type DesktopObserveRequester = {
  connId?: string;
  operatorName?: string;
  signal?: AbortSignal;
  revocationSignal?: AbortSignal;
  retainRevocation?: () => (() => void) | undefined;
  remoteIngressPrincipal?: RemoteIngressPrincipalSnapshot;
  openclawIdPeerKey?: string;
  isCurrent: () => boolean;
};

export function resolveDesktopObserveRequester(options: {
  client: GatewayClient | null;
  hasCurrentClientAuthority?: () => boolean;
}): DesktopObserveRequester | undefined {
  const { client, hasCurrentClientAuthority } = options;
  if (!client) {
    return undefined;
  }
  const invalidated = gatewayTransportInvalidationSignal(client);
  return {
    connId: client.connId,
    operatorName:
      client.authenticatedUserProfile?.displayName?.trim() ||
      client.authenticatedUserId?.trim() ||
      undefined,
    signal: client.connectionSignal
      ? AbortSignal.any([client.connectionSignal, invalidated])
      : invalidated,
    revocationSignal: readGatewayDeviceRevocationSignal(hasCurrentClientAuthority),
    retainRevocation: () => retainGatewayDeviceRevocation(hasCurrentClientAuthority),
    remoteIngressPrincipal: client.internal?.remoteIngressPrincipal,
    openclawIdPeerKey: client.internal?.openclawIdPeerKey,
    isCurrent: () =>
      client.invalidated !== true &&
      !client.connectionSignal?.aborted &&
      hasCurrentClientAuthority?.() !== false,
  };
}

export function hasCurrentDesktopObserveRequester(
  requester: DesktopObserveRequester | undefined,
  req?: IncomingMessage,
): boolean {
  if (requester?.isCurrent() === false) {
    return false;
  }
  if (!req) {
    return true;
  }
  const transport = readGatewayIngressTransport(req);
  const peerKey = transport?.kind === "openclaw-id-tunnel" ? transport.peerKey : undefined;
  const ingress = getRemoteControlUiIngressContext(req);
  return (
    requester?.openclawIdPeerKey === peerKey &&
    hasCurrentRemoteControlUiIngress(ingress) &&
    (!ingress ||
      requester?.remoteIngressPrincipal?.assertCurrent === ingress.resolvePrincipal().assertCurrent)
  );
}
