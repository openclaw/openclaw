import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { formatRelativeTimestamp } from "../../lib/format.ts";
import { resolveSessionTitleText } from "../../lib/session-display.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import { readSessionChangedEvent } from "../../lib/sessions/session-row-reconcile.ts";

export type SideChatSwitcher = {
  items: readonly { key: string; title: string; detail: string; archivable: boolean }[];
  currentKey?: string;
  onSelect: (key: string) => void;
  onArchive?: (key: string) => void;
  onNew?: () => void;
};

function lastUsedAt(row: GatewaySessionRow): number {
  return row.lastInteractionAt ?? row.createdAt ?? 0;
}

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

export function rememberSideChats(
  gateway: ApplicationContext["gateway"],
  client: object,
  parentSessionKey: string,
  rows: readonly GatewaySessionRow[],
): void {
  if (!foundSideChats.has(client)) {
    const stop = gateway.subscribeEvents(({ event, payload }) => {
      if (gateway.snapshot.client !== client) {
        stop();
        return;
      }
      const change = event === "sessions.changed" ? readSessionChangedEvent(payload) : null;
      if (change && (change.archived || change.reason === "delete")) {
        foundSideChats.set(
          client,
          (foundSideChats.get(client) ?? []).filter(
            (row) => !areUiSessionKeysEquivalent(row.key, change.key),
          ),
        );
      }
    });
  }
  const others = (foundSideChats.get(client) ?? []).filter(
    (row) => !areUiSessionKeysEquivalent(row.parentSessionKey ?? "", parentSessionKey),
  );
  foundSideChats.set(client, [...others, ...rows]);
}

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

export function sideChatItems(
  rows: readonly GatewaySessionRow[],
  fallbackTitle: string,
  canArchive: (row: GatewaySessionRow) => boolean = () => false,
) {
  return rows.map((row) => ({
    archivable: canArchive(row),
    key: row.key,
    title: resolveSessionTitleText(row.key, row) || fallbackTitle,
    detail: formatRelativeTimestamp(lastUsedAt(row)),
  }));
}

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
