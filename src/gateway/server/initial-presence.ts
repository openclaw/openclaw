import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { GATEWAY_CLIENT_CAPS } from "../../../packages/gateway-protocol/src/client-info.js";
import { FIRST_REPLY_TIMEOUT_MS } from "../../../packages/gateway-protocol/src/long-operation-receipts.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { GatewayClient } from "../server-methods/client-types.js";
import type { GatewayFrameWriteObserver } from "./connection-transport.js";
import type { GatewayWsClient } from "./ws-types.js";

const log = createSubsystemLogger("gateway/presence");
const PIPELINE_GRACE_MS = 500;
const CHAT_BOOT_GRACE_MS = 5_000;
const INITIAL_PRESENCE_RETIRE_MS = 2 * FIRST_REPLY_TIMEOUT_MS;
const PRESENCE_DRAIN = "presence-drain";
const claims = new WeakMap<GatewayClient, () => GatewayFrameWriteObserver>();

export function noteInitialPresenceSubscription(client: GatewayClient, params: unknown) {
  if (
    isRecord(params) &&
    typeof params.key === "string" &&
    params.key &&
    isRecord(params.initialHistory)
  ) {
    return claims.get(client)?.();
  }
  return undefined;
}

export class InitialPresence {
  readonly #held = new Map<GatewayWsClient, { refresh?: (client: GatewayWsClient) => void }>();

  hold(client: GatewayWsClient) {
    const { connectionSignal: signal } = client;
    if (
      client.presenceDeferred !== false ||
      !client.webSocket ||
      !signal ||
      signal.aborted ||
      this.#held.has(client)
    ) {
      return undefined;
    }
    const state: { refresh?: (client: GatewayWsClient) => void } = {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    let removePong = () => {};
    const finish = () => {
      if (this.#held.get(client) !== state) {
        return;
      }
      this.#held.delete(client);
      claims.delete(client);
      signal.removeEventListener("abort", finish);
      clearTimeout(timer);
      removePong();
      if (!signal.aborted && !client.invalidated) {
        state.refresh?.(client);
      }
    };
    this.#held.set(client, state);
    signal.addEventListener("abort", finish, { once: true });
    claims.set(client, () => {
      claims.delete(client);
      clearTimeout(timer);
      timer = setTimeout(() => {
        log.warn("releasing initial presence after subscription drain timeout");
        finish();
      }, INITIAL_PRESENCE_RETIRE_MS);
      timer.unref();
      let observed = false;
      return () => (error) => {
        if (observed || signal.aborted || this.#held.get(client) !== state) {
          return;
        }
        observed = true;
        if (error) {
          log.warn("initial presence remains held after a failed subscription response write");
          return;
        }
        const socket = client.webSocket;
        if (!socket) {
          log.warn("initial presence remains held: WebSocket drain is unavailable");
          return;
        }
        const onPong = (data: Buffer) => {
          if (signal.aborted || this.#held.get(client) !== state) {
            return;
          }
          if (data.equals(Buffer.from(PRESENCE_DRAIN))) {
            finish();
          } else {
            socket.once("pong", onPong);
          }
        };
        removePong = () => socket.off("pong", onPong);
        socket.once("pong", onPong);
        try {
          socket.ping(PRESENCE_DRAIN, undefined, (pingError) => {
            if (pingError && !signal.aborted && this.#held.get(client) === state) {
              log.warn("initial presence remains held after a failed drain ping");
            }
          });
        } catch {
          log.warn("initial presence remains held after a failed drain ping");
        }
      };
    });
    return () => {
      if (claims.has(client)) {
        timer = setTimeout(
          finish,
          client.connect.caps?.includes(GATEWAY_CLIENT_CAPS.CHAT_STARTUP_COMMANDS_ON_DEMAND)
            ? CHAT_BOOT_GRACE_MS
            : PIPELINE_GRACE_MS,
        );
        timer.unref();
      }
    };
  }

  exclude(refresh: (client: GatewayWsClient) => void) {
    if (this.#held.size === 0) {
      return undefined;
    }
    const ids = new Set<string>();
    for (const [client, held] of this.#held) {
      held.refresh = refresh;
      ids.add(client.connId);
    }
    return ids;
  }
}
