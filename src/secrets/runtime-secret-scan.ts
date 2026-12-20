import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isLegacySecretRefWithoutProvider, parseSecretRef } from "../config/types.secrets.js";
import type { SecretDefaults } from "./runtime-shared.js";

export function hasPluginConfigValues(entry: unknown): boolean {
  return (
    isRecord(entry) && isRecord(entry.config) && Object.getOwnPropertyNames(entry.config).length > 0
  );
}

const CREDENTIAL_FIELD_NAMES = new Set(["apikey", "key", "token", "secret", "password"]);

function hasRecursiveSecretValue(
  value: unknown,
  defaults: SecretDefaults | undefined,
  seen: WeakSet<object>,
  includeCredentialFields = false,
): boolean {
  if (isLegacySecretRefWithoutProvider(value) || parseSecretRef(value, defaults)) {
    return true;
  }
  if (!value || typeof value !== "object") {
    return false;
  }
  if (seen.has(value)) {
    return false;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((entry) =>
      hasRecursiveSecretValue(entry, defaults, seen, includeCredentialFields),
    );
  }
  return Object.entries(value as Record<string, unknown>).some(
    ([key, entry]) =>
      (includeCredentialFields &&
        CREDENTIAL_FIELD_NAMES.has(key.toLowerCase()) &&
        entry != null &&
        entry !== "") ||
      hasRecursiveSecretValue(entry, defaults, seen, includeCredentialFields),
  );
}

export function hasSecretRefCandidate(
  value: unknown,
  defaults: SecretDefaults | undefined,
): boolean {
  return hasRecursiveSecretValue(value, defaults, new WeakSet());
}

export function hasCredentialBearingObjectValue(
  value: unknown,
  defaults: SecretDefaults | undefined,
): boolean {
  return hasRecursiveSecretValue(value, defaults, new WeakSet(), true);
}
