import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { ReplicaCell, ReplicaPool } from "./session-actor-replica.types.js";

export const sessionActorReplicaPool = resolveGlobalSingleton<ReplicaPool>(
  Symbol.for("openclaw.sessionActorReplicas"),
  () => ({
    postgresOwners: new WeakMap(),
    cells: new Map(),
    cellsBySessionKey: new Map(),
    sharedFields: new Map(),
    snapshots: 0,
    bytes: 0,
  }),
  (owner) => {
    owner.unsubscribe?.();
    owner.unsubscribe = undefined;
    for (const cell of owner.cells.values()) {
      discard(cell);
    }
    owner.postgresOwners = new WeakMap();
    owner.cells.clear();
    owner.cellsBySessionKey.clear();
    owner.snapshots = 0;
    owner.bytes = 0;
  },
);

export function discard(cell: ReplicaCell): void {
  if (cell.snapshot || cell.entry || cell.transcript) {
    sessionActorReplicaPool.snapshots -= 1;
  }
  for (const field of cell.sharedFields ?? []) {
    const retained = sessionActorReplicaPool.sharedFields.get(field)!;
    if (--retained.references === 0) {
      sessionActorReplicaPool.bytes -= retained.bytes;
      sessionActorReplicaPool.sharedFields.delete(field);
    }
  }
  cell.sharedFields = undefined;
  sessionActorReplicaPool.bytes -= cell.bytes;
  cell.transcript = undefined;
  cell.transcriptBytes = 0;
  cell.snapshot = undefined;
  cell.accountingSeed = undefined;
  cell.entry = undefined;
  cell.bytes = 0;
}

export function sampleSessionActorReplicaRetention() {
  return {
    entries: sessionActorReplicaPool.snapshots,
    estimatedBytes: sessionActorReplicaPool.bytes,
  };
}
