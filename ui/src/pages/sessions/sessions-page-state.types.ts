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
  visibleRows: number;
  result: SessionsListResult | null;
  roster: Promise<null> | null;
  loading: boolean;
  refreshing: boolean;
  preparingArchivedDelete: boolean;
  error: unknown;
  activeMinutes: string;
  limit: string;
  includeGlobal: boolean;
  includeUnknown: boolean;
  statusFilter: SessionArchivedFilter;
  searchQuery: string;
  deviceFilter: string | null;
  deviceOptions: readonly { value: string; label: string }[];
  groupFilter: string | null;
  ownerFilter: string | null;
  ownerOptions: readonly SessionOwnerOption[];
  selectedSessions: Map<string, SessionDeleteRow>;
  sessionMenu: SessionsPageMenuProps["menu"] | null;
  sessionMenuWork: SessionsPageMenuProps["work"];
};
