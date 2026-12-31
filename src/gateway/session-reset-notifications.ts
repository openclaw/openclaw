import { resolveGlobalSet } from "../shared/global-singleton.js";

type GatewaySessionResetListener = (sessionKey: string, agentId?: string) => void;

const listeners = resolveGlobalSet<GatewaySessionResetListener>(
  Symbol.for("openclaw.gatewaySessionResetListeners"),
  "close-and-restart",
);

export function onGatewaySessionReset(listener: GatewaySessionResetListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifyGatewaySessionReset(sessionKey: string, agentId?: string): void {
  for (const listener of listeners) {
    try {
      listener(sessionKey, agentId);
    } catch {}
  }
}
