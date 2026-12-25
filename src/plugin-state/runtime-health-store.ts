import { randomUUID } from "node:crypto";
import { getProcessStartTime } from "../shared/pid-alive.js";
import { createCorePluginStateKeyedStore } from "./plugin-state-store.js";
import { clearRuntimeHealthInWorker } from "./plugin-state-worker-client.js";
import {
  hasValidRuntimeHealthEnvelope,
  type RuntimeHealthClearSelection,
  type RuntimeHealthRecordEnvelope,
} from "./runtime-health-records.js";

const currentProcessToken = randomUUID();

type RuntimeHealthStoreOptions<T extends RuntimeHealthRecordEnvelope> = {
  ownerId: `core:${string}`;
  namespace: string;
  maxEntries: number;
  ttlMs?: number;
  normalizeRecord: (value: Record<string, unknown> & RuntimeHealthRecordEnvelope) => T | undefined;
  displayKey: (record: T) => string;
  pick: "earliest" | "latest";
};

export function createRuntimeHealthRecordEnvelope(failedAt: Date): RuntimeHealthRecordEnvelope {
  return {
    processId: process.pid,
    processToken: currentProcessToken,
    processStartTime: getProcessStartTime(process.pid),
    failedAtMs: failedAt.getTime(),
  };
}

function processLooksLive(record: RuntimeHealthRecordEnvelope): boolean {
  if (record.processId === process.pid) {
    return record.processToken === currentProcessToken;
  }
  const currentStartTime = getProcessStartTime(record.processId);
  return currentStartTime !== null && currentStartTime === record.processStartTime;
}

export function createRuntimeHealthStore<T extends RuntimeHealthRecordEnvelope>(
  options: RuntimeHealthStoreOptions<T>,
) {
  const storeOptions = () => ({
    ownerId: options.ownerId,
    namespace: options.namespace,
    maxEntries: options.maxEntries,
    ...(options.ttlMs != null ? { defaultTtlMs: options.ttlMs } : {}),
  });

  const normalize = (value: unknown): T | undefined =>
    hasValidRuntimeHealthEnvelope(value) ? options.normalizeRecord(value) : undefined;

  return {
    async register(key: string, record: T, assertCurrent?: () => void) {
      await createCorePluginStateKeyedStore<T>(storeOptions()).register(key, record, {
        assertCurrent,
      });
    },
    async list() {
      try {
        const byGroup = new Map<string, T>();
        for (const entry of await createCorePluginStateKeyedStore<T>(storeOptions()).entries()) {
          const record = normalize(entry.value);
          if (!record || !processLooksLive(record)) {
            continue;
          }
          const groupKey = options.displayKey(record);
          const existing = byGroup.get(groupKey);
          const wins =
            !existing ||
            (options.pick === "latest"
              ? record.failedAtMs > existing.failedAtMs
              : record.failedAtMs < existing.failedAtMs);
          if (wins) {
            byGroup.set(groupKey, record);
          }
        }
        return [...byGroup.values()];
      } catch {
        console.warn(
          `[runtime-health] Persisted quarantine inventory is unavailable for ${options.namespace}; health warnings may be incomplete. Run openclaw doctor to inspect state storage.`,
        );
        return [];
      }
    },
    async clearForProcess(
      processId: number,
      selection: RuntimeHealthClearSelection,
      assertCurrent?: () => void,
    ) {
      try {
        await clearRuntimeHealthInWorker({
          pluginId: options.ownerId,
          namespace: options.namespace,
          processId,
          selection:
            selection.kind === "tool-schema"
              ? { ...selection, keys: [...selection.keys] }
              : { ...selection },
          assertCurrent,
        });
        return true;
      } catch {
        return false;
      }
    },
  };
}
