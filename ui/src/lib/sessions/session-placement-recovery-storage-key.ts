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
