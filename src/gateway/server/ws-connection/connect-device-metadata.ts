import { normalizeSortedUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { normalizeDeviceMetadataForAuth } from "../../../../packages/gateway-client/src/device-auth.js";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../../../packages/gateway-protocol/src/client-info.js";
import { hasEffectivePairedDeviceRole, type PairedDevice } from "../../../infra/device-pairing.js";
import {
  BOOTSTRAP_HANDOFF_OPERATOR_SCOPES,
  CONTROL_UI_OWNER_BOOTSTRAP_PROFILE,
  deviceBootstrapProfilesEqual,
  isMobilePairingSetupBootstrapProfile,
  isNodePairingSetupBootstrapProfile,
  isVoiceNodePairingSetupBootstrapProfile,
  NODE_PAIRING_SETUP_BOOTSTRAP_PROFILE,
  resolveBootstrapProfileScopesForRole,
  type DeviceBootstrapProfile,
} from "../../../shared/device-bootstrap-profile.js";
import { resolveGatewayClientPlatformIdentity } from "../../../shared/gateway-client-platform.js";
import { roleScopesAllow } from "../../../shared/operator-scope-compat.js";

export function resolvePairedAccessScopes(
  device: Pick<PairedDevice, "approvedScopes" | "scopes"> | null | undefined,
): string[] {
  const scopes = Array.isArray(device?.approvedScopes)
    ? device.approvedScopes
    : Array.isArray(device?.scopes)
      ? device.scopes
      : [];
  return normalizeSortedUniqueTrimmedStringList(scopes);
}

function isSetupCodeMobileBootstrapClient(
  client: Parameters<typeof isSetupCodeHandoffBootstrapClient>[0]["client"],
): boolean {
  const platform = normalizeDeviceMetadataForAuth(client.platform);
  const deviceFamily = normalizeDeviceMetadataForAuth(client.deviceFamily);
  if (client.id === GATEWAY_CLIENT_IDS.ANDROID_APP) {
    return /^android(?:\s|$)/u.test(platform) && deviceFamily === "android";
  }
  if (client.id === GATEWAY_CLIENT_IDS.IOS_APP) {
    return /^(?:ios|ipados)(?:\s|$)/u.test(platform) && /^(?:iphone|ipad|ios)$/u.test(deviceFamily);
  }
  return false;
}

/**
 * Ohr v7 Android voice client. The explicit Ohr app marker plus the Android
 * platform/family and node-host id (device-proof metadata where signed) distinguish
 * it from other Android node hosts, so `--voice-node` does not become a blanket
 * Android allowance.
 * These fields are only an eligibility check: the roles and scopes still come
 * from the host-issued, device-bound `voice-node` bootstrap profile.
 */
function isSetupCodeOhrAndroidVoiceNodeBootstrapClient(params: {
  client: Parameters<typeof isSetupCodeHandoffBootstrapClient>[0]["client"];
  userAgent?: string;
}): boolean {
  const platform = normalizeDeviceMetadataForAuth(params.client.platform);
  const deviceFamily = normalizeDeviceMetadataForAuth(params.client.deviceFamily);
  const userAgent = normalizeDeviceMetadataForAuth(params.userAgent);
  return (
    params.client.id === GATEWAY_CLIENT_IDS.NODE_HOST &&
    /^android(?:\s|$)/u.test(platform) &&
    deviceFamily === "android" &&
    /^ohr-talk\/\S+$/u.test(userAgent)
  );
}

function isSetupCodeVoiceNodeBootstrapClient(params: {
  client: Parameters<typeof isSetupCodeHandoffBootstrapClient>[0]["client"];
  userAgent?: string;
}): boolean {
  const platform = normalizeDeviceMetadataForAuth(params.client.platform);
  const deviceFamily = normalizeDeviceMetadataForAuth(params.client.deviceFamily);
  return (
    (params.client.id === GATEWAY_CLIENT_IDS.NODE_HOST &&
      /^esp32(?:\s|$)/u.test(platform) &&
      deviceFamily === "esp32") ||
    isSetupCodeOhrAndroidVoiceNodeBootstrapClient(params)
  );
}

export function isSetupCodeHandoffBootstrapClient(params: {
  profile: DeviceBootstrapProfile;
  client: { id?: string; platform?: string; deviceFamily?: string };
  userAgent?: string;
}): boolean {
  return (
    (isMobilePairingSetupBootstrapProfile(params.profile) &&
      isSetupCodeMobileBootstrapClient(params.client)) ||
    (isNodePairingSetupBootstrapProfile(params.profile) &&
      (params.client.id === GATEWAY_CLIENT_IDS.NODE_HOST ||
        (params.client.id === GATEWAY_CLIENT_IDS.IOS_APP &&
          deviceBootstrapProfilesEqual(params.profile, NODE_PAIRING_SETUP_BOOTSTRAP_PROFILE) &&
          isSetupCodeMobileBootstrapClient(params.client)))) ||
    (isVoiceNodePairingSetupBootstrapProfile(params.profile) &&
      isSetupCodeVoiceNodeBootstrapClient({
        client: params.client,
        userAgent: params.userAgent,
      }))
  );
}

/** Match the exact host-issued browser-owner profile and its closed requested scope set. */
export function isControlUiOwnerBootstrapProfile(params: {
  profile: DeviceBootstrapProfile | null;
  requestedScopes: readonly string[];
}): params is { profile: DeviceBootstrapProfile; requestedScopes: readonly string[] } {
  const { profile, requestedScopes } = params;
  return Boolean(
    profile &&
    deviceBootstrapProfilesEqual(profile, CONTROL_UI_OWNER_BOOTSTRAP_PROFILE) &&
    deviceBootstrapProfilesEqual(
      {
        roles: ["operator"],
        scopes: requestedScopes,
        purpose: CONTROL_UI_OWNER_BOOTSTRAP_PROFILE.purpose,
      },
      CONTROL_UI_OWNER_BOOTSTRAP_PROFILE,
    ),
  );
}

export function isControlUiOperatorBootstrapProfile(params: {
  profile: DeviceBootstrapProfile | null;
  requestedScopes: readonly string[];
}): params is { profile: DeviceBootstrapProfile; requestedScopes: readonly string[] } {
  const { profile, requestedScopes } = params;
  if (isControlUiOwnerBootstrapProfile(params)) {
    return true;
  }
  if (!profile || profile.purpose !== "control-ui") {
    return false;
  }
  if (profile.roles.length !== 1 || profile.roles[0] !== "operator") {
    return false;
  }
  if (
    !profile.scopes.every((scope) =>
      (BOOTSTRAP_HANDOFF_OPERATOR_SCOPES as readonly string[]).includes(scope),
    )
  ) {
    return false;
  }
  return roleScopesAllow({
    role: "operator",
    requestedScopes,
    allowedScopes: profile.scopes,
  });
}

export function isMobileNodeBootstrapConnect(params: {
  role: string;
  scopes: readonly string[];
  isControlUi: boolean;
  isBrowserOperatorUi: boolean;
  isWebchat: boolean;
  clientMode?: string;
}): boolean {
  return (
    params.role === "node" &&
    params.scopes.length === 0 &&
    !params.isControlUi &&
    !params.isBrowserOperatorUi &&
    !params.isWebchat &&
    params.clientMode === GATEWAY_CLIENT_MODES.NODE
  );
}

export function pairedDeviceAllowsBootstrapProfile(
  params: {
    device: PairedDevice | null | undefined;
    devicePublicKey: string;
    profile: DeviceBootstrapProfile;
  },
  roles: readonly string[] = params.profile.roles,
): boolean {
  const device = params.device;
  return Boolean(
    device &&
    device.publicKey === params.devicePublicKey &&
    roles.every(
      (role) =>
        hasEffectivePairedDeviceRole(device, role) &&
        roleScopesAllow({
          role,
          requestedScopes: resolveBootstrapProfileScopesForRole(
            role,
            params.profile.scopes,
            params.profile.purpose,
          ),
          allowedScopes: resolvePairedAccessScopes(device),
        }),
    ),
  );
}

export function resolvePinnedClientMetadata(params: {
  clientId?: string;
  clientMode?: string;
  claimedPlatform?: string;
  claimedDeviceFamily?: string;
  pairedPlatform?: string;
  pairedDeviceFamily?: string;
}): {
  platformMismatch: boolean;
  deviceFamilyMismatch: boolean;
  pinnedPlatform?: string;
  pinnedDeviceFamily?: string;
  refreshPairedPlatform?: string;
} {
  function resolveNativeAppPlatformFamily(
    clientId: string | undefined,
    value: string,
  ): string | undefined {
    if (clientId === GATEWAY_CLIENT_IDS.IOS_APP && /^(?:ios|ipados)(?:\s|$)/.test(value)) {
      return "ios-family";
    }
    if (clientId === GATEWAY_CLIENT_IDS.ANDROID_APP && /^android(?:\s|$)/.test(value)) {
      return "android";
    }
    if (clientId === GATEWAY_CLIENT_IDS.WATCHOS_APP && /^watchos \d+(?:\.\d+){0,2}$/.test(value)) {
      return "watchos";
    }
    if (clientId === GATEWAY_CLIENT_IDS.MACOS_APP && /^macos \d+(?:\.\d+){0,2}$/.test(value)) {
      return "macos";
    }
    return undefined;
  }

  const claimedPlatform = normalizeDeviceMetadataForAuth(params.claimedPlatform);
  const claimedDeviceFamily = normalizeDeviceMetadataForAuth(params.claimedDeviceFamily);
  const pairedPlatform = normalizeDeviceMetadataForAuth(params.pairedPlatform);
  const pairedDeviceFamily = normalizeDeviceMetadataForAuth(params.pairedDeviceFamily);
  const hasPinnedPlatform = pairedPlatform !== "";
  const hasPinnedDeviceFamily = pairedDeviceFamily !== "";
  const pairedRuntimeIdentity = resolveGatewayClientPlatformIdentity(pairedPlatform);
  const isLegacyNodeHostPlatformPin =
    params.clientId === GATEWAY_CLIENT_IDS.NODE_HOST &&
    params.clientMode === GATEWAY_CLIENT_MODES.NODE &&
    hasPinnedPlatform &&
    claimedPlatform !== "" &&
    resolveGatewayClientPlatformIdentity(claimedPlatform).platform ===
      pairedRuntimeIdentity.platform;
  // Legacy unpinned runtime aliases may adopt their exact canonical tuple.
  // Other platform changes and conflicting family pins still require approval.
  const isRuntimePlatformPin =
    isLegacyNodeHostPlatformPin ||
    (!hasPinnedDeviceFamily &&
      pairedRuntimeIdentity.platform !== pairedPlatform &&
      claimedPlatform === pairedRuntimeIdentity.platform &&
      claimedDeviceFamily === normalizeDeviceMetadataForAuth(pairedRuntimeIdentity.deviceFamily));
  const isRuntimeUsingMacAppPlatformPin =
    ((params.clientId === GATEWAY_CLIENT_IDS.NODE_HOST &&
      params.clientMode === GATEWAY_CLIENT_MODES.NODE) ||
      (params.clientId === GATEWAY_CLIENT_IDS.CLI &&
        (params.clientMode === GATEWAY_CLIENT_MODES.CLI ||
          params.clientMode === GATEWAY_CLIENT_MODES.PROBE))) &&
    (claimedPlatform === "darwin" || claimedPlatform === "macos") &&
    /^macos \d+(?:\.\d+){0,2}$/.test(pairedPlatform);
  const claimedNativeAppPlatformFamily = resolveNativeAppPlatformFamily(
    params.clientId,
    claimedPlatform,
  );
  const pairedNativeAppPlatformFamily = resolveNativeAppPlatformFamily(
    params.clientId,
    pairedPlatform,
  );
  const isNativeAppPlatformVersionRefresh =
    hasPinnedPlatform &&
    claimedPlatform !== "" &&
    claimedPlatform !== pairedPlatform &&
    ((claimedNativeAppPlatformFamily !== undefined &&
      claimedNativeAppPlatformFamily === pairedNativeAppPlatformFamily) ||
      (params.clientId === GATEWAY_CLIENT_IDS.MACOS_APP &&
        claimedNativeAppPlatformFamily === "macos" &&
        (pairedPlatform === "darwin" || pairedPlatform === "macos")));
  const platformMismatch =
    hasPinnedPlatform &&
    claimedPlatform !== pairedPlatform &&
    !isRuntimePlatformPin &&
    !isRuntimeUsingMacAppPlatformPin &&
    !isNativeAppPlatformVersionRefresh;
  const deviceFamilyMismatch = hasPinnedDeviceFamily && claimedDeviceFamily !== pairedDeviceFamily;
  const pinnedPlatform = isRuntimePlatformPin
    ? pairedRuntimeIdentity.platform
    : claimedPlatform === pairedPlatform || isRuntimeUsingMacAppPlatformPin
      ? params.pairedPlatform
      : isNativeAppPlatformVersionRefresh
        ? params.claimedPlatform
        : undefined;
  return {
    platformMismatch,
    deviceFamilyMismatch,
    pinnedPlatform: hasPinnedPlatform ? pinnedPlatform : undefined,
    pinnedDeviceFamily: hasPinnedDeviceFamily ? params.pairedDeviceFamily : undefined,
    ...(isNativeAppPlatformVersionRefresh ? { refreshPairedPlatform: params.claimedPlatform } : {}),
  };
}
