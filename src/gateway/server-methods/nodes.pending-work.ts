import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  validateNodePendingDrainParams,
  validateNodePendingEnqueueParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { captureNodePairingGeneration } from "../../infra/device-pairing-node-state.js";
import {
  drainNodePendingWork,
  enqueueNodePendingWork,
  removeNodePendingWorkItem,
  type NodePendingWorkPriority,
  type NodePendingWorkType,
} from "../node-pending-work.js";
import { captureNodeWakeLifecycle, releaseNodeWakeLifecycle } from "../node-wake-state.js";
import { canAccessPersonalNode } from "../personal-node.js";
import { isNodePairingWorkCurrent, respondPairingChanged } from "./nodes.shared.js";
import { wakeNodeForReconnect } from "./nodes.wake-reconnect.js";
import { maybeSendNodeWakeNudge } from "./nodes.wake.js";
import { respondUnavailableOnThrow } from "./response.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams, defineValidatedGatewayHandler } from "./validation.js";

export const nodePendingWorkHandlers: GatewayRequestHandlers = {
  "node.pending.drain": async ({ params, respond, client, context }) => {
    if (!assertValidParams(params, validateNodePendingDrainParams, "node.pending.drain", respond)) {
      return;
    }
    const nodeId = normalizeOptionalString(
      client?.connect?.device?.id ?? client?.connect?.client?.id,
    );
    if (!nodeId) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "node.pending.drain requires a connected device identity",
        ),
      );
      return;
    }
    await respondUnavailableOnThrow(respond, async () => {
      const generation = context.nodeRegistry.get(nodeId)?.pairingGeneration;
      if (
        !generation ||
        !client?.connId ||
        !(await context.nodeRegistry.isConnectionCurrentPairingState(client.connId))
      ) {
        respondPairingChanged(respond, "pending work");
        return;
      }
      // Draining deletes work, so the authenticated caller must still be the
      // registry session that owns the persisted generation.
      const session = context.nodeRegistry.getForPairingGeneration(nodeId, generation);
      if (session?.connId !== client.connId) {
        respondPairingChanged(respond, "pending work");
        return;
      }
      const drained = drainNodePendingWork(nodeId, {
        maxItems: params.maxItems,
        pairingGeneration: generation,
      });
      respond(true, { nodeId, ...drained }, undefined);
    });
  },
  "node.pending.enqueue": defineValidatedGatewayHandler(
    "node.pending.enqueue",
    validateNodePendingEnqueueParams,
    async ({ params, respond, context, client }) => {
      const p = params as {
        nodeId: string;
        type: NodePendingWorkType;
        priority?: NodePendingWorkPriority;
        expiresInMs?: number;
        wake?: boolean;
      };
      await respondUnavailableOnThrow(respond, async () => {
        const nodeId = p.nodeId.trim();
        const generation = await captureNodePairingGeneration(nodeId);
        if (!generation) {
          respondPairingChanged(respond, "pending work");
          return;
        }
        if (!canAccessPersonalNode(generation.personalOwnerProfileId, client)) {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.FORBIDDEN, "personal device access denied"),
          );
          return;
        }
        const wakeLifecycle = captureNodeWakeLifecycle(nodeId, generation.key);
        const isCurrent = () =>
          isNodePairingWorkCurrent({ nodeId, generation, lifecycle: wakeLifecycle });
        try {
          if (!(await isCurrent())) {
            respondPairingChanged(respond, "pending work");
            return;
          }
          const queued = enqueueNodePendingWork({
            nodeId,
            type: p.type,
            priority: p.priority,
            expiresInMs: p.expiresInMs,
            pairingGeneration: generation.key,
          });
          let wakeTriggered = false;
          if (
            p.wake !== false &&
            !queued.deduped &&
            !context.nodeRegistry.getForPairingGeneration(nodeId, generation.key)
          ) {
            const wakeReqId = queued.item.id;
            context.logGateway.info(
              `node pending wake start node=${nodeId} req=${wakeReqId} type=${queued.item.type}`,
            );
            const cfg = context.getRuntimeConfig();
            for (const force of [false, true]) {
              const wake = await wakeNodeForReconnect({
                nodeId,
                context,
                cfg,
                generation,
                lifecycle: wakeLifecycle,
                requestId: wakeReqId,
                source: "pending",
                force,
              });
              if (force) {
                break;
              }
              wakeTriggered = wake.available;
              if (
                !(await isCurrent()) ||
                context.nodeRegistry.getForPairingGeneration(nodeId, generation.key) ||
                !wake.available
              ) {
                break;
              }
            }
            if (
              (await isCurrent()) &&
              !context.nodeRegistry.getForPairingGeneration(nodeId, generation.key)
            ) {
              const nudge = await maybeSendNodeWakeNudge(nodeId, {
                cfg,
                lifecycle: wakeLifecycle,
                generation,
              });
              context.logGateway.info(
                `node pending wake nudge node=${nodeId} req=${wakeReqId} sent=${nudge.sent} ` +
                  `throttled=${nudge.throttled} reason=${nudge.reason} durationMs=${nudge.durationMs} ` +
                  `apnsStatus=${nudge.apnsStatus ?? -1} apnsReason=${nudge.apnsReason ?? "-"}`,
              );
              context.logGateway.warn(
                `node pending wake done node=${nodeId} req=${wakeReqId} connected=false reason=not_connected`,
              );
            } else if (await isCurrent()) {
              context.logGateway.info(
                `node pending wake done node=${nodeId} req=${wakeReqId} connected=true`,
              );
            }
          }
          if (!(await isCurrent())) {
            if (!queued.deduped) {
              removeNodePendingWorkItem({
                nodeId,
                itemId: queued.item.id,
                pairingGeneration: generation.key,
              });
            }
            respondPairingChanged(respond, "pending work");
            return;
          }
          respond(
            true,
            {
              nodeId,
              revision: queued.revision,
              queued: queued.item,
              wakeTriggered,
            },
            undefined,
          );
        } finally {
          releaseNodeWakeLifecycle(nodeId, wakeLifecycle);
        }
      });
    },
  ),
};
