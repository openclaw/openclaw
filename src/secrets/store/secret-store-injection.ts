import { SecretStoreValidationError } from "./secret-store-validation-error.js";
import type { SecretStoreInjection } from "./secret-store.types.js";

export const SECRET_STORE_DEFAULT_INJECTION: SecretStoreInjection = "on-request";

export function parseSecretStoreInjection(raw: string | null | undefined): SecretStoreInjection {
  return raw === undefined || raw === null || raw === "always" ? "always" : "on-request";
}

export function assertSecretStoreInjection(value: string): SecretStoreInjection {
  if (value === "always" || value === "on-request") {
    return value;
  }
  throw new SecretStoreValidationError(
    "SECRET_STORE_INVALID_INJECTION",
    `Invalid injection "${value}"; use "always" or "on-request".`,
  );
}
