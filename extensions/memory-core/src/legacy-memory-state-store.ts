import { asNullableRecord, readNonBlankString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type {
  ShortTermPhaseSignalEntry,
  ShortTermPhaseSignalStore,
  ShortTermStoreMeta,
} from "./legacy-memory-state-types.js";
import {
  SHORT_TERM_META_NAMESPACE,
  SHORT_TERM_PHASE_SIGNAL_NAMESPACE,
  readMemoryCoreWorkspaceEntries,
  writeMemoryCoreWorkspaceEntries,
  writeMemoryCoreWorkspaceEntry,
} from "./memory-core-state.js";
async function readShortTermStore(workspaceDir: string, nowIso: string) {
  const [entryRows, metaRows] = await Promise.all([
    readMemoryCoreWorkspaceEntries<unknown>({
      namespace: SHORT_TERM_PHASE_SIGNAL_NAMESPACE,
      workspaceDir,
    }),
    readMemoryCoreWorkspaceEntries<ShortTermStoreMeta>({
      namespace: SHORT_TERM_META_NAMESPACE,
      workspaceDir,
    }),
  ]);
  return {
    version: 1,
    updatedAt: metaRows.find((entry) => entry.key === "phase")?.value?.updatedAt ?? nowIso,
    entries: Object.fromEntries(entryRows.map((entry) => [entry.key, entry.value])),
  };
}

async function writeShortTermStore(
  workspaceDir: string,
  store: ShortTermPhaseSignalStore,
): Promise<void> {
  // Settle row mutations before metadata can fail and release the caller's
  // workspace lock; an unfinished replacement could delete a later writer's rows.
  await writeMemoryCoreWorkspaceEntries({
    namespace: SHORT_TERM_PHASE_SIGNAL_NAMESPACE,
    workspaceDir,
    entries: Object.entries(store.entries).map(([key, value]) => ({ key, value })),
  });
  await writeMemoryCoreWorkspaceEntry({
    namespace: SHORT_TERM_META_NAMESPACE,
    workspaceDir,
    key: "phase",
    value: { updatedAt: store.updatedAt },
  });
}

function toFiniteNonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

export async function readPhaseSignalStore(
  workspaceDir: string,
  nowIso: string,
): Promise<ShortTermPhaseSignalStore> {
  const record = await readShortTermStore(workspaceDir, nowIso);
  const entries: Record<string, ShortTermPhaseSignalEntry> = {};
  for (const [mapKey, value] of Object.entries(record.entries)) {
    const entry = asNullableRecord(value);
    if (!entry) {
      continue;
    }
    const key = readNonBlankString(entry.key) ?? mapKey;
    const lightHits = toFiniteNonNegativeInt(entry.lightHits);
    const remHits = toFiniteNonNegativeInt(entry.remHits);
    if (lightHits === 0 && remHits === 0) {
      continue;
    }
    const lastLightAt = readNonBlankString(entry.lastLightAt);
    const lastRemAt = readNonBlankString(entry.lastRemAt);
    const lastRemConsideredAt = readNonBlankString(entry.lastRemConsideredAt);
    entries[key] = {
      key,
      lightHits,
      remHits,
      ...(lastLightAt ? { lastLightAt } : {}),
      ...(lastRemAt ? { lastRemAt } : {}),
      ...(lastRemConsideredAt ? { lastRemConsideredAt } : {}),
    };
  }
  return {
    version: 1,
    updatedAt: readNonBlankString(record.updatedAt) ?? nowIso,
    entries,
  };
}

export async function writePhaseSignalStore(
  workspaceDir: string,
  store: ShortTermPhaseSignalStore,
): Promise<void> {
  await writeShortTermStore(workspaceDir, store);
}
