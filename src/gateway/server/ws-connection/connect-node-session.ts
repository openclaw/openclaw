import { getRuntimeConfig } from "../../../config/io.js";
import type { captureAuthenticatedNodePairingState } from "../../../infra/device-pairing-node-state.js";
import {
  approveNodePairing,
  beginNodePairingConnect,
  requestNodePairing,
} from "../../../infra/device-pairing-node.js";
import { getPairedDevice } from "../../../infra/device-pairing.js";
import { normalizeNodeApprovalSurfaceList } from "../../../infra/node-pairing-surface.js";
import { loadVoiceWakeRoutingConfig } from "../../../infra/voicewake-routing.js";
import { loadVoiceWakeConfig } from "../../../infra/voicewake.js";
import { recordRemoteNodeInfo, refreshRemoteNodeBins } from "../../../skills/runtime/remote.js";
import { AUTH_RATE_LIMIT_SCOPE_NODE_PAIRING } from "../../auth-rate-limit.js";
import { ADMIN_SCOPE, PAIRING_SCOPE, WRITE_SCOPE } from "../../method-scopes.js";
import { resolveEffectiveComputerUseDescriptor } from "../../node-computer-use-descriptor.js";
import { reconcileNodePairingOnConnect } from "../../node-connect-reconcile.js";
import { filterLegacyNodeProtocolFeatures } from "../../node-legacy-protocol-filter.js";
import { serializeEventPayload, type NodeSessionConnectParams } from "../../node-registry.js";
import { withSerializedRateLimitAttempt } from "../../rate-limit-attempt-serialization.js";
import { formatForLog } from "../../ws-log.js";
import type { GatewayWsClient } from "../ws-types.js";
import type {
  DeviceAuthorizedGatewayConnect,
  GatewayConnectPhaseContext,
} from "./message-handler-types.js";

type AuthenticatedNodePairingState = NonNullable<
  Awaited<ReturnType<typeof captureAuthenticatedNodePairingState>>
>;

class NodePairingRateLimitError extends Error {
  constructor(readonly retryAfterMs: number) {
    super("node pairing rate limited");
  }
}

