import { AsyncLocalStorage } from "node:async_hooks";
import type { BrokerAdmission } from "./protocol.js";

const admission = new AsyncLocalStorage<BrokerAdmission>();

export function runWithSpawnBrokerAdmission<T>(value: BrokerAdmission, run: () => T): T {
  return admission.run(value, run);
}

export function getSpawnBrokerAdmission(): BrokerAdmission {
  return admission.getStore() ?? "command";
}
