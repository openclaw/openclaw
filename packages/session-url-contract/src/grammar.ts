import { normalizeNullableString } from "@openclaw/normalization-core/string-coerce";
import { DEFAULT_MAIN_KEY } from "./session-key.js";

export { DEFAULT_MAIN_KEY };

export const SESSION_UUID_SUFFIX_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu;
const SHORT_SESSION_REF_RE = /^(?:.*-)?([0-9a-f]{8,32})$/iu;
const FIXED_RESERVED_SESSION_RESTS = new Set(["main", "global", "boot", "sessions"]);
const SESSION_SLUG_MAX_LENGTH = 48;

export function controlUiSessionSlug(displayName: string | undefined | null): string {
  const slug =
    (displayName ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .match(/^.*[g-z][a-z0-9]*/u)?.[0] ?? "";
  return slug.slice(0, SESSION_SLUG_MAX_LENGTH).replace(/-+$/gu, "");
}

export function normalizeControlUiBasePath(basePath?: string): string {
  const trimmed = basePath?.trim().replace(/^\/+|\/+$/gu, "") ?? "";
  return trimmed ? `/${trimmed}` : "";
}

export function trimTrailingChar(value: string, char: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === char) {
    end -= 1;
  }
  return value.slice(0, end);
}

export function isReservedSessionRest(rest: string, mainKey?: string): boolean {
  const normalized = rest.toLowerCase();
  const configuredMainKey = normalizeNullableString(mainKey)?.toLowerCase() ?? DEFAULT_MAIN_KEY;
  return FIXED_RESERVED_SESSION_RESTS.has(normalized) || normalized === configuredMainKey;
}

export function parseShortSessionRef(
  sessionRef: string,
): { shortId: string; slugHint?: string } | null {
  const id =
    sessionRef.match(SESSION_UUID_SUFFIX_RE)?.[1] ?? sessionRef.match(SHORT_SESSION_REF_RE)?.[1];
  if (!id) {
    return null;
  }
  const shortId = id.toLowerCase().replaceAll("-", "");
  const slugHint = trimTrailingChar(sessionRef.slice(0, -id.length), "-");
  return slugHint ? { shortId, slugHint } : { shortId };
}
