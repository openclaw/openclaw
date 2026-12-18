import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

type SessionInteractionEntry = {
  spawnedBy?: string;
  parentSessionKey?: string;
  acp?: unknown;
};

export function isParentOwnedBackgroundAcpSession(entry?: SessionInteractionEntry | null): boolean {
  return Boolean(
    entry?.acp &&
    (normalizeOptionalString(entry.spawnedBy) || normalizeOptionalString(entry.parentSessionKey)),
  );
}
