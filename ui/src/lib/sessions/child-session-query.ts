import { lazyModule } from "solid-js";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import type { SessionArchivedFilter } from "./navigation.ts";

export const loadChildSessionRows = lazyModule(() =>
  retryControlUiImport(() => import("./child-session-data.ts")),
);

const CHILD_SESSION_LIST_PAGE_SIZE = 100;
export const CHILD_SESSION_ROSTER_PAGE_SIZE = 10_000;
export const childSessionArchiveFilter = (filter: SessionArchivedFilter) =>
  filter === "active" ? undefined : filter;

export function childSessionListQuery(parentKey: string, pageSize = CHILD_SESSION_LIST_PAGE_SIZE) {
  return {
    spawnedBy: parentKey,
    limit: pageSize,
    includeGlobal: false,
    includeUnknown: false,
    configuredAgentsOnly: true,
  };
}
