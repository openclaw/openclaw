import {
  normalizeSortedUniqueTrimmedStringList,
  uniqueStrings,
} from "@openclaw/normalization-core/string-normalization";
import type { ConnectPairingRequiredReason } from "../../../../packages/gateway-protocol/src/connect-error-details.js";
import { getBoundDeviceBootstrapProfile } from "../../../infra/device-bootstrap.js";
import {
  hasEffectivePairedDeviceRole,
  listApprovedPairedDeviceRoles,
  type getPairedDevice,
} from "../../../infra/device-pairing.js";
import {
  resolveBootstrapProfileScopesForRole,
  resolveBootstrapProfileScopesForRoles,
  type DeviceBootstrapProfile,
} from "../../../shared/device-bootstrap-profile.js";
import { intersectOperatorScopes, roleScopesAllow } from "../../../shared/operator-scope-compat.js";
import { shouldAutoApproveNodePairingFromTrustedCidrs } from "../../node-pairing-auto-approve.js";
import {
  openclawIdTunnelRolePolicy,
  type OpenClawIdTunnelPrincipal,
} from "../../openclaw-id/tunnel-principal.js";
import { isPublicationTransportScope } from "../../publication-reader.js";
import {
  resolvePairedAccessScopes,
  isControlUiOwnerBootstrapProfile,
  isControlUiOperatorBootstrapProfile,
  isMobileNodeBootstrapConnect,
  isSetupCodeHandoffBootstrapClient,
} from "./connect-device-metadata.js";
import { shouldAllowSilentLocalPairing } from "./handshake-auth-helpers.js";
import type {
  AuthenticatedGatewayConnect,
  GatewayConnectPhaseContext,
} from "./message-handler-types.js";

const DEFAULT_TRUSTED_PROXY_DEVICE_AUTO_APPROVE_SCOPES = [
  "operator.read",
  "operator.write",
  "operator.approvals",
  "operator.questions",
] as const;

function resolveTrustedProxyDeviceAutoApproveScopes(params: {
  requestedScopes: string[];
  hasRequestedScopes: boolean;
  configuredScopes?: readonly string[];
}): string[] {
  const configuredScopes = normalizeSortedUniqueTrimmedStringList(
    params.configuredScopes ?? [...DEFAULT_TRUSTED_PROXY_DEVICE_AUTO_APPROVE_SCOPES],
  );
  if (!params.hasRequestedScopes) {
    return configuredScopes;
  }
  if (params.configuredScopes !== undefined) {
    const requestedScopes = normalizeSortedUniqueTrimmedStringList(params.requestedScopes);
    return intersectOperatorScopes(requestedScopes, configuredScopes)
      .filter((scope) => !isPublicationTransportScope(scope))
      .toSorted();
  }
  return normalizeSortedUniqueTrimmedStringList([
    ...params.requestedScopes,
    "operator.questions",
  ]).filter((scope) => configuredScopes.includes(scope));
}

function resolveOpenClawIdPairingScopes(
  requestedScopes: string[],
  principal: OpenClawIdTunnelPrincipal | undefined,
): string[] {
  const policy = openclawIdTunnelRolePolicy(principal);
  return policy ? intersectOperatorScopes(requestedScopes, policy.scopes) : requestedScopes;
}

export function resolveTrustedProxyDeviceGrantScopes(params: {
  state: AuthenticatedGatewayConnect;
  hasBrowserOriginHeader: boolean;
  pairedDevice: Awaited<ReturnType<typeof getPairedDevice>> | null;
  devicePublicKey: string;
  scopes: string[];
}): string[] | null {
  const { state, pairedDevice } = params;
  if (
    state.authMethod !== "trusted-proxy" ||
    state.role !== "operator" ||
    state.isBrowserOperatorUi ||
    state.isWebchat ||
    params.hasBrowserOriginHeader ||
    pairedDevice?.publicKey !== params.devicePublicKey ||
    !hasEffectivePairedDeviceRole(pairedDevice, "operator")
  ) {
    return null;
  }
  const grantedScopes = resolvePairedAccessScopes(pairedDevice);
  if (grantedScopes.some(isPublicationTransportScope)) {
    return null;
  }
  const scopes = intersectOperatorScopes(params.scopes, grantedScopes);
  return scopes.length > 0 ? scopes : null;
}

export type PairingApprovalPlan = {
  silent: boolean;
  localApproval: "silent" | "trusted-cidr" | null;
  autoApproveOperatorScopes: string[] | null;
  operatorApprovalKind: "trusted-proxy" | "remote-ingress" | null;
  trustedProxyUser: string | undefined;
  isSameKeyScopeUpgrade: boolean;
  restoresApprovedAccess: boolean;
  allowSetupCodeHandoffBootstrapPairing: boolean;
  bootstrapApprovalProfile: DeviceBootstrapProfile | null;
  bootstrapPairingRoles: string[] | undefined;
  bootstrapPairingScopes: string[] | undefined;
};

