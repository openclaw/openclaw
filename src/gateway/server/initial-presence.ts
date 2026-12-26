import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { GATEWAY_CLIENT_CAPS } from "../../../packages/gateway-protocol/src/client-info.js";
import { FIRST_REPLY_TIMEOUT_MS } from "../../../packages/gateway-protocol/src/long-operation-receipts.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { GatewayFrameWriteObserver } from "./connection-transport.js";
import type { GatewayWsClient } from "./ws-types.js";

const log = createSubsystemLogger("gateway/presence");
const CHAT_BOOT_GRACE_MS = 5_000;
const INITIAL_PRESENCE_RETIRE_MS = 2 * FIRST_REPLY_TIMEOUT_MS;
const PRESENCE_DRAIN = "presence-drain";
type HeldPresence = {
  refresh?: (client: GatewayWsClient) => void;
  finish: () => void;
  claim?: () => ReturnType<GatewayFrameWriteObserver>;
};

export class InitialPresence {
  readonly #held = new Map<GatewayWsClient, HeldPresence>();

  prepareSubscription(client: GatewayWsClient, params: unknown) {
    const state = this.#held.get(client);
    if (!state?.claim || !isRecord(asOptionalRecord(params)?.initialHistory)) {
      return undefined;
    }
    let drain: ReturnType<GatewayFrameWriteObserver> | undefined;
    let writing = false;
    return {
      applied: () => {
        drain ??= state.claim?.();
      },
      observeResponse(payload: unknown): GatewayFrameWriteObserver | undefined {
        const result = asOptionalRecord(payload);
        const onWritten = drain;
        if (
          !onWritten ||
          result?.subscribed !== true ||
          asOptionalRecord(result.initialHistory)?.ok !== true
        ) {
          return undefined;
        }
        return () => {
          writing = true;
          return onWritten;
        };
      },
      settle: () => {
        if (!writing && (drain || state.claim)) {
          state.finish();
        }
      },
    };
  }

  hold(client: GatewayWsClient) {
    const { connectionSignal: signal } = client;
    if (
      client.presenceDeferred !== false ||
      !client.connect.caps?.includes(GATEWAY_CLIENT_CAPS.CHAT_STARTUP_COMMANDS_ON_DEMAND) ||
      !client.webSocket ||
      !signal ||
      signal.aborted ||
      this.#held.has(client)
    ) {
      return undefined;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let removePong = () => {};
    const finish = () => {
      if (this.#held.get(client) !== state) {
        return;
      }
      this.#held.delete(client);
      state.claim = undefined;
      signal.removeEventListener("abort", finish);
      clearTimeout(timer);
      removePong();
      if (!signal.aborted && !client.invalidated) {
        state.refresh?.(client);
      }
    };
    const state: HeldPresence = { finish };
    this.#held.set(client, state);
    signal.addEventListener("abort", finish, { once: true });
    state.claim = () => {
      state.claim = undefined;
      clearTimeout(timer);
      timer = setTimeout(() => {
        log.warn("releasing initial presence after subscription drain timeout");
        finish();
      }, INITIAL_PRESENCE_RETIRE_MS);
      timer.unref();
      let observed = false;
      return (error) => {
        if (observed || signal.aborted || this.#held.get(client) !== state) {
          return;
        }
        observed = true;
        if (error) {
          finish();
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
    };
    return () => {
      if (state.claim) {
        timer = setTimeout(finish, CHAT_BOOT_GRACE_MS);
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
