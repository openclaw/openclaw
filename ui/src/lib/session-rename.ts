import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { GatewaySessionRow } from "../api/types.ts";
import { resolveSessionTitleText } from "./session-display.ts";
import { isDashboardSessionKey } from "./sessions/session-key.ts";

export function resolveSessionRenameValue(
  row: Pick<GatewaySessionRow, "key" | "label" | "displayName" | "derivedTitle" | "titlePending">,
): string {
  return (
    (isDashboardSessionKey(row.key)
      ? resolveSessionTitleText(row.key, row)
      : normalizeOptionalString(row.label)) ?? ""
  );
}

export function resolveSessionRenamePatch(
  value: string,
  initialValue: string,
  storedLabel: string | undefined,
): { label: string | null } | null {
  const label = normalizeOptionalString(value) ?? null;
  const stored = normalizeOptionalString(storedLabel) ?? null;
  const keepsStoredName =
    stored !== null && label === (normalizeOptionalString(initialValue) ?? null);
  return label === stored || keepsStoredName ? null : { label };
}
