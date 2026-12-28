import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

// The Control UI bundles command formatting, so keep this file free of server imports.
const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function isValidProfileName(value: string): boolean {
  return PROFILE_NAME_RE.test(value);
}

export function formatInvalidProfileEnvError(profile: string): string {
  return `Invalid OPENCLAW_PROFILE ${JSON.stringify(profile)} (use up to 64 letters, numbers, "_" or "-", starting with a letter or number). Correct or unset it.`;
}

export function normalizeProfileName(raw?: string | null): string | null {
  const profile = raw?.trim();
  if (!profile) {
    return null;
  }
  if (normalizeLowercaseStringOrEmpty(profile) === "default") {
    return null;
  }
  if (!isValidProfileName(profile)) {
    return null;
  }
  return profile;
}
