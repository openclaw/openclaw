import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { GatewaySessionRow } from "../api/types.ts";
import { resolveSessionTitleText } from "./session-display.ts";
import { isDashboardSessionKey } from "./sessions/session-key.ts";

export function resolveSessionRenameValue(
  row: Pick<GatewaySessionRow, "key" | "label" | "displayName" | "derivedTitle" | "titlePending">,
): string {
  // Dashboard titles are editable session text; channel/account decoration is not.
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
  explicitEdit = false,
): { label: string | null } | null {
  const label = normalizeOptionalString(value) ?? null;
  // Only an explicit edit can adopt the exact prefilled title as a manual label.
  const adoptingPrefill = explicitEdit && value === initialValue;
  return (!adoptingPrefill && label === (normalizeOptionalString(initialValue) ?? null)) ||
    label === (normalizeOptionalString(storedLabel) ?? null)
    ? null
    : { label };
}
