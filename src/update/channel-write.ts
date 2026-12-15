import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const stagingChannel = resolveGlobalSingleton(
  Symbol.for("openclaw.stagingUpdateChannel"),
  () => new AsyncLocalStorage<true>(),
);

export function withStagedUpdateChannelWrite<T>(operation: () => T): T {
  return stagingChannel.run(true, operation);
}

export function isStagingUpdateChannel(): boolean {
  return stagingChannel.getStore() === true;
}
