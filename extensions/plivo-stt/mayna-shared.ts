import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";

export const PLIVO_API_HOSTNAME = "api.plivo.com";
export const PLIVO_API_ORIGIN = `https://${PLIVO_API_HOSTNAME}`;
export const DEFAULT_MAYNA_MODEL = "mayna-v1";
// Mayna's own default is Hindi; OpenClaw users mostly expect English unless they say otherwise.
export const DEFAULT_MAYNA_LANGUAGE = "en";

// Languages returned by GET /v1/Account/{id}/STT/Models/ for mayna-v1 (checked 22 Dec 2026).
export const MAYNA_LANGUAGES = [
  "as",
  "bn",
  "en",
  "es",
  "gu",
  "hi",
  "kn",
  "ml",
  "mr",
  "ne",
  "or",
  "pa",
  "ta",
  "te",
] as const;

const PLIVO_AUTH_ID_PATTERN = /^[A-Z0-9]{20}$/;

export type PlivoCredentials = { authId: string; authToken: string };

export function resolvePlivoSttCredentials(
  raw: Record<string, unknown> | undefined,
  secretPath: string,
): PlivoCredentials | undefined {
  const authId =
    normalizeOptionalString(raw?.authId) ?? normalizeOptionalString(process.env.PLIVO_AUTH_ID);
  const authToken =
    normalizeResolvedSecretInputString({ value: raw?.authToken, path: secretPath }) ??
    normalizeOptionalString(process.env.PLIVO_AUTH_TOKEN);
  if (!authId || !authToken || !PLIVO_AUTH_ID_PATTERN.test(authId)) {
    return undefined;
  }
  return { authId, authToken };
}

/** Says which credential to fix: a malformed auth ID, or a missing ID or token. */
export function plivoCredentialsError(authIdFromConfig: unknown): Error {
  const authId =
    normalizeOptionalString(authIdFromConfig) ?? normalizeOptionalString(process.env.PLIVO_AUTH_ID);
  return new Error(
    authId && !PLIVO_AUTH_ID_PATTERN.test(authId)
      ? "Plivo auth ID is invalid: expected 20 uppercase letters and digits"
      : "Plivo auth ID and auth token missing (PLIVO_AUTH_ID, PLIVO_AUTH_TOKEN)",
  );
}

/**
 * Reads Plivo credentials from the single key the media-understanding host passes.
 * Accepts "authId:authToken", an auth ID alone (token from PLIVO_AUTH_TOKEN), or a token
 * alone (ID from PLIVO_AUTH_ID), since hosts resolve the key from either env var.
 */
export function requirePlivoCredentialsFromApiKey(apiKey: string | undefined): PlivoCredentials {
  const raw = splitPlivoApiKey(normalizeOptionalString(apiKey));
  const credentials = resolvePlivoSttCredentials(raw, "apiKey");
  if (!credentials) {
    throw plivoCredentialsError(raw.authId);
  }
  return credentials;
}

function splitPlivoApiKey(key: string | undefined): { authId?: string; authToken?: string } {
  if (!key) {
    return {};
  }
  if (key.includes(":")) {
    const [authId, ...rest] = key.split(":");
    return { authId, authToken: rest.join(":") };
  }
  return PLIVO_AUTH_ID_PATTERN.test(key) ? { authId: key } : { authToken: key };
}

export function plivoBasicAuth(credentials: PlivoCredentials): string {
  return `Basic ${Buffer.from(`${credentials.authId}:${credentials.authToken}`).toString("base64")}`;
}

/**
 * Normalizes a language setting. Accepts a Mayna code, a region tag such as `en-IN`
 * (Mayna drops the region), or `multi`.
 */
export function normalizeMaynaLanguage(value: unknown): string | undefined {
  const raw = normalizeOptionalString(value)?.toLowerCase();
  if (!raw) {
    return undefined;
  }
  if (raw === "multi") {
    return raw;
  }
  const base = raw.split(/[-_]/)[0] ?? raw;
  if (!(MAYNA_LANGUAGES as readonly string[]).includes(base)) {
    throw new Error(
      `Unsupported Mayna language "${raw}". Use one of ${MAYNA_LANGUAGES.join(", ")}, or "multi".`,
    );
  }
  return base;
}

/** Up to four languages for `language: "multi"` (code-switching). */
export function normalizeMaynaLanguageList(value: unknown): string[] | undefined {
  const items = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : undefined;
  if (!items) {
    return undefined;
  }
  const codes = items
    .map((item) => normalizeMaynaLanguage(item))
    .filter((code): code is string => Boolean(code) && code !== "multi");
  if (codes.length > 4) {
    throw new Error("Mayna code-switching accepts at most 4 languages");
  }
  return codes.length ? codes : undefined;
}

/** Key terms (product names, people, places) that Mayna should favour. Max 100 words in total. */
export function normalizeMaynaKeyterms(value: unknown): string[] | undefined {
  const items = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : undefined;
  const terms = items?.map((item) => String(item).trim()).filter(Boolean);
  if (!terms?.length) {
    return undefined;
  }
  const words = terms.join(" ").split(/\s+/).length;
  if (words > 100) {
    throw new Error("Mayna key terms are limited to 100 words in total");
  }
  return terms;
}

export function applyMaynaLanguageParams(
  params: URLSearchParams,
  options: { language?: string; languages?: string[]; keyterms?: string[] },
): void {
  const language = options.language ?? DEFAULT_MAYNA_LANGUAGE;
  params.set("language", language);
  if (language === "multi") {
    if (!options.languages?.length) {
      throw new Error('Mayna language "multi" needs a languages list (up to 4 codes)');
    }
    params.set("mayna_languages", options.languages.join(","));
  }
  if (options.keyterms?.length) {
    params.set("keyterm", options.keyterms.join(","));
  }
}

export function readPlivoSttConfig(raw: unknown): Record<string, unknown> {
  const record = asOptionalRecord(raw);
  const providers = asOptionalRecord(record?.providers);
  return asOptionalRecord(providers?.plivo ?? record?.plivo ?? record) ?? {};
}
