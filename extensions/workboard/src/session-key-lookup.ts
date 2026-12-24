import { normalizeSessionKeyForComparison } from "openclaw/plugin-sdk/session-key-runtime";

export function sessionKeyLookup(value: string | undefined): string | null {
  return value ? normalizeSessionKeyForComparison(value).slice(0, 512).toWellFormed() : null;
}
