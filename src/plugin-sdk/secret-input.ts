import { z } from "zod";
import "../config/types.secrets.js";
import "../secrets/ref-contract.js";
import "../utils/normalize-secret-input.js";
import { buildSecretInputSchema, registerSensitiveConfigSchema } from "./secret-input-schema.js";
export {
  hasConfiguredSecretInput,
  isSecretRef,
  coerceSecretRef,
  resolveSecretInputString,
  normalizeResolvedSecretInputString,
  normalizeSecretInputString,
  type SecretInput,
  type SecretInputStringResolution,
  type SecretInputStringResolutionMode,
} from "../config/types.secrets.js";
export { isBuiltInDefaultSecretProviderRef, isValidSecretRef } from "../secrets/ref-contract.js";
export { normalizeSecretInput } from "../utils/normalize-secret-input.js";

export {
  readProviderEnvValue,
  resolveNonEnvSecretRefApiKeyMarker,
} from "../secrets/provider-credential-values.js";

export { buildSecretInputSchema, registerSensitiveConfigSchema };

export function buildOptionalSecretInputSchema() {
  return buildSecretInputSchema().optional();
}

export function buildSecretInputArraySchema() {
  return z.array(buildSecretInputSchema());
}
