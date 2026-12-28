import { findMarkdownCodeRegions } from "../../../../../packages/markdown-core/src/markdown-code-regions.js";
import { normalizeSessionSearchText } from "../../../../../src/shared/session-search-text.ts";
import type { GatewaySessionRow } from "../../../api/types.ts";
import type { ApplicationContext } from "../../../app/context.ts";
import { formatComposerSessionLink } from "../../../lib/chat/composer-session-link.ts";
import { resolveSessionDisplayName } from "../../../lib/session-display.ts";
import { filterVisibleSessionRows } from "../../../lib/sessions/navigation.ts";
import { areUiSessionKeysEquivalent } from "../../../lib/sessions/session-key.ts";
import { SESSION_SEARCH_SCOPE } from "../../../lib/sessions/session-requests.ts";

const SESSION_TOKEN =
  /(?:^|[\s([{])#(?!\d+(?![\p{L}\p{N}_-]))([^\s#\].,;:!?)}](?:(?![.,;:!?)}]+(?:\s|$))[^\n#\]]){0,63})?(?<!\s)$/u;
const RESULT_LIMIT = 12;
const CANDIDATE_LIMIT = 25;
const SEARCH_DELAY_MS = 150;

export type ComposerSuggestion = {
  id: string;
  name: string;
  icon: string;
  replacement: string;
};

export type SessionReferenceSource = {
  application: Pick<ApplicationContext, "basePath" | "sessions">;
  currentKey?: () => string;
};

export function findSessionTarget(value: string, caret: number) {
  const match = SESSION_TOKEN.exec(value.slice(0, caret));
  if (!match || value.trimStart().startsWith("/")) {
    return null;
  }
  const query = match[1] ?? "";
  if (!query && /\d/u.test(value[caret] ?? "")) {
    return null; // "#" typed in front of a number, as in "#123"
  }
  const start = caret - query.length - 1;
  return findMarkdownCodeRegions(value).some((code) => start >= code.start && start < code.end)
    ? null
    : { start, end: caret, query, session: true };
}

function uniqueRows(rows: readonly GatewaySessionRow[]) {
  return [...new Map(rows.map((row) => [row.key, row])).values()];
}

export function createSessionReferences(
  source: () => SessionReferenceSource | undefined,
  publish: (items: ComposerSuggestion[]) => void,
) {
  let found: GatewaySessionRow[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;

  function cancel() {
    clearTimeout(timer);
    revision += 1;
  }

  function present(
    { application, currentKey }: SessionReferenceSource,
    rows: readonly GatewaySessionRow[],
    search: string,
  ) {
    const current = currentKey?.();
    return rows
      .filter((row) => !areUiSessionKeysEquivalent(row.key, current))
      .map((row) => {
        const title = resolveSessionDisplayName(row.key, row);
        return { row, title, exact: Number(normalizeSessionSearchText(title) === search) };
      })
      .toSorted((a, b) => b.exact - a.exact || (b.row.updatedAt ?? 0) - (a.row.updatedAt ?? 0))
      .slice(0, RESULT_LIMIT)
      .map(({ row, title }) => {
        const link = formatComposerSessionLink(title, row.key, application.basePath);
        return { id: row.key, name: title, icon: "#", replacement: `${link} ` };
      });
  }

  return {
    suggest(query: string): ComposerSuggestion[] {
      cancel();
      const active = source();
      const search = normalizeSessionSearchText(query);
      if (!active || (query && !search)) {
        return [];
      }
      const loaded = active.application.sessions.state.result?.sessions ?? [];
      const matches = filterVisibleSessionRows(uniqueRows([...found, ...loaded]), {
        agentId: "",
        defaultAgentId: "",
      }).filter((row) =>
        [resolveSessionDisplayName(row.key, row), row.label, row.subject].some((title) =>
          normalizeSessionSearchText(title).includes(search),
        ),
      );
      if (search) {
        const requested = revision;
        timer = setTimeout(() => {
          void active.application.sessions
            .list({
              ...SESSION_SEARCH_SCOPE,
              search,
              searchTitlesOnly: true,
              limit: CANDIDATE_LIMIT,
            })
            .then((result) => {
              if (!result || revision !== requested) {
                return;
              }
              found = result.sessions;
              publish(present(active, uniqueRows([...found, ...matches]), search));
            })
            .catch(() => undefined);
        }, SEARCH_DELAY_MS);
      }
      return present(active, matches, search);
    },
    reset() {
      cancel();
      found = [];
    },
  };
}
