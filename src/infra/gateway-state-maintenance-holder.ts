import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { StateDatabaseOfflineMaintenanceError } from "./gateway-state-owner-errors.js";

// The error constructor is SDK-reachable. Keep the native owner's observation private
// across module copies; only the state worker codec transfers it between isolates.
const localHolders = resolveGlobalSingleton(
  Symbol.for("openclaw.localStateMaintenanceHolders"),
  () => new WeakMap<Error, number>(),
);

export function createOfflineMaintenanceError(
  databasePath: string,
  message: string,
  pid: unknown,
  local: unknown,
) {
  const error = new StateDatabaseOfflineMaintenanceError(databasePath, message);
  if (local === true && typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0) {
    localHolders.set(error, pid);
  }
  return error;
}

export function readLocalMaintenancePid(error: Error): number | undefined {
  return localHolders.get(error);
}
