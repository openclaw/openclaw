import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import {
  ErrorCodes,
  errorShape,
  missingScopeErrorShape,
  validateNodePairApproveParams,
  validateNodePairListParams,
  validateNodePairRejectParams,
  validateNodePairRemoveParams,
  validateNodeRenameParams,
  validateNodeUpdateParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  approveNodePairing,
  getPendingNodePairing,
  listNodePairing,
  rejectNodePairing,
  renamePairedNode,
} from "../../infra/device-pairing-node.js";
import {
  getPairedDevice,
  listApprovedPairedDeviceRoles,
  removePairedDeviceRole,
} from "../../infra/device-pairing.js";
import { VERSION } from "../../version.js";
import { reconcileRevokedDeviceWorker } from "../device-worker-revocation.js";
import { GATEWAY_EVENT_NODE_RUNNER_INVENTORY_CHANGED } from "../events.js";
import { canUpdateNodePackage, startNodePackageUpdate } from "../node-package-update.js";
import { canRequestNodeUpdate, invokeNodeUpdate } from "../node-registry-private.js";
import { clearRemovedNodeRuntimeState } from "../node-runtime-state.js";
import type { NodeSession } from "../node-session.types.js";
import { invalidateNodeWakeState } from "../node-wake-state.js";
import { PAIRING_SCOPE } from "../operator-scopes.js";
import { broadcastRejectedNodePairing } from "../pairing-events.js";
import {
  deniesCrossDeviceManagement,
  pairedDeviceHasNonOperatorRole,
  resolveDeviceManagementAuthz,
  resolveDeviceSessionAuthz,
  type DeviceManagementAuthz,
} from "./device-management-authz.js";
import { emitDeviceManagementSecurityEvent } from "./device-management-security.js";
import { refreshConnectedNodeSurfaceCaches } from "./nodes.read.js";
import { respondUnavailableOnThrow } from "./response.js";
import type { GatewayClient, GatewayRequestContext, RespondFn } from "./shared-types.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

function emitNodePairingDeniedSecurityEvent(params: {
  authz: DeviceManagementAuthz;
  nodeId: string;
  controlId: "node.pair.approve" | "node.pair.reject" | "node.rename" | "node.update";
}): void {
  emitDeviceManagementSecurityEvent({
    action: "device.pairing.denied",
    outcome: "denied",
    severity: "medium",
    authz: params.authz,
    targetDeviceId: params.nodeId,
    policyId: "gateway.device-pairing",
    decision: "deny",
    controlId: params.controlId,
    reason: "device-ownership-mismatch",
    attributes: { role: "node" },
  });
}

async function enforcePendingNodePairingOwnership(params: {
  requestId: string;
  mutation: "approve" | "reject";
  client: GatewayClient | null;
  context: Pick<GatewayRequestContext, "logGateway">;
  respond: RespondFn;
}): Promise<boolean> {
  const action = params.mutation === "approve" ? "approval" : "rejection";
  const controlId = params.mutation === "approve" ? "node.pair.approve" : "node.pair.reject";
  const deniedMessage = `node pairing ${action} denied`;
  const pending = await getPendingNodePairing(params.requestId);
  const sessionAuthz = resolveDeviceSessionAuthz(params.client);
  if (!pending) {
    if (sessionAuthz.callerDeviceId && !sessionAuthz.isAdminCaller) {
      params.respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, deniedMessage));
      return false;
    }
    return true;
  }

  const authz = resolveDeviceManagementAuthz(params.client, pending.nodeId);
  if (!deniesCrossDeviceManagement(authz)) {
    return true;
  }
  params.context.logGateway.warn(
    `${deniedMessage} node=${pending.nodeId} reason=device-ownership-mismatch`,
  );
  emitNodePairingDeniedSecurityEvent({
    authz,
    nodeId: pending.nodeId,
    controlId,
  });
  params.respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, deniedMessage));
  return false;
}

function emitNodeRoleRemovalSecurityEvent(params: {
  authz: DeviceManagementAuthz;
  deviceId: string;
  reason?: string;
  removedDevice?: boolean;
}): void {
  const denied = params.reason !== undefined;
  emitDeviceManagementSecurityEvent({
    action: denied ? "device.role.removal_denied" : "device.role.removed",
    outcome: denied ? "denied" : "success",
    severity: "medium",
    authz: params.authz,
    targetDeviceId: params.deviceId,
    policyId: "gateway.device-pairing",
    decision: denied ? "deny" : "allow",
    controlId: "node.pair.remove",
    ...(params.reason ? { reason: params.reason } : {}),
    attributes: {
      role: "node",
      ...(params.removedDevice !== undefined ? { removed_device: params.removedDevice } : {}),
    },
  });
}

const UPDATE_BY_HAND =
  "On the device, stop the node, run openclaw update, then start the node again.";

