import { GATEWAY_CLIENT_IDS } from "../../../../packages/gateway-protocol/src/client-info.js";
import { resolveAuthenticatedDeviceTokenIdentity } from "../../../infra/device-pairing-identity.js";
import { deviceAuthTokenForWire } from "../../../infra/device-pairing-token-utils.js";
import { ensureDeviceToken, revokeDeviceToken } from "../../../infra/device-pairing-tokens.js";
import { getPairedDevice } from "../../../infra/device-pairing.js";
import type { DeviceAuthToken, PairedDevice } from "../../../infra/device-pairing.types.js";
import { resolveBootstrapProfileScopesForRole } from "../../../shared/device-bootstrap-profile.js";
import {
  captureGatewayCredentialAuthPolicy,
  isGatewayAuthPolicyCurrent,
} from "../../auth-policy.js";
import { CONTROL_UI_ROLE_REFRESH_CAP } from "../../control-ui-bootstrap-contract.js";
import { retireSupersededDeviceTokenClients } from "../../device-token-client-lifecycle.js";
import {
  openclawIdPeerKeyOf,
  recordDeviceTokenPeer,
  recordTokenlessOpenClawIdOperator,
} from "../../openclaw-id/device-token-binding.js";
import {
  isOperatorRoleEnforcedFor,
  operatorRoleSubject,
  type OperatorRoleSubject,
} from "../../operator-role-enforcement.js";
import type { GatewayWsClient } from "../ws-types.js";
import { isPersonalCredentialUi } from "./connect-policy.js";
import type {
  GatewayConnectPhaseContext,
  AuthenticatedGatewayConnect,
  DeviceAuthorizedGatewayConnect,
} from "./message-handler-types.js";

type DeviceTokenInputs = Pick<
  AuthenticatedGatewayConnect,
  | "role"
  | "device"
  | "isBrowserOperatorUi"
  | "isNativeAppUi"
  | "isControlUi"
  | "isWebchat"
  | "trustedProxyAuthOk"
  | "sessionUsesSharedGatewayAuth"
  | "sessionSharedGatewaySessionGeneration"
  | "deviceTokenSharedGatewaySessionGeneration"
  | "handoffBootstrapProfile"
  | "authResult"
  | "authMethod"
  | "authenticatedDeviceToken"
  | "authPolicy"
  | "remoteIngressPrincipal"
  | "scopes"
>;
type DeviceTokenContext = Pick<
  GatewayConnectPhaseContext,
  "configSnapshot" | "hasBrowserOriginHeader" | "recordAttachTiming"
> & {
  connectParams?: Pick<GatewayConnectPhaseContext["connectParams"], "caps">;
  handler: {
    ingressAttribution: Parameters<typeof openclawIdPeerKeyOf>[0];
    clients: Iterable<GatewayWsClient>;
  };
};

