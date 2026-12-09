import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  validateNodeDescribeParams,
  validateNodeListParams,
  validateNodePluginToolsUpdateParams,
  validateNodeSkillsUpdateParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { updatePairedNodeSessionHost } from "../../infra/device-pairing-node-facts.js";
import { listNodePairing } from "../../infra/device-pairing-node.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  formatNodeRunnerInventoryIssue,
  NODE_RUNNER_UPDATE_REQUIRED_ISSUE,
  NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE,
  parseNodeRunnerInventoryDeclaration,
} from "../../infra/node-runner-inventory.js";
import { resolveLocalNodeId } from "../../node-host/local-id.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { recordRemoteNodeInfo, refreshRemoteNodeBins } from "../../skills/runtime/remote.js";
import { readKnownNodeCatalog } from "../node-catalog-read.js";
import { updateNodeRunnerInventory } from "../node-registry-private.js";
import type { NodeSession } from "../node-registry.js";
import { canAccessPersonalNode } from "../personal-node.js";
import {
  hasAuthorizedClientPluginNodeCapabilityUrl,
  pluginNodeCapabilityScopedHostUrlsConflict,
  refreshClientPluginNodeCapability,
} from "../plugin-node-capability.js";
import { nodeInvokePolicy } from "./nodes-policy.js";
import { respondError, respondUnavailableOnThrow } from "./response.js";
import type { GatewayClient, GatewayRequestContext, RespondFn } from "./shared-types.js";
import type { GatewayRequestHandler, GatewayRequestHandlers } from "./types.js";
import { assertValidParams, defineValidatedGatewayHandler } from "./validation.js";

function safeNodeReadProjection(
  node: NodeListNode,
  ownDeviceId: string | undefined,
): NodeListNode | null {
  if (!node.paired && !node.connected) {
    return null;
  }
  const {
    pendingRequestId,
    pendingDeclaredCaps: _pendingDeclaredCaps,
    pendingDeclaredCommands: _pendingDeclaredCommands,
    pendingDeclaredPermissions: _pendingDeclaredPermissions,
    ...safeNode
  } = node;
  // A read-scoped mobile client may guide its user to approve this phone, but must not expose
  // another node's approval target or any pending capability declaration.
  return node.nodeId === ownDeviceId && pendingRequestId
    ? { ...safeNode, pendingRequestId }
    : safeNode;
}

function respondRunnerInventoryRetry(respond: RespondFn, message: string): void {
  respondError(respond, ErrorCodes.UNAVAILABLE, message);
}

async function listNodesForClient(params: {
  client: GatewayClient | null;
  context: GatewayRequestContext;
  nodeId?: string;
}): Promise<{ nodes: NodeListNode[]; connectedNodes: readonly NodeSession[] }> {
  const localNodeId = await resolveLocalNodeId().catch((error: unknown) => {
    params.context.logGateway.warn(
      `failed to resolve same-install node-host identity: ${formatErrorMessage(error)}`,
    );
    return null;
  });
  const {
    nodes: preparedNodes,
    connectedNodes: allConnectedNodes,
    personalOwners: owners,
  } = await readKnownNodeCatalog(params.context.nodeRegistry);
  const visible = (node: { nodeId: string }) =>
    canAccessPersonalNode(owners.get(node.nodeId), params.client);
  const connectedNodes = allConnectedNodes.filter(visible);
  const catalogNodes = preparedNodes.filter(
    (node) => visible(node) && (!params.nodeId || node.nodeId === params.nodeId),
  );
  const nodes = catalogNodes.map((node) =>
    node.nodeId === localNodeId ? Object.assign({}, node, { gatewayLocal: true }) : node,
  );
  if (nodeInvokePolicy.canReadPendingNodePairing(params.client)) {
    return { nodes, connectedNodes };
  }
  const ownDeviceId = normalizeOptionalString(params.client?.connect?.device?.id);
  return {
    nodes: nodes
      .map((node) => safeNodeReadProjection(node, ownDeviceId))
      .filter((node) => node !== null),
    connectedNodes,
  };
}

