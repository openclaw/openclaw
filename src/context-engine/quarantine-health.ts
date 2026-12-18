import {
  normalizeContextEngineQuarantineRecord,
  type ContextEngineQuarantineRecord,
} from "../plugin-state/runtime-health-records.js";
import {
  createRuntimeHealthRecordEnvelope,
  createRuntimeHealthStore,
} from "../plugin-state/runtime-health-store.js";

type PersistedContextEngineRuntimeQuarantine = {
  engineId: string;
  owner?: string;
  operation: string;
  reason: string;
  failedAt: Date;
};

const storeOptions = {
  ownerId: "core:context-engine-quarantine-health" as const,
  namespace: "runtime-quarantines",
  maxEntries: 64,
};

const quarantineStore = createRuntimeHealthStore<ContextEngineQuarantineRecord>({
  ...storeOptions,
  normalizeRecord: normalizeContextEngineQuarantineRecord,
  displayKey: (record) => record.engineId,
  pick: "earliest",
});

export async function recordPersistedContextEngineQuarantine(
  quarantine: PersistedContextEngineRuntimeQuarantine,
  assertCurrent?: () => void,
): Promise<void> {
  const record: ContextEngineQuarantineRecord = {
    engineId: quarantine.engineId,
    operation: quarantine.operation,
    reason: quarantine.reason,
    ...createRuntimeHealthRecordEnvelope(quarantine.failedAt),
    ...(quarantine.owner ? { owner: quarantine.owner } : {}),
  };
  await quarantineStore.register(
    JSON.stringify([record.engineId, record.processId]),
    record,
    assertCurrent,
  );
}
export async function listPersistedContextEngineQuarantines(): Promise<
  PersistedContextEngineRuntimeQuarantine[]
> {
  return (await quarantineStore.list()).map(
    ({ engineId, operation, reason, owner, failedAtMs }) => {
      const quarantine: PersistedContextEngineRuntimeQuarantine = {
        engineId,
        operation,
        reason,
        failedAt: new Date(failedAtMs),
      };
      if (owner) {
        quarantine.owner = owner;
      }
      return quarantine;
    },
  );
}

export async function clearPersistedContextEngineQuarantineForProcess(
  engineId: string | undefined,
  processId: number,
  assertCurrent?: () => void,
): Promise<void> {
  await quarantineStore.clearForProcess(
    processId,
    { kind: "context-engine", engineId },
    assertCurrent,
  );
}
