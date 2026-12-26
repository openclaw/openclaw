import { notifyListeners, registerListener } from "../../shared/listeners.js";
import type { RespondFn } from "../server-methods/response-types.js";
import type { GatewayConnectionTransport } from "./connection-transport.js";

export type GatewayPolicyClient = {
  invalidated?: boolean;
  invalidatedReason?: string;
  sourceInvalidated?: boolean;
  socket: { close: (code: number, reason: string) => void } & Pick<
    GatewayConnectionTransport,
    "background"
  >;
};

const policyMethods = new Set([
  "config.set",
  "config.patch",
  "config.apply",
  "secrets.reload",
  "secrets.store.set",
  "secrets.store.delete",
  "secrets.store.import",
  "secrets.store.allowedHosts",
  "device.pair.remove",
  "device.token.rotate",
  "device.token.revoke",
  "users.setRole",
  "users.merge",
]);
type PolicyResponse = { readonly pending: boolean; hold: () => void; finish: () => void };
type PolicyClientState = { pending: number; close?: () => void };
const responses = new WeakMap<RespondFn, PolicyResponse>();
const clients = new WeakMap<GatewayPolicyClient, PolicyClientState>();
const invalidationListeners = new WeakMap<GatewayPolicyClient, Set<() => void>>();

export function hasCurrentGatewayPolicyClientSource(client: GatewayPolicyClient): boolean {
  return !(client.sourceInvalidated ?? client.invalidated ?? false);
}

export function onGatewayPolicyClientInvalidated(
  client: GatewayPolicyClient,
  listener: () => void,
): () => void {
  if (!hasCurrentGatewayPolicyClientSource(client)) {
    listener();
    return () => {};
  }
  let listeners = invalidationListeners.get(client);
  if (!listeners) {
    listeners = new Set();
    invalidationListeners.set(client, listeners);
  }
  const unsubscribe = registerListener(listeners, listener);
  return () => {
    unsubscribe();
    if (listeners.size === 0 && invalidationListeners.get(client) === listeners) {
      invalidationListeners.delete(client);
    }
  };
}

export function registerGatewayPolicyResponse(
  method: string,
  client: GatewayPolicyClient,
  respond: RespondFn,
): PolicyResponse | undefined {
  if (!policyMethods.has(method)) {
    return undefined;
  }
  let state: PolicyClientState | undefined;
  const response: PolicyResponse = {
    get pending() {
      return state !== undefined;
    },
    hold() {
      if (state) {
        return;
      }
      if (client.invalidated) {
        throw new Error("client authorization is no longer active");
      }
      state = clients.get(client) ?? { pending: 0 };
      state.pending++;
      clients.set(client, state);
    },
    finish() {
      responses.delete(respond);
      if (!state) {
        return;
      }
      const completed = state;
      state = undefined;
      const release = () => {
        if (--completed.pending === 0) {
          clients.delete(client);
          completed.close?.();
        }
      };
      const background = client.socket.background;
      if (background) {
        background.afterPending(release);
      } else {
        release();
      }
    },
  };
  responses.set(respond, response);
  return response;
}

export function holdGatewayPolicyResponse(respond: RespondFn | undefined): void {
  if (respond) {
    responses.get(respond)?.hold();
  }
}

export function invalidateGatewayPolicyClient(
  client: GatewayPolicyClient,
  policy: {
    reason: string;
    code: number;
    message: string;
    close?: () => void;
    revokeSource?: boolean;
  },
): void {
  client.sourceInvalidated =
    (client.sourceInvalidated ?? client.invalidated ?? false) || policy.revokeSource !== false;
  client.invalidated = true;
  client.invalidatedReason ??= policy.reason;
  if (client.sourceInvalidated) {
    const listeners = invalidationListeners.get(client);
    invalidationListeners.delete(client);
    notifyListeners(listeners ?? [], undefined);
  }
  const close = () => {
    try {
      if (policy.close) {
        policy.close();
      } else {
        client.socket.close(policy.code, policy.message);
      }
    } catch {}
  };
  const state = clients.get(client);
  if (state) {
    state.close ??= close;
  } else {
    close();
  }
}
