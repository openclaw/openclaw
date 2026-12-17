import type { GatewayPluginContract } from "../internal/plugin-contract.js";

const gatewayRegistry = new Map<string, GatewayPluginContract>();

const DEFAULT_ACCOUNT_KEY = "\0__default__";

export function registerGateway(
  accountId: string | undefined,
  gateway: GatewayPluginContract,
): void {
  gatewayRegistry.set(accountId ?? DEFAULT_ACCOUNT_KEY, gateway);
}

export function unregisterGateway(accountId?: string): void {
  gatewayRegistry.delete(accountId ?? DEFAULT_ACCOUNT_KEY);
}

export function getGateway(accountId?: string): GatewayPluginContract | undefined {
  return gatewayRegistry.get(accountId ?? DEFAULT_ACCOUNT_KEY);
}

export function clearGateways(): void {
  gatewayRegistry.clear();
}
