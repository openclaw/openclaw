import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

export const INVALID_HOOKS_PATH_MESSAGE =
  "hooks.path may not resolve to '/' or change during URL parsing; use a dedicated path like '/hooks' without dot segments or backslashes";

export function normalizeHooksBasePath(path: unknown): string | null {
  const configured = normalizeOptionalString(path) ?? "/hooks";
  const absolute = configured.startsWith("/") ? configured : "/" + configured;
  const basePath = absolute.replace(/\/+$/, "");
  if (!basePath || basePath.startsWith("//")) {
    return null;
  }
  return URL.parse("http://localhost" + basePath)?.pathname === basePath ? basePath : null;
}
