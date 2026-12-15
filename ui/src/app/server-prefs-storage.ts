import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import {
  SYNCED_PREFS,
  clearSidebarEntriesMetadata,
  type ServerUiPrefs,
  type SyncedPrefKey,
} from "./server-prefs-state.ts";

export const LAST_SEEN_KEY = "openclaw.control.serverPrefs.v1";
export const PENDING_KEY = "openclaw.control.serverPrefs.pending.v1";
const RETAINED_LOCAL_KEY = "openclaw.control.serverPrefs.retained-local.v1";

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

export function readStorageState(
  root: string,
  scope: string,
): { available: boolean; value: string | null } {
  try {
    const storage = globalThis.localStorage;
    if (!storage) {
      return { available: false, value: null };
    }
    return { available: true, value: storage.getItem(`${root}:${scope}`) };
  } catch {
    return { available: false, value: null };
  }
}

export function readStorage(root: string, scope: string): string | null {
  return readStorageState(root, scope).value;
}

export function writeStorage(root: string, scope: string, value: string | null): boolean {
  try {
    const storage = globalThis.localStorage;
    if (!storage) {
      return false;
    }
    const key = `${root}:${scope}`;
    if (value === null) {
      storage.removeItem(key);
    } else {
      storage.setItem(key, value);
    }
    return true;
  } catch {
    return false;
  }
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

export type RetainedLocalPref = {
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
