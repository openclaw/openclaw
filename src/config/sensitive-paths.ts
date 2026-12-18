import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

const TOKEN_COUNT_FIELDS = [
  "maxtokens",
  "maxoutputtokens",
  "maxinputtokens",
  "maxcompletiontokens",
  "contexttokens",
  "totaltokens",
  "tokencount",
  "tokenlimit",
  "tokenbudget",
] as const;

const SENSITIVE_KEY_WHITELIST_SUFFIXES = [...TOKEN_COUNT_FIELDS, "passwordfile"];

export function isConfigTokenCountField(key: string): boolean {
  const lowerKey = normalizeLowercaseStringOrEmpty(key);
  return TOKEN_COUNT_FIELDS.some((field) => field === lowerKey);
}

const SENSITIVE_PATTERNS = [
  /token$/i,
  /password/i,
  /secret/i,
  /api.?key/i,
  /encrypt.?key/i,
  /private.?key/i,
  /serviceaccount(?:ref)?$/i,
];

export function isSensitiveConfigPath(path: string): boolean {
  const lowerPath = normalizeLowercaseStringOrEmpty(path);
  return (
    lowerPath.includes("localservice.env.") ||
    (!SENSITIVE_KEY_WHITELIST_SUFFIXES.some((suffix) => lowerPath.endsWith(suffix)) &&
      SENSITIVE_PATTERNS.some((pattern) => pattern.test(path)))
  );
}
