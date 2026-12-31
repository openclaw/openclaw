import type { GatewaySessionRow } from "../../api/types.ts";
import { formatRelativeTimestamp } from "../../lib/format.ts";
import { resolveSessionTitleText } from "../../lib/session-display.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";

export type SideChatSwitcher = {
  items: readonly { key: string; title: string; detail: string }[];
  currentKey?: string;
  onSelect: (key: string) => void;
  onNew?: () => void;
};

function lastUsedAt(row: GatewaySessionRow): number {
  return row.lastInteractionAt ?? row.createdAt ?? 0;
}

/** The chat's side chats, most recently used first. */
export function sideChatsOf(
  sessions: readonly GatewaySessionRow[] | undefined,
  parentSessionKey: string | undefined,
): GatewaySessionRow[] {
  return parentSessionKey
    ? (sessions ?? [])
        .filter(
          (row) =>
            row.createdSurface === "side-chat" &&
            !row.archived &&
            areUiSessionKeysEquivalent(row.parentSessionKey ?? "", parentSessionKey),
        )
        .toSorted((a, b) => lastUsedAt(b) - lastUsedAt(a))
    : [];
}

const foundSideChats = new WeakMap<object, readonly GatewaySessionRow[]>();

/** Keeps what a Gateway lookup found, so the switcher can offer chats the loaded list leaves out. */
export function rememberSideChats(
  client: object,
  parentSessionKey: string,
  rows: readonly GatewaySessionRow[],
): void {
  const others = (foundSideChats.get(client) ?? []).filter(
    (row) => !areUiSessionKeysEquivalent(row.parentSessionKey ?? "", parentSessionKey),
  );
  foundSideChats.set(client, [...others, ...rows]);
}

/** The switcher's side chats: loaded ones, then any others a lookup on this connection found. */
export function switchableSideChats(
  client: object | null | undefined,
  sessions: readonly GatewaySessionRow[] | undefined,
  parentSessionKey: string | undefined,
): GatewaySessionRow[] {
  const loaded = new Set(sessions?.map((row) => row.key));
  const found = (client && foundSideChats.get(client)) || [];
  return sideChatsOf(
    [...(sessions ?? []), ...found.filter((row) => !loaded.has(row.key))],
    parentSessionKey,
  );
}

export function sideChatItems(rows: readonly GatewaySessionRow[], fallbackTitle: string) {
  return rows.map((row) => ({
    key: row.key,
    title: resolveSessionTitleText(row.key, row) || fallbackTitle,
    detail: formatRelativeTimestamp(lastUsedAt(row)),
  }));
}

/** The main chat was used after this side chat last was, so its copied context is out of date. */
export function isSideChatBehind(
  row: GatewaySessionRow | undefined,
  parent: GatewaySessionRow | undefined,
): boolean {
  return (
    row?.createdSurface === "side-chat" &&
    !row.hasActiveRun &&
    (parent?.lastInteractionAt ?? 0) > lastUsedAt(row)
  );
}
