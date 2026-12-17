import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import {
  SYNCED_PREFS,
  clearSidebarEntriesMetadata,
  type ServerUiPrefs,
  type SyncedPrefKey,
} from "./server-prefs-state.ts";
import {
  RETAINED_LOCAL_KEY,
  readStorage,
  readStorageState,
  writeStorage,
} from "./server-prefs-storage-access.ts";
export {
  LAST_SEEN_KEY,
  PENDING_KEY,
  readStorage,
  readStorageState,
  writeStorage,
} from "./server-prefs-storage-access.ts";

const navigationStorageKeys = {
  sidebarEntries: "railShortcuts",
  sidebarEntriesBase: "railShortcutsBase",
  sidebarEntriesOrder: "railShortcutsOrder",
} as const;

export function serializeStoredPrefs(prefs: ServerUiPrefs): string {
  const stored: Record<string, unknown> = { ...prefs };
  for (const [key, storageKey] of Object.entries(navigationStorageKeys)) {
    delete stored[key];
    if (Object.hasOwn(prefs, key)) {
      stored[storageKey] = prefs[key];
    }
  }
  return JSON.stringify(stored);
}

export function parseStoredPrefs(raw: string | null): ServerUiPrefs | null {
  const prefs = asRecord(safeParseJson(raw ?? "null"));
  if (prefs) {
    delete prefs.personalSessionGroups;
    for (const [key, storageKey] of Object.entries(navigationStorageKeys)) {
      delete prefs[key];
      if (Object.hasOwn(prefs, storageKey)) {
        prefs[key] = prefs[storageKey];
        delete prefs[storageKey];
      }
    }
  }
  if (prefs && !Array.isArray(prefs.sidebarEntries)) {
    clearSidebarEntriesMetadata(prefs);
  }
  if (prefs && prefs.sidebarEntriesOrder !== true) {
    delete prefs.sidebarEntriesOrder;
  }
  // SAFETY: consumers re-validate per key against SYNCED_PREFS extractors.
  return prefs && Object.keys(prefs).length ? (prefs as ServerUiPrefs) : null;
}

export function readStoredPrefs(
  root: string,
  scope: string,
): { available: boolean; prefs: ServerUiPrefs | null } {
  const stored = readStorageState(root, scope);
  return {
    available: stored.available,
    prefs: parseStoredPrefs(stored.value),
  };
}

type RetainedLocalPref = {
  state: "pending" | "confirmed";
  value?: unknown;
};

export function readRetainedLocalPrefs(scope: string): Map<SyncedPrefKey, RetainedLocalPref> {
  const stored = parseStoredPrefs(readStorage(RETAINED_LOCAL_KEY, scope));
  if (!stored) {
    return new Map();
  }
  const keys = Object.keys(stored).filter((key) => Object.hasOwn(SYNCED_PREFS, key));
  return new Map(
    // SAFETY: filtered against SYNCED_PREFS, so every key is a SyncedPrefKey.
    (keys as SyncedPrefKey[]).map((key) => {
      const entry = asRecord(stored[key]);
      const value = entry?.value === null ? null : SYNCED_PREFS[key].extract(entry?.value);
      return [
        key,
        {
          state: entry?.state === "confirmed" ? "confirmed" : "pending",
          ...(value !== undefined ? { value } : {}),
        },
      ];
    }),
  );
}

export function writeRetainedLocalPrefs(
  scope: string,
  prefs: ReadonlyMap<SyncedPrefKey, RetainedLocalPref>,
): void {
  writeStorage(
    RETAINED_LOCAL_KEY,
    scope,
    prefs.size ? serializeStoredPrefs(Object.fromEntries(prefs)) : null,
  );
}
