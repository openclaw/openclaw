import { asOptionalRecord, readStringField } from "@openclaw/normalization-core/record-coerce";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { shouldPreserveMaintenanceEntry } from "./store-maintenance.js";
import type { SessionEntry } from "./types.js";

export function parseCleanupDirectSessionKey(key: string, targetAgentId: string) {
  const parsed = parseAgentSessionKey(key);
  if (!parsed || normalizeAgentId(parsed.agentId) !== normalizeAgentId(targetAgentId)) {
    return undefined;
  }
  const parts = parsed.rest.split(":");
  if (parts[0] === "agent") {
    return undefined;
  }
  const dmScope =
    parts.length === 2 && parts[0] === "direct" && parts[1]
      ? "per-peer"
      : parts.length === 3 && parts[0] && parts[1] === "direct" && parts[2]
        ? "per-channel-peer"
        : parts.length === 4 && parts[0] && parts[1] && parts[2] === "direct" && parts[3]
          ? "per-account-channel-peer"
          : undefined;
  if (!dmScope) {
    return undefined;
  }

  return { parts, dmScope } as const;
}

export function shouldPreserveSessionCleanupEntry(
  sessionKey: string,
  entry: SessionEntry,
): boolean {
  if (
    (entry.modelSelectionLocked === true || entry.archivedAt !== undefined) &&
    shouldPreserveMaintenanceEntry({ key: sessionKey, entry })
  ) {
    return true;
  }
  const legacySessionFile = readStringField(asOptionalRecord(entry), "sessionFile");
  return Boolean(
    parseAgentSessionKey(sessionKey) &&
    (entry.initializationPending === true ||
      (entry.sessionId === sessionKey && !legacySessionFile?.trim())),
  );
}
