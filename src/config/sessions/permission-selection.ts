import type { SessionEntry } from "./types.js";

type PermissionMode = SessionEntry["permissionMode"] | null;
type PermissionSelection = {
  mode: PermissionMode;
  fullAccessConsentSessionId?: string;
};

/** Session metadata owns selection receipts; adapters carry them without interpreting IDs. */
export function applySessionPermissionSelection(
  entry: SessionEntry,
  mode: PermissionMode,
  explicitSelection: boolean,
) {
  if (mode === null) {
    delete entry.permissionMode;
  } else if (mode !== undefined) {
    entry.permissionMode = mode;
  }
  if (mode === "full" && explicitSelection) {
    entry.fullAccessConsentSessionId = entry.sessionId;
  } else if (mode !== undefined && mode !== "full") {
    delete entry.fullAccessConsentSessionId;
  }
}

/** Resolve recorded consent against the session incarnation admitted to consume it. */
export function resolveSessionFullAccessConsent(
  entry:
    | {
        permissionMode?: SessionEntry["permissionMode"];
        sessionId?: string;
        fullAccessConsentSessionId?: string;
      }
    | undefined,
): string | undefined {
  return entry?.permissionMode === "full" &&
    entry.sessionId &&
    entry.fullAccessConsentSessionId === entry.sessionId
    ? entry.sessionId
    : undefined;
}

/** A verified command may record a selection only for its already-bound session target. */
export function isSessionPermissionSelectionTarget(
  selection: { agentId?: string; permissionSelectionSessionId?: string } | undefined,
  targetAgentId: string,
  entry: Pick<SessionEntry, "sessionId"> | undefined,
): boolean {
  return (
    selection?.agentId === targetAgentId &&
    selection.permissionSelectionSessionId !== undefined &&
    selection.permissionSelectionSessionId === entry?.sessionId
  );
}

/** Repeated handoffs may join only when both the mode and selection receipt agree. */
export function isSameSessionPermissionSelection(
  pending: PermissionSelection | undefined,
  selected: PermissionSelection | undefined,
): boolean {
  return (
    pending !== undefined &&
    selected !== undefined &&
    pending.mode === selected.mode &&
    pending.fullAccessConsentSessionId === selected.fullAccessConsentSessionId
  );
}
