import {
  couldNotRestoreServices,
  knownServicesWithoutRequester,
  listServicesWithoutRequester,
  stopRestoredExecServices,
} from "../../agents/bash-process-control.js";
import { onBackgroundProcessesChanged } from "../../agents/bash-process-registry.js";
import { revokeDeviceToken } from "../../infra/device-pairing-tokens.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { deleteWebPushSubscriptionsOfPeers } from "../../infra/push-web.js";
import {
  getRpcSourceIdentity,
  listRpcSourceEntries,
  resolveRpcSourceSessionProgressState,
} from "../../sessions/session-controller.rpc-sources.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { stopWorkStartedBy } from "../chat-abort-stop-work.js";
import { reconcileRevokedDeviceWorker } from "../device-worker-revocation.js";
import { clearRemovedNodeRuntimeState } from "../node-runtime-state.js";
import { dispatchGatewayRequestInProcess } from "../server-in-process-dispatch.js";
import type { GatewayRequestContext } from "../server-methods/types.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import { invalidateGatewayPolicyClient } from "../server/ws-policy-close.js";
import type { GatewayWsClient } from "../server/ws-types.js";
import { removeNodePairings, reconcileNodePairings } from "./node-pairing.js";
import { sameScheduleLineage, type GenerationLineage } from "./schedule-lineage.js";
import type { OpenClawIdConnectionCloseCause, OpenClawIdEffects } from "./service.js";
import {
  openclawIdTunnelConnectionsOf,
  setOpenClawIdRunOwnerConnections,
} from "./tunnel-connections.js";

type EffectsLogger = { warn: (message: string) => void };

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

async function stopRestoredServicesOf(profileId: string, activeGrantIds: ReadonlySet<string>) {
  // Commands started under a profile that was merged into this one since carry its former ID.
  const reading = prepareUserProfileCatalog().then((profiles) => {
    try {
      const person = profiles.readCurrentIdentity(profileId);
      if (person && person.profileId !== profileId) {
        throw new Error("the profile was merged into another one during the removal");
      }
      return person?.aliases;
    } finally {
      profiles.release();
    }
  });
  await stopRestoredExecServices(
    reading
      .catch(() => undefined)
      .then((aliases) => (source) => {
        if (source.kind !== "gateway") {
          return false;
        }
        const { profileId: saved, openclawIdPrincipal } = source.snapshot;
        const authority = openclawIdPrincipal?.authority;
        return (
          (saved === profileId || aliases?.has(saved) === true) &&
          !(authority && "grantId" in authority && activeGrantIds.has(authority.grantId))
        );
      }),
  );
  await reading;
}

function stopRestoredServicesOfGeneration(lineage: GenerationLineage) {
  return stopRestoredExecServices((source) => {
    const authority =
      source.kind === "gateway" ? source.snapshot.openclawIdPrincipal?.authority : undefined;
    return authority !== undefined && sameScheduleLineage(lineage, authority);
  });
}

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
  const warned = new Set<string>();
  const warnAboutServicesWithoutRequester = (change: string, generation?: string) =>
    listServicesWithoutRequester().then(
      (units) => {
        const unreported = units.filter((unit) => !warned.has(`${generation}/${unit}`));
        if (unreported.length > 0) {
          if (generation) {
            unreported.forEach((unit) => warned.add(`${generation}/${unit}`));
          }
          params
            .context()
            .logGateway.warn(
              `openclaw-id: ${change}, but ${units.length} background command(s) have no provable saved origin and may keep running. To stop one: ${process.platform === "darwin" ? "launchctl bootout gui/$(id -u)/<unit>" : "systemctl --user stop <unit>"}. Units: ${units.join(", ")}`,
            );
        }
      },
      () => {},
    );
  return {
    async stopPredecessorWork(openclawIdLineage) {
      const running = stopWorkStartedBy(params.context(), {
        openclawIdLineage,
        stopReason: "access-removed",
      });
      if (!("v" in openclawIdLineage)) {
        return running;
      }
      void warnAboutServicesWithoutRequester("remote access ended", openclawIdLineage.generation);
      const [result, restored] = await Promise.all([
        running,
        stopRestoredServicesOfGeneration(openclawIdLineage).then(
          () => true,
          (error: unknown) => {
            params.log.warn(
              `openclaw-id: restored background commands may still run after remote access ended: ${formatErrorMessage(error)}`,
            );
            return couldNotRestoreServices();
          },
        ),
      ]);
      return restored ? result : { ...result, status: "unconfirmed" };
    },
    countUnknownCommands: () =>
      couldNotRestoreServices() ? null : knownServicesWithoutRequester().length,
    onCommandsChanged: onBackgroundProcessesChanged,
    async cancelProfileWork(profileId) {
      await stopWorkStartedBy(params.context(), { profileId, stopReason: "access-reduced" });
    },
    async stopRemovedMember(profileId, activeGrantIds) {
      const parts = [
        stopWorkStartedBy(params.context(), { profileId, stopReason: "access-removed" }).then(
          (result) => {
            if (result.status === "unconfirmed") {
              const computers = result.workerIds?.join(", ");
              throw new Error(
                `a stop was not confirmed${computers ? `; check commands on ${computers}` : ""}`,
              );
            }
          },
        ),
        stopRestoredServicesOf(profileId, activeGrantIds),
        warnAboutServicesWithoutRequester("a member was removed"),
      ];
      await Promise.all(
        parts.map((part) =>
          part.catch((error: unknown) =>
            params.log.warn(
              `openclaw-id: work of a removed member may still run: ${formatErrorMessage(error)}`,
            ),
          ),
        ),
      );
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
      for (const id of openclawIdTunnelConnectionsOf(peerKeys)) {
        ids.add(id);
      }
      return [...ids];
    },

    async cancelRuns(connectionIds) {
      const context = params.context();
      const client = createSyntheticPluginRuntimeClient({ scopes: ["operator.admin"] });
      let cancelled = 0;
      for (const [runId, ref] of listRpcSourceEntries()) {
        const owner = ref.adapter.requester?.connectionId;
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

    async deletePushSubscriptions(peerKeys) {
      await deleteWebPushSubscriptionsOfPeers(peerKeys).catch(() =>
        params.log.warn("openclaw-id: could not delete a removed device's notifications"),
      );
    },

    async revokeDeviceTokens(tokens) {
      const revoked: Array<(typeof tokens)[number]> = [];
      for (const token of tokens) {
        try {
          const result = await revokeDeviceToken({ deviceId: token.deviceId, role: token.role });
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
