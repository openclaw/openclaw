import { isIncognitoSessionKey } from "../../../src/shared/incognito-session-key.js";
import {
  isCronSessionDisplayKey,
  isSubagentSessionRow,
} from "../../../src/shared/session-list-visibility.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import type { SessionMethodAccessRequest } from "../lib/session-method-access.ts";
import {
  areUiSessionKeysEquivalent,
  isSubagentSessionKey,
  parseAgentSessionKey,
  resolveUiSessionRowAgentId,
} from "../lib/sessions/session-key.ts";

type MoveRow = Pick<
  GatewaySessionRow,
  "key" | "agentId" | "sessionId" | "sharingRole" | "archived" | "classification"
> & { incognito?: boolean };

export function persistentMoveRow(row: MoveRow): boolean {
  return Boolean(
    row.sessionId?.trim() &&
    !row.archived &&
    !row.incognito &&
    parseAgentSessionKey(row.key) &&
    !isCronSessionDisplayKey(row.key) &&
    !isIncognitoSessionKey(row.key) &&
    row.classification !== "subagent" &&
    !isSubagentSessionKey(row.key),
  );
}

export function canNestSession(row: MoveRow & { spawnedBy?: string; category?: string | null }) {
  return persistentMoveRow(row) && !isSubagentSessionRow(row.key, { spawnedBy: row.spawnedBy });
}

export function sessionMoveAccess(row: MoveRow): SessionMethodAccessRequest {
  return {
    method: "sessions.patch",
    params: { key: row.key, sidebarParentKey: null },
    session: row,
    sessionScope: true,
  };
}

export function possibleSessionParent(source: MoveRow, target: MoveRow): boolean {
  return (
    persistentMoveRow(target) &&
    !areUiSessionKeysEquivalent(source.key, target.key) &&
    resolveUiSessionRowAgentId(source, "") === resolveUiSessionRowAgentId(target, "")
  );
}

export function hasPromotableParent(
  row: {
    key: string;
    sidebarRoot?: boolean;
    sidebarParentHidden?: boolean;
    sidebarParentKey?: string | null;
    isChild?: boolean;
  },
  isChild = row.isChild,
) {
  return (
    !row.sidebarRoot &&
    !isSubagentSessionKey(row.key) &&
    Boolean(isChild || row.sidebarParentKey || row.sidebarParentHidden)
  );
}

export function needsGroupPromotion(session: {
  key: string;
  sidebarRoot?: boolean;
  isChild?: boolean;
  pinnable?: boolean;
}): boolean {
  return (
    !isSubagentSessionKey(session.key) &&
    !session.sidebarRoot &&
    (session.isChild === true || session.pinnable === false)
  );
}
