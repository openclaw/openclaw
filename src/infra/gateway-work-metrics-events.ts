import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";

export type GatewayWorkMetricsChange = Iterable<string> | { runId: string } | undefined;

const listeners = resolveGlobalSingleton(
  Symbol.for("openclaw.gatewayWorkMetricsListeners"),
  () => new Set<(change: GatewayWorkMetricsChange) => void>(),
  (value) => value.clear(),
);

export function onGatewayWorkMetricsChanged(
  listener: (change: GatewayWorkMetricsChange) => void,
): () => void {
  return registerListener(listeners, listener);
}

/** Work owners can identify the changed run or its exact session aliases. */
export function notifyGatewayWorkMetricsChanged(change?: GatewayWorkMetricsChange): void {
  notifyListeners(listeners, change);
}
