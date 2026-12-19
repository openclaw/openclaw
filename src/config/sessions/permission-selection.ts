import type { SessionEntry } from "./types.js";

type PermissionMode = SessionEntry["permissionMode"] | null;
type PermissionSelection = {
  mode: PermissionMode;
  fullAccessConsentSessionId?: string;
};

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