type PairingApprovalPlanParams = {
  reason: ConnectPairingRequiredReason;
  existingPairedDevice: Awaited<ReturnType<typeof getPairedDevice>> | null;
  state: AuthenticatedGatewayConnect;
  connectParams: GatewayConnectPhaseContext["connectParams"];
  configSnapshot: GatewayConnectPhaseContext["configSnapshot"];
  hasBrowserOriginHeader: boolean;
  reportedClientIp: string | undefined;
  reportedClientIpSource: GatewayConnectPhaseContext["reportedClientIpSource"];
  deviceId: string;
  devicePublicKey: string;
  scopes: string[];
  hasRequestedScopes: boolean;
  connectionScopeCap: (scopes: string[]) => string[];
};

export function resolveLocalPairingApproval(
  params: Pick<
    PairingApprovalPlanParams,
    | "reason"
    | "existingPairedDevice"
    | "state"
    | "configSnapshot"
    | "scopes"
    | "hasBrowserOriginHeader"
    | "reportedClientIpSource"
    | "reportedClientIp"
  >,
): PairingApprovalPlan["localApproval"] {
  const { reason, existingPairedDevice, state, configSnapshot, scopes } = params;
  const { role, isControlUi, isWebchat, isNativeAppUi, authMethod, pairingLocality } = state;
  if (state.authResult.openclawId) {
    return null;
  }
  const addingLocalNodeRole =
    role === "node" &&
    reason === "role-upgrade" &&
    existingPairedDevice?.publicKey === state.devicePublicKey &&
    !existingPairedDevice?.tokens?.node &&
    scopes.length === 0 &&
    !params.hasBrowserOriginHeader &&
    !isControlUi &&
    !isWebchat;
  const allowSilentLocalPairing =
    (!existingPairedDevice || role === "operator" || addingLocalNodeRole) &&
    shouldAllowSilentLocalPairing({
      autoApproveLocal: configSnapshot.gateway?.nodes?.pairing?.autoApproveLocal,
      locality: pairingLocality,
      hasBrowserOriginHeader: params.hasBrowserOriginHeader,
      isControlUi,
      isWebchat,
      isNativeAppUi,
      authMethod,
      reason,
    });
  if (allowSilentLocalPairing) {
    return "silent";
  }
  return shouldAutoApproveNodePairingFromTrustedCidrs({
    existingPairedDevice: Boolean(existingPairedDevice),
    role,
    reason,
    scopes,
    hasBrowserOriginHeader: params.hasBrowserOriginHeader,
    isControlUi,
    isWebchat,
    reportedClientIpSource: params.reportedClientIpSource,
    reportedClientIp: params.reportedClientIp,
    autoApproveCidrs: configSnapshot.gateway?.nodes?.pairing?.autoApproveCidrs,
  })
    ? "trusted-cidr"
    : null;
}

