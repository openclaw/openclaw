import { AsyncContext } from "../../shared/async-context.js";
import type { SpawnBrokerHost } from "./host-contract.js";

const context = new AsyncContext<SpawnBrokerHost | null>(Symbol("spawnBroker"));

export const gatewaySpawnBrokerState: {
  host?: SpawnBrokerHost;
  startupDisabled: boolean;
} = { startupDisabled: false };

export function runWithSpawnBroker<T>(host: SpawnBrokerHost | undefined, run: () => T): T {
  return context.run(host ?? null, run);
}

export function getSpawnBroker(): SpawnBrokerHost | undefined {
  const scoped = context.getStore();
  return gatewaySpawnBrokerState.startupDisabled || scoped === null
    ? undefined
    : (scoped ?? gatewaySpawnBrokerState.host);
}