async function issueGatewayConnectDeviceTokens(params: {
  state: DeviceTokenInputs;
  scopes: string[];
  person?: DeviceAuthToken["person"];
  hasApprovedDeviceBaseline: boolean;
  issueToTrustedProxyCliUi: boolean;
  isIssuanceCurrent: () => boolean;
  onTokensRetired: NonNullable<Parameters<typeof ensureDeviceToken>[0]["onTokensRetired"]>;
}): Promise<Pick<DeviceAuthorizedGatewayConnect, "deviceToken" | "bootstrapDeviceTokens">> {
  const { state, scopes, hasApprovedDeviceBaseline } = params;
  const {
    role,
    device,
    isBrowserOperatorUi,
    isWebchat,
    trustedProxyAuthOk,
    sessionUsesSharedGatewayAuth,
    sessionSharedGatewaySessionGeneration,
    deviceTokenSharedGatewaySessionGeneration,
    handoffBootstrapProfile,
  } = state;
  const sharedGatewayAuthIssuer =
    sessionSharedGatewaySessionGeneration &&
    (deviceTokenSharedGatewaySessionGeneration !== undefined ||
      (sessionUsesSharedGatewayAuth && (isBrowserOperatorUi || isWebchat)))
      ? {
          kind: "shared-gateway-auth" as const,
          generation: sessionSharedGatewaySessionGeneration,
        }
      : undefined;
  const nodePrincipal = role === "node" ? state.authResult.openclawId : undefined;
  const trustedProxyCliUi = params.issueToTrustedProxyCliUi && !isBrowserOperatorUi && !isWebchat;
  const issuedDeviceGrant =
    (!trustedProxyAuthOk || trustedProxyCliUi || params.person) &&
    device &&
    hasApprovedDeviceBaseline
      ? await ensureDeviceToken({
          deviceId: device.id,
          role,
          scopes,
          authenticatedToken: state.authResult.deviceTokenPerson
            ? (state.authenticatedDeviceToken ?? "")
            : undefined,
          person: params.person,
          issuer: sharedGatewayAuthIssuer,
          approval:
            nodePrincipal?.kind === "node" && nodePrincipal.authority
              ? {
                  approvedVia: "openclaw-id-node",
                  peerKey: nodePrincipal.peerKey,
                  authority: nodePrincipal.authority,
                }
              : undefined,
          isIssuanceCurrent: params.isIssuanceCurrent,
          onTokensRetired: params.onTokensRetired,
        })
      : null;
  const bootstrapDeviceTokens: DeviceAuthorizedGatewayConnect["bootstrapDeviceTokens"] = [];
  if (issuedDeviceGrant) {
    bootstrapDeviceTokens.push({
      deviceToken: deviceAuthTokenForWire(issuedDeviceGrant),
      role: issuedDeviceGrant.role,
      scopes: issuedDeviceGrant.scopes,
      issuedAtMs: issuedDeviceGrant.rotatedAtMs ?? issuedDeviceGrant.createdAtMs,
    });
  }
  if (device && handoffBootstrapProfile) {
    for (const bootstrapRole of handoffBootstrapProfile.roles) {
      if (bootstrapDeviceTokens.some((entry) => entry.role === bootstrapRole)) {
        continue;
      }
      const bootstrapRoleScopes =
        bootstrapRole === "operator"
          ? resolveBootstrapProfileScopesForRole(
              bootstrapRole,
              handoffBootstrapProfile.scopes,
              handoffBootstrapProfile.purpose,
            )
          : [];
      const extraToken = await ensureDeviceToken({
        deviceId: device.id,
        role: bootstrapRole,
        scopes: bootstrapRoleScopes,
        isIssuanceCurrent: params.isIssuanceCurrent,
      });
      if (!extraToken) {
        continue;
      }
      bootstrapDeviceTokens.push({
        deviceToken: deviceAuthTokenForWire(extraToken),
        role: extraToken.role,
        scopes: extraToken.scopes,
        issuedAtMs: extraToken.rotatedAtMs ?? extraToken.createdAtMs,
      });
    }
  }
  return {
    deviceToken: issuedDeviceGrant && {
      ...issuedDeviceGrant,
      token: deviceAuthTokenForWire(issuedDeviceGrant),
    },
    bootstrapDeviceTokens,
  };
}

