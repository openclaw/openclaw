import {
  ConnectErrorDetailCodes,
  resolveAuthConnectErrorDetailCode,
  resolveDeviceAuthConnectErrorDetailCode,
} from "../../../../packages/gateway-protocol/src/connect-error-details.js";
import { ErrorCodes } from "../../../../packages/gateway-protocol/src/index.js";
import {
  getBoundDeviceBootstrapContext,
  verifyDeviceBootstrapToken,
} from "../../../infra/device-bootstrap.js";
import {
  deriveDeviceIdFromPublicKey,
  normalizeDevicePublicKeyBase64Url,
} from "../../../infra/device-identity.js";
import { loadPairedDevicePairingStoreRecordReadOnly } from "../../../infra/device-pairing-store-readonly.js";
import {
  CLOUD_WORKER_PAIRING_SETUP_BOOTSTRAP_PROFILE,
  deviceBootstrapProfilesEqual,
} from "../../../shared/device-bootstrap-profile.js";
import { intersectOperatorScopes } from "../../../shared/operator-scope-compat.js";
import { resolveRuntimeServiceBuildId } from "../../../version.js";
import { captureGatewayAuthPolicy } from "../../auth-policy.js";
import { AUTH_RATE_LIMIT_SCOPE_SHARED_SECRET } from "../../auth-rate-limit.js";
import type { GatewayAuthResult } from "../../auth.js";
import { CONTROL_UI_ROLE_REFRESH_CAP } from "../../control-ui-bootstrap-contract.js";
import { getRemoteControlUiIngressContext } from "../../ingress-attribution.js";
import {
  checkDeviceTokenPeer,
  openclawIdPeerKeyOf,
} from "../../openclaw-id/device-token-binding.js";
import { matchesVerifiedIdentity } from "../../operator-identity-scopes.js";
import { verifyGatewayDeviceToken } from "../../person-device-token.js";
import { isPublicationTransportScope } from "../../publication-reader.js";
import { withSerializedCredentialFallbackAttempt } from "../../rate-limit-attempt-serialization.js";
import {
  GATEWAY_DELEGATION_DENIED,
  hasGatewayDelegationClaim,
} from "../../trusted-proxy-delegation.js";
import { formatForLog, formatPeerTextForLog } from "../../ws-log.js";
import { truncateCloseReason } from "../close-reason.js";
import { resolveSharedGatewaySessionGeneration } from "../ws-shared-generation.js";
import { resolveConnectAuthDecision, resolveConnectAuthState } from "./auth-context.js";
import { formatGatewayAuthFailureMessage, trustedProxyRejectionReasons } from "./auth-messages.js";
import {
  admitGatewayConnect,
  applyConnectionScopeCap,
  isStartupNodeBootstrapConnect,
  rejectGatewayStartupConnect,
} from "./connect-admission.js";
import { emitGatewayAuthSecurityEvent } from "./connect-auth-security.js";
import { isControlUiOperatorBootstrapProfile } from "./connect-device-metadata.js";
import {
  evaluateMissingDeviceIdentity,
  isTrustedProxyControlUiOperatorAuth,
  shouldClearUnboundScopesForMissingDeviceIdentity,
  shouldSkipControlUiPairing,
} from "./connect-policy.js";
import { resolveControlUiBuildMismatch } from "./control-ui-build-admission.js";
import {
  resolvePairingLocality,
  resolveDeviceSignaturePayloadVersion,
  resolveUnauthorizedHandshakeContext,
  shouldPreserveLocalCliSharedAuthScopes,
  shouldSkipLocalBackendSelfPairing,
} from "./handshake-auth-helpers.js";
import { HandshakeAuthLogLimiter } from "./handshake-auth-log-limiter.js";
import type {
  AuthenticatedGatewayConnect,
  GatewayConnectPhaseContext,
} from "./message-handler-types.js";

const unauthorizedHandshakeLogLimiter = new HandshakeAuthLogLimiter();
const DEVICE_SIGNATURE_SKEW_MS = 2 * 60 * 1000;

