import type { SessionsSearchResult } from "../../../packages/gateway-protocol/src/index.js";
import {
  normalizeSessionSearchLiteral,
  normalizeSessionSearchText,
} from "../../../src/shared/session-search-text.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import type { ApplicationContext } from "../app/context.ts";
import { clampText } from "../lib/format.ts";
import { resolveSessionDisplayName } from "../lib/session-display.ts";
import { workflowContinuationFor, workflowContinuations } from "../lib/sessions/navigation.ts";
import { SESSION_SEARCH_SCOPE } from "../lib/sessions/session-requests.ts";
import type { CommandPaletteItem } from "./command-palette-catalog-search.ts";

export const SESSION_ACTION_PREFIX = "session:";
const SESSION_SEARCH_LIMIT = 10;
const ARCHIVED_SESSION_RESULT_LIMIT = 3;
export { SESSION_SEARCH_SCOPE };
const SESSION_SEARCH_SNIPPET_MAX_CHARS = 160;

export type PaletteSessionListSource = "live" | "archived";
type SessionList = ApplicationContext["sessions"]["list"];

export function listCommandPaletteSessions(
  list: (
    source: PaletteSessionListSource,
    options: Parameters<SessionList>[0],
  ) => ReturnType<SessionList>,
  search: string,
) {
  const options = {
    ...SESSION_SEARCH_SCOPE,
    source: "command-palette",
    search,
    limit: SESSION_SEARCH_LIMIT,
  } as const;
  return {
    live: list("live", options),
    archived: list("archived", {
      ...options,
      archivedFilter: "archived",
      searchTitlesOnly: true,
    }).catch(() => null),
  };
}

type SessionItem = CommandPaletteItem & { titleMatch?: boolean };

export function buildCommandPaletteSessionItems(params: {
  visibleRows: readonly GatewaySessionRow[];
  visibleKeys: ReadonlySet<string>;
  transcriptResult: (SessionsSearchResult & { sessions: readonly GatewaySessionRow[] }) | null;
  activeId?: string | null;
  archivedRows?: readonly GatewaySessionRow[];
  search: string;
}): SessionItem[] {
  const { visibleRows, visibleKeys, transcriptResult } = params;
  const normalizedSearch = normalizeSessionSearchLiteral(params.search);
  const titleSearch = normalizeSessionSearchText(params.search);
  const match = (values: readonly unknown[], titles: readonly unknown[]) => {
    const fields = values.map(normalizeSessionSearchLiteral).filter(Boolean);
    const titleFields = titleSearch ? titles.map(normalizeSessionSearchText) : [];
    return {
      exact:
        fields.some((field) => field === normalizedSearch) ||
        titleFields.some((field) => field === titleSearch),
      found:
        fields.some((field) => field.includes(normalizedSearch)) ||
        titleFields.some((field) => field.includes(titleSearch)),
    };
  };
  const exactThenRecent = (
    left: { exact: boolean; row: GatewaySessionRow },
    right: { exact: boolean; row: GatewaySessionRow },
  ) =>
    Number(right.exact) - Number(left.exact) ||
    (right.row.updatedAt ?? 0) - (left.row.updatedAt ?? 0);
  const transcriptHits = Map.groupBy(transcriptResult?.results ?? [], (hit) => hit.sessionKey);
  const rowsByKey = new Map(visibleRows.map((row) => [row.key, row] as const));
  const transcriptTitles = new Map<string, string>();
  for (const { derivedTitle, ...row } of transcriptResult?.sessions ?? []) {
    const listed = rowsByKey.get(row.key);
    if (!listed) {
      rowsByKey.set(row.key, row);
    }
    if (
      derivedTitle &&
      (!listed || (listed.sessionId === row.sessionId && row.sessionId && !listed.derivedTitle))
    ) {
      transcriptTitles.set(row.key, derivedTitle);
    }
  }
  const rows = [...rowsByKey.values()];
  const copies = workflowContinuations(rows);
  const ranked = rows
    .map((row) => {
      const label = resolveSessionDisplayName(row.key, row);
      const titles = [label, row.label, row.subject];
      const title = match(titles, titles);
      const details = match(
        [
          row.category,
          row.key,
          row.kind,
          row.model,
          row.modelProvider,
          row.owner?.actor.label,
          row.owner?.actor.id,
          row.createdActor?.label,
          row.createdActor?.id,
        ],
        [row.category],
      );
      const next = workflowContinuationFor(row, copies);
      const found = !next && (title.found || details.found);
      const inherited = next && transcriptHits.get(next.key);
      const transcriptHit = transcriptHits
        .get(row.key)
        ?.find((hit) => !inherited?.some((copy) => copy.messageId === hit.messageId));
      return {
        row,
        label,
        exact: !next && (title.exact || details.exact),
        titleMatch: !next && title.found,
        listed: !next && visibleKeys.has(row.key),
        found,
        inMessages: Boolean(transcriptHit) && !found,
        transcriptHit,
      };
    })
    .filter(({ listed, found, transcriptHit }) => listed || found || transcriptHit)
    .toSorted(
      (left, right) =>
        Number(left.inMessages) - Number(right.inMessages) ||
        (left.inMessages
          ? (right.transcriptHit?.score ?? 0) - (left.transcriptHit?.score ?? 0)
          : 0) ||
        exactThenRecent(left, right),
    );
  if (params.activeId && ranked.length > SESSION_SEARCH_LIMIT) {
    const selected = ranked.findIndex(
      ({ row, titleMatch }) =>
        titleMatch && visibleKeys.has(row.key) && `session-${row.key}` === params.activeId,
    );
    if (selected >= SESSION_SEARCH_LIMIT) {
      ranked[SESSION_SEARCH_LIMIT - 1] = ranked[selected]!;
    }
  }
  const live = ranked
    .slice(0, SESSION_SEARCH_LIMIT)
    .map<SessionItem>(({ row, label, titleMatch, inMessages, transcriptHit }) => {
      const derivedTitle = transcriptTitles.get(row.key);
      const session = derivedTitle ? { ...row, derivedTitle } : row;
      return {
        id: `session-${row.key}`,
        label: derivedTitle ? resolveSessionDisplayName(row.key, session) : label,
        icon: "messageSquare",
        category: inMessages ? "messages" : "chats",
        titleMatch,
        messageHit: inMessages ? transcriptHit : undefined,
        action: `${SESSION_ACTION_PREFIX}${row.key}`,
        session,
        description:
          inMessages && transcriptHit
            ? clampText(
                transcriptHit.snippet.replace(/\s+/gu, " ").trim(),
                SESSION_SEARCH_SNIPPET_MAX_CHARS,
              )
            : undefined,
      };
    });
  const archivedRows = (params.archivedRows ?? []).filter((row) => !rowsByKey.has(row.key));
  const archivedCopies = workflowContinuations(archivedRows);
  const archived = archivedRows
    .filter((row) => !workflowContinuationFor(row, archivedCopies))
    .map((row) => {
      const label = resolveSessionDisplayName(row.key, row);
      const titles = [label, row.label, row.subject];
      const { exact, found } = match(titles, titles);
      return { row, label, exact, found };
    })
    .filter(({ found }) => found)
    .toSorted(exactThenRecent)
    .slice(0, ARCHIVED_SESSION_RESULT_LIMIT)
    .map<CommandPaletteItem>(({ row, label }) => ({
      id: `session-${row.key}`,
      label,
      icon: "messageSquare",
      category: "archived",
      action: `${SESSION_ACTION_PREFIX}${row.key}`,
      session: row,
    }));
  return [...live, ...archived];
}
