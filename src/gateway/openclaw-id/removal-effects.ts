import {
  bytesToBase64url,
  rawPublicKey,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { deriveDeviceIdFromPublicKey } from "../../infra/device-identity.js";
// Removal side effects (spec section 7, decided 2026-10-29): when a member or
// device key is removed, its relayed Gateway connections are found (open ones and
// closed ones whose runs are unsettled), its queued and running runs are cancelled
// through the ordinary Stop path (which keeps the transcript up to the cut), its
// open connections are closed and its device tokens revoked.
import { revokeDeviceToken } from "../../infra/device-pairing-tokens.js";
import {
  getRpcSourceIdentity,
  listRpcSourceEntries,
  resolveRpcSourceSessionProgressState,
} from "../../sessions/session-controller.rpc-sources.js";
import { stopWorkStartedBy } from "../chat-abort-stop-work.js";
import { reconcileRevokedDeviceWorker } from "../device-worker-revocation.js";
import { clearRemovedNodeRuntimeState } from "../node-runtime-state.js";
import { dispatchGatewayRequestInProcess } from "../server-in-process-dispatch.js";
import type { GatewayRequestContext } from "../server-methods/types.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import { invalidateGatewayPolicyClient } from "../server/ws-policy-close.js";
import type { GatewayWsClient } from "../server/ws-types.js";
import { removeNodePairings, reconcileNodePairings } from "./node-pairing.js";
import type { OpenClawIdConnectionCloseCause, OpenClawIdEffects } from "./service.js";
import {
  openclawIdTunnelConnectionsOf,
  setOpenClawIdRunOwnerConnections,
} from "./tunnel-connections.js";

type EffectsLogger = { warn: (message: string) => void };

// Both causes are policy closes (1008); the reason tells removal and sign-out apart.
const CLOSE_POLICIES: Record<
  OpenClawIdConnectionCloseCause,
  { reason: string; code: number; message: string }
> = {
  removed: { reason: "openclaw-id-removed", code: 1008, message: "removed from this claw" },
  "signed-out": {
    reason: "openclaw-id-signed-out",
    code: 1008,
    message: "signed out of OpenClaw ID",
  },
};

// Connection ids that still own a registered (queued or running) run source.
function runOwnerConnections(): Set<string> {
  const owners = new Set<string>();
  for (const [, ref] of listRpcSourceEntries()) {
    const owner = ref.adapter.requester?.connectionId;
    if (owner) {
      owners.add(owner);
    }
  }
  return owners;
}

/** Builds the effects over the Gateway's live client registry and request context. */
export function createOpenClawIdRemovalEffects(params: {
  clients: () => Iterable<GatewayWsClient>;
  context: () => GatewayRequestContext;
  log: EffectsLogger;
}): OpenClawIdEffects {
  const byConnection = new Map<string, GatewayWsClient>();
  setOpenClawIdRunOwnerConnections(runOwnerConnections);
  const clearRemovedNodes = async (deviceIds: readonly string[]) => {
    const context = params.context();
    for (const deviceId of deviceIds) {
      context.invalidateClientsForDevice?.(deviceId, {
        role: "node",
        reason: "device-pair-removed",
      });
      try {
        clearRemovedNodeRuntimeState({ nodeId: deviceId, context });
        await reconcileRevokedDeviceWorker(context, deviceId);
        context.broadcast(
          "node.pair.resolved",
          { requestId: "", nodeId: deviceId, decision: "removed", ts: Date.now() },
          { dropIfSlow: true },
        );
      } finally {
        context.disconnectClientsForDevice?.(deviceId, { role: "node" });
      }
    }
  };
  return {
    retireIdentityConnections(devicePub) {
      const deviceId = deriveDeviceIdFromPublicKey(bytesToBase64url(rawPublicKey(devicePub)));
      if (!deviceId) {
        throw new Error("invalid committed hybrid identity");
      }
      // The existing device lifecycle owns WebSocket and HTTP node transports.
      // Retire this identity's old admissions once; a hybrid identity client can reconnect.
      const context = params.context();
      context.invalidateClientsForDevice?.(deviceId, {
        reason: "openclaw-id-identity-floor",
      });
      context.disconnectClientsForDevice?.(deviceId);
    },
    async cancelProfileWork(profileId) {
      await stopWorkStartedBy(params.context(), { profileId, stopReason: "access-reduced" });
    },
    async removeNodePairings(peerKeys) {
      await clearRemovedNodes(await removeNodePairings(peerKeys));
    },
    async reconcileNodePairings(isCurrent) {
      await clearRemovedNodes(await reconcileNodePairings(isCurrent));
    },
    captureConnections(peerKeys) {
      const ids = new Set<string>();
      for (const client of params.clients()) {
        const peerKey = client.internal?.openclawIdPeerKey;
        if (peerKey && peerKeys.includes(peerKey)) {
          ids.add(client.connId);
          byConnection.set(client.connId, client);
        }
      }
      // Runs outlive their socket: earlier connections of these keys still own runs.
      for (const id of openclawIdTunnelConnectionsOf(peerKeys)) {
        ids.add(id);
      }
      return [...ids];
    },

    async cancelRuns(connectionIds) {
      const context = params.context();
      // An internal admin Stop, like an operator pressing Stop on each run.
      const client = createSyntheticPluginRuntimeClient({ scopes: ["operator.admin"] });
      let cancelled = 0;
      for (const [runId, ref] of listRpcSourceEntries()) {
        const owner = ref.adapter.requester?.connectionId;
        // Queued input is withdrawn too, so nothing the member sent starts later.
        if (
          !owner ||
          !connectionIds.includes(owner) ||
          resolveRpcSourceSessionProgressState(ref) === undefined
        ) {
          continue;
        }
        const { sessionKey } = getRpcSourceIdentity(ref);
        try {
          await dispatchGatewayRequestInProcess(
            "chat.abort",
            { sessionKey, runId },
            { context, client },
          );
          cancelled += 1;
        } catch (error) {
          params.log.warn(`openclaw-id: could not cancel run ${runId}: ${String(error)}`);
        }
      }
      return cancelled;
    },

    closeConnections(connectionIds, cause = "removed") {
      const policy = CLOSE_POLICIES[cause];
      for (const id of connectionIds) {
        const client = byConnection.get(id);
        byConnection.delete(id);
        if (client) {
          invalidateGatewayPolicyClient(client, policy);
        }
      }
    },

    async revokeDeviceTokens(tokens) {
      const revoked: Array<(typeof tokens)[number]> = [];
      for (const token of tokens) {
        try {
          const result = await revokeDeviceToken({ deviceId: token.deviceId, role: token.role });
          // An already absent token is revoked for this purpose.
          if (result.ok || result.reason === "unknown-device-or-role") {
            revoked.push(token);
          } else {
            params.log.warn(`openclaw-id: could not revoke a device token (${result.reason})`);
          }
        } catch (error) {
          params.log.warn(`openclaw-id: could not revoke a device token: ${String(error)}`);
        }
      }
      return revoked;
    },
  };
}
