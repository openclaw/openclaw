import { findMarkdownCodeRegions } from "../../../../../packages/markdown-core/src/markdown-code-regions.js";
import { normalizeSessionSearchText } from "../../../../../src/shared/session-search-text.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../../api/types.ts";
import type { ApplicationContext } from "../../../app/context.ts";
import { formatComposerSessionLink } from "../../../lib/chat/composer-session-link.ts";
import { resolveSessionDisplayName } from "../../../lib/session-display.ts";
import { filterVisibleSessionRows } from "../../../lib/sessions/navigation.ts";
import { areUiSessionKeysEquivalent } from "../../../lib/sessions/session-key.ts";
import {
  DEFAULT_SESSION_LIST_QUERY,
  SESSION_SEARCH_SCOPE,
} from "../../../lib/sessions/session-requests.ts";
import type { SessionListOptions } from "../../../lib/sessions/session-types.ts";

const SESSION_TOKEN =
  /(?:^|[\s([{])#(?!\d+(?![\p{L}\p{N}_-]))([^\s#\].,;:!?)}](?:(?![.,;:!?)}]+(?:\s|$))[^\n#\]]){0,63})?(?<!\s)$/u;
const OPEN_CODE = /(?<!\\)(?:\\\\)*`/u;
const RESULT_LIMIT = 12;
const SEARCH_DELAY_MS = 150;

export type ComposerSuggestion = {
  id: string;
  name: string;
  icon: string;
  replacement: string;
};

export type SessionReferenceSource = {
  application: Pick<ApplicationContext, "basePath"> & {
    sessions: {
      state: { result: Pick<SessionsListResult, "sessions"> | null };
      list: (options: SessionListOptions) => Promise<Pick<SessionsListResult, "sessions"> | null>;
    };
  };
  currentKey?: () => string;
};

export function findSessionTarget(value: string, caret: number) {
  const before = value.slice(0, caret);
  const match = SESSION_TOKEN.exec(before);
  if (!match || value.trimStart().startsWith("/")) {
    return null;
  }
  const query = match[1] ?? "";
  if (!query && /\d/u.test(value[caret] ?? "")) {
    return null;
  }
  const start = caret - query.length - 1;
  const code = findMarkdownCodeRegions(before);
  const prose = code.reduceRight(
    (text, region) => text.slice(0, region.start) + text.slice(region.end),
    before,
  );
  const inCode =
    OPEN_CODE.test(prose) || code.some((region) => start >= region.start && start < region.end);
  return inCode ? null : { start, end: caret, query, session: true };
}

export function sessionPickEnd(value: string, end: number, query: string, title: string) {
  const restOfWord = /^(?:['’]?[\p{L}\p{N}_-])+/u.exec(value.slice(end))?.[0] ?? "";
  const continuesTitle = normalizeSessionSearchText(title).includes(
    normalizeSessionSearchText(query + restOfWord),
  );
  return query && continuesTitle ? end + restOfWord.length : end;
}

export function createSessionReferences(
  source: () => SessionReferenceSource | undefined,
  publish: (items: ComposerSuggestion[]) => void,
) {
  let found: GatewaySessionRow[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  let pending = false;

  function cancel() {
    clearTimeout(timer);
    revision += 1;
    pending = false;
  }

  function present({ application, currentKey }: SessionReferenceSource, search: string) {
    const current = currentKey?.();
    const loaded = application.sessions.state.result?.sessions ?? [];
    const rows = new Map([...loaded, ...found].map((row) => [row.key, row]));
    return filterVisibleSessionRows([...rows.values()], { agentId: "", defaultAgentId: "" })
      .filter(
        (row) =>
          !areUiSessionKeysEquivalent(row.key, current) &&
          [resolveSessionDisplayName(row.key, row), row.label, row.subject].some((title) =>
            normalizeSessionSearchText(title).includes(search),
          ),
      )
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
      if (search) {
        const requested = revision;
        const load = async () => {
          const result = await active.application.sessions
            .list({
              ...SESSION_SEARCH_SCOPE,
              ...DEFAULT_SESSION_LIST_QUERY,
              search,
              searchTitlesOnly: true,
            })
            .catch(() => null);
          if (revision !== requested) {
            return;
          }
          pending = false;
          if (result) {
            found = result.sessions;
            publish(present(active, search));
          }
        };
        pending = true;
        timer = setTimeout(() => void load(), SEARCH_DELAY_MS);
      }
      return present(active, search);
    },
    isPending: () => pending,
    reset() {
      cancel();
      found = [];
    },
  };
}
