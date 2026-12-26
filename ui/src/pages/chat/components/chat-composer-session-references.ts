import { findMarkdownCodeRegions } from "../../../../../packages/markdown-core/src/markdown-code-regions.js";
import {
  isCronSessionDisplayKey,
  isSubagentSessionRow,
  isSystemCreatedSessionRow,
} from "../../../../../src/shared/session-list-visibility.ts";
import { normalizeSessionSearchText } from "../../../../../src/shared/session-search-text.ts";
import type { GatewaySessionRow } from "../../../api/types.ts";
import type { ApplicationContext } from "../../../app/context.ts";
import { formatComposerSessionLink } from "../../../lib/chat/composer-session-link.ts";
import { resolveSessionDisplayName } from "../../../lib/session-display.ts";
import { SESSION_SEARCH_SCOPE } from "../../../lib/sessions/session-requests.ts";
import type { ComposerSuggestion } from "./chat-composer-emoji-state.ts";

const SESSION_TOKEN = /(?:^|[\s([{])#(?!\d+(?:\s|$))([^\s#\]][^\n#\]]{0,63})?$/u;
const RESULT_LIMIT = 12;
const SEARCH_DELAY_MS = 150;

export type SessionReferenceSource = {
  application: Pick<ApplicationContext, "basePath" | "sessions">;
  currentKey?: () => string;
};

export function findSessionTarget(value: string, caret: number) {
  const match = SESSION_TOKEN.exec(value.slice(0, caret));
  if (!match || /[\p{L}\p{N}]/u.test(value[caret] ?? "") || value.trimStart().startsWith("/")) {
    return null;
  }
  const query = match[1] ?? "";
  const start = caret - query.length - 1;
  return findMarkdownCodeRegions(value).some((code) => start >= code.start && start < code.end)
    ? null
    : { start, end: caret, query, session: true };
}

export function createSessionReferences(
  source: () => SessionReferenceSource | undefined,
  publish: (items: ComposerSuggestion[]) => void,
) {
  let found: GatewaySessionRow[] = [];
  let completeQuery: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;

  function cancel() {
    clearTimeout(timer);
    revision += 1;
  }

  function present(
    { application, currentKey }: SessionReferenceSource,
    rows: readonly GatewaySessionRow[],
  ) {
    const current = currentKey?.();
    return rows
      .filter((row) => row.key !== current)
      .slice(0, RESULT_LIMIT)
      .map((row) => {
        const title = resolveSessionDisplayName(row.key, row);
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
      const rows = new Map(
        [...(active.application.sessions.state.result?.sessions ?? []), ...found].map((row) => [
          row.key,
          row,
        ]),
      );
      const items = present(
        active,
        [...rows.values()].filter(
          (row) =>
            !row.archived &&
            row.kind !== "global" &&
            row.kind !== "unknown" &&
            !isSubagentSessionRow(row.key, row) &&
            !isCronSessionDisplayKey(row.key) &&
            !isSystemCreatedSessionRow(row) &&
            [resolveSessionDisplayName(row.key, row), row.label, row.subject].some((title) =>
              normalizeSessionSearchText(title).includes(search),
            ),
        ),
      );
      if (
        search &&
        items.length < RESULT_LIMIT &&
        (completeQuery === undefined || !search.startsWith(completeQuery))
      ) {
        const requested = revision;
        timer = setTimeout(() => {
          void active.application.sessions
            .list({ ...SESSION_SEARCH_SCOPE, search, searchTitlesOnly: true, limit: RESULT_LIMIT })
            .then((result) => {
              if (!result || revision !== requested) {
                return;
              }
              found = [...found, ...result.sessions];
              if (result.sessions.length < RESULT_LIMIT) {
                completeQuery = search;
              }
              publish(present(active, result.sessions));
            })
            .catch(() => undefined);
        }, SEARCH_DELAY_MS);
      }
      return items;
    },
    cancel,
    reset() {
      cancel();
      found = [];
      completeQuery = undefined;
    },
  };
}
