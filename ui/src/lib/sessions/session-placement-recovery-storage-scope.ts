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

export function listSessionPlacementRecoveryStorageKeys(
  gatewayUrl: string,
  recoveryScope: string,
): string[] {
  try {
    const storage = globalThis.sessionStorage;
    const prefixes = [false, true].map((required) =>
      sessionPlacementRecoveryScopeStoragePrefix(gatewayUrl, recoveryScope, required),
    );
    const keys: string[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key && prefixes.some((prefix) => key.startsWith(prefix))) {
        keys.push(key);
      }
    }
    return keys.toSorted();
  } catch {
    return [];
  }
}
