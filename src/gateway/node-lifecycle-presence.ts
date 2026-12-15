import { listSystemPresence, upsertPresence } from "../infra/system-presence.js";
import type { NodeSession } from "./node-session.types.js";

export function createNodeLifecyclePresence(publishPresence: () => void) {
  return {
    connected(session: NodeSession) {
      upsertPresence(
        session.nodeId,
        {
          connectionId: session.connId,
          host: session.displayName ?? session.clientId ?? session.nodeId,
          clientId: session.clientId,
          ip: session.remoteIp,
          version: session.version,
          platform: session.platform,
          deviceFamily: session.deviceFamily,
          modelIdentifier: session.modelIdentifier,
          mode: session.clientMode,
          deviceId: session.nodeId,
          roles: ["node"],
          scopes: [],
          instanceId: session.nodeId,
          reason: "connect",
        },
        {
          pending: false,
          personalOwnerProfileId: session.client.internal?.personalNodeOwnerProfileId ?? null,
        },
      );
      publishPresence();
    },
    disconnected(nodeId: string, connId: string) {
      const current = listSystemPresence({ includeConnectionId: connId }).some(
        (row) =>
          row.connectionId === connId && (row.deviceId ?? row.instanceId ?? connId) === nodeId,
      );
      if (current) {
        upsertPresence(nodeId, { reason: "disconnect" }, { pending: false });
      }
      publishPresence();
    },
  };
}
