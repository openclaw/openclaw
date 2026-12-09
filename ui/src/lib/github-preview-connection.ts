import type { GatewayBrowserClient } from "../api/gateway.ts";

const listeners = new WeakMap<GatewayBrowserClient, Set<() => void>>();

export function subscribeGitHubPreviewConnectionChanges(
  client: GatewayBrowserClient,
  listener: () => void,
): () => void {
  let subscriptions = listeners.get(client);
  if (!subscriptions) {
    subscriptions = new Set();
    listeners.set(client, subscriptions);
  }
  subscriptions.add(listener);
  return () => subscriptions.delete(listener);
}

export function notifyGitHubPreviewConnectionChanged(client: GatewayBrowserClient): void {
  listeners.get(client)?.forEach((listener) => listener());
}