export async function resolvePairingApprovalPlan(
  params: PairingApprovalPlanParams,
): Promise<PairingApprovalPlan> {
  const { reason, existingPairedDevice, state, connectParams, configSnapshot, scopes } = params;
  const {
    role,
    isControlUi,
    isBrowserOperatorUi,
    isWebchat,
    isNativeAppUi,
    authMethod,
    authResult,
    bootstrapTokenCandidate,
  } = state;
  const localApproval = resolveLocalPairingApproval(params);
  const trustedProxyAutoApproveConfig =
    configSnapshot.gateway?.auth?.trustedProxy?.deviceAutoApprove;
  const trustedProxyUser = authResult.user?.trim();
  const isSameKeyScopeUpgrade =
    reason === "scope-upgrade" && existingPairedDevice?.publicKey === params.devicePublicKey;
  const openclawIdPrincipal = authMethod === "trusted-proxy" ? authResult.openclawId : undefined;
  const openclawIdPairing =
    openclawIdPrincipal !== undefined && (isBrowserOperatorUi || isWebchat || isNativeAppUi);
  const operatorApprovalKind =
    authMethod === "remote-ingress" && state.remoteIngressPrincipal
      ? "remote-ingress"
      : openclawIdPairing
        ? "trusted-proxy"
        : authMethod === "trusted-proxy" &&
            (isBrowserOperatorUi || isWebchat || isNativeAppUi) &&
            Boolean(trustedProxyUser) &&
            trustedProxyAutoApproveConfig?.enabled === true
          ? "trusted-proxy"
          : null;
  const isSameKeyApprovedRoleReissue =
    openclawIdPairing &&
    reason === "role-upgrade" &&
    existingPairedDevice?.publicKey === params.devicePublicKey &&
    listApprovedPairedDeviceRoles(existingPairedDevice).includes(role);
  const laneOperatorScopes =
    ((reason === "not-paired" && !existingPairedDevice) ||
      isSameKeyScopeUpgrade ||
      isSameKeyApprovedRoleReissue) &&
    role === "operator" &&
    operatorApprovalKind !== null
      ? params.connectionScopeCap(
          operatorApprovalKind === "remote-ingress"
            ? scopes
            : openclawIdPairing
              ? resolveOpenClawIdPairingScopes(scopes, openclawIdPrincipal)
              : resolveTrustedProxyDeviceAutoApproveScopes({
                  requestedScopes: scopes,
                  hasRequestedScopes: params.hasRequestedScopes,
                  configuredScopes: trustedProxyAutoApproveConfig?.scopes,
                }),
        )
      : null;
  const restoresApprovedAccess =
    isSameKeyApprovedRoleReissue &&
    laneOperatorScopes !== null &&
    (openclawIdPrincipal?.kind === "member" ||
      roleScopesAllow({
        role,
        requestedScopes: laneOperatorScopes,
        allowedScopes: resolvePairedAccessScopes(existingPairedDevice),
      }));
  const autoApproveOperatorScopes =
    isSameKeyApprovedRoleReissue && !restoresApprovedAccess ? null : laneOperatorScopes;
  const isSetupCodeMobileNodeConnect = isMobileNodeBootstrapConnect({
    role,
    scopes,
    isControlUi,
    isBrowserOperatorUi,
    isWebchat,
    clientMode: connectParams.client.mode,
  });
  const allowBoundBootstrapProfileLookup =
    ((reason === "not-paired" && !existingPairedDevice) ||
      (reason === "scope-upgrade" && Boolean(existingPairedDevice))) &&
    (isSetupCodeMobileNodeConnect || (isControlUi && role === "operator"));
  const boundBootstrapProfile =
    authMethod === "bootstrap-token" && bootstrapTokenCandidate && allowBoundBootstrapProfileLookup
      ? await getBoundDeviceBootstrapProfile({
          token: bootstrapTokenCandidate,
          deviceId: params.deviceId,
          publicKey: params.devicePublicKey,
        })
      : null;
  const allowSetupCodeHandoffBootstrapPairing =
    boundBootstrapProfile !== null &&
    isSetupCodeMobileNodeConnect &&
    isSetupCodeHandoffBootstrapClient({
      profile: boundBootstrapProfile,
      client: connectParams.client,
    });
  const setupCodeHandoffBootstrapProfile = allowSetupCodeHandoffBootstrapPairing
    ? boundBootstrapProfile
    : null;
  const allowControlUiOwnerBootstrapPairing =
    reason === "scope-upgrade" &&
    isControlUiOwnerBootstrapProfile({
      profile: boundBootstrapProfile,
      requestedScopes: scopes,
    });
  const allowControlUiOperatorBootstrapPairing =
    (reason === "not-paired" &&
      isControlUiOperatorBootstrapProfile({
        profile: boundBootstrapProfile,
        requestedScopes: scopes,
      })) ||
    allowControlUiOwnerBootstrapPairing;
  const controlUiOperatorBootstrapProfile = allowControlUiOperatorBootstrapPairing
    ? boundBootstrapProfile
    : null;
  const bootstrapPairingRoles = setupCodeHandoffBootstrapProfile
    ? uniqueStrings([role, ...setupCodeHandoffBootstrapProfile.roles])
    : controlUiOperatorBootstrapProfile
      ? ["operator"]
      : undefined;
  const bootstrapPairingScopes = setupCodeHandoffBootstrapProfile
    ? resolveBootstrapProfileScopesForRoles(
        bootstrapPairingRoles ?? [],
        setupCodeHandoffBootstrapProfile.scopes,
        setupCodeHandoffBootstrapProfile.purpose,
      )
    : controlUiOperatorBootstrapProfile
      ? resolveBootstrapProfileScopesForRole(
          "operator",
          controlUiOperatorBootstrapProfile.scopes,
          controlUiOperatorBootstrapProfile.purpose,
        )
      : undefined;
  return {
    silent:
      localApproval !== null ||
      allowSetupCodeHandoffBootstrapPairing ||
      allowControlUiOperatorBootstrapPairing,
    localApproval,
    autoApproveOperatorScopes,
    operatorApprovalKind,
    trustedProxyUser,
    isSameKeyScopeUpgrade,
    restoresApprovedAccess,
    allowSetupCodeHandoffBootstrapPairing,
    bootstrapApprovalProfile: setupCodeHandoffBootstrapProfile ?? controlUiOperatorBootstrapProfile,
    bootstrapPairingRoles,
    bootstrapPairingScopes,
  };
}
