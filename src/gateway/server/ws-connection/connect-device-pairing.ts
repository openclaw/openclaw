import {
  normalizeSortedUniqueTrimmedStringList,
  uniqueStrings,
} from "@openclaw/normalization-core/string-normalization";
import {
  buildPairingConnectCloseReason,
  buildPairingConnectErrorDetails,
  buildPairingConnectErrorMessage,
  ConnectErrorDetailCodes,
  type ConnectPairingRequiredReason,
} from "../../../../packages/gateway-protocol/src/connect-error-details.js";
import { ErrorCodes } from "../../../../packages/gateway-protocol/src/index.js";
import { getRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import {
  approveBootstrapDevicePairing,
  approveDevicePairing,
} from "../../../infra/device-pairing-approval.js";
import { waitForDevicePairingResolution } from "../../../infra/device-pairing-resolution.js";
import {
  getPairedDevice,
  hasEffectivePairedDeviceRole,
  listApprovedPairedDeviceRoles,
  listDevicePairing,
  listEffectivePairedDeviceRoles,
  requestDevicePairing,
} from "../../../infra/device-pairing.js";
import { CONTROL_UI_OWNER_BOOTSTRAP_OPERATOR_SCOPES } from "../../../shared/device-bootstrap-profile.js";
import { intersectOperatorScopes, roleScopesAllow } from "../../../shared/operator-scope-compat.js";
import { isBrowserCopilotClient } from "../../../utils/message-channel.js";
import { pruneSupersededSilentPairingsAfterApproval } from "../../device-pairing-prune.js";
import {
  retireDeviceTokenClients,
  retireSupersededDeviceTokenClients,
} from "../../device-token-client-lifecycle.js";
import { normalizeNodeHostCompatibilityMetadata } from "../../node-legacy-protocol-filter.js";
import { isScopelessNodePairingRequest } from "../../node-pairing-auto-approve.js";
import { recordDeviceTokenPeer } from "../../openclaw-id/device-token-binding.js";
import { approveOpenClawIdNodePairing } from "../../openclaw-id/node-pairing.js";
import { browserChannelGuard } from "../../openclaw-id/tunnel-principal.js";
import { isNamedOperatorRoleEnforcementEnabled } from "../../operator-role-enforcement.js";
import { normalizeChromeExtensionOrigin } from "../../origin-check.js";
import { broadcastRejectedDevicePairing } from "../../pairing-events.js";
import { preparePublicationTransportAdmission } from "../../publication-reader.js";
import { TICK_INTERVAL_MS } from "../../server-constants.js";
import { formatForLog } from "../../ws-log.js";
import { truncateCloseReason } from "../close-reason.js";
import {
  applyConnectionScopeCap,
  isStartupNodeBootstrapConnect,
  rejectGatewayStartupConnect,
  resolveGatewayConnectPolicyFailure,
} from "./connect-admission.js";
import {
  pairedDeviceAllowsBootstrapProfile,
  resolveDeviceMetadataVerdict,
  resolvePairedAccessScopes,
  resolvePinnedClientMetadata,
} from "./connect-device-metadata.js";
import { createGatewayConnectDeviceTokenPreparation } from "./connect-device-tokens.js";
import { authorizeExistingGatewayDevice } from "./connect-existing-device.js";
import {
  checkNodeIdentityHolder,
  formatNodeIdentityConflictMessage,
  formatNodeIdentityConflictRefusal,
  formatNodeIdentityReplacementAttemptMessage,
  nodeIdentityPeerFromSession,
} from "./connect-node-identity-conflict.js";
import { startGatewayNodePairingSshApproval } from "./connect-node-pairing-ssh.js";
import { prepareOpenClawIdMemberConnect } from "./connect-openclaw-id-member-grant.js";
import {
  resolveLocalPairingApproval,
  resolvePairingApprovalPlan,
  resolveTrustedProxyDeviceGrantScopes,
} from "./connect-pairing-approval-plan.js";
import { rejectPublicationTransportAdmission } from "./connect-publication-transport.js";
import type {
  AuthenticatedGatewayConnect,
  DeviceAuthorizedGatewayConnect,
  GatewayConnectPhaseContext,
} from "./message-handler-types.js";

export async function authorizeGatewayConnectDevice(
  context: GatewayConnectPhaseContext,
  state: AuthenticatedGatewayConnect,
): Promise<DeviceAuthorizedGatewayConnect | undefined> {
  let publicationTransport;
  try {
    publicationTransport = await preparePublicationTransportAdmission({
      role: state.role,
      authMethod: state.authMethod,
      scopes: state.scopes,
      requestedScopes: state.publicationTransportScopes ?? context.connectParams.scopes ?? [],
      deviceId: state.device?.id,
      publicKey: state.devicePublicKey,
      token: context.connectParams.auth?.deviceToken ?? context.connectParams.auth?.token,
      hasHumanIdentity: Boolean(
        state.authResult.user ||
        state.authResult.delegation ||
        state.authResult.openclawId ||
        state.remoteIngressPrincipal,
      ),
    });
  } catch (error) {
    rejectPublicationTransportAdmission(context, error);
    return undefined;
  }
  if (publicationTransport) {
    return {
      ...state,
      publicationTransport,
      handoffBootstrapProfile: null,
      deviceToken: null,
      bootstrapDeviceTokens: [],
    };
  }
  if (state.authResult.delegation) {
    return {
      ...state,
      scopes: [...state.authResult.delegation.scopes],
      handoffBootstrapProfile: null,
      deviceToken: null,
      bootstrapDeviceTokens: [],
    };
  }
  const {
    connId,
    buildRequestContext,
    close,
    setHandshakeState,
    setCloseCause,
    logGateway,
    requestOrigin,
  } = context.handler;
  const {
    sendHandshakeErrorResponse,
    connectParams,
    configSnapshot,
    reportedClientIp,
    reportedClientIpSource,
    hasBrowserOriginHeader,
  } = context;
  let { scopes } = state;
  let { handoffBootstrapProfile } = state;
  const {
    role,
    device,
    devicePublicKey,
    authMethod,
    authResult,
    hasRequestedScopes,
    skipLocalBackendSelfPairing,
    controlUiPairingKind,
  } = state;
  const isConnectAuthorizationCurrent = () =>
    resolveGatewayConnectPolicyFailure(context, state) === undefined;
  const memberRoleScopes = await prepareOpenClawIdMemberConnect(
    context,
    state,
    isConnectAuthorizationCurrent,
  );
  if (memberRoleScopes === undefined) {
    return undefined;
  }
  if (memberRoleScopes) {
    scopes = memberRoleScopes;
    connectParams.scopes = scopes;
  }
  const failPairingHandshake = (params: {
    message: string;
    details?:
      | ReturnType<typeof buildPairingConnectErrorDetails>
      | { code: typeof ConnectErrorDetailCodes.AUTH_VERIFIED_USER_REQUIRED };
    closeCause?: { cause: string; meta: Record<string, unknown> };
    closeReason?: string;
  }) => {
    const { message, details, closeCause, closeReason } = params;
    setHandshakeState("failed");
    if (closeCause) {
      setCloseCause(closeCause.cause, closeCause.meta);
    }
    sendHandshakeErrorResponse(ErrorCodes.NOT_PAIRED, message, details ? { details } : undefined);
    close(1008, truncateCloseReason(closeReason ?? message));
  };
  const roleConfiguredHumanOperator =
    role === "operator" && isNamedOperatorRoleEnforcementEnabled(configSnapshot);
  const sharedSecretOwner =
    authMethod === "token" ||
    authMethod === "password" ||
    (authMethod === "trusted-proxy" && authResult.openclawId?.kind === "owner");
  if (
    roleConfiguredHumanOperator &&
    configSnapshot.gateway?.roles?.default &&
    !sharedSecretOwner &&
    !authResult.user?.trim() &&
    state.remoteIngressPrincipal?.operatorRoleActor.kind !== "operator"
  ) {
    failPairingHandshake({
      message:
        "operator role policies require a verified user identity for this authentication method; reconnect through the trusted proxy or Tailscale, or use the shared gateway token/password",
      details: { code: ConnectErrorDetailCodes.AUTH_VERIFIED_USER_REQUIRED },
    });
    return undefined;
  }
  const principal = authResult.openclawId;
  if (principal && principal.kind !== "node" && principal.authority && "v" in principal.authority) {
    if (state.startupPending) {
      await rejectGatewayStartupConnect(context);
      return undefined;
    }
    if (
      role !== "operator" ||
      !(state.isControlUi || state.isNativeAppUi) ||
      (principal.kind === "member" && !memberRoleScopes) ||
      authMethod !== "trusted-proxy" ||
      !device ||
      !devicePublicKey ||
      !browserChannelGuard(principal)?.()
    ) {
      failPairingHandshake({ message: "A current OpenClaw ID browser channel is required" });
      return undefined;
    }
    scopes = applyConnectionScopeCap({
      role,
      scopes:
        principal.kind === "member"
          ? scopes
          : intersectOperatorScopes(scopes, [...CONTROL_UI_OWNER_BOOTSTRAP_OPERATOR_SCOPES]),
      upgradeReq: context.handler.upgradeReq,
    });
    connectParams.scopes = scopes;
    return {
      ...state,
      scopes,
      handoffBootstrapProfile: null,
      deviceToken: null,
      bootstrapDeviceTokens: [],
    };
  }
  let hasServerApprovedDeviceTokenBaseline = false;
  let pairedDeviceForTokens: Awaited<ReturnType<typeof getPairedDevice>> = null;
  let pairedClientId: string | undefined;
  let pairedBrowserOrigin: string | undefined;
  connectParams.client = normalizeNodeHostCompatibilityMetadata(connectParams.client);
  const browserCopilotOrigin = isBrowserCopilotClient(connectParams.client)
    ? normalizeChromeExtensionOrigin(requestOrigin)
    : undefined;
  if (device && devicePublicKey) {
    const formatAuditList = (items: string[] | undefined): string =>
      normalizeSortedUniqueTrimmedStringList(items).join(",") || "<none>";
    const logUpgradeAudit = (
      reason: "role-upgrade" | "scope-upgrade",
      currentRoles: string[] | undefined,
      currentScopes: string[] | undefined,
    ) =>
      logGateway.warn(
        `security audit: device access upgrade requested reason=${reason} device=${device.id} ip=${reportedClientIp ?? "unknown-ip"} auth=${authMethod} roleFrom=${formatAuditList(currentRoles)} roleTo=${role} scopesFrom=${formatAuditList(currentScopes)} scopesTo=${formatAuditList(scopes)} client=${connectParams.client.id} conn=${connId}`,
      );
    const clientPairingMetadata = {
      displayName: connectParams.client.displayName,
      platform: connectParams.client.platform,
      deviceFamily: connectParams.client.deviceFamily,
      clientId: connectParams.client.id,
      clientMode: connectParams.client.mode,
      ...(browserCopilotOrigin ? { browserOrigin: browserCopilotOrigin } : {}),
      role,
      scopes,
      remoteIp: reportedClientIp,
    };
    const clientAccessMetadata = {
      displayName: connectParams.client.displayName,
      remoteIp: reportedClientIp,
      lastSeenAtMs: Date.now(),
      lastSeenReason: "connect",
    };
    const requirePairing = async (
      reason: ConnectPairingRequiredReason,
      existingPairedDevice: Awaited<ReturnType<typeof getPairedDevice>> | null = null,
    ) => {
      const pairingStateAllowsRequestedAccess = (
        pairedCandidate: Awaited<ReturnType<typeof getPairedDevice>>,
        requestedScopes = scopes,
      ): boolean =>
        pairedCandidate?.publicKey === devicePublicKey &&
        hasEffectivePairedDeviceRole(pairedCandidate, role) &&
        roleScopesAllow({
          role,
          requestedScopes,
          allowedScopes: resolvePairedAccessScopes(pairedCandidate),
        });
      const pairingPlanParams = {
        reason,
        existingPairedDevice,
        state,
        connectParams,
        configSnapshot,
        hasBrowserOriginHeader,
        reportedClientIp,
        reportedClientIpSource,
        deviceId: device.id,
        devicePublicKey,
        scopes,
        hasRequestedScopes,
        connectionScopeCap: (capped: string[]) =>
          applyConnectionScopeCap({ role, scopes: capped, upgradeReq: context.handler.upgradeReq }),
      };
      if (
        reason === "scope-upgrade" &&
        configSnapshot.gateway?.auth?.trustedProxy?.narrowToDeviceGrant === true
      ) {
        const grantScopes = resolveTrustedProxyDeviceGrantScopes({
          state,
          hasBrowserOriginHeader,
          pairedDevice: await getPairedDevice(device.id),
          devicePublicKey,
          scopes,
        });
        const capped = grantScopes ? pairingPlanParams.connectionScopeCap(grantScopes) : [];
        if (capped.length > 0) {
          scopes = capped;
          connectParams.scopes = scopes;
          return true;
        }
      }
      const plan = await resolvePairingApprovalPlan(pairingPlanParams);
      if (
        reason === "scope-upgrade" &&
        plan.isSameKeyScopeUpgrade &&
        plan.autoApproveOperatorScopes !== null
      ) {
        const livePaired = await getPairedDevice(device.id);
        if (
          livePaired &&
          pairingStateAllowsRequestedAccess(livePaired, plan.autoApproveOperatorScopes)
        ) {
          const livePairedScopes = resolvePairedAccessScopes(livePaired);
          scopes = normalizeSortedUniqueTrimmedStringList(
            [...scopes, ...plan.autoApproveOperatorScopes].filter((scope) =>
              roleScopesAllow({ role, requestedScopes: [scope], allowedScopes: livePairedScopes }),
            ),
          );
          connectParams.scopes = scopes;
          return true;
        }
      }
      if (reason === "role-upgrade" || reason === "scope-upgrade") {
        logUpgradeAudit(
          reason,
          existingPairedDevice ? listEffectivePairedDeviceRoles(existingPairedDevice) : undefined,
          existingPairedDevice ? resolvePairedAccessScopes(existingPairedDevice) : undefined,
        );
      }
      const waitForResolution = state.isControlUi && role === "operator";
      const pairingAbort = new AbortController();
      const cancelPairingWait = () => pairingAbort.abort();
      let resolution: ReturnType<typeof waitForDevicePairingResolution> | undefined;
      const pairing = await requestDevicePairing(
        {
          deviceId: device.id,
          publicKey: devicePublicKey,
          ...clientPairingMetadata,
          scopes,
          ...(plan.bootstrapPairingRoles
            ? {
                roles: plan.bootstrapPairingRoles,
                scopes: plan.bootstrapPairingScopes ?? [],
              }
            : {}),
          silent: plan.silent,
        },
        undefined,
        waitForResolution
          ? (pending) => {
              context.handler.socket.once("close", cancelPairingWait);
              resolution = waitForDevicePairingResolution(pending.request, {
                expiresAtMs: pending.expiresAtMs,
                signal: pairingAbort.signal,
              }).finally(() => context.handler.socket.off("close", cancelPairingWait));
              if (context.handler.isClosed()) {
                cancelPairingWait();
              }
            }
          : undefined,
      );
      const operatorApprovalScopes =
        pairing.request.isRepair !== true ||
        plan.isSameKeyScopeUpgrade ||
        plan.restoresApprovedAccess
          ? plan.autoApproveOperatorScopes
          : null;
      const requestContext = buildRequestContext();
      const supersededResolvedAt = Date.now();
      for (const superseded of pairing.superseded ?? []) {
        broadcastRejectedDevicePairing(requestContext.broadcast, superseded, supersededResolvedAt);
      }
      let approved: Awaited<ReturnType<typeof approveDevicePairing>> | undefined;
      const openclawIdNodePrincipal =
        role === "node" &&
        connectParams.client.mode === "node" &&
        scopes.length === 0 &&
        reason === "not-paired" &&
        !existingPairedDevice &&
        authResult.openclawId?.kind === "node"
          ? authResult.openclawId
          : undefined;
      const inlineApprovalAttempted =
        openclawIdNodePrincipal !== undefined ||
        operatorApprovalScopes !== null ||
        pairing.request.silent === true ||
        (role === "node" && reason === "role-upgrade" && plan.localApproval === "silent");
      if (inlineApprovalAttempted) {
        if (openclawIdNodePrincipal) {
          approved = await approveOpenClawIdNodePairing({
            requestId: pairing.request.requestId,
            principal: openclawIdNodePrincipal,
            deviceId: device.id,
            publicKey: devicePublicKey,
            commands: connectParams.commands ?? [],
            caps: connectParams.caps ?? [],
            permissions: connectParams.permissions,
            accessMetadata: clientAccessMetadata,
            isCurrent: isConnectAuthorizationCurrent,
          });
        } else if (operatorApprovalScopes !== null && plan.operatorApprovalKind) {
          if (authResult.openclawId) {
            await recordDeviceTokenPeer({
              deviceId: device.id,
              role,
              peerKey: authResult.openclawId.peerKey,
            });
          }
          approved = await approveDevicePairing(pairing.request.requestId, {
            callerScopes: operatorApprovalScopes,
            accessMetadata: clientAccessMetadata,
            approvedVia: plan.operatorApprovalKind,
            autoApproveNewDeviceScopes: operatorApprovalScopes,
            isApprovalCurrent: isConnectAuthorizationCurrent,
            onTokensRetired: (tokens) =>
              retireSupersededDeviceTokenClients(context.handler.clients, tokens),
          });
        } else if (plan.bootstrapApprovalProfile) {
          approved = await approveBootstrapDevicePairing(
            pairing.request.requestId,
            plan.bootstrapApprovalProfile,
            {
              accessMetadata: clientAccessMetadata,
              isApprovalCurrent: isConnectAuthorizationCurrent,
              onTokensReplaced: (deviceId, roles) =>
                retireDeviceTokenClients(requestContext, deviceId, roles, "device-token-rotated"),
            },
          );
        } else if (plan.localApproval) {
          approved = await approveDevicePairing(pairing.request.requestId, {
            callerScopes: uniqueStrings([
              ...scopes,
              ...(existingPairedDevice ? resolvePairedAccessScopes(existingPairedDevice) : []),
            ]),
            accessMetadata: clientAccessMetadata,
            approvedVia: plan.localApproval,
            onTokensRetired: (tokens) =>
              retireSupersededDeviceTokenClients(context.handler.clients, tokens),
            isApprovalCurrent: ({ pending, existing }) => {
              const currentConfig = getRuntimeConfigSnapshot();
              if (
                !currentConfig ||
                !isConnectAuthorizationCurrent() ||
                pending.deviceId !== device.id ||
                pending.publicKey !== devicePublicKey ||
                (role === "node" &&
                  (pending.role !== role || pending.roles?.some((entry) => entry !== role))) ||
                (plan.localApproval === "trusted-cidr" && !isScopelessNodePairingRequest(pending))
              ) {
                return false;
              }
              return (
                resolveLocalPairingApproval({
                  ...pairingPlanParams,
                  configSnapshot: currentConfig,
                  existingPairedDevice: existing ?? null,
                  scopes: pending.scopes ?? [],
                }) === plan.localApproval
              );
            },
          });
        }
        if (approved?.status === "approved") {
          if (operatorApprovalScopes !== null) {
            scopes = operatorApprovalScopes;
            connectParams.scopes = scopes;
          }
          if (plan.bootstrapApprovalProfile) {
            handoffBootstrapProfile = plan.bootstrapApprovalProfile;
          }
          if (operatorApprovalScopes !== null && plan.trustedProxyUser) {
            logGateway.warn(
              `security audit: trusted-proxy operator device auto-approved user=${formatForLog(plan.trustedProxyUser)} device=${formatForLog(approved.device.deviceId.slice(0, 12))} scopes=${formatAuditList(scopes)}`,
            );
          } else {
            logGateway.info(
              `device pairing auto-approved device=${approved.device.deviceId} role=${approved.device.role ?? "unknown"}`,
            );
          }
          requestContext.broadcast(
            "device.pair.resolved",
            {
              requestId: pairing.request.requestId,
              deviceId: approved.device.deviceId,
              decision: "approved",
              ts: Date.now(),
            },
            { dropIfSlow: true },
          );
          if (!plan.allowSetupCodeHandoffBootstrapPairing) {
            try {
              await pruneSupersededSilentPairingsAfterApproval({
                deviceId: approved.device.deviceId,
                connectedDeviceIds: [...context.handler.clients].flatMap((client) =>
                  client.connect.device && !client.invalidated ? [client.connect.device.id] : [],
                ),
                context: requestContext,
              });
            } catch (error) {
              logGateway.warn(
                `device pairing prune failed device=${approved.device.deviceId} error=${String(error)}`,
              );
            }
          }
        }
      }
      if (pairing.created && approved?.status !== "approved") {
        requestContext.broadcast("device.pair.requested", pairing.request, { dropIfSlow: true });
      }
      const sshVerifyStarted =
        !authResult.openclawId &&
        startGatewayNodePairingSshApproval({
          context,
          state: { ...state, scopes, handoffBootstrapProfile },
          pairing,
          existingPairedDevice,
          devicePublicKey,
          clientAccessMetadata,
          reason,
        });
      const livePaired = await getPairedDevice(device.id);
      const liveMetadata = resolvePinnedClientMetadata({
        clientId: connectParams.client.id,
        clientMode: connectParams.client.mode,
        claimedPlatform: connectParams.client.platform,
        claimedDeviceFamily: connectParams.client.deviceFamily,
        pairedPlatform: livePaired?.platform,
        pairedDeviceFamily: livePaired?.deviceFamily,
      });
      const pairingResolved =
        !liveMetadata.platformMismatch &&
        !liveMetadata.deviceFamilyMismatch &&
        (plan.bootstrapApprovalProfile
          ? pairedDeviceAllowsBootstrapProfile({
              device: livePaired,
              devicePublicKey,
              profile: plan.bootstrapApprovalProfile,
            })
          : pairingStateAllowsRequestedAccess(livePaired));
      if (!pairingResolved) {
        const { pending } = await listDevicePairing();
        const recoveryRequestId = (
          pending.find((entry) => entry.requestId === pairing.request.requestId) ??
          pending.find(
            (entry) => entry.deviceId === device.id && entry.publicKey === devicePublicKey,
          )
        )?.requestId;
        if (inlineApprovalAttempted && recoveryRequestId === pairing.request.requestId) {
          requestContext.broadcast("device.pair.requested", pairing.request, { dropIfSlow: true });
        }
        const exposeApprovedAccess = existingPairedDevice?.publicKey === devicePublicKey;
        const approvedRoles = exposeApprovedAccess
          ? listApprovedPairedDeviceRoles(existingPairedDevice)
          : [];
        const approvedScopes = exposeApprovedAccess
          ? resolvePairedAccessScopes(existingPairedDevice)
          : [];
        const retryAfterBootstrapPairingApproval =
          authMethod === "bootstrap-token" &&
          reason === "not-paired" &&
          role === "node" &&
          scopes.length === 0 &&
          !existingPairedDevice;
        const retryWhileControlUiApprovalPending =
          state.isControlUi && role === "operator" && Boolean(recoveryRequestId);
        const retryWhileNodeApprovalPending = role === "node" && Boolean(recoveryRequestId);
        const retryWhileApprovalPending =
          retryAfterBootstrapPairingApproval ||
          sshVerifyStarted ||
          retryWhileNodeApprovalPending ||
          retryWhileControlUiApprovalPending;
        const details = buildPairingConnectErrorDetails({
          reason,
          requestId: resolution ? pairing.request.requestId : recoveryRequestId,
          ...(resolution || retryWhileApprovalPending
            ? {
                recommendedNextStep: "wait_then_retry",
                retryable: true,
                pauseReconnect: false,
              }
            : {}),
          ...(resolution ? { waitForResolution: true, tickIntervalMs: TICK_INTERVAL_MS } : {}),
          deviceId: device.id,
          requestedRole:
            (pairing.request.roles ?? [pairing.request.role]).find(
              (pendingRole) => pendingRole && !approvedRoles.includes(pendingRole),
            ) ?? role,
          requestedScopes: pairing.request.scopes ?? scopes,
          ...(approvedRoles.length > 0 ? { approvedRoles } : {}),
          ...(approvedScopes.length > 0 ? { approvedScopes } : {}),
        });
        if (resolution) {
          context.onPairingWait();
          sendHandshakeErrorResponse(
            ErrorCodes.NOT_PAIRED,
            buildPairingConnectErrorMessage(reason),
            { details },
          );
          const tick = setInterval(() => {
            context.handler.send({ type: "event", event: "tick", payload: { ts: Date.now() } });
          }, TICK_INTERVAL_MS);
          tick.unref();
          void resolution.then((decision) => {
            clearInterval(tick);
            if (!decision || context.handler.isClosed()) {
              return;
            }
            if (decision !== "superseded") {
              context.handler.send({
                type: "event",
                event: "device.pair.resolved",
                payload: {
                  requestId: pairing.request.requestId,
                  deviceId: device.id,
                  decision,
                  ts: Date.now(),
                },
              });
            }
            close(1008, `pairing ${decision}`);
          });
          return false;
        }
        failPairingHandshake({
          message: buildPairingConnectErrorMessage(reason),
          details,
          closeCause: {
            cause: "pairing-required",
            meta: {
              deviceId: device.id,
              ...(recoveryRequestId ? { requestId: recoveryRequestId } : {}),
              reason,
            },
          },
          closeReason: buildPairingConnectCloseReason({ reason, requestId: recoveryRequestId }),
        });
        return false;
      }
      cancelPairingWait();
      pairedDeviceForTokens = livePaired;
      pairedClientId = livePaired?.clientId;
      pairedBrowserOrigin = livePaired?.browserOrigin;
      return true;
    };

    const lookupStartedAt = performance.now();
    const paired = await getPairedDevice(device.id);
    context.recordAttachTiming?.("deviceLookupMs", lookupStartedAt);
    const isPaired = paired?.publicKey === devicePublicKey;
    if (isPaired) {
      pairedDeviceForTokens = paired;
    }
    if (paired && !isPaired && state.remoteIngressPrincipal) {
      failPairingHandshake({
        message:
          "Remote web app device key does not match the paired device; remove the stale device in Devices and reconnect with a fresh browser identity.",
      });
      return undefined;
    }
    if (
      state.startupPending &&
      !isStartupNodeBootstrapConnect(connectParams) &&
      (!paired || !isPaired || !hasEffectivePairedDeviceRole(paired, "node") || !paired.nodeSurface)
    ) {
      await rejectGatewayStartupConnect(context);
      return undefined;
    }
    const pairingRecordDoesNotAuthorizeSession =
      skipLocalBackendSelfPairing || controlUiPairingKind === "auth-none";
    if (pairingRecordDoesNotAuthorizeSession) {
      if (isPaired) {
        pairedClientId = paired.clientId;
        pairedBrowserOrigin = paired.browserOrigin;
        hasServerApprovedDeviceTokenBaseline = true;
        context.pendingDeviceMetadata = {
          deviceId: device.id,
          identity: paired,
          patch: clientAccessMetadata,
        };
      } else if (
        controlUiPairingKind === "auth-none" ||
        (skipLocalBackendSelfPairing && authMethod !== "device-token")
      ) {
        hasServerApprovedDeviceTokenBaseline = true;
      }
    } else if (!isPaired) {
      if (controlUiPairingKind === null && !(await requirePairing("not-paired", paired))) {
        return undefined;
      }
      hasServerApprovedDeviceTokenBaseline = true;
    } else {
      pairedClientId = paired.clientId;
      pairedBrowserOrigin = paired.browserOrigin;
      hasServerApprovedDeviceTokenBaseline = true;
      // One approved-metadata verdict for this connect: the live-holder check and
      // metadata pinning below both consume it.
      const metadataPinning = resolveDeviceMetadataVerdict({
        claim: {
          clientId: connectParams.client.id,
          clientMode: connectParams.client.mode,
          platform: connectParams.client.platform,
          deviceFamily: connectParams.client.deviceFamily,
        },
        paired,
      });
      // Refuse before metadata pinning files a change: a copied state directory
      // must not let two live nodes on different machines evict each other.
      if (role === "node") {
        const incoming = {
          connId,
          displayName: connectParams.client.displayName,
          platform: connectParams.client.platform,
          deviceFamily: connectParams.client.deviceFamily,
          remoteIp: reportedClientIp,
        };
        const holderCheck = await checkNodeIdentityHolder({
          registry: buildRequestContext().nodeRegistry,
          nodeId: device.id,
          connId,
          metadataChange: metadataPinning.metadataChange,
        });
        if (holderCheck.kind === "conflict") {
          const peers = {
            deviceId: device.id,
            holder: nodeIdentityPeerFromSession(holderCheck.holder),
            refused: incoming,
          };
          logGateway.warn(formatNodeIdentityConflictMessage(peers));
          setHandshakeState("failed");
          setCloseCause("device-identity-in-use", {
            deviceId: device.id,
            holderConnId: holderCheck.holder.connId,
          });
          sendHandshakeErrorResponse(
            ErrorCodes.UNAVAILABLE,
            formatNodeIdentityConflictRefusal(peers),
            {
              details: {
                code: ConnectErrorDetailCodes.DEVICE_IDENTITY_IN_USE,
                deviceId: device.id,
              },
            },
          );
          close(1008, "device identity in use by another live node");
          return undefined;
        }
        if (holderCheck.kind === "replacement") {
          logGateway.info(
            formatNodeIdentityReplacementAttemptMessage({
              deviceId: device.id,
              previous: nodeIdentityPeerFromSession(holderCheck.holder),
              incoming,
            }),
          );
        }
      }
      const existingDevice = await authorizeExistingGatewayDevice({
        context,
        state: { ...state, scopes, handoffBootstrapProfile },
        paired,
        devicePublicKey,
        clientAccessMetadata,
        requirePairing,
        metadataPinning,
      });
      if (!existingDevice.ok) {
        return undefined;
      }
      handoffBootstrapProfile = existingDevice.handoffBootstrapProfile;
    }
  }

  const browserCopilotIdentityMismatch =
    pairedClientId !== connectParams.client.id &&
    (isBrowserCopilotClient(connectParams.client) ||
      isBrowserCopilotClient({ id: pairedClientId }));
  const browserCopilotOriginMismatch =
    isBrowserCopilotClient(connectParams.client) &&
    (!pairedBrowserOrigin || !browserCopilotOrigin || pairedBrowserOrigin !== browserCopilotOrigin);
  if (browserCopilotIdentityMismatch || browserCopilotOriginMismatch) {
    const message = "browser copilot requires a dedicated paired device identity";
    failPairingHandshake({ message });
    return undefined;
  }

  const prepareDeviceTokens = createGatewayConnectDeviceTokenPreparation(
    context,
    { ...state, scopes, handoffBootstrapProfile },
    hasServerApprovedDeviceTokenBaseline,
    pairedDeviceForTokens,
  );
  const tokens =
    role === "operator"
      ? { deviceToken: null, bootstrapDeviceTokens: [], prepareDeviceTokens }
      : await prepareDeviceTokens({ profileId: undefined, openclawIdMember: false });

  return {
    ...state,
    scopes,
    handoffBootstrapProfile,
    ...tokens,
  };
}
