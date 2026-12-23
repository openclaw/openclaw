import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

const SENSITIVE_MODEL_PROVIDER_HEADER_NAME_FRAGMENTS = [
  "authorization",
  "cookie",
  "api-key",
  "apikey",
  "subscription-key",
  "token",
  "secret",
  "password",
  "credential",
];

export function isLikelySensitiveModelProviderHeaderName(value: string): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(value);
  return SENSITIVE_MODEL_PROVIDER_HEADER_NAME_FRAGMENTS.some((fragment) =>
    normalized.includes(fragment),
  );
}
