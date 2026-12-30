import { getSafeLocalStorage } from "../../local-storage.ts";

const RECOVERY_STORAGE_PREFIX = "openclaw.new-session.session-placement-recovery.v1:";
const REQUIRED_RECOVERY_STORAGE_PREFIX = "openclaw.new-session.required-placement-recovery.v1:";

export function sessionPlacementRecoveryScopeStoragePrefix(
  gatewayUrl: string,
  recoveryScope: string,
  required = false,
): string {
  const prefix = required ? REQUIRED_RECOVERY_STORAGE_PREFIX : RECOVERY_STORAGE_PREFIX;
  return `${prefix}${gatewayUrl.length}:${gatewayUrl}:${recoveryScope.length}:${recoveryScope}:`;
}

const RESUME_WITHOUT_ASKING_MS = 60 * 60 * 1_000;
const ownedRows = new Set<string>();

export function isOldSessionPlacementStart(savedAt = Infinity): boolean {
  return Date.now() - savedAt > RESUME_WITHOUT_ASKING_MS;
}

export function sessionPlacementRowWaitsForClick(row: string): boolean {
  const savedAt = /"savedAt":(\d+)/.exec(row)?.[1];
  return (
    row.includes('"phase":"paused"') || isOldSessionPlacementStart(Number(savedAt ?? Infinity))
  );
}

function sharedStorage(): Storage | null {
  return globalThis.navigator?.locks ? getSafeLocalStorage() : null;
}

function storageKeys(storage: Storage | null): string[] {
  const keys = Array.from({ length: storage?.length ?? 0 }, (_, index) => storage?.key(index));
  return keys.filter((key) => typeof key === "string");
}

function matchesScope(key: string, gatewayUrl: string, recoveryScope: string): boolean {
  return [false, true].some((required) =>
    key.startsWith(sessionPlacementRecoveryScopeStoragePrefix(gatewayUrl, recoveryScope, required)),
  );
}

function holdRowUntilTabCloses(key: string, wanted = () => true): Promise<void> {
  return new Promise((settle) => {
    navigator.locks
      .request(`openclaw.session-placement:${key}`, { ifAvailable: true }, (lock) => {
        const held = lock && wanted();
        if (held) {
          ownedRows.add(key);
        }
        settle();
        return held ? new Promise<void>(() => {}) : undefined;
      })
      .catch(() => settle());
  });
}

export const sessionPlacementRecoveryStorage = {
  getItem(key: string): string | null {
    return (
      globalThis.sessionStorage.getItem(key) ??
      (ownedRows.has(key) ? (sharedStorage()?.getItem(key) ?? null) : null)
    );
  },
  setItem(key: string, value: string): void {
    const shared = sharedStorage();
    if (shared) {
      try {
        if (!ownedRows.has(key)) {
          ownedRows.add(key);
          void holdRowUntilTabCloses(key);
        }
        shared.setItem(key, value);
        globalThis.sessionStorage.removeItem(key);
        return;
      } catch {}
    }
    globalThis.sessionStorage.setItem(key, value);
    shared?.removeItem(key);
  },
  removeItem(key: string): void {
    globalThis.sessionStorage.removeItem(key);
    if (ownedRows.has(key)) {
      sharedStorage()?.removeItem(key);
    }
  },
};

export function listSharedSessionPlacementRecoveryKeys(
  gatewayUrl: string,
  recoveryScope: string,
): string[] {
  return storageKeys(sharedStorage()).filter(
    (key) => !ownedRows.has(key) && matchesScope(key, gatewayUrl, recoveryScope),
  );
}

export async function claimSessionPlacementRecoveries(
  gatewayUrl: string,
  recoveryScope: string,
  wants: (key: string, row: string, creating: boolean) => boolean,
): Promise<boolean> {
  let claimed = false;
  for (const key of listSharedSessionPlacementRecoveryKeys(gatewayUrl, recoveryScope)) {
    const wanted = () => {
      const row = sharedStorage()?.getItem(key) ?? "";
      return wants(key, row, row.includes('"phase":"creating"'));
    };
    if (wanted()) {
      await holdRowUntilTabCloses(key, wanted);
      claimed ||= ownedRows.has(key);
    }
  }
  return claimed;
}

export function forgetSessionPlacementRecoveries(gatewayUrl: string, recoveryScope = ""): void {
  for (const storage of [sharedStorage(), globalThis.sessionStorage]) {
    for (const key of storageKeys(storage)) {
      if (matchesScope(key, gatewayUrl, recoveryScope)) {
        storage?.removeItem(key);
      }
    }
  }
}

export function listSessionPlacementRecoveryStorageKeys(
  gatewayUrl: string,
  recoveryScope: string,
): string[] {
  try {
    const saved = (key: string) => sessionPlacementRecoveryStorage.getItem(key) !== null;
    return [...new Set([...storageKeys(globalThis.sessionStorage), ...ownedRows])]
      .filter((key) => matchesScope(key, gatewayUrl, recoveryScope) && saved(key))
      .toSorted();
  } catch {
    return [];
  }
}
