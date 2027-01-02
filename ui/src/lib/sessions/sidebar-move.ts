import { isCronSessionDisplayKey } from "../../../../src/shared/session-list-visibility.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { readSessionMethodAccess } from "../session-method-access.ts";
import { areUiSessionKeysEquivalent, resolveUiSessionRowAgentId } from "./session-key.ts";
import { resolveUiSessionPlacementParentKey } from "./sidebar-placement.ts";

type MovableRow = Pick<
  GatewaySessionRow,
  "key" | "agentId" | "sessionId" | "archived" | "sharingRole" | "sidebarParentKey"
> & {
  incognito?: boolean;
  sidebarRoot?: boolean;
  sidebarParentHidden?: boolean;
  snapshot?: unknown;
};

const isPlaceable = (row: MovableRow) =>
  !row.snapshot && !row.archived && !row.incognito && Boolean(row.sessionId);

export const canMoveSidebarSession = (
  row: MovableRow,
  snapshot: Parameters<typeof readSessionMethodAccess>[0],
) =>
  isPlaceable(row) &&
  readSessionMethodAccess(snapshot, {
    method: "sessions.patch",
    params: { key: row.key, sidebarParentKey: row.key },
    sessionScope: true,
    session: row,
  }).allowed;

export const canNestSidebarSession = (
  source: MovableRow,
  target: MovableRow,
  isBelowSource: () => boolean,
) =>
  !isCronSessionDisplayKey(source.key) &&
  !isCronSessionDisplayKey(target.key) &&
  isPlaceable(source) &&
  resolveUiSessionRowAgentId(source, "") === resolveUiSessionRowAgentId(target, "") &&
  !areUiSessionKeysEquivalent(source.key, target.key) &&
  !areUiSessionKeysEquivalent(resolveUiSessionPlacementParentKey(source), target.key) &&
  !isBelowSource();
