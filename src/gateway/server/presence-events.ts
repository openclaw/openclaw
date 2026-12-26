import { formatErrorMessage } from "../../infra/errors.js";
import type { GatewayScheduler } from "../../infra/gateway-scheduler.js";
import { listSystemPresence } from "../../infra/system-presence.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { GatewayBroadcastFn, GatewayBroadcastToConnIdsFn } from "../server-broadcast-types.js";
import type { GatewayClientRegistry } from "./client-registry.js";
import type { GatewayWsClient } from "./ws-types.js";

const log = createSubsystemLogger("gateway/presence");
const PREPARATION_RETRY_DELAYS_MS = [200, 400, 800, 1_600, 3_200, 5_000];

export function createPresencePublisher(params: {
  scheduler: GatewayScheduler;
  broadcast: GatewayBroadcastFn;
  recipients?: { clients: GatewayClientRegistry; broadcastToConnIds: GatewayBroadcastToConnIdsFn };
  incrementPresenceVersion: () => number;
  getHealthVersion: () => number;
  prepare: () => Promise<void> | undefined;
}) {
  const scheduler = params.scheduler.scope();
  let pending: "publication" | "retry" | undefined;
  let version = 0;
  const schedule = (client?: GatewayWsClient, attempt = 0) => {
    if (scheduler.signal.aborted || (client ? pending : pending === "publication")) {
      return;
    }
    const delayMs = attempt ? PREPARATION_RETRY_DELAYS_MS[attempt - 1] : client ? 0 : 200;
    if (delayMs === undefined) {
      return;
    }
    const requestedVersion = version;
    if (!client) {
      pending = attempt ? "retry" : "publication";
    }
    scheduler.schedule({
      id: client ? `presence/initial/${client.connId}` : "presence/publication",
      delayMs,
      mode: "earliest",
      run: () => flush(client, requestedVersion, attempt),
    });
  };
  const flush = async (
    client: GatewayWsClient | undefined,
    requestedVersion: number,
    attempt: number,
  ) => {
    if (!client) {
      pending = "publication";
    }
    const recipients = params.recipients;
    const isCurrent = () =>
      !scheduler.signal.aborted &&
      (!client ||
        (!pending &&
          version === requestedVersion &&
          !client.invalidated &&
          !client.connectionSignal?.aborted &&
          recipients?.clients.getByConnectionId(client.connId) === client));
    let publishedVersion = version;
    let prepared = false;
    let retry = false;
    try {
      if (!isCurrent()) {
        return;
      }
      for (let preparation = params.prepare(); preparation; preparation = params.prepare()) {
        await preparation;
        if (!isCurrent()) {
          return;
        }
      }
      prepared = true;
      if (!isCurrent()) {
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
        const excludeConnIds = recipients?.clients.initialPresence.exclude(schedule);
        params.broadcast("presence", payload, excludeConnIds ? { ...opts, excludeConnIds } : opts);
      }
    } catch (error) {
      log.warn(`Presence publication failed: ${formatErrorMessage(error)}`);
      retry = !prepared && isCurrent();
    } finally {
      if (!client) {
        pending = undefined;
      }
      if (!client && version !== publishedVersion) {
        schedule();
      } else if (retry) {
        schedule(client, attempt + 1);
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