export async function prepareGatewayNodeConnect(
  context: GatewayConnectPhaseContext,
  state: DeviceAuthorizedGatewayConnect,
): Promise<boolean> {
  if (state.role !== "node") {
    return true;
  }
  const {
    pluginNodeCapabilities = [],
    nodeReapprovalCoordinator,
    buildRequestContext,
    logGateway,
  } = context.handler;
  const {
    connectParams,
    reportedClientIp,
    authRateLimiter,
    browserRateLimitClientIp,
    pendingNodePairingCleanup,
    releasePendingNodePairingCleanup,
    broadcastNodePairingResult,
  } = context;
  const { device, devicePublicKey, usesLegacyNodeProtocol, rejectUnauthorized } = state;
  const nodeId = connectParams.device?.id ?? connectParams.client.id;
  const nodePairingSnapshot = await beginNodePairingConnect(nodeId);
  const pairedNode = nodePairingSnapshot.pairedNode;
  pendingNodePairingCleanup.value = nodePairingSnapshot.cleanupClaim;
  // Re-read the device record: how device pairing was approved decides
  // whether the first capability surface may be marked silent.
  const pairedDeviceForSurface =
    device && devicePublicKey ? await getPairedDevice(device.id) : null;
  const deviceApprovedVia =
    pairedDeviceForSurface?.publicKey === devicePublicKey
      ? pairedDeviceForSurface?.approvedVia
      : undefined;
  // Only device approvals that carry a proof stronger than network
  // origin may hint silent capability approval: "silent" (same-host
  // local), "ssh-verified" (device-key match over SSH), "bootstrap"
  // (owner setup code). "trusted-cidr" proves only that the device came
  // from an allowed network, which must not silently approve its
  // command/capability surface.
  const deviceApprovedNonInteractively =
    !state.authResult.openclawId &&
    (deviceApprovedVia === "silent" ||
      deviceApprovedVia === "ssh-verified" ||
      deviceApprovedVia === "bootstrap");
  let reconciliation: Awaited<ReturnType<typeof reconcileNodePairingOnConnect>>;
  try {
    reconciliation = await reconcileNodePairingOnConnect({
      cfg: getRuntimeConfig(),
      connectParams,
      pairedNode,
      reportedClientIp,
      initialSurfaceSilent: deviceApprovedNonInteractively,
      requestPairing: async (input) => {
        if (pairedNode !== null) {
          return nodeReapprovalCoordinator
            ? await nodeReapprovalCoordinator.request({
                input,
                cleanupClaim: pendingNodePairingCleanup.value,
              })
            : await requestNodePairing(input);
        }
        if (!authRateLimiter) {
          return await requestNodePairing(input);
        }
        return await withSerializedRateLimitAttempt({
          ip: browserRateLimitClientIp,
          scope: AUTH_RATE_LIMIT_SCOPE_NODE_PAIRING,
          run: async () => {
            const rateCheck = authRateLimiter.check(
              browserRateLimitClientIp,
              AUTH_RATE_LIMIT_SCOPE_NODE_PAIRING,
            );
            if (!rateCheck.allowed) {
              throw new NodePairingRateLimitError(rateCheck.retryAfterMs);
            }
            const result = await requestNodePairing(input);
            authRateLimiter.recordFailure(
              browserRateLimitClientIp,
              AUTH_RATE_LIMIT_SCOPE_NODE_PAIRING,
            );
            return result;
          },
        });
      },
    });
  } catch (error) {
    await releasePendingNodePairingCleanup();
    if (error instanceof NodePairingRateLimitError) {
      rejectUnauthorized({
        ok: false,
        reason: "rate_limited",
        rateLimited: true,
        retryAfterMs: error.retryAfterMs,
      });
      return false;
    }
    throw error;
  }
  // Same-host silent pairing trusts the local user; SSH proves machine ownership,
  // and an admin-minted setup code records consent. Stored local provenance alone
  // cannot authorize a later remote/browser connection or override the local opt-out.
  const isLocalApprovalCurrent = () =>
    !context.handler.isClosed() &&
    getRuntimeConfig().gateway?.nodes?.pairing?.autoApproveLocal !== false;
  const approveLocalSurface =
    deviceApprovedVia === "silent" &&
    isLocalApprovalCurrent() &&
    (state.pairingLocality === "direct_local" ||
      state.pairingLocality === "shared_secret_loopback_local") &&
    !context.hasProxyHeaders &&
    !context.hasBrowserOriginHeader &&
    !state.isControlUi &&
    !state.isWebchat;
  // Only the initial surface inherits device approval; manifest upgrades still prompt.
  if (
    !state.authResult.openclawId &&
    (approveLocalSurface ||
      deviceApprovedVia === "ssh-verified" ||
      deviceApprovedVia === "bootstrap") &&
    !pairedNode &&
    reconciliation.pendingPairing
  ) {
    const surfaceRequestId = reconciliation.pendingPairing.request.requestId;
    const approvedSurface = await approveNodePairing(surfaceRequestId, {
      callerScopes: [ADMIN_SCOPE, PAIRING_SCOPE, WRITE_SCOPE],
      initialOnly: true,
      isApprovalCurrent: approveLocalSurface ? isLocalApprovalCurrent : undefined,
    });
    if (approvedSurface && "node" in approvedSurface) {
      logGateway.info(
        `security audit: node capability surface ${deviceApprovedVia} auto-approve node=${reconciliation.nodeId} commands=${reconciliation.declaredCommands.join(",") || "<none>"}`,
      );
      buildRequestContext().broadcast(
        "node.pair.resolved",
        {
          requestId: surfaceRequestId,
          nodeId: reconciliation.nodeId,
          decision: "approved",
          ts: Date.now(),
        },
        { dropIfSlow: true },
      );
      reconciliation = {
        ...reconciliation,
        effectiveCaps: reconciliation.declaredCaps,
        effectiveCommands: reconciliation.declaredCommands,
        effectivePermissions: reconciliation.declaredPermissions,
        pendingPairing: undefined,
        shouldClearPendingPairings: true,
      };
    }
  }
  if (!reconciliation.shouldClearPendingPairings) {
    await releasePendingNodePairingCleanup();
  }
  if (reconciliation.pendingPairing) {
    broadcastNodePairingResult(reconciliation.pendingPairing);
  }
  const nodeConnectParams = connectParams as NodeSessionConnectParams;
  nodeConnectParams.declaredCaps = reconciliation.declaredCaps;
  nodeConnectParams.declaredCommands = reconciliation.declaredCommands;
  nodeConnectParams.withheldCommands = reconciliation.withheldCommands;
  nodeConnectParams.declaredComputerUse = reconciliation.declaredComputerUse;
  nodeConnectParams.declaredPermissions = reconciliation.declaredPermissions;
  const pluginSurfaces = pluginNodeCapabilities.map((surface) => surface.surface);
  // Policy may later restore an approved command, but neither config nor an
  // approval can exceed the declaration or this connection's protocol ceiling.
  const declaredFeatures = {
    caps: normalizeNodeApprovalSurfaceList(connectParams.caps),
    commands: normalizeNodeApprovalSurfaceList(connectParams.commands),
  };
  const sessionCeiling = usesLegacyNodeProtocol
    ? filterLegacyNodeProtocolFeatures({ ...declaredFeatures, pluginSurfaces })
    : declaredFeatures;
  nodeConnectParams.sessionCapsCeiling = sessionCeiling.caps;
  nodeConnectParams.sessionCommandsCeiling = sessionCeiling.commands;
  const effectiveFeatures = usesLegacyNodeProtocol
    ? filterLegacyNodeProtocolFeatures({
        caps: reconciliation.effectiveCaps,
        commands: reconciliation.effectiveCommands,
        pluginSurfaces,
      })
    : {
        caps: reconciliation.effectiveCaps,
        commands: reconciliation.effectiveCommands,
      };
  connectParams.caps = effectiveFeatures.caps;
  connectParams.commands = effectiveFeatures.commands;
  connectParams.computerUse = resolveEffectiveComputerUseDescriptor({
    commands: effectiveFeatures.commands,
    declared: reconciliation.declaredComputerUse,
  });
  connectParams.permissions = reconciliation.effectivePermissions;
  return true;
}

