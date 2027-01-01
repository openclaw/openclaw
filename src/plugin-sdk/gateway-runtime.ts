import type { GitHubPublicationRequestOptions } from "../gateway/github-publication-requester.js";
import type { preparePersonalGitHubSessionActionV2 as PreparePersonalGitHubSessionAction } from "../gateway/server-methods/github-personal-authorization.js";

export { addGatewayClientOptions, callGatewayFromCli } from "../cli/gateway-rpc.js";
export type { GatewayRpcOpts } from "../cli/gateway-rpc.js";
export { isGatewayClientRequestError, isGatewayTransportError } from "../gateway/call.js";
export { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
export { isLoopbackHost } from "../gateway/net.js";
export { isGatewayDirectLocalRequest } from "../gateway/ingress-attribution.js";
export { resolveHostedPluginSurfaceUrl } from "../gateway/hosted-plugin-surface-url.js";
export type { HostedPluginSurfaceUrlParams } from "../gateway/hosted-plugin-surface-url.js";
export {
  buildPluginNodeCapabilityScopedHostUrl,
  DEFAULT_PLUGIN_NODE_CAPABILITY_TTL_MS,
  mintPluginNodeCapabilityToken,
  normalizePluginNodeCapabilityScopedUrl,
  PLUGIN_NODE_CAPABILITY_PATH_PREFIX,
} from "../gateway/plugin-node-capability.js";
export type { NormalizedPluginNodeCapabilityUrl } from "../gateway/plugin-node-capability.js";
export {
  isNodeCommandAllowed,
  resolveNodeCommandAllowlist,
} from "../gateway/node-command-policy.js";
export type { NodeSession } from "../gateway/node-registry.js";
export { resolveNodeFromNodeList } from "../shared/node-resolve.js";
export type { NodeMatchCandidate } from "../shared/node-match.js";
export {
  parseGatewayPayload as safeParseJson,
  respondUnavailableOnNodeInvokeError,
} from "../gateway/server-methods/nodes.helpers.js";
export type { GatewayRequestHandlers } from "../gateway/server-methods/types.js";
export { ensureGatewayStartupAuth } from "../gateway/startup-auth.js";
export { resolveGatewayAuth } from "../gateway/auth.js";

export { GatewayClient } from "../gateway/client.js";
export { startGatewayClientWhenEventLoopReady } from "../../packages/gateway-client/src/readiness.js";
export { createOperatorApprovalsGatewayClient } from "../gateway/operator-approvals-client.js";

export { ErrorCodes, errorShape } from "../../packages/gateway-protocol/src/schema/error-codes.js";

export { isSessionAccessRefreshingError } from "../gateway/session-mutation-authorization-error.js";

export type { GatewayRequestHandlerOptions } from "../gateway/server-methods/types.js";
export {
  captureLocalStateMutationGuard,
  runWithLocalStateMutationOwner,
} from "../gateway/server-methods/local-state-owner.js";
export { isImplicitLocalGatewayTargetFromCli } from "../cli/gateway-rpc.js";

export type {
  GitHubPublicationRequesterPolicyV2,
  GitHubPublicationRequesterV2,
} from "../gateway/github-publication-requester.js";
export type {
  GitHubPublicationClaimRequestV2,
  GitHubPublicationSessionRequestV2,
} from "../gateway/github-publication-coordinator-methods.js";
export type { PersonalGitHubSessionActionV2 } from "../gateway/github-personal-publication.js";

export async function prepareGitHubPublicationRequesterV2(
  options: GitHubPublicationRequestOptions,
  session: { agentId: string; sessionKey: string },
) {
  const runtime = await import("../gateway/github-publication-requester.js");
  return runtime.admitGitHubPublicationRequester(session, { request: options });
}

export async function preparePersonalGitHubSessionActionV2(
  ...args: Parameters<typeof PreparePersonalGitHubSessionAction>
): ReturnType<typeof PreparePersonalGitHubSessionAction> {
  const runtime = await import("../gateway/server-methods/github-personal-authorization.js");
  return runtime.preparePersonalGitHubSessionActionV2(...args);
}

export {
  channelBlockedPatch,
  channelReadyPatch,
  channelStoppedPatch,
  createConnectedChannelStatusPatch,
  createTransportActivityStatusPatch,
} from "../gateway/channel-status-patches.js";

export { parseTimeoutMsWithFallback } from "../cli/parse-timeout.js";

export type { GatewayPublicationReaderV1 } from "../gateway/publication-reader.js";

export async function prepareGatewayPublicationReaderV1(
  ...args: Parameters<
    typeof import("../gateway/publication-reader.js").prepareGatewayPublicationReaderV1
  >
): Promise<import("../gateway/publication-reader.js").GatewayPublicationReaderV1> {
  const runtime = await import("../gateway/publication-reader.js");
  return runtime.prepareGatewayPublicationReaderV1(...args);
}

export async function loadGatewayReaderIdentityV1(identityKey: string) {
  if (!identityKey || identityKey !== identityKey.trim() || identityKey === "primary") {
    throw new Error("A named non-primary Gateway reader identity is required");
  }
  const { loadDeviceIdentityIfPresentAsync } = await import("../infra/device-identity-async.js");
  const identity = await loadDeviceIdentityIfPresentAsync({ identityKey });
  if (!identity) {
    throw new Error("Gateway reader identity is not provisioned");
  }
  return identity;
}