export async function authenticateGatewayConnect(
  context: GatewayConnectPhaseContext,
): Promise<AuthenticatedGatewayConnect | undefined> {
  const hasCredentialFallback = Boolean(
    context.connectParams.auth?.deviceToken ||
    (context.connectParams.device && context.connectParams.auth?.token),
  );
  if (!context.authRateLimiter || !hasCredentialFallback) {
    return await authenticateGatewayConnectCore(context);
  }
  return await withSerializedCredentialFallbackAttempt({
    limiter: context.authRateLimiter,
    ip: context.browserRateLimitClientIp,
    run: async () => await authenticateGatewayConnectCore(context),
  });
}

async function authenticateGatewayConnectCore(
  context: GatewayConnectPhaseContext,
): Promise<AuthenticatedGatewayConnect | undefined> {
  const remoteIngress = getRemoteControlUiIngressContext(context.handler.upgradeReq);
  const {
    upgradeReq,
    connId,
    remoteAddr,
    remotePort,
    localAddr,
    localPort,
    requestHost,
    requestOrigin,
    requestUserAgent,
    getResolvedAuth,
    getRequiredSharedGatewaySessionGeneration,
    advanceHandshakePhase,
    setCloseCause,
    close,
    logWsControl,
  } = context.handler;
  const {
    connectParams,
    trustedProxies,
    allowRealIpFallback,
    peerLabel,
    hasProxyHeaders,
    isLocalClient,
    hasBrowserOriginHeader,
    browserRateLimitClientIp,
    authRateLimiter,
    clientLabel,
    markHandshakeFailure,
    sendHandshakeErrorResponse,
  } = context;
  const resolvedAuth = getResolvedAuth();
  const hasRequestedScopes = Array.isArray(connectParams.scopes);
  const publicationTransportScopes = connectParams.scopes?.some(isPublicationTransportScope)
    ? [...connectParams.scopes]
    : undefined;
  const admission = await admitGatewayConnect(context);
  if (!admission) {
    return undefined;
  }
  let { scopes } = admission;
  const { role, isControlUi, startupPending } = admission;
  const controlUiBuildMismatch = resolveControlUiBuildMismatch({
    clientId: connectParams.client.id,
    clientBuildId: connectParams.client.buildId,
    gatewayBuildId: resolveRuntimeServiceBuildId(),
    configuredControlUiRoot: context.configSnapshot.gateway?.controlUi?.root,
    requestHost,
    requestOrigin,
  });
  if (controlUiBuildMismatch) {
    const message = "protocol mismatch: OpenClaw updated; reload this page to continue";
    markHandshakeFailure("control-ui-build-mismatch", {
      clientBuildId: controlUiBuildMismatch.clientBuildId ?? "legacy",
      gatewayBuildId: controlUiBuildMismatch.gatewayBuildId,
    });
    sendHandshakeErrorResponse(ErrorCodes.UNAVAILABLE, message, {
      retryable: false,
      details: {
        code: ConnectErrorDetailCodes.PROTOCOL_MISMATCH,
        gatewayBuildId: controlUiBuildMismatch.gatewayBuildId,
        reloadRequired: true,
      },
    });
    logWsControl.warn(
      `control ui build rejected conn=${connId} clientBuild=${formatPeerTextForLog(controlUiBuildMismatch.clientBuildId ?? "legacy")} gatewayBuild=${formatForLog(controlUiBuildMismatch.gatewayBuildId)}; reload required`,
    );
    close(1008, truncateCloseReason(message));
    return undefined;
  }
  const startupBootstrapConnect = startupPending && isStartupNodeBootstrapConnect(connectParams);

  const device = connectParams.device;
  const hasTokenAuth = Boolean(connectParams.auth?.token);
  const hasPasswordAuth = Boolean(connectParams.auth?.password);
  const hasSharedAuth = hasTokenAuth || hasPasswordAuth;
  const hasBootstrapProof = Boolean(connectParams.auth?.bootstrapToken);
  const hasDeviceTokenProof = Boolean(connectParams.auth?.deviceToken);
  const hasRawHandshakeCredentials =
    hasSharedAuth || hasBootstrapProof || hasDeviceTokenProof || Boolean(device);
  if (hasRawHandshakeCredentials) {
    advanceHandshakePhase("auth_credentials_received");
  }
  const connectAuthState = await resolveConnectAuthState({
    resolvedAuth,
    connectAuth: connectParams.auth,
    hasDeviceIdentity: Boolean(device),
    req: upgradeReq,
    trustedProxies,
    allowRealIpFallback,
    rateLimiter: authRateLimiter,
    clientIp: browserRateLimitClientIp,
  });
  const { sharedAuthOk, pendingSharedAuthFailure, bootstrapTokenCandidate } = connectAuthState;
  let { authResult, authOk, authMethod } = connectAuthState;
  let rejectedPendingSharedAuthFailure = pendingSharedAuthFailure;
  const settleRejectedSharedAuthFailure = async () => {
    if (!rejectedPendingSharedAuthFailure) {
      return;
    }
    rejectedPendingSharedAuthFailure = false;
    await authRateLimiter?.recordFailureAndDelay(
      browserRateLimitClientIp,
      AUTH_RATE_LIMIT_SCOPE_SHARED_SECRET,
    );
  };
  const rejectUnauthorized = (failedAuth: GatewayAuthResult) => {
    const { authProvided, canRetryWithDeviceToken, recommendedNextStep } =
      resolveUnauthorizedHandshakeContext({
        connectAuth: connectParams.auth,
        failedAuth,
        hasDeviceIdentity: Boolean(device),
      });
    emitGatewayAuthSecurityEvent({
      action: "gateway.auth.failed",
      outcome: "denied",
      severity: failedAuth.rateLimited ? "high" : "medium",
      authMode: resolvedAuth.mode,
      authMethod: failedAuth.method ?? authMethod,
      authProvided,
      role,
      scopes,
      clientMode: connectParams.client.mode,
      deviceId: device?.id,
      reason: failedAuth.reason ?? "unknown",
      rateLimited: failedAuth.rateLimited === true,
    });
    markHandshakeFailure("unauthorized", {
      authMode: resolvedAuth.mode,
      authProvided,
      authReason: failedAuth.reason,
      allowTailscale: resolvedAuth.allowTailscale,
      peer: peerLabel,
      remoteAddr,
      remotePort,
      localAddr,
      localPort,
      role,
      scopeCount: scopes.length,
      hasDeviceIdentity: Boolean(device),
    });
    const authMessage = formatGatewayAuthFailureMessage({
      authMode: resolvedAuth.mode,
      authProvided,
      reason: failedAuth.reason,
      client: connectParams.client,
      isLocalClient,
    });
    const suppressedText = unauthorizedHandshakeLogLimiter.missingCredentialLogSuffix({
      reason: failedAuth.reason,
      remoteAddr,
      client: clientLabel,
      mode: connectParams.client.mode,
      authProvided,
    });
    if (suppressedText !== undefined) {
      logWsControl.warn(
        `unauthorized conn=${connId} peer=${formatForLog(peerLabel)} remote=${remoteAddr ?? "?"} client=${formatPeerTextForLog(clientLabel)} ${connectParams.client.mode} v${formatPeerTextForLog(connectParams.client.version)} role=${role} scopes=${scopes.length} auth=${authProvided} device=${device ? "yes" : "no"} platform=${formatPeerTextForLog(connectParams.client.platform)} instance=${formatPeerTextForLog(connectParams.client.instanceId ?? "n/a")} host=${formatForLog(requestHost ?? "n/a")} origin=${formatForLog(requestOrigin ?? "n/a")} ua=${formatForLog(requestUserAgent ?? "n/a")} reason=${failedAuth.reason ?? "unknown"} guidance=${formatForLog(authMessage)}${suppressedText}`,
      );
    }
    sendHandshakeErrorResponse(ErrorCodes.INVALID_REQUEST, authMessage, {
      ...(failedAuth.rateLimited === true
        ? {
            retryable: true,
            ...(failedAuth.retryAfterMs !== undefined
              ? { retryAfterMs: failedAuth.retryAfterMs }
              : {}),
          }
        : {}),
      details: {
        code: resolveAuthConnectErrorDetailCode(failedAuth.reason),
        authReason: failedAuth.reason,
        canRetryWithDeviceToken,
        recommendedNextStep,
      },
    });
    close(1008, truncateCloseReason(authMessage));
  };
  if (
    hasGatewayDelegationClaim(upgradeReq, resolvedAuth.trustedProxy?.userHeader) &&
    (!authResult.delegation || role !== "operator")
  ) {
    rejectUnauthorized({ ok: false, reason: GATEWAY_DELEGATION_DENIED });
    return undefined;
  }
  const clearUnboundScopes = () => {
    if (scopes.length > 0) {
      scopes = [];
      connectParams.scopes = scopes;
    }
  };
  const resolvePairingContext = () => {
    const pairingLocality = resolvePairingLocality({
      connectParams,
      isLocalClient,
      requestHost,
      requestOrigin,
      remoteAddress: remoteAddr,
      hasProxyHeaders,
      hasBrowserOriginHeader,
      sharedAuthOk,
      authMethod,
    });
    return {
      pairingLocality,
      skipLocalBackendSelfPairing: shouldSkipLocalBackendSelfPairing({
        connectParams,
        locality: pairingLocality,
        hasBrowserOriginHeader,
        sharedAuthOk,
        authMethod,
      }),
    };
  };
  let { pairingLocality, skipLocalBackendSelfPairing } = resolvePairingContext();
  const preserveLocalCliSharedAuthScopes = shouldPreserveLocalCliSharedAuthScopes({
    connectParams,
    locality: pairingLocality,
    hasBrowserOriginHeader,
    sharedAuthOk,
    authMethod,
  });
  const handleMissingDeviceIdentity = (): boolean => {
    const trustedProxyAuthOk = isTrustedProxyControlUiOperatorAuth({
      isControlUi,
      role,
      authMode: resolvedAuth.mode,
      authOk,
      authMethod,
    });
    const decision = evaluateMissingDeviceIdentity({
      hasDeviceIdentity: Boolean(device),
      role,
      isControlUi,
      trustedProxyAuthOk,
      localBackendSelfPairingOk: skipLocalBackendSelfPairing,
      sharedAuthOk,
      authOk,
      hasSharedAuth,
    });
    if (
      !device &&
      !skipLocalBackendSelfPairing &&
      !preserveLocalCliSharedAuthScopes &&
      shouldClearUnboundScopesForMissingDeviceIdentity({ decision, authMethod })
    ) {
      clearUnboundScopes();
    }
    if (decision.kind === "allow") {
      return true;
    }

    if (decision.kind === "reject-control-ui-insecure-auth") {
      const errorMessage =
        "web app requires device identity (use HTTPS or localhost secure context)";
      const reasons =
        !authOk && resolvedAuth.mode === "trusted-proxy"
          ? trustedProxyRejectionReasons(
              authResult.reason,
              resolvedAuth.trustedProxy?.requiredHeaders,
            )
          : undefined;
      markHandshakeFailure("control-ui-insecure-auth", {
        insecureAuthConfigured: false,
        ...(reasons ? { authReason: reasons.log } : {}),
      });
      sendHandshakeErrorResponse(ErrorCodes.INVALID_REQUEST, errorMessage, {
        details: {
          code: ConnectErrorDetailCodes.CONTROL_UI_DEVICE_IDENTITY_REQUIRED,
          ...(reasons ? { authReason: reasons.client } : {}),
        },
      });
      close(1008, errorMessage);
      return false;
    }

    if (decision.kind === "reject-unauthorized") {
      rejectUnauthorized(authResult);
      return false;
    }

    markHandshakeFailure("device-required");
    sendHandshakeErrorResponse(ErrorCodes.NOT_PAIRED, "device identity required", {
      details: { code: ConnectErrorDetailCodes.DEVICE_IDENTITY_REQUIRED },
    });
    close(1008, "device identity required");
    return false;
  };
  if (startupPending && !device) {
    await settleRejectedSharedAuthFailure();
    await rejectGatewayStartupConnect(context);
    return undefined;
  }
  if (!handleMissingDeviceIdentity()) {
    await settleRejectedSharedAuthFailure();
    return undefined;
  }
  let devicePublicKey: string | null = null;
  let deviceAuthPayloadVersion: "v2" | "v3" | null = null;
  if (device) {
    const rejectDeviceAuthInvalid = async (reason: string, message: string): Promise<undefined> => {
      emitGatewayAuthSecurityEvent({
        action: "gateway.auth.failed",
        outcome: "denied",
        severity: "medium",
        authMode: resolvedAuth.mode,
        authMethod,
        authProvided: "device-signature",
        role,
        scopes,
        clientMode: connectParams.client.mode,
        deviceId: device.id,
        reason,
      });
      context.handler.setHandshakeState("failed");
      setCloseCause("device-auth-invalid", {
        reason,
        client: connectParams.client.id,
        deviceId: device.id,
      });
      sendHandshakeErrorResponse(ErrorCodes.INVALID_REQUEST, message, {
        details: { code: resolveDeviceAuthConnectErrorDetailCode(reason), reason },
      });
      close(1008, message);
      await settleRejectedSharedAuthFailure();
      return undefined;
    };
    const derivedId = deriveDeviceIdFromPublicKey(device.publicKey);
    if (!derivedId || derivedId !== device.id) {
      return await rejectDeviceAuthInvalid("device-id-mismatch", "device identity mismatch");
    }
    const signedAt = device.signedAt;
    if (
      typeof signedAt !== "number" ||
      Math.abs(Date.now() - signedAt) > DEVICE_SIGNATURE_SKEW_MS
    ) {
      return await rejectDeviceAuthInvalid("device-signature-stale", "device signature expired");
    }
    const providedNonce = typeof device.nonce === "string" ? device.nonce.trim() : "";
    if (!providedNonce) {
      return await rejectDeviceAuthInvalid("device-nonce-missing", "device nonce required");
    }
    if (providedNonce !== context.handler.connectNonce) {
      return await rejectDeviceAuthInvalid("device-nonce-mismatch", "device nonce mismatch");
    }
    deviceAuthPayloadVersion = resolveDeviceSignaturePayloadVersion({
      device,
      connectParams,
      role,
      scopes,
      signedAtMs: signedAt,
      nonce: providedNonce,
    });
    if (!deviceAuthPayloadVersion) {
      return await rejectDeviceAuthInvalid("device-signature", "device signature invalid");
    }
    devicePublicKey = normalizeDevicePublicKeyBase64Url(device.publicKey);
    if (!devicePublicKey) {
      return await rejectDeviceAuthInvalid("device-public-key", "device public key invalid");
    }
  }

  const authDecision = remoteIngress
    ? {
        authResult: { ok: true, method: "remote-ingress" as const },
        authOk: true,
        authMethod: "remote-ingress" as const,
        deviceTokenSharedGatewaySessionGeneration: undefined,
      }
    : await resolveConnectAuthDecision({
        state: connectAuthState,
        hasDeviceIdentity: Boolean(device),
        deviceId: device?.id,
        publicKey: device?.publicKey,
        role,
        scopes,
        requireBootstrapToken: startupBootstrapConnect,
        rateLimiter: authRateLimiter,
        clientIp: browserRateLimitClientIp,
        verifyBootstrapToken: verifyDeviceBootstrapToken,
        async verifyDeviceToken(paramsLocal) {
          const verified = await verifyGatewayDeviceToken({
            ...paramsLocal,
            requiredSharedGatewaySessionGeneration: getRequiredSharedGatewaySessionGeneration?.(),
          });
          if (!verified.ok) {
            return verified;
          }
          const peer = await checkDeviceTokenPeer({
            deviceId: paramsLocal.deviceId,
            role: paramsLocal.role,
            peerKey: openclawIdPeerKeyOf(context.handler.ingressAttribution),
          });
          return peer.ok ? verified : { ok: false, reason: peer.reason };
        },
      });
  ({ authResult, authOk, authMethod } = authDecision);
  let deviceTokenSharedGatewaySessionGeneration =
    authDecision.deviceTokenSharedGatewaySessionGeneration;
  if (
    authOk &&
    authMethod === "device-token" &&
    authResult.method === "tailscale" &&
    !authResult.deviceTokenPerson &&
    role === "operator" &&
    (admission.isBrowserOperatorUi || admission.isWebchat)
  ) {
    authMethod = "tailscale";
    deviceTokenSharedGatewaySessionGeneration = undefined;
  }
  ({ pairingLocality, skipLocalBackendSelfPairing } = resolvePairingContext());
  if (!authOk) {
    if (startupPending && bootstrapTokenCandidate) {
      await rejectGatewayStartupConnect(context);
      return undefined;
    }
    const proxyAuth = connectAuthState.authResult;
    if (
      authResult.reason === "issuer-generation-stale" &&
      proxyAuth.ok &&
      proxyAuth.method === "trusted-proxy" &&
      proxyAuth.user &&
      device &&
      connectParams.caps?.includes(CONTROL_UI_ROLE_REFRESH_CAP)
    ) {
      const paired = await loadPairedDevicePairingStoreRecordReadOnly(device.id);
      const person = paired?.tokens?.[role]?.person;
      if (
        person?.authPolicy.verifiedIdentity &&
        matchesVerifiedIdentity(person.authPolicy.verifiedIdentity, proxyAuth.user)
      ) {
        markHandshakeFailure("proxy-sign-in-refresh");
        sendHandshakeErrorResponse(ErrorCodes.UNAVAILABLE, "Sign in again to stay connected", {
          retryable: true,
          details: {
            code: ConnectErrorDetailCodes.AUTH_DEVICE_TOKEN_STALE,
            approvedScopes: person.deviceScopes,
          },
        });
        close(4001, "gateway auth changed");
        return undefined;
      }
    }
    rejectUnauthorized(authResult);
    return undefined;
  }
  if (authResult.openclawId?.kind === "node") {
    if (role !== "node" || connectParams.client.mode !== "node") {
      const message = 'OpenClaw ID node keys require role "node" and client mode "node"';
      markHandshakeFailure("openclaw-id-node-role-required");
      sendHandshakeErrorResponse(ErrorCodes.INVALID_REQUEST, message);
      close(1008, message);
      return undefined;
    }
    clearUnboundScopes();
  }
  const remoteIngressPrincipal = remoteIngress?.resolvePrincipal();
  if (remoteIngressPrincipal) {
    scopes =
      scopes.length === 0
        ? [...remoteIngressPrincipal.scopes]
        : intersectOperatorScopes(scopes, remoteIngressPrincipal.scopes);
    connectParams.scopes = scopes;
  }
  const boundBootstrapContext =
    authMethod === "bootstrap-token" && bootstrapTokenCandidate && device
      ? await getBoundDeviceBootstrapContext({
          token: bootstrapTokenCandidate,
          deviceId: device.id,
          publicKey: device.publicKey,
        })
      : null;
  if (startupPending && authMethod === "bootstrap-token" && !startupBootstrapConnect) {
    await rejectGatewayStartupConnect(context);
    return undefined;
  }
  if (startupBootstrapConnect) {
    const setupId = boundBootstrapContext?.setupId?.trim();
    const isCloudWorkerProfile = Boolean(
      boundBootstrapContext &&
      deviceBootstrapProfilesEqual(
        boundBootstrapContext.profile,
        CLOUD_WORKER_PAIRING_SETUP_BOOTSTRAP_PROFILE,
      ),
    );
    let pendingSetup = false;
    if (isCloudWorkerProfile && setupId && device) {
      try {
        pendingSetup = context.handler.isPendingWorkerNodeSetup?.(setupId, device.id) === true;
      } catch {
        pendingSetup = false;
      }
    }
    if (!isCloudWorkerProfile || !pendingSetup) {
      await rejectGatewayStartupConnect(context);
      return undefined;
    }
  }
  advanceHandshakePhase("auth_validated");
  const issuedBootstrapProfile = boundBootstrapContext?.profile ?? null;
  const usesSharedGatewayAuth =
    authMethod === "token" ||
    authMethod === "password" ||
    authMethod === "trusted-proxy" ||
    authMethod === "remote-ingress";
  const sharedGatewaySessionGeneration = usesSharedGatewayAuth
    ? resolveSharedGatewaySessionGeneration(resolvedAuth, trustedProxies)
    : undefined;
  const controlUiBootstrapSharedGatewaySessionGeneration =
    authMethod === "bootstrap-token" &&
    isControlUi &&
    role === "operator" &&
    isControlUiOperatorBootstrapProfile({
      profile: issuedBootstrapProfile,
      requestedScopes: scopes,
    })
      ? getRequiredSharedGatewaySessionGeneration?.()
      : undefined;
  const sessionUsesSharedGatewayAuth =
    usesSharedGatewayAuth ||
    deviceTokenSharedGatewaySessionGeneration !== undefined ||
    controlUiBootstrapSharedGatewaySessionGeneration !== undefined;
  const sessionSharedGatewaySessionGeneration =
    sharedGatewaySessionGeneration ??
    deviceTokenSharedGatewaySessionGeneration ??
    controlUiBootstrapSharedGatewaySessionGeneration;
  if (sessionUsesSharedGatewayAuth) {
    const requiredSharedGatewaySessionGeneration = getRequiredSharedGatewaySessionGeneration?.();
    if (
      requiredSharedGatewaySessionGeneration !== undefined &&
      sessionSharedGatewaySessionGeneration !== requiredSharedGatewaySessionGeneration
    ) {
      setCloseCause("gateway-auth-rotated", {
        authGenerationStale: true,
      });
      close(4001, "gateway auth changed");
      return undefined;
    }
  }
  const trustedProxyAuthOk = isTrustedProxyControlUiOperatorAuth({
    isControlUi,
    role,
    authMode: resolvedAuth.mode,
    authOk,
    authMethod,
  });
  if (trustedProxyAuthOk) {
    scopes = applyConnectionScopeCap({ role, scopes, upgradeReq });
    connectParams.scopes = scopes;
  }
  const savedAuthPolicy = authResult.deviceTokenPerson?.authPolicy;
  const pairedByLink =
    (savedAuthPolicy?.authMethod ?? authMethod) === "bootstrap-token" &&
    connectAuthState.authOk &&
    Boolean(connectAuthState.authResult.user);
  const controlUiPairingKind = shouldSkipControlUiPairing({
    isControlUi,
    device,
    role,
    authMode: resolvedAuth.mode,
    authMethod,
  });

  return {
    ...admission,
    remoteIngressPrincipal,
    authPolicy:
      (pairedByLink ? undefined : savedAuthPolicy) ??
      captureGatewayAuthPolicy(context.configSnapshot, {
        role,
        authMethod: pairedByLink ? connectAuthState.authMethod : authMethod,
        authModeOverride: resolvedAuth.modeSource === "override" ? resolvedAuth.mode : undefined,
        verifiedIdentity: authResult.user,
        delegation: authResult.delegation,
        browserOrigin: context.browserOrigin,
      }),
    resolvedAuth,
    scopes,
    hasRequestedScopes,
    publicationTransportScopes,
    device,
    devicePublicKey,
    deviceAuthPayloadVersion,
    hasTokenAuth,
    hasPasswordAuth,
    bootstrapTokenCandidate,
    deviceTokenSharedGatewaySessionGeneration,
    authenticatedDeviceToken:
      authMethod === "device-token" ? connectAuthState.deviceTokenCandidate : undefined,
    authResult,
    authMethod,
    pairingLocality,
    sessionUsesSharedGatewayAuth,
    sessionSharedGatewaySessionGeneration,
    issuedBootstrapProfile,
    handoffBootstrapProfile: null,
    trustedProxyAuthOk,
    controlUiPairingKind,
    skipLocalBackendSelfPairing,
    rejectUnauthorized,
  };
}