export const nodePairingHandlers: GatewayRequestHandlers = {
  "node.pair.list": async ({ params, respond, client }) => {
    if (!assertValidParams(params, validateNodePairListParams, "node.pair.list", respond)) {
      return;
    }
    await respondUnavailableOnThrow(respond, async () => {
      const list = await listNodePairing();
      const authz = resolveDeviceSessionAuthz(client);
      const visibleList =
        authz.callerDeviceId && !authz.isAdminCaller
          ? {
              pending: list.pending.filter(
                (request) => request.nodeId.trim() === authz.callerDeviceId,
              ),
              paired: list.paired.filter((node) => node.nodeId.trim() === authz.callerDeviceId),
            }
          : list;
      respond(true, visibleList, undefined);
    });
  },
  "node.pair.approve": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateNodePairApproveParams, "node.pair.approve", respond)) {
      return;
    }
    const requestId = params.requestId.trim();
    const callerScopes = client?.connect.scopes ?? [];
    await respondUnavailableOnThrow(respond, async () => {
      if (
        !(await enforcePendingNodePairingOwnership({
          requestId,
          mutation: "approve",
          client,
          context,
          respond,
        }))
      ) {
        return;
      }
      const promotion: { node: NodeSession | null } = { node: null };
      const approved = await approveNodePairing(requestId, {
        callerScopes,
        onApproved: (committed) => {
          const session = context.nodeRegistry.get(committed.nodeId);
          promotion.node = session
            ? context.nodeRegistry.updateSurface(committed.nodeId, committed.surface, {
                expectedConnId: session.connId,
                expectedPairingIdentity: committed.pairingIdentity,
                ...(committed.previousPairingGeneration
                  ? { expectedPairingGeneration: committed.previousPairingGeneration }
                  : {}),
                nextPairingGeneration: committed.nextPairingGeneration,
              })
            : null;
          invalidateNodeWakeState(committed.nodeId);
        },
      });
      if (!approved) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown requestId"));
        return;
      }
      if ("status" in approved && approved.status === "forbidden") {
        respond(
          false,
          undefined,
          missingScopeErrorShape({
            missingScope: approved.missingScope,
            requiredScopes:
              approved.missingScope === PAIRING_SCOPE
                ? [PAIRING_SCOPE]
                : [PAIRING_SCOPE, approved.missingScope],
          }),
        );
        return;
      }
      if (!("node" in approved)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown requestId"));
        return;
      }
      const approvedNode = approved.node;
      const resolved = {
        requestId,
        nodeId: approvedNode.nodeId,
        decision: "approved",
        ts: Date.now(),
      };
      const updatedNode = promotion.node;
      if (updatedNode) {
        refreshConnectedNodeSurfaceCaches({ context, nodeSession: updatedNode });
        const notified = await context.nodeRegistry.sendEventForPairingIdentity({
          nodeId: updatedNode.nodeId,
          connId: updatedNode.connId,
          pairingIdentity: approved.pairingIdentity,
          event: "node.pair.resolved",
          payload: resolved,
        });
        if (!notified) {
          context.logGateway.warn(
            `node approval refresh was not delivered for ${approvedNode.nodeId}; the current node must republish after reconnect`,
          );
        }
      }
      context.broadcast("node.pair.resolved", resolved, { dropIfSlow: true });
      respond(true, { requestId: approved.requestId, node: approvedNode }, undefined);
    });
  },
  "node.pair.reject": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateNodePairRejectParams, "node.pair.reject", respond)) {
      return;
    }
    const requestId = params.requestId.trim();
    await respondUnavailableOnThrow(respond, async () => {
      if (
        !(await enforcePendingNodePairingOwnership({
          requestId,
          mutation: "reject",
          client,
          context,
          respond,
        }))
      ) {
        return;
      }
      const rejected = await rejectNodePairing(requestId);
      if (!rejected) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown requestId"));
        return;
      }
      broadcastRejectedNodePairing(
        context.broadcast,
        { requestId, nodeId: rejected.nodeId },
        Date.now(),
      );
      respond(true, rejected, undefined);
    });
  },
  "node.pair.remove": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateNodePairRemoveParams, "node.pair.remove", respond)) {
      return;
    }
    const nodeId = params.nodeId.trim();
    await respondUnavailableOnThrow(respond, async () => {
      const paired = nodeId ? await getPairedDevice(nodeId) : null;
      if (!paired || !listApprovedPairedDeviceRoles(paired).includes("node")) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown nodeId"));
        return;
      }
      const authz = resolveDeviceManagementAuthz(client, nodeId);
      const reason = deniesCrossDeviceManagement(authz)
        ? "device-ownership-mismatch"
        : authz.callerDeviceId && !authz.isAdminCaller && pairedDeviceHasNonOperatorRole(paired)
          ? "role-management-requires-admin"
          : undefined;
      if (reason) {
        context.logGateway.warn(`node pairing removal denied node=${nodeId} reason=${reason}`);
        emitNodeRoleRemovalSecurityEvent({ authz, deviceId: nodeId, reason });
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "node pairing removal denied"),
        );
        return;
      }
      const removed = await removePairedDeviceRole({ deviceId: nodeId });
      if (!removed) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown nodeId"));
        return;
      }
      context.logGateway.info(`node pairing removed device-backed node=${removed.deviceId}`);
      emitNodeRoleRemovalSecurityEvent({
        authz,
        deviceId: removed.deviceId,
        removedDevice: removed.removedDevice,
      });
      context.invalidateClientsForDevice?.(removed.deviceId, {
        role: "node",
        reason: "device-pair-removed",
      });
      try {
        clearRemovedNodeRuntimeState({ nodeId: removed.deviceId, context });
        await reconcileRevokedDeviceWorker(context, removed.deviceId);
        context.broadcast(
          "node.pair.resolved",
          {
            requestId: "",
            nodeId: removed.deviceId,
            decision: "removed",
            ts: Date.now(),
          },
          { dropIfSlow: true },
        );
        respond(true, { nodeId: removed.deviceId }, undefined);
      } finally {
        queueMicrotask(() => {
          context.disconnectClientsForDevice?.(removed.deviceId, {
            role: "node",
          });
        });
      }
    });
  },
  "node.rename": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateNodeRenameParams, "node.rename", respond)) {
      return;
    }
    const { nodeId, displayName } = params;
    await respondUnavailableOnThrow(respond, async () => {
      const authz = resolveDeviceManagementAuthz(client, nodeId);
      if (deniesCrossDeviceManagement(authz)) {
        context.logGateway.warn(
          `node rename denied node=${authz.normalizedTargetDeviceId} reason=device-ownership-mismatch`,
        );
        emitNodePairingDeniedSecurityEvent({
          authz,
          nodeId: authz.normalizedTargetDeviceId,
          controlId: "node.rename",
        });
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "node rename denied"));
        return;
      }
      const trimmed = displayName.trim();
      if (!trimmed) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "displayName required"));
        return;
      }
      const updated = await renamePairedNode(nodeId, trimmed);
      if (!updated) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown nodeId"));
        return;
      }
      respond(true, { nodeId: updated.nodeId, displayName: updated.displayName }, undefined);
    });
  },
  "node.update": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateNodeUpdateParams, "node.update", respond)) {
      return;
    }
    const nodeId = params.nodeId.trim();
    await respondUnavailableOnThrow(respond, async () => {
      const authz = resolveDeviceManagementAuthz(client, nodeId);
      if (deniesCrossDeviceManagement(authz)) {
        context.logGateway.warn(
          `node update denied node=${authz.normalizedTargetDeviceId} reason=device-ownership-mismatch`,
        );
        emitNodePairingDeniedSecurityEvent({
          authz,
          nodeId: authz.normalizedTargetDeviceId,
          controlId: "node.update",
        });
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `Only an admin can update another device from here. ${UPDATE_BY_HAND}`,
          ),
        );
        return;
      }
      const session = await context.nodeRegistry.getCurrentConnected(nodeId);
      if (!session) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.UNAVAILABLE, "This device is offline. Connect it and try again."),
        );
        return;
      }
      if (!canRequestNodeUpdate(context.nodeRegistry, session)) {
        if (canUpdateNodePackage(context.nodeRegistry, session)) {
          if (!authz.isAdminCaller && authz.callerDeviceId !== authz.normalizedTargetDeviceId) {
            respond(
              false,
              undefined,
              errorShape(
                ErrorCodes.INVALID_REQUEST,
                `Only an admin can update this device from here. ${UPDATE_BY_HAND}`,
              ),
            );
            return;
          }
          const requestId = startNodePackageUpdate(context.nodeRegistry, session, () =>
            context.broadcast(
              GATEWAY_EVENT_NODE_RUNNER_INVENTORY_CHANGED,
              { nodeId },
              { dropIfSlow: true },
            ),
          );
          if (!requestId) {
            respond(
              false,
              undefined,
              errorShape(
                ErrorCodes.UNAVAILABLE,
                "This device is still working. Try again when its chats and commands have finished.",
              ),
            );
            return;
          }
          respond(true, { nodeId, requestId }, undefined);
          return;
        }
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `This device cannot update itself from here. ${UPDATE_BY_HAND}`,
          ),
        );
        return;
      }
      const result = await invokeNodeUpdate(context.nodeRegistry, {
        nodeId,
        expectedConnId: session.connId,
        params: { targetVersion: VERSION },
        timeoutMs: 30_000,
      });
      if (!result.ok) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.UNAVAILABLE,
            result.error?.message ?? "The device did not accept the update request.",
          ),
        );
        return;
      }
      const requestId = safeParseJsonRecord(result.payloadJSON ?? "")?.requestId;
      respond(true, { nodeId, requestId }, undefined);
    });
  },
};