export function createGatewayConnectDeviceTokenPreparation(
  context: DeviceTokenContext,
  state: DeviceTokenInputs,
  hasServerApprovedDeviceTokenBaseline: boolean,
  pairedDevice: PairedDevice | null = null,
) {
  const { role, authResult, scopes, handoffBootstrapProfile } = state;
  const { configSnapshot } = context;
  const previousToken = pairedDevice?.tokens?.[role];
  const previousIdentity =
    pairedDevice && previousToken
      ? resolveAuthenticatedDeviceTokenIdentity(pairedDevice, {
          role,
          publicKey: pairedDevice.publicKey,
          token: deviceAuthTokenForWire(previousToken),
          scopes: previousToken.scopes,
        })
      : null;
  const onTokensRetired: NonNullable<Parameters<typeof ensureDeviceToken>[0]["onTokensRetired"]> = (
    tokens,
  ) => retireSupersededDeviceTokenClients(context.handler.clients, tokens);
  return async (
    subject: OperatorRoleSubject,
    isSubjectCurrent: () => boolean = () => true,
    finalScopes: string[] = scopes,
  ) => {
    const tokensStartedAt = performance.now();
    const personal =
      role === "operator" &&
      authResult.openclawId?.kind !== "owner" &&
      Boolean(
        authResult.deviceTokenPerson || (isPersonalCredentialUi(state) && authResult.user?.trim()),
      );
    const tokenless = Boolean(
      state.remoteIngressPrincipal ||
      authResult.delegation ||
      authResult.openclawId?.kind === "member" ||
      (authResult.openclawId?.kind === "node" &&
        authResult.openclawId.authority &&
        "v" in authResult.openclawId.authority) ||
      (!personal &&
        role === "operator" &&
        authResult.openclawId?.kind !== "owner" &&
        (isOperatorRoleEnforcedFor(configSnapshot, subject) || subject.openclawIdMember) &&
        authResult.user?.trim()),
    );
    if (personal && tokenless && state.device && previousIdentity) {
      await revokeDeviceToken({
        deviceId: state.device.id,
        role,
        expectedIdentity: previousIdentity,
        onTokensRetired,
      });
    }
    const person =
      personal && !tokenless && subject.profileId
        ? {
            profileId: subject.profileId,
            authPolicy:
              authResult.deviceTokenPerson?.authPolicy ??
              captureGatewayCredentialAuthPolicy(state.authPolicy),
            deviceScopes:
              authResult.deviceTokenPerson?.deviceScopes ??
              (previousIdentity &&
              previousToken?.person?.profileId === subject.profileId &&
              context.connectParams?.caps?.includes(CONTROL_UI_ROLE_REFRESH_CAP)
                ? previousToken.person.deviceScopes
                : scopes),
          }
        : undefined;
    const keepsPersonalDeviceToken = Boolean(
      !personal &&
      !tokenless &&
      state.sessionUsesSharedGatewayAuth &&
      isPersonalCredentialUi(state) &&
      previousIdentity &&
      previousToken?.person &&
      isGatewayAuthPolicyCurrent(previousToken.person.authPolicy),
    );
    const { deviceToken, bootstrapDeviceTokens } =
      tokenless || keepsPersonalDeviceToken || (personal && !person)
        ? { deviceToken: null, bootstrapDeviceTokens: [] }
        : await issueGatewayConnectDeviceTokens({
            state: { ...state, scopes, handoffBootstrapProfile },
            scopes: personal ? finalScopes : scopes,
            person,
            hasApprovedDeviceBaseline: hasServerApprovedDeviceTokenBaseline,
            issueToTrustedProxyCliUi:
              configSnapshot.gateway?.auth?.trustedProxy?.narrowToDeviceGrant === true &&
              !context.hasBrowserOriginHeader,
            isIssuanceCurrent: isSubjectCurrent,
            onTokensRetired,
          });

    const issuedPeerKey = openclawIdPeerKeyOf(context.handler.ingressAttribution);
    if (issuedPeerKey && state.device) {
      for (const issued of [deviceToken, ...bootstrapDeviceTokens]) {
        if (issued) {
          await recordDeviceTokenPeer({
            deviceId: state.device.id,
            role: issued.role,
            peerKey: issuedPeerKey,
          });
        }
      }
      if (role === "operator" && !deviceToken && state.isControlUi) {
        const current = await getPairedDevice(state.device.id);
        if (current?.clientId === GATEWAY_CLIENT_IDS.CONTROL_UI) {
          await recordTokenlessOpenClawIdOperator(state.device.id, issuedPeerKey);
        }
      }
    }
    context.recordAttachTiming?.("deviceTokensMs", tokensStartedAt);

    return {
      deviceToken,
      bootstrapDeviceTokens,
      ...(keepsPersonalDeviceToken ? { keepsPersonalDeviceToken } : {}),
    };
  };
}

export async function completeGatewayConnectDeviceTokens(
  state: Pick<
    DeviceAuthorizedGatewayConnect,
    | "authResult"
    | "prepareDeviceTokens"
    | "deviceToken"
    | "bootstrapDeviceTokens"
    | "isDeviceTokenSubjectCurrent"
  >,
  profile:
    | { profileId: string; openclawIdAccountIds?: readonly string[]; isCurrent: () => boolean }
    | undefined,
  finalScopes?: string[],
): Promise<void> {
  if (!state.prepareDeviceTokens) {
    return;
  }
  const prepare = state.prepareDeviceTokens;
  delete state.prepareDeviceTokens;
  const subject = operatorRoleSubject(profile);
  const isSubjectCurrent = () =>
    state.authResult.openclawId?.kind === "owner" || profile?.isCurrent() !== false;
  state.isDeviceTokenSubjectCurrent = isSubjectCurrent;
  const tokens = await prepare(subject, isSubjectCurrent, finalScopes);
  if (!isSubjectCurrent()) {
    throw new Error("Device token issuance ended. Reconnect to retry.");
  }
  Object.assign(state, tokens);
}
