import {
  normalizeToolSchemaQuarantineRecord,
  runtimeToolSchemaIdentityKey,
  type ToolSchemaQuarantineRecord,
} from "../plugin-state/runtime-health-records.js";
import {
  createRuntimeHealthRecordEnvelope,
  createRuntimeHealthStore,
} from "../plugin-state/runtime-health-store.js";

type RuntimeToolSchemaQuarantine = {
  toolName: string;
  owner?: string;
  reason: string;
  failedAt: Date;
};

const quarantineStore = createRuntimeHealthStore<ToolSchemaQuarantineRecord>({
  ownerId: "core:runtime-tool-quarantine-health",
  namespace: "schema-quarantines",
  maxEntries: 128,
  ttlMs: 24 * 60 * 60 * 1_000,
  normalizeRecord: normalizeToolSchemaQuarantineRecord,
  displayKey: (record) => JSON.stringify([record.owner ?? "", record.toolName]),
  pick: "latest",
});

function recordKey(
  record: Pick<ToolSchemaQuarantineRecord, "owner" | "toolName" | "processId">,
): string {
  return JSON.stringify([record.owner ?? "", record.toolName, record.processId]);
}

export type RuntimeToolSchemaQuarantineIdentity = {
  toolName: string;
  owner?: string;
};

const submittedQuarantines = new Set<string>();

export async function recordPersistedRuntimeToolSchemaQuarantine(
  quarantine: RuntimeToolSchemaQuarantine,
): Promise<void> {
  const record: ToolSchemaQuarantineRecord = {
    toolName: quarantine.toolName,
    reason: quarantine.reason,
    ...createRuntimeHealthRecordEnvelope(quarantine.failedAt),
    ...(quarantine.owner ? { owner: quarantine.owner } : {}),
  };
  submittedQuarantines.add(runtimeToolSchemaIdentityKey(record));
  await quarantineStore.register(recordKey(record), record);
}

export async function clearRecoveredPersistedRuntimeToolSchemaQuarantines(
  listHealthyTools: () => readonly RuntimeToolSchemaQuarantineIdentity[],
): Promise<void> {
  if (submittedQuarantines.size === 0) {
    return;
  }
  const recoveredKeys = listHealthyTools()
    .map(runtimeToolSchemaIdentityKey)
    .filter((key) => submittedQuarantines.has(key));
  if (recoveredKeys.length === 0) {
    return;
  }
  const cleared = await quarantineStore.clearForProcess(process.pid, {
    kind: "tool-schema",
    keys: recoveredKeys,
  });
  if (cleared) {
    for (const key of recoveredKeys) {
      submittedQuarantines.delete(key);
    }
  }
}

export async function listPersistedRuntimeToolSchemaQuarantines(): Promise<
  RuntimeToolSchemaQuarantine[]
> {
  return (await quarantineStore.list()).map((record) => {
    const quarantine: RuntimeToolSchemaQuarantine = {
      toolName: record.toolName,
      reason: record.reason,
      failedAt: new Date(record.failedAtMs),
    };
    if (record.owner) {
      quarantine.owner = record.owner;
    }
    return quarantine;
  });
}
