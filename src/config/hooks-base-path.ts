import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

export const ROOT_HOOKS_PATH_MESSAGE =
  "hooks.path may not resolve to '/'; use a dedicated path like '/hooks'";

export function normalizeHooksBasePath(path: unknown): string {
  const configured = normalizeOptionalString(path) ?? "/hooks";
  const absolute = configured.startsWith("/") ? configured : "/" + configured;
  return absolute.replace(/\/+$/, "") || "/";
}
