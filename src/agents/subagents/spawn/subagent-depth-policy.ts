import { isParentOwnedBackgroundAcpSession } from "@openclaw/acp-core/session-interaction-mode";
import { parseStrictNonNegativeInteger } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { getSubagentDepth } from "../../../sessions/session-key-utils.js";

type PersistedSessionDepthEntry = Pick<SessionEntry, "sessionId" | "spawnDepth" | "spawnedBy">;
export type SessionDepthEntry = { [Key in keyof PersistedSessionDepthEntry]?: unknown };

function normalizeSpawnDepth(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === "string") {
    return parseStrictNonNegativeInteger(value);
  }
  return undefined;
}

export function getSubagentDepthFromEntryLookup(
  sessionKey: string | undefined | null,
  resolveEntry: (sessionKey: string) => SessionDepthEntry | undefined,
): number {
  const raw = (sessionKey ?? "").trim();
  const fallbackDepth = getSubagentDepth(raw);
  if (!raw) {
    return fallbackDepth;
  }

  const visited = new Set<string>();

  const depthFromStore = (key: string): number | undefined => {
    const normalizedKey = normalizeOptionalString(key);
    if (!normalizedKey || visited.has(normalizedKey)) {
      return undefined;
    }
    visited.add(normalizedKey);

    const entry = resolveEntry(normalizedKey);
    const storedDepth = normalizeSpawnDepth(entry?.spawnDepth);
    if (storedDepth !== undefined) {
      return storedDepth;
    }

    // parentSessionKey also links operator UI threads; only spawnedBy carries lineage.
    const parentKey = normalizeOptionalString(entry?.spawnedBy);
    if (!parentKey) {
      return undefined;
    }

    return (depthFromStore(parentKey) ?? getSubagentDepth(parentKey)) + 1;
  };

  return depthFromStore(raw) ?? fallbackDepth;
}

/** Classifies coordination from the exact session entry and its canonical ACP metadata. */
export function isSubagentSessionFromEntry(
  sessionKey: string,
<<<<<<< 873b5918bef7b2d479c8b73acc7dd6ab5d202e62
  entry: Pick<SessionEntry, "spawnDepth" | "spawnedBy" | "parentSessionKey"> | null | undefined,
=======
  entry:
    | Pick<SessionEntry, "spawnDepth" | "spawnedBy" | "parentSessionKey" | "createdIndependently">
    | null
    | undefined,
>>>>>>> 6a27c358fd6ccffdaa274b0760eb99085835b588
  acpMeta?: unknown,
): boolean {
  if (entry?.createdIndependently === true) {
    return false;
  }
  const spawnDepth = normalizeSpawnDepth(entry?.spawnDepth);
  return (
    (spawnDepth === undefined
      ? Boolean(normalizeOptionalString(entry?.spawnedBy)) || getSubagentDepth(sessionKey) > 0
      : spawnDepth > 0) ||
    isParentOwnedBackgroundAcpSession(entry ? { ...entry, acp: acpMeta } : entry)
  );
}
