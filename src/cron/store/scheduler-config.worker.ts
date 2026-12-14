import type { CronSchedulerSnapshot } from "./scheduler-actor.types.js";

const snapshots = new Map<string, CronSchedulerSnapshot>();

export function installCronSchedulerSnapshot(
  storeKey: string,
  snapshot: CronSchedulerSnapshot,
  databasePath: string,
): CronSchedulerSnapshot {
  snapshots.set(JSON.stringify([databasePath, storeKey]), snapshot);
  return snapshot;
}

export function getCronSchedulerSnapshot(
  storeKey: string,
  databasePath: string,
): CronSchedulerSnapshot | undefined {
  return snapshots.get(JSON.stringify([databasePath, storeKey]));
}

export function removeCronSchedulerSnapshot(storeKey: string, databasePath: string): void {
  snapshots.delete(JSON.stringify([databasePath, storeKey]));
}
