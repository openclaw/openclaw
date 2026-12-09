import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isPinnableSessionEntry } from "../config/sessions/session-pin-policy.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { isCronRunSessionKey } from "../sessions/session-key-utils.js";
import {
  isCronSessionDisplayKey,
  isSubagentSessionRow,
  isSystemCreatedSessionRow,
} from "../shared/session-list-visibility.js";
import { isGitHubPublicationTaskSession } from "./session-classification.js";
import type { materializeSessionRow } from "./session-utils-row.js";

export function readSessionListSelectionFacts(
  key: string,
  entry?: {
    sessionId?: string;
    updatedAt?: number | null;
    spawnedBy?: string;
    category?: string;
    heartbeatIsolatedBaseSessionKey?: string;
    createdSurface?: SessionEntry["createdSurface"];
    parentSessionKey?: string;
    pinnedAt?: number;
    sidebarRoot?: boolean;
  } & Omit<Parameters<typeof isSystemCreatedSessionRow>[0], "key" | "classification">,
) {
  const parsedKey = parseAgentSessionKey(key);
  return {
    parsedKey,
    pinnedAt:
      entry?.pinnedAt !== undefined && isPinnableSessionEntry(key, entry, parsedKey)
        ? entry.pinnedAt
        : undefined,
    isCronRun: isCronRunSessionKey(key),
    isCron: isCronSessionDisplayKey(key),
    isDock: entry?.createdSurface === "plugin-dock",
    isSystem: isSystemCreatedSessionRow({
      key,
      createdActor: entry?.createdActor,
      createdVia: entry?.createdVia,
      createdSurface: entry?.createdSurface,
      label: entry?.label,
      displayName: entry?.displayName,
      subject: entry?.subject,
      classification: entry?.heartbeatIsolatedBaseSessionKey
        ? "heartbeat"
        : isGitHubPublicationTaskSession(key, entry)
          ? "github-publication"
          : undefined,
    }),
    isSubagent: isSubagentSessionRow(key, entry),
    isPhantom:
      entry?.updatedAt == null &&
      !normalizeOptionalString(entry?.sessionId) &&
      parsedKey?.rest === "sessions",
  };
}

export type SessionListTargetLookup = (key: string) =>
  | {
      agentId: string;
      entry: SessionEntry;
      selection: ReturnType<typeof readSessionListSelectionFacts>;
      storeKey?: string;
      hasBoard?: boolean;
    }
  | undefined;

/** Cold rows prepare only the model facts needed by search. */
export type SessionListModelFactsLookup = (
  key: string,
) => Pick<
  ReturnType<typeof materializeSessionRow>["source"],
  "selectedModel" | "rowModelIdentity" | "thinkingProjection"
>;
