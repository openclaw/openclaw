import { getBoundDeviceBootstrapProfile } from "../../../infra/device-bootstrap.js";
import {
  getPairedDevice,
  listEffectivePairedDeviceRoles,
  type PairedDevice,
} from "../../../infra/device-pairing.js";
import { resolveBootstrapProfileScopesForRole } from "../../../shared/device-bootstrap-profile.js";
import type { DeviceBootstrapProfile } from "../../../shared/device-bootstrap-profile.js";
import { roleScopesAllow } from "../../../shared/operator-scope-compat.js";
import {
  isMobileNodeBootstrapConnect,
  isSetupCodeHandoffBootstrapClient,
  pairedDeviceAllowsBootstrapProfile,
  resolvePairedAccessScopes,
  resolvePinnedClientMetadata,
} from "./connect-device-metadata.js";
import { shouldAllowSilentLocalPairing } from "./handshake-auth-helpers.js";
import type {
  AuthenticatedGatewayConnect,
  GatewayConnectPhaseContext,
} from "./message-handler-types.js";

type PairingReason = "metadata-upgrade" | "role-upgrade" | "scope-upgrade";

export async function authorizeExistingGatewayDevice(params: {
  context: GatewayConnectPhaseContext;
  state: AuthenticatedGatewayConnect;
  paired: PairedDevice;
  devicePublicKey: string;
  clientAccessMetadata: {
    displayName?: string;
    remoteIp?: string;
    lastSeenAtMs: number;
    lastSeenReason: string;
  };
  requirePairing: (reason: PairingReason, paired: PairedDevice) => Promise<boolean>;
}): Promise<{ ok: boolean; handoffBootstrapProfile: DeviceBootstrapProfile | null }> {
  const { context, state, paired, devicePublicKey, clientAccessMetadata, requirePairing } = params;
  const { connectParams, hasBrowserOriginHeader, reportedClientIp } = context;
  const { connId, logGateway } = context.handler;
  const {
    role,
    scopes,
    device,
    deviceAuthPayloadVersion,
    authMethod,
    bootstrapTokenCandidate,
    pairingLocality,
    isControlUi,
    isBrowserOperatorUi,
    isWebchat,
    isNativeAppUi,
  } = state;
  let { handoffBootstrapProfile } = state;
  const claimedPlatform = connectParams.client.platform;
  const pairedPlatform = paired.platform;
  const claimedDeviceFamily = connectParams.client.deviceFamily;
  const pairedDeviceFamily = paired.deviceFamily;
  const metadataPinning = resolvePinnedClientMetadata({
    clientId: connectParams.client.id,
    clientMode: connectParams.client.mode,
    claimedPlatform,
    claimedDeviceFamily,
    pairedPlatform,
    pairedDeviceFamily,
  });
  const { platformMismatch, deviceFamilyMismatch } = metadataPinning;
  if (platformMismatch || deviceFamilyMismatch) {
    const allowSilentMetadataUpgrade = shouldAllowSilentLocalPairing({
      autoApproveLocal: context.configSnapshot.gateway?.nodes?.pairing?.autoApproveLocal,
      locality: pairingLocality,
      hasBrowserOriginHeader,
      isControlUi,
      isWebchat,
      isNativeAppUi,
      authMethod,
      reason: "metadata-upgrade",
    });
    if (!allowSilentMetadataUpgrade) {
      logGateway.warn(
        `security audit: device metadata upgrade requested reason=metadata-upgrade device=${device?.id} ip=${reportedClientIp ?? "unknown-ip"} auth=${authMethod} payload=${deviceAuthPayloadVersion ?? "unknown"} claimedPlatform=${claimedPlatform ?? "<none>"} pinnedPlatform=${pairedPlatform ?? "<none>"} claimedDeviceFamily=${claimedDeviceFamily ?? "<none>"} pinnedDeviceFamily=${pairedDeviceFamily ?? "<none>"} client=${connectParams.client.id} conn=${connId}`,
      );
    }
    if (!(await requirePairing("metadata-upgrade", paired))) {
      return { ok: false, handoffBootstrapProfile };
    }
  } else {
    if (metadataPinning.pinnedPlatform) {
      connectParams.client.platform = metadataPinning.pinnedPlatform;
    }
    if (metadataPinning.pinnedDeviceFamily) {
      connectParams.client.deviceFamily = metadataPinning.pinnedDeviceFamily;
    }
  }
  const pairedRoles = listEffectivePairedDeviceRoles(paired);
  const pairedScopes = resolvePairedAccessScopes(paired);
  const pairingScopes = state.authResult.deviceTokenPerson?.deviceScopes ?? scopes;
  if (!pairedRoles.includes(role) && !(await requirePairing("role-upgrade", paired))) {
    return { ok: false, handoffBootstrapProfile };
  }

  // The ingress grant owns scopes; this row only pins the signed device identity.
  if (pairingScopes.length > 0 && !state.remoteIngressPrincipal) {
    const scopesAllowed =
      pairedScopes.length > 0 &&
      roleScopesAllow({ role, requestedScopes: pairingScopes, allowedScopes: pairedScopes });
    if (!scopesAllowed && !(await requirePairing("scope-upgrade", paired))) {
      return { ok: false, handoffBootstrapProfile };
    }
  }

  const retryBootstrapHandoffProfile =
    authMethod === "bootstrap-token" &&
    bootstrapTokenCandidate &&
    isMobileNodeBootstrapConnect({
      role,
      scopes,
      isControlUi,
      isBrowserOperatorUi,
      isWebchat,
      clientMode: connectParams.client.mode,
    }) &&
    device
      ? await getBoundDeviceBootstrapProfile({
          token: bootstrapTokenCandidate,
          deviceId: device.id,
          publicKey: devicePublicKey,
        })
      : null;
  if (
    retryBootstrapHandoffProfile &&
    retryBootstrapHandoffProfile.roles.includes("operator") &&
    isSetupCodeHandoffBootstrapClient({
      profile: retryBootstrapHandoffProfile,
      client: connectParams.client,
      userAgent: connectParams.userAgent,
    })
  ) {
    const retryBootstrapOperatorScopes = resolveBootstrapProfileScopesForRole(
      "operator",
      retryBootstrapHandoffProfile.scopes,
      retryBootstrapHandoffProfile.purpose,
    );
    const pairedAllowsHandoff =
      pairedRoles.includes("operator") &&
      roleScopesAllow({
        role: "operator",
        requestedScopes: retryBootstrapOperatorScopes,
        allowedScopes: pairedScopes,
      });
    if (!pairedAllowsHandoff && !(await requirePairing("scope-upgrade", paired))) {
      return { ok: false, handoffBootstrapProfile };
    }
    if (
      pairedDeviceAllowsBootstrapProfile(
        {
          device: device ? await getPairedDevice(device.id) : null,
          devicePublicKey,
          profile: retryBootstrapHandoffProfile,
        },
        ["operator"],
      )
    ) {
      // The setup code is the owner-approved upgrade artifact. Reuse the
      // same handoff after retrying or promoting an existing mobile pairing.
      handoffBootstrapProfile = retryBootstrapHandoffProfile;
    }
  }

  // Metadata pinning is approval-bound. Reconnects can update access metadata
  // and same-family mobile OS version labels, but real platform/device-family
  // changes must stay on the approved pairing record.
  if (device) {
    context.pendingDeviceMetadata = {
      deviceId: device.id,
      identity: paired,
      patch: {
        ...clientAccessMetadata,
        ...(metadataPinning.refreshPairedPlatform
          ? { platform: metadataPinning.refreshPairedPlatform }
          : {}),
      },
    };
  }
  return { ok: true, handoffBootstrapProfile };
}
