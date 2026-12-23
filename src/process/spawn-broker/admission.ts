import { AsyncLocalStorage } from "node:async_hooks";
import type { BrokerAdmission } from "./protocol.js";

type HostAdmission = BrokerAdmission | "retained";
const admission = new AsyncLocalStorage<HostAdmission>();

export function runWithSpawnBrokerAdmission<T>(value: HostAdmission, run: () => T): T {
  return admission.run(value, run);
}

export function getSpawnBrokerAdmission(): HostAdmission {
  return admission.getStore() ?? "command";
}
