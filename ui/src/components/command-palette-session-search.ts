import type { SessionsSearchResult } from "../../../packages/gateway-protocol/src/index.js";
import { indexFirstByKey } from "../../../src/shared/dedupe-by-key.ts";
import {
  normalizeSessionSearchLiteral,
  normalizeSessionSearchText,
} from "../../../src/shared/session-search-text.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import type { ApplicationContext } from "../app/context.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import { clampText } from "../lib/format.ts";
import { resolveSessionDisplayName } from "../lib/session-display.ts";
import { SESSION_SEARCH_SCOPE } from "../lib/sessions/session-requests.ts";
import { searchVisibleSessionTranscripts } from "../lib/sessions/transcript-search.ts";
import type { CommandPaletteItem } from "./command-palette-catalog-search.ts";

export const SESSION_ACTION_PREFIX = "session:";
const SESSION_SEARCH_LIMIT = 10;
/** Archived sessions match by title only and stay few, so they never crowd out live results. */
const ARCHIVED_SESSION_RESULT_LIMIT = 3;
export { SESSION_SEARCH_SCOPE };
const SESSION_SEARCH_SNIPPET_MAX_CHARS = 160;

/** Start both reads; the optional archive lookup must not delay live results. */
export function listCommandPaletteSessions(
  sessions: Pick<ApplicationContext["sessions"], "list">,
  search: string,
) {
  const options = {
    ...SESSION_SEARCH_SCOPE,
    source: "command-palette",
    search,
    limit: SESSION_SEARCH_LIMIT,
  } as const;
  return {
    live: sessions.list(options),
    // Best effort: a failed lookup only omits archived rows until the next search.
    archived: sessions
      .list({ ...options, archivedFilter: "archived", searchTitlesOnly: true })
      .catch(() => null),
  };
}

export function buildCommandPaletteSessionItems(params: {
  visibleRows: readonly GatewaySessionRow[];
  visibleKeys: ReadonlySet<string>;
  transcriptResult: (SessionsSearchResult & { sessions: readonly GatewaySessionRow[] }) | null;
  archivedRows?: readonly GatewaySessionRow[];
  search: string;
}): CommandPaletteItem[] {
  const { visibleRows, visibleKeys, transcriptResult } = params;
  const normalizedSearch = normalizeSessionSearchLiteral(params.search);
  const titleSearch = normalizeSessionSearchText(params.search);
  // Session titles are sentences, so where the words fall says little about intent:
  // only an exact match outranks recency.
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
  const transcriptHitByKey = indexFirstByKey(
    transcriptResult?.results ?? [],
    (hit) => hit.sessionKey,
  );
  const rowsByKey = new Map(visibleRows.map((row) => [row.key, row] as const));
  for (const row of transcriptResult?.sessions ?? []) {
    if (!rowsByKey.has(row.key)) {
      rowsByKey.set(row.key, row);
    }
  }
  const live = [...rowsByKey.values()]
    .map((row) => {
      const label = resolveSessionDisplayName(row.key, row);
      const titles = [label, row.label, row.subject, row.category];
      const { exact, found } = match(
        [
          ...titles,
          row.key,
          row.kind,
          row.model,
          row.modelProvider,
          row.owner?.actor.label,
          row.owner?.actor.id,
          row.createdActor?.label,
          row.createdActor?.id,
        ],
        titles,
      );
      const transcriptHit = transcriptHitByKey.get(row.key);
      return {
        row,
        label,
        exact,
        found,
        inMessages: Boolean(transcriptHit) && !found,
        transcriptHit,
      };
    })
    // The server's own match keeps a row a session result even without a local match.
    .filter(({ row, found, transcriptHit }) => visibleKeys.has(row.key) || found || transcriptHit)
    .toSorted(
      (left, right) =>
        Number(left.inMessages) - Number(right.inMessages) ||
        (left.inMessages
          ? (right.transcriptHit?.score ?? 0) - (left.transcriptHit?.score ?? 0)
          : 0) ||
        exactThenRecent(left, right),
    )
    .slice(0, SESSION_SEARCH_LIMIT)
    .map<CommandPaletteItem>(({ row, label, inMessages, transcriptHit }) => ({
      id: `session-${row.key}`,
      label,
      icon: "messageSquare",
      category: inMessages ? "messages" : "chats",
      messageHit: inMessages ? transcriptHit : undefined,
      action: `${SESSION_ACTION_PREFIX}${row.key}`,
      session: row,
      description:
        inMessages && transcriptHit
          ? clampText(
              transcriptHit.snippet.replace(/\s+/gu, " ").trim(),
              SESSION_SEARCH_SNIPPET_MAX_CHARS,
            )
          : undefined,
    }));
  const archived = (params.archivedRows ?? [])
    .filter((row) => !rowsByKey.has(row.key))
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

/** Remote search results retain their own request lifetime across palette updates. */
export class CommandPaletteSessionSearch {
  items: readonly CommandPaletteItem[] = [];
  read: { promise: Promise<void> } | undefined;
  failed = false;
  partial = false;
  indexing = false;
  private revision = 0;

  constructor(
    private readonly context: ApplicationContext,
    private readonly isOpen: () => boolean,
    private readonly changed: () => void,
  ) {}

  invalidate() {
    this.revision += 1;
  }

  clear() {
    this.invalidate();
    this.items = [];
    this.read = undefined;
    this.failed = false;
    this.partial = false;
    this.indexing = false;
  }

  search(query: string) {
    const promise = this.run(query);
    this.read = { promise };
    this.changed();
    return promise;
  }

  private async run(search: string) {
    const { sessions, gateway } = this.context;
    const client = gateway.snapshot.client;
    if (!sessions || gateway?.snapshot.phase !== "connected" || !client) {
      return;
    }
    const requestId = ++this.revision;
    this.failed = false;
    const scope = gatewayPresentationScope(gateway);
    const isCurrent = () =>
      requestId === this.revision &&
      gatewayPresentationScope(gateway) === scope &&
      this.isOpen() &&
      gateway.snapshot.client === client &&
      gateway.snapshot.phase === "connected";
    const transcriptSearch = searchVisibleSessionTranscripts({
      client,
      query: search,
      listOptions: SESSION_SEARCH_SCOPE,
      isCurrent,
    })
      .then((result) => ({ error: false as const, result }))
      .catch(() => ({ error: true as const, result: null }));
    try {
      const reads = listCommandPaletteSessions(sessions, search);
      const result = await reads.live;
      if (!isCurrent() || !result) {
        return;
      }
      const visibleRows = result.sessions;
      const visibleKeys = new Set(visibleRows.map((row) => row.key));
      const transcriptOutcome = await transcriptSearch;
      if (!isCurrent()) {
        return;
      }
      const transcriptResult = transcriptOutcome.result;
      this.partial = transcriptOutcome.error;
      this.indexing = transcriptResult?.indexing === true;
      const matches = { visibleRows, visibleKeys, transcriptResult, search };
      this.items = buildCommandPaletteSessionItems(matches);
      void reads.archived.then((archived) => {
        if (isCurrent() && archived?.sessions.length) {
          this.items = buildCommandPaletteSessionItems({
            ...matches,
            archivedRows: archived.sessions,
          });
          this.changed();
        }
      });
    } catch {
      // Keep search failures visible rather than presenting a successful empty result.
      if (isCurrent()) {
        this.failed = true;
      }
    } finally {
      if (isCurrent()) {
        this.changed();
      }
    }
  }
}
