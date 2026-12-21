import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { LockPayload } from "./gateway-lock-payload.js";
import { StateDatabaseOfflineMaintenanceError } from "./gateway-state-owner-errors.js";

// The error constructor is SDK-reachable. Keep the native owner's observation private
// across module copies; only the state worker codec transfers it between isolates.
const localHolders = resolveGlobalSingleton(
  Symbol.for("openclaw.localStateMaintenanceHolders"),
  () => new WeakMap<Error, number>(),
);

type Observation = Pick<LockPayload, "ownerId" | "role" | "createdAt" | "startTime">;
const observations = new WeakMap<Error, Observation>();
const doctorResources = new WeakMap<object, boolean>();

export function createOfflineMaintenanceError(
  databasePath: string,
  message: string,
  pid: unknown,
  local: unknown,
  observation?: Observation,
) {
  const error = new StateDatabaseOfflineMaintenanceError(databasePath, message);
  if (local === true && typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0) {
    localHolders.set(error, pid);
  }
  if (observation) {
    const { ownerId, role, createdAt, startTime } = observation;
    observations.set(error, { ownerId, role, createdAt, startTime });
  }
  return error;
}

export function readLocalMaintenancePid(error: Error): number | undefined {
  return localHolders.get(error);
}

export function noteDoctorResources(error: unknown, present: boolean) {
  if (error !== null && typeof error === "object") {
    doctorResources.set(error, present);
  }
}

export function describeMaintenancePair(
  original: unknown,
  recheck: unknown,
  servicePid?: number,
): string {
  try {
    if (
      !(original instanceof StateDatabaseOfflineMaintenanceError) ||
      !(recheck instanceof StateDatabaseOfflineMaintenanceError)
    ) {
      return "";
    }
    const role = (fact?: Observation) =>
      fact?.role === "sqlite-maintenance"
        ? "sqlite"
        : fact?.role === "skill-workshop-apply"
          ? "other"
          : "unknown";
    const resources = (error: Error) =>
      !doctorResources.has(error) ? "unknown" : doctorResources.get(error) ? "present" : "absent";
    const relation = (pid?: number) =>
      !pid || !servicePid || !Number.isSafeInteger(servicePid) || servicePid < 1
        ? "unknown"
        : pid === servicePid
          ? "same-pid"
          : "different-pid";
    const a = observations.get(original);
    const b = observations.get(recheck);
    const first = readLocalMaintenancePid(original);
    const second = readLocalMaintenancePid(recheck);
    let lease = "unknown";
    if (
      original !== recheck &&
      first &&
      second &&
      a?.ownerId &&
      b?.ownerId &&
      original.databasePath === recheck.databasePath
    ) {
      if (a.ownerId !== b.ownerId) {
        lease = "changed";
      } else if (
        first === second &&
        a.role === b.role &&
        a.createdAt === b.createdAt &&
        a.startTime === b.startTime
      ) {
        lease = "same";
      }
    }
    return `, holder=${role(a)}/${role(b)}, service=${relation(first)}/${relation(second)}, lease=${lease}, resources=${resources(original)}/${resources(recheck)}`;
  } catch {
    return "";
  }
}
