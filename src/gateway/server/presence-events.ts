import { formatErrorMessage } from "../../infra/errors.js";
import type { GatewayScheduler } from "../../infra/gateway-scheduler.js";
import { listSystemPresence } from "../../infra/system-presence.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { GatewayBroadcastFn, GatewayBroadcastToConnIdsFn } from "../server-broadcast-types.js";
import type { GatewayClientRegistry } from "./client-registry.js";
import type { GatewayWsClient } from "./ws-types.js";

const log = createSubsystemLogger("gateway/presence");

export function createPresencePublisher(params: {
  scheduler: GatewayScheduler;
  broadcast: GatewayBroadcastFn;
  recipients?: { clients: GatewayClientRegistry; broadcastToConnIds: GatewayBroadcastToConnIdsFn };
  incrementPresenceVersion: () => number;
  getHealthVersion: () => number;
  prepare: () => Promise<void> | undefined;
}) {
  const scheduler = params.scheduler.scope();
  let pending = false;
  let version = 0;
  let preparationRetryDelay = 0;
  const schedule = (delayMs = 200) => {
    if (!scheduler.signal.aborted && !pending) {
      pending = true;
      scheduler.schedule({ id: "presence/publication", delayMs, run: () => flush() });
    }
  };
  const scheduleRefresh = (client: GatewayWsClient, requested: number, delayMs: number) => {
    scheduler.schedule({
      id: `presence/initial/${client.connId}`,
      delayMs,
      run: () => flush(client, requested, delayMs),
    });
  };
  const refresh = (client: GatewayWsClient) => {
    if (!pending && !scheduler.signal.aborted) {
      const requested = version;
      scheduleRefresh(client, requested, 0);
    }
  };
  const flush = async (client?: GatewayWsClient, requestedVersion?: number, retryDelayMs = 0) => {
    let publishedVersion = version;
    let prepared = false;
    let preparationFailed = false;
    try {
      if (
        client &&
        (pending ||
          version !== requestedVersion ||
          client.invalidated ||
          client.connectionSignal?.aborted ||
          params.recipients?.clients.getByConnectionId(client.connId) !== client)
      ) {
        return;
      }
      for (let preparation = params.prepare(); preparation; preparation = params.prepare()) {
        await preparation;
        if (scheduler.signal.aborted) {
          return;
        }
      }
      prepared = true;
      const recipients = params.recipients;
      if (
        client &&
        (pending ||
          version !== requestedVersion ||
          client.invalidated ||
          client.connectionSignal?.aborted ||
          recipients?.clients.getByConnectionId(client.connId) !== client)
      ) {
        return;
      }
      publishedVersion = version;
      const payload = Object.freeze({ presence: listSystemPresence() });
      const opts = {
        dropIfSlow: true,
        stateVersion: { presence: publishedVersion, health: params.getHealthVersion() },
      };
      if (client) {
        recipients?.broadcastToConnIds("presence", payload, new Set([client.connId]), opts);
      } else {
        const excludeConnIds = recipients?.clients.initialPresence.exclude(refresh);
        params.broadcast("presence", payload, excludeConnIds ? { ...opts, excludeConnIds } : opts);
      }
    } catch (error) {
      log.warn(`Presence publication failed: ${formatErrorMessage(error)}`);
      preparationFailed = !prepared;
      if (
        client &&
        preparationFailed &&
        requestedVersion !== undefined &&
        !pending &&
        version === requestedVersion &&
        !scheduler.signal.aborted &&
        !client.invalidated &&
        !client.connectionSignal?.aborted &&
        params.recipients?.clients.getByConnectionId(client.connId) === client
      ) {
        scheduleRefresh(client, requestedVersion, Math.min(Math.max(200, retryDelayMs * 2), 5_000));
      }
    } finally {
      if (!client) {
        pending = false;
        if (preparationFailed) {
          preparationRetryDelay = Math.min(Math.max(200, preparationRetryDelay * 2), 5_000);
          schedule(preparationRetryDelay);
        } else {
          preparationRetryDelay = 0;
          if (version !== publishedVersion) {
            schedule();
          }
        }
      }
    }
  };
  return {
    publish: () => {
      if (!scheduler.signal.aborted) {
        version = params.incrementPresenceVersion();
        schedule();
      }
    },
    stop: scheduler.beginClose,
  };
}
