import {
  prefValuesEqual,
  clearSidebarEntriesMetadata,
  SYNCED_PREF_KEYS,
  SYNCED_PREFS,
  type ServerUiPrefs,
  type SyncedPrefKey,
} from "./server-prefs-state.ts";
import type { UiSettings } from "./settings-contract.ts";

type UiPrefIntent = "write" | "server" | "device-local";
let requestedUiPrefIntents: Partial<Record<SyncedPrefKey, UiPrefIntent>> = {};

export function requestServerUiPrefIntent(key: SyncedPrefKey, intent: UiPrefIntent): void {
  const previous = requestedUiPrefIntents[key];
  if (previous !== "device-local" && (previous !== "server" || intent === "device-local")) {
    requestedUiPrefIntents[key] = intent;
  }
}

export function resetServerUiPrefIntent(): void {
  requestedUiPrefIntents = {};
}

export function changedServerUiPrefs(previous: UiSettings, next: UiSettings): ServerUiPrefs | null {
  const prefs: ServerUiPrefs = {};
  for (const key of SYNCED_PREF_KEYS) {
    const intent = requestedUiPrefIntents[key];
    delete requestedUiPrefIntents[key];
    if (intent === "device-local") {
      continue;
    }
    if (intent === "server") {
      prefs[key] = null;
      continue;
    }
    const specification = SYNCED_PREFS[key];
    const previousValue = specification.local(previous);
    const nextValue = specification.local(next);
    if (intent !== "write" && prefValuesEqual(previousValue, nextValue)) {
      continue;
    }
    if (nextValue === undefined) {
      if (specification.write) {
        prefs[key] = null;
      }
      continue;
    }
    // SAFETY: SYNCED_PREFS[key].local returns the value type owned by this exact key.
    (prefs as Record<string, unknown>)[key] = nextValue;
  }
  if (prefs.sidebarEntries !== undefined) {
    prefs.sidebarEntriesBase = [...previous.sidebarEntries];
  }
  return Object.keys(prefs).length > 0 ? prefs : null;
}
export function prefIntentMatches(left: ServerUiPrefs, right: ServerUiPrefs, key: string): boolean {
  return (
    prefValuesEqual(left[key], right[key]) &&
    (key !== "sidebarEntries" ||
      (prefValuesEqual(left.sidebarEntriesBase, right.sidebarEntriesBase) &&
        left.sidebarEntriesOrder === right.sidebarEntriesOrder))
  );
}

export function foldSidebarEntriesBase(
  base: readonly string[],
  previous: readonly string[],
  next: readonly string[],
): string[] {
  const baseEntries = new Set(base);
  const previousEntries = new Set(previous);
  const nextEntries = new Set(next);
  return [
    ...base.filter((entry) => previousEntries.has(entry) || !nextEntries.has(entry)),
    ...previous.filter((entry) => !nextEntries.has(entry) && !baseEntries.has(entry)),
  ];
}

export function hasSidebarOrderIntent(prefs: ServerUiPrefs): boolean {
  if (prefs.sidebarEntriesOrder === true) {
    return true;
  }
  if (!prefs.sidebarEntries?.length || !prefs.sidebarEntriesBase?.length) {
    return false;
  }
  const firstPosition = new Map<string, number>();
  prefs.sidebarEntriesBase.forEach((entry, index) => {
    if (!firstPosition.has(entry)) {
      firstPosition.set(entry, index);
    }
  });
  let previous = -1;
  for (const entry of prefs.sidebarEntries) {
    const position = firstPosition.get(entry);
    if (position === undefined) {
      continue;
    }
    if (position < previous) {
      return true;
    }
    previous = position;
  }
  return false;
}

export function mergePendingUiPrefs(
  pending: ServerUiPrefs | null,
  next: ServerUiPrefs,
): ServerUiPrefs {
  const merged = { ...pending, ...next };
  if (next.sidebarEntries) {
    merged.sidebarEntriesOrder = next.sidebarEntriesOrder;
  }
  if (
    next.sidebarEntries &&
    pending?.sidebarEntries &&
    pending.sidebarEntriesBase &&
    prefValuesEqual(next.sidebarEntriesBase, pending.sidebarEntries)
  ) {
    merged.sidebarEntriesBase = foldSidebarEntriesBase(
      pending.sidebarEntriesBase,
      pending.sidebarEntries,
      next.sidebarEntries,
    );
    merged.sidebarEntriesOrder =
      hasSidebarOrderIntent(pending) || hasSidebarOrderIntent(next) || undefined;
  }
  if (!merged.sidebarEntries) {
    clearSidebarEntriesMetadata(merged);
  }
  return merged;
}

export function pendingUiPrefKeys(prefs: ServerUiPrefs): string[] {
  return Object.keys(prefs).filter(
    (key) => !["sidebarEntriesBase", "sidebarEntriesOrder", "navigationConfirmation"].includes(key),
  );
}
