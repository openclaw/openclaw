import { onGatewayWorkMetricsChanged } from "../../infra/gateway-work-metrics-events.js";
import { GATEWAY_EVENT_ID_PEOPLE_CHANGED } from "../events.js";
import { authorizeOperatorScopesForMethod } from "../method-scopes.js";
import type { GatewayBroadcastToConnIdsFn } from "../server-broadcast-types.js";
import type { GatewayClientRegistry } from "../server/client-registry.js";
import { resolveOpenClawIdClientChannel, resolveOpenClawIdClientPeerKey } from "./channel.js";
import type { OpenClawIdService } from "./service.js";

export function startOpenClawIdPeopleEvents(params: {
  clients: GatewayClientRegistry;
  service: OpenClawIdService;
  broadcastToConnIds: GatewayBroadcastToConnIdsFn;
  log: { warn: (message: string) => void };
}): { stop: () => void } {
  let stopped = false;
  const publish = async (activityOnly: boolean) => {
    const candidates = await Promise.all(
      [...params.clients].map(async (client) => ({
        client,
        currentOwner: await params.service.prepareOwnerClientCheck(
          resolveOpenClawIdClientChannel(client),
          resolveOpenClawIdClientPeerKey(client),
        ),
      })),
    );
    if (stopped) {
      return;
    }
    const connIds = new Set(
      candidates
        .filter(
          ({ client, currentOwner }) =>
            params.clients.has(client) &&
            !client.invalidated &&
            client.connectionKind !== "worker" &&
            !client.connectionSignal?.aborted &&
            (client.connect.role ?? "operator") === "operator" &&
            authorizeOperatorScopesForMethod("openclawId.people", client.connect.scopes ?? [])
              .allowed &&
            currentOwner(),
        )
        .map(({ client }) => client.connId),
    );
    if (connIds.size > 0) {
      params.broadcastToConnIds(
        GATEWAY_EVENT_ID_PEOPLE_CHANGED,
        activityOnly ? { activityOnly: true } : {},
        connIds,
      );
    }
  };
  const changed = (activityOnly: boolean) => {
    void publish(activityOnly).catch((error: unknown) =>
      params.log.warn(`openclaw-id: People invalidation failed: ${String(error)}`),
    );
  };
  const activityChanged = () => changed(true);
  const unsubscribe = [
    params.service.onPeopleChanged(() => changed(false)),
    params.clients.subscribeChanges(activityChanged),
    onGatewayWorkMetricsChanged(activityChanged),
  ];
  return {
    stop: () => {
      stopped = true;
      unsubscribe.forEach((stop) => stop());
    },
  };
}
