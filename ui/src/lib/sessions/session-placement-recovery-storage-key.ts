import { areStoredUiSessionKeysEquivalent } from "./session-key.ts";
import { sessionPlacementRecoveryScopeStoragePrefix } from "./session-placement-recovery-storage-scope.ts";

export function sessionPlacementRecoveryExactStorageKey(
  gatewayUrl: string,
  recoveryScope: string,
  sessionKey: string,
  required = false,
): string {
  return `${sessionPlacementRecoveryScopeStoragePrefix(gatewayUrl, recoveryScope, required)}${sessionKey.length}:${sessionKey}`;
}

export function sessionPlacementRecoveryExactStorageKeys(
  gatewayUrl: string,
  recoveryScope: string,
  sessionKey: string,
): string[] {
  return [true, false].map((required) =>
    sessionPlacementRecoveryExactStorageKey(gatewayUrl, recoveryScope, sessionKey, required),
  );
}

export function sessionPlacementRecoveryStoredKeyMatches(
  storageKey: string,
  gatewayUrl: string,
  recoveryScope: string,
  sessionKey: string,
): boolean {
  return [false, true].some((required) => {
    const prefix = sessionPlacementRecoveryScopeStoragePrefix(gatewayUrl, recoveryScope, required);
    if (!storageKey.startsWith(prefix)) {
      return false;
    }
    const framed = storageKey.slice(prefix.length);
    const separator = framed.indexOf(":");
    const key = framed.slice(separator + 1);
    return (
      separator > 0 &&
      String(key.length) === framed.slice(0, separator) &&
      areStoredUiSessionKeysEquivalent(key, sessionKey)
    );
  });
}