function normalizePluginSurfaceRefreshParams(
  params: unknown,
): { surface: string; observedUrl?: string } | undefined {
  if (!params || typeof params !== "object") {
    return undefined;
  }
  const surface = normalizeOptionalString((params as { surface?: unknown }).surface);
  if (!surface) {
    return undefined;
  }
  const observedUrl = normalizeOptionalString((params as { observedUrl?: unknown }).observedUrl);
  return { surface, ...(observedUrl ? { observedUrl } : {}) };
}

const handlePluginSurfaceRefresh: GatewayRequestHandler = ({ params, respond, client }) => {
  const parsed = normalizePluginSurfaceRefreshParams(params);
  if (!parsed) {
    respondError(respond, ErrorCodes.INVALID_REQUEST, "surface required");
    return;
  }
  const { surface, observedUrl } = parsed;
  const currentUrl = client?.pluginSurfaceUrls?.[surface];
  const capabilitySurface = client?.pluginNodeCapabilitySurfaces?.[surface] ?? {
    surface,
  };
  if (
    client &&
    currentUrl &&
    observedUrl &&
    pluginNodeCapabilityScopedHostUrlsConflict(currentUrl, observedUrl) &&
    hasAuthorizedClientPluginNodeCapabilityUrl({
      client,
      surface: capabilitySurface,
      url: currentUrl,
    })
  ) {
    // A prior in-flight request already rotated this capability. Return its
    // result instead of invalidating it with a second rotation.
    respond(
      true,
      {
        surface,
        pluginSurfaceUrls: { [surface]: currentUrl },
      },
      undefined,
    );
    return;
  }
  const refreshed = client
    ? refreshClientPluginNodeCapability({
        client,
        surface: capabilitySurface,
      })
    : undefined;
  if (!refreshed) {
    respondError(respond, ErrorCodes.UNAVAILABLE, `${surface} plugin surface unavailable`);
    return;
  }
  respond(
    true,
    {
      surface: refreshed.surface,
      pluginSurfaceUrls: { [refreshed.surface]: refreshed.scopedUrl },
      expiresAtMs: refreshed.expiresAtMs,
    },
    undefined,
  );
};

export function refreshConnectedNodeSurfaceCaches(params: {
  context: GatewayRequestContext;
  nodeSession: NodeSession;
}) {
  const cfg = params.context.getRuntimeConfig();
  const { nodeSession } = params;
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
  void refreshRemoteNodeBins({
    nodeId: nodeSession.nodeId,
    platform: nodeSession.platform,
    deviceFamily: nodeSession.deviceFamily,
    commands: nodeSession.commands,
    cfg,
  }).catch((err: unknown) =>
    params.context.logGateway.warn(
      `remote bin check failed for ${nodeSession.nodeId}: ${formatErrorMessage(err)}`,
    ),
  );
}