export function registerGatewayNodeSession(
  context: GatewayConnectPhaseContext,
  nextClient: GatewayWsClient,
  admittedNodePairing: AuthenticatedNodePairingState,
): void {
  const { buildRequestContext, logGateway } = context.handler;
  const { reportedClientIp, runDetachedConnectWork } = context;
  const pairingGeneration = admittedNodePairing.generation?.key;
  const requestContext = buildRequestContext();
  const nodeSession = requestContext.nodeRegistry.register(nextClient, {
    remoteIp: reportedClientIp,
    pairingIdentity: admittedNodePairing.identity.key,
    approvedSurface: admittedNodePairing.approvedSurface,
    ...(pairingGeneration ? { pairingGeneration } : {}),
  });
  recordRemoteNodeInfo({
    nodeId: nodeSession.nodeId,
    connId: nodeSession.connId,
    displayName: nodeSession.displayName,
    platform: nodeSession.platform,
    deviceFamily: nodeSession.deviceFamily,
    commands: nodeSession.commands,
    remoteIp: nodeSession.remoteIp,
    pairingGeneration: nodeSession.pairingGeneration,
  });
  runDetachedConnectWork(
    async () => {
      await refreshRemoteNodeBins({
        nodeId: nodeSession.nodeId,
        platform: nodeSession.platform,
        deviceFamily: nodeSession.deviceFamily,
        commands: nodeSession.commands,
        cfg: getRuntimeConfig(),
        // The node socket is registered before macOS app command handlers finish warming.
        // Delay only the connect-time probe; later skill refreshes use the live session.
        readinessDelayMs: 5_000,
        readinessSignal: context.handler.connectionWork.signal,
      });
    },
    (err) =>
      logGateway.warn(`remote bin check failed for ${nodeSession.nodeId}: ${formatForLog(err)}`),
  );
  const sendConnectSnapshot = async (event: string, payload: unknown) => {
    if (pairingGeneration) {
      await requestContext.nodeRegistry.sendEventRawForPairingGeneration(
        nodeSession.nodeId,
        pairingGeneration,
        event,
        serializeEventPayload(payload),
      );
      return;
    }
    await requestContext.nodeRegistry.sendEventForPairingIdentity({
      nodeId: nodeSession.nodeId,
      connId: nodeSession.connId,
      pairingIdentity: admittedNodePairing.identity.key,
      event,
      payload,
    });
  };
  runDetachedConnectWork(
    async () => {
      const cfg = await loadVoiceWakeConfig();
      await sendConnectSnapshot("voicewake.changed", { triggers: cfg.triggers });
    },
    (err) =>
      logGateway.warn(`voicewake snapshot failed for ${nodeSession.nodeId}: ${formatForLog(err)}`),
  );
  runDetachedConnectWork(
    async () => {
      const routing = await loadVoiceWakeRoutingConfig();
      await sendConnectSnapshot("voicewake.routing.changed", { config: routing });
    },
    (err) =>
      logGateway.warn(
        `voicewake routing snapshot failed for ${nodeSession.nodeId}: ${formatForLog(err)}`,
      ),
  );
}
