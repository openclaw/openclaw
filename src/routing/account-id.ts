import { normalizeAgentIdStrict } from "@openclaw/normalization-core/agent-id";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";

export const DEFAULT_ACCOUNT_ID = "default";

export function normalizeAccountId(value: string | undefined | null): string {
  return normalizeOptionalAccountId(value) ?? DEFAULT_ACCOUNT_ID;
}

export function normalizeOptionalAccountId(value: string | undefined | null): string | undefined {
  const trimmed = (value ?? "").trim();
  if (!trimmed) {
    return undefined;
  }
  const canonical = normalizeAgentIdStrict(trimmed);
  return canonical.ok && !isBlockedObjectKey(canonical.value) ? canonical.value : undefined;
}