export const nodeReadHandlers: GatewayRequestHandlers = {
  "node.list": async ({ params, respond, client, context }) => {
    if (!assertValidParams(params, validateNodeListParams, "node.list", respond)) {
      return;
    }
    await respondUnavailableOnThrow(respond, async () => {
      const { nodes, connectedNodes } = await listNodesForClient({
        client,
        context,
      });
      const activeNodeId = context.nodeRegistry.getActiveNode(connectedNodes)?.nodeId;
      const nodesWithPresence = activeNodeId
        ? nodes.map((node) => (node.nodeId === activeNodeId ? { ...node, active: true } : node))
        : nodes;
      respond(true, { ts: Date.now(), activeNodeId, nodes: nodesWithPresence }, undefined);
    });
  },
  "node.describe": async ({ params, respond, client, context }) => {
    if (!assertValidParams(params, validateNodeDescribeParams, "node.describe", respond)) {
      return;
    }
    const { nodeId } = params;
    const id = normalizeOptionalString(nodeId) ?? "";
    if (!id) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "nodeId required");
      return;
    }
    await respondUnavailableOnThrow(respond, async () => {
      const { nodes, connectedNodes } = await listNodesForClient({
        client,
        context,
        nodeId: id,
      });
      const node = nodes[0];
      if (!node) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "unknown nodeId");
        return;
      }
      respond(
        true,
        {
          ts: Date.now(),
          ...node,
          ...(context.nodeRegistry.getActiveNode(connectedNodes)?.nodeId === id
            ? { active: true }
            : {}),
        },
        undefined,
      );
    });
  },
  "plugin.surface.refresh": handlePluginSurfaceRefresh,
  "node.pluginSurface.refresh": handlePluginSurfaceRefresh,
  "node.pluginTools.update": defineValidatedGatewayHandler(
    "node.pluginTools.update",
    validateNodePluginToolsUpdateParams,
    async ({ params, respond, client, context }) => {
      const nodeId = normalizeOptionalString(
        client?.connect?.device?.id ?? client?.connect?.client?.id,
      );
      if (!nodeId) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "nodeId required");
        return;
      }
      const updated = context.nodeRegistry.updateNodePluginTools(
        nodeId,
        client?.connId,
        params.tools,
      );
      if (!updated) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "unknown nodeId");
        return;
      }
      respond(true, { nodeId, tools: updated.nodePluginTools }, undefined);
    },
  ),
  "node.skills.update": async ({ params, respond, client, context }) => {
    if (!assertValidParams(params, validateNodeSkillsUpdateParams, "node.skills.update", respond)) {
      return;
    }
    const nodeId = normalizeOptionalString(
      client?.connect?.device?.id ?? client?.connect?.client?.id,
    );
    if (!nodeId) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "nodeId required");
      return;
    }
    const updated = context.nodeRegistry.updateNodeSkills(nodeId, client?.connId, params.skills);
    if (!updated) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "unknown nodeId");
      return;
    }
    respond(true, { nodeId, skills: updated.nodeSkills }, undefined);
  },
  "node.runnerInventory.update": async ({ params, respond, client, context }) => {
    const declaration = parseNodeRunnerInventoryDeclaration(params);
    if (!declaration) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "invalid node runner inventory");
      return;
    }
    const nodeId = normalizeOptionalString(client?.connect?.device?.id);
    const updated = nodeId
      ? updateNodeRunnerInventory({
          registry: context.nodeRegistry,
          nodeId,
          connId: client?.connId,
          declaration,
        })
      : null;
    if (!nodeId || !updated) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "unknown nodeId");
      return;
    }
    if (
      declaration.protocolFeatures.length === 1 &&
      declaration.protocolFeatures[0] !== NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE
    ) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        formatNodeRunnerInventoryIssue(nodeId, NODE_RUNNER_UPDATE_REQUIRED_ISSUE),
      );
      return;
    }
    const connId = client?.connId;
    const currentSession = context.nodeRegistry.get(nodeId);
    const pairingGeneration =
      currentSession && currentSession.connId === connId
        ? currentSession.pairingGeneration
        : undefined;
    if (!connId || !pairingGeneration) {
      // A registered session without a pairing generation usually means the
      // node's capability surface is still awaiting operator approval; name
      // that state and the exact approve command instead of a generic retry.
      const pendingSurface = (await listNodePairing()).pending.find(
        (entry) => entry.nodeId === nodeId,
      );
      respondRunnerInventoryRetry(
        respond,
        pendingSurface
          ? `node capability surface is awaiting operator approval; run \`openclaw nodes approve ${pendingSurface.requestId}\` (see \`openclaw nodes pending\`), then this node retries automatically`
          : "node runner inventory publication is not current; retry after pairing completes",
      );
      return;
    }
    const sessionHost = "workerHost" in declaration && declaration.workerHost.enabled;
    try {
      const persisted = await updatePairedNodeSessionHost({
        nodeId,
        sessionHost,
        expectedPairingGeneration: { nodeId, key: pairingGeneration },
        isConnectionCurrent: () => {
          const current = context.nodeRegistry.get(nodeId);
          return (
            current?.connId === connId &&
            current.pairingGeneration === pairingGeneration &&
            current.client.invalidated !== true
          );
        },
      });
      if (!persisted) {
        respondRunnerInventoryRetry(
          respond,
          "node runner inventory publication lost its pairing ownership; retry",
        );
        return;
      }
    } catch (error) {
      context.logGateway.warn(
        `failed to persist runner host consent for ${nodeId}: ${formatErrorMessage(error)}`,
      );
      respondRunnerInventoryRetry(respond, "node runner inventory persistence failed; retry");
      return;
    }
    respond(true, { nodeId }, undefined);
  },
};
