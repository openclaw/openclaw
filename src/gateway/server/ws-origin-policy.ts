import type { IncomingMessage } from "node:http";
import net from "node:net";
import type { ConnectParams } from "../../../packages/gateway-protocol/src/schema/frames.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveContainerPublishedGatewayPort } from "../../infra/container-environment.js";
import { intersectOperatorScopes, roleScopesAllow } from "../../shared/operator-scope-compat.js";
import {
  isBrowserCopilotClient,
  isBrowserOperatorUiClient,
  isWebchatClient,
} from "../../utils/message-channel.js";
import { isGatewayAuthGrantCurrent, isGatewayAuthPolicyCurrent } from "../auth-policy.js";
import { getHeader } from "../http-header-value.js";
import type { GatewayIngressAttribution } from "../ingress-attribution.js";
import { hasForwardedRequestHeaders, isLoopbackHost } from "../net.js";
import {
  isOpenClawIdTunnelPrincipalCurrent,
  openclawIdSubjectRolePolicy,
} from "../openclaw-id/tunnel-principal.js";
import { resolveOperatorRolePolicyForProfile } from "../operator-role-policy.js";
import {
  checkGatewayWsBrowserOrigin,
  isGatewayHostBrowserOrigin,
  normalizeChromeExtensionOrigin,
} from "../origin-check.js";
import { resolveProfileActivityViewerId } from "../session-profile-activity-policy.js";
import { invalidateGatewayPolicyClient } from "./ws-policy-close.js";
import type { GatewayWsBrowserOrigin, GatewayWsClient } from "./ws-types.js";

function resolvePublishedLoopbackPeer(
  req: IncomingMessage,
  ingress: GatewayIngressAttribution,
): string | undefined {
  if (ingress.kind !== "direct-remote" || hasForwardedRequestHeaders(req)) {
    return undefined;
  }
  const port = resolveContainerPublishedGatewayPort({ requireLoopback: true });
  const origin = getHeader(req, "origin");
  if (
    !port ||
    !origin ||
    !isGatewayHostBrowserOrigin({ origin, requestHost: getHeader(req, "host") })
  ) {
    return undefined;
  }
  const url = new URL(origin);
  const peer = req.socket.remoteAddress;
  return url.protocol === "http:" &&
    isLoopbackHost(url.hostname) &&
    Number(url.port || 80) === port &&
    peer &&
    net.isIP(peer) !== 0
    ? peer
    : undefined;
}

export function resolveGatewayWsBrowserOrigin(
  params: GatewayWsBrowserOrigin & {
    client: ConnectParams["client"];
    enforceOriginCheckForAnyClient: boolean;
    request?: IncomingMessage;
    ingress?: GatewayIngressAttribution;
  },
): GatewayWsBrowserOrigin | undefined {
  if (isBrowserCopilotClient(params.client) && normalizeChromeExtensionOrigin(params.origin)) {
    return undefined;
  }
  if (
    !params.enforceOriginCheckForAnyClient &&
    !isBrowserOperatorUiClient(params.client) &&
    !isWebchatClient(params.client)
  ) {
    return undefined;
  }
  const publishedLoopbackPeer =
    params.request && params.ingress
      ? resolvePublishedLoopbackPeer(params.request, params.ingress)
      : undefined;
  return {
    requestHost: params.requestHost,
    origin: params.origin,
    isLocalClient: params.isLocalClient,
    ...(publishedLoopbackPeer ? { publishedLoopbackPeer } : {}),
    remoteControlUiIngress: params.remoteControlUiIngress,
    ...(params.openclawIdTunnel ? { openclawIdTunnel: true } : {}),
    ...(params.managedTailscaleServe ? { managedTailscaleServe: true } : {}),
  };
}

export function disconnectDisallowedGatewayPolicyClients(
  clients: Iterable<
    Pick<
      GatewayWsClient,
      | "browserOrigin"
      | "invalidated"
      | "invalidatedReason"
      | "authPolicy"
      | "authenticatedUserProfile"
      | "internal"
      | "profileActivity"
    > & {
      connect?: GatewayWsClient["connect"];
      socket: Pick<GatewayWsClient["socket"], "close">;
    }
  >,
  cfg: OpenClawConfig,
): void {
  for (const client of clients) {
    if (client.browserOrigin && !checkGatewayWsBrowserOrigin(client.browserOrigin, cfg).ok) {
      invalidateGatewayPolicyClient(client, {
        reason: "origin-policy-changed",
        code: 1008,
        message: "origin not allowed",
      });
      continue;
    }
    let roleAuthorityRevoked = false;
    let currentRole: ReturnType<typeof resolveOperatorRolePolicyForProfile> = undefined;
    if (client.connect?.role === "operator") {
      try {
        const principal = client.internal?.openclawIdPrincipal;
        if (principal?.kind === "owner" && !isOpenClawIdTunnelPrincipalCurrent(principal)) {
          throw new Error("OpenClaw ID owner connection changed. Reconnect and try again.");
        }
        currentRole = openclawIdSubjectRolePolicy(principal, () =>
          resolveOperatorRolePolicyForProfile(client.authenticatedUserProfile?.profileId, cfg),
        );
        roleAuthorityRevoked =
          currentRole !== undefined &&
          (!roleScopesAllow({
            role: "operator",
            requestedScopes: client.connect.scopes ?? [],
            allowedScopes: currentRole.scopes,
          }) ||
            currentRole.accessPolicyPlugin !==
              client.internal?.operatorAccessAuthority?.requiredPolicyPlugin);
      } catch {
        roleAuthorityRevoked = true;
      }
    }
    const capped = client.internal?.roleCappedScopes;
    const roleAccessWidened =
      capped !== undefined &&
      (currentRole ? intersectOperatorScopes(capped, currentRole.scopes) : capped).some(
        (scope) =>
          !roleScopesAllow({
            role: "operator",
            requestedScopes: [scope],
            allowedScopes: client.connect?.scopes ?? [],
          }),
      );
    if (!roleAuthorityRevoked && roleAccessWidened) {
      invalidateGatewayPolicyClient(client, {
        reason: "operator-role-widened",
        code: 4001,
        message: "gateway policy changed",
        revokeSource: false,
      });
      continue;
    }
    if (roleAuthorityRevoked || !isGatewayAuthPolicyCurrent(client.authPolicy, cfg)) {
      invalidateGatewayPolicyClient(client, {
        reason: "gateway-policy-changed",
        code: 4001,
        message: "gateway policy changed",
        revokeSource: roleAuthorityRevoked || !isGatewayAuthGrantCurrent(client.authPolicy, cfg),
      });
      continue;
    }
    if (!client.invalidated && client.profileActivity && client.connect) {
      const viewerId = resolveProfileActivityViewerId(
        {
          connect: client.connect,
          internal: client.internal,
          authenticatedUserProfile: client.authenticatedUserProfile,
        },
        currentRole?.scopes,
        client.authenticatedUserProfile?.profileId,
      );
      if (viewerId !== client.profileActivity.viewerId) {
        invalidateGatewayPolicyClient(client, {
          reason: "profile-activity-policy-changed",
          code: 4001,
          message: "gateway policy changed",
          revokeSource: false,
        });
      }
    }
  }
}
