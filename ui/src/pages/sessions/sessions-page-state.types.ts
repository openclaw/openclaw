import type { SessionsListResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import type { SessionOwnerOption } from "../../lib/session-owner.ts";
import type { SessionArchivedFilter } from "../../lib/sessions/index.ts";
import type { SessionsGroupBy } from "../../lib/sessions/table-grouping.ts";
import type { buildSessionsListQuery } from "./list-query.ts";
import type { SessionDeleteRow } from "./selection.ts";
import type { SessionsPageMenuProps } from "./session-menu.tsx";
import type { TranscriptSearchState } from "./transcript-search.ts";

export type SessionsPageListBinding = {
  sessions: ApplicationContext["sessions"];
  query: ReturnType<typeof buildSessionsListQuery>;
  key: string;
  transcriptKey: string;
};

export type SessionsPageState = TranscriptSearchState & {
  sortColumn: "key" | "updated";
  sortDir: "asc" | "desc";
  groupBy: SessionsGroupBy;
  /** Top-level rows the list renders; grows by one step per Load more. */
  visibleRows: number;
  result: SessionsListResult | null;
  roster: Promise<null> | null;
  loading: boolean;
  refreshing: boolean;
  error: unknown;
  activeMinutes: string;
  limit: string;
  includeGlobal: boolean;
  includeUnknown: boolean;
  statusFilter: SessionArchivedFilter;
  searchQuery: string;
  /** Exact custom group; null shows every group. */
  groupFilter: string | null;
  /** Current owner identity id; null shows every owner. */
  ownerFilter: string | null;
  /** Owner facet from the latest read without an owner filter, so the choice stays open. */
  ownerOptions: readonly SessionOwnerOption[];
  selectedSessions: Map<string, SessionDeleteRow>;
  sessionMenu: SessionsPageMenuProps["menu"] | null;
  sessionMenuWork: SessionsPageMenuProps["work"];
};
